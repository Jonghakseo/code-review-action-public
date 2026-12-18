import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createScriptedBackendModule } from '../backends/fake.ts';
import { createBackendRegistry } from '../backends/registry.ts';
import type { BackendModule } from '../backends/types.ts';
import { reportDoctor } from '../commands/doctor.ts';
import { type LoadedConfig, profilesInUse } from '../config/load.ts';
import { UserError } from '../core/errors.ts';
import type { Config, ConfigInput } from '../core/schema/config.ts';
import type { GitRepo } from '../git/types.ts';
import { GitHubRejectedError, type GitHubWriter } from '../github/types.ts';
import { createLocalHost } from '../host/index.ts';
import { makeAgent, makeConfig, makeDefaultAgents, SHA_HEAD } from '../testing/builders.ts';
import { createFakeGitHub, makeRemotePullRequest } from '../testing/fake-github.ts';
import {
  type CheckResult,
  checkBackends,
  checkCheckout,
  checkConfig,
  checkDiagrams,
  checkGit,
  checkGitHub,
  checkKnowledge,
  checkNode,
  checkPublishPath,
  type DoctorDeps,
  type LiveProbe,
  renderDoctorTable,
  runDoctor,
} from './checks.ts';

let temp: string;

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'cra-doctor-'));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

function fakeGit(overrides: Partial<GitRepo> = {}): GitRepo {
  const unused = () => {
    throw new Error('doctor 가 부르지 않는 메서드다');
  };
  return {
    dir: '/repo',
    headSha: async () => SHA_HEAD,
    hasCommit: unused,
    mergeBase: unused,
    fetchCommits: unused,
    checkoutDetached: unused,
    prefetchFilesAt: unused,
    hasPersistedCredentials: async () => false,
    readFileAt: unused,
    listFilesAt: unused,
    exportDirAt: unused,
    diff: unused,
    commitMessage: unused,
    resolveRef: unused,
    ...overrides,
  };
}

/** 에이전트는 모두 설정의 기본 체인을 쓴다 (설정을 읽을 때처럼). */
function loaded(input: ConfigInput = {}): LoadedConfig {
  const config = makeConfig(input);
  return {
    config,
    agents: makeDefaultAgents().map((agent) => ({ ...agent, profiles: [...profilesOf(config)] })),
    knowledgeDocuments: [],
    warnings: [],
    configPath: null,
  };
}

const working = createScriptedBackendModule({
  family: 'claude',
  handler: () => ({ status: 'ok', output: { ok: true, note: '좋음' }, usage: null }),
}).module;

const missing = createScriptedBackendModule({
  family: 'codex',
  handler: () => ({ status: 'failed', reason: 'auth', message: '인증 실패', usage: null }),
  check: { ok: false, reason: 'missing_credentials', message: 'CODEX_AUTH_JSON 이 없다' },
}).module;

function profilesOf(config: Config): string[] {
  return config.chains.default ?? [];
}

function openRegistry(builtins: Record<string, BackendModule>) {
  return (config: Config, profiles: readonly string[]) =>
    createBackendRegistry({
      config,
      profiles,
      env: {},
      trustedConfigDir: null,
      tempDir: join(temp, `registry-${Math.random().toString(36).slice(2)}`),
      log: () => {},
      maskSecret: () => {},
      builtins: Object.fromEntries(
        Object.entries(builtins).map(([name, module]) => [name, async () => module]),
      ),
    });
}

function deps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    node: { version: 'v24.0.0', typescript: 'strip' },
    gitVersion: async () => 'git version 2.50.0',
    git: fakeGit(),
    isShallow: async () => false,
    loadConfig: async () => loaded(),
    openRegistry: openRegistry({ claude: working, codex: missing }),
    configDirPath: '/repo/.github/code-review',
    env: {},
    isExecutable: async () => true,
    github: null,
    publish: null,
    live: null,
    diagrams: { check: async () => ({ status: 'ok' }), version: '12.3.0', githubVersion: null },
    ...overrides,
  };
}

/** 요청마다 새 임시 디렉터리를 만드는 live 점검 부품. */
function liveProbe(): LiveProbe {
  return {
    makeTempDir: () => mkdtemp(join(temp, 'live-')),
    writeFile: (path, text) => writeFile(path, text),
    now: () => 0,
    timeoutMs: 1000,
  };
}

/** 작업 디렉터리의 파일 목록을 실제로 보고 첫 파일 이름을 답하는 백엔드. 샌드박스 명령 실행이 되는 경우다. */
function listingBackend(family: string) {
  return createScriptedBackendModule({
    family,
    handler: async (request) => {
      if (request.exec === 'none')
        return { status: 'ok', output: { ok: true, note: '응답' }, usage: null };
      const [name = ''] = await readdir(request.cwd);
      return { status: 'ok', output: { ok: true, note: name }, usage: null };
    },
  });
}

/** 명령 실행 요청에만 실패하는 백엔드. 샌드박스를 쓸 수 없는 러너의 경우다. */
function noSandboxBackend(family: string) {
  return createScriptedBackendModule({
    family,
    handler: (request) =>
      request.exec === 'none'
        ? { status: 'ok', output: { ok: true, note: '응답' }, usage: null }
        : {
            status: 'failed',
            reason: 'unavailable',
            message: '샌드박스를 만들 수 없다',
            usage: null,
          },
  });
}

const statusOf = (results: readonly CheckResult[], name: string) =>
  results.find((r) => r.name === name)?.status;

describe('개별 점검', () => {
  test('Node 에 TypeScript 기능이 있으면 통과, 없으면 실패다', () => {
    assert.equal(checkNode({ version: 'v24.1.0', typescript: 'strip' }).status, 'pass');
    assert.equal(checkNode({ version: 'v22.0.0', typescript: undefined }).status, 'fail');
  });

  test('git 을 실행할 수 없으면 설치 안내와 함께 실패한다', async () => {
    const ok = await checkGit({ gitVersion: async () => 'git version 2', git: fakeGit() });
    assert.equal(ok.status, 'pass');
    const broken = await checkGit({
      gitVersion: async () => {
        throw new Error('ENOENT');
      },
      git: fakeGit(),
    });
    assert.equal(broken.status, 'fail');
    assert.match(broken.detail, /설치/);
  });

  test('저장된 자격 증명이나 얕은 이력이 있으면 체크아웃 점검이 실패한다', async () => {
    const clean = await checkCheckout({ git: fakeGit(), isShallow: async () => false });
    assert.equal(clean.status, 'pass');
    const dirty = await checkCheckout({
      git: fakeGit({ hasPersistedCredentials: async () => true }),
      isShallow: async () => true,
    });
    assert.equal(dirty.status, 'fail');
    assert.match(dirty.detail, /persist-credentials: false/);
    assert.match(dirty.detail, /fetch-depth: 0/);
  });

  test('설정 점검은 켜진 리뷰어와 실행 조건을 적는다', () => {
    const agents = [
      makeAgent('general', { activation: { always: true, paths: [], labels: [], when: '' } }),
      makeAgent('ui'),
      makeAgent('db', { activation: { always: false, paths: ['db/**'], labels: [], when: '' } }),
      makeAgent('off', { enabled: false }),
      makeAgent('orchestrator'),
    ];
    const result = checkConfig({ ...loaded(), agents });
    assert.equal(result.status, 'pass');
    assert.equal(
      result.detail,
      '켜진 리뷰어 3개: general(항상), ui(오케스트레이터가 판단), db(경로 db/**)',
    );
  });

  test('쓸 수 있는 프로필이 하나라도 있으면 백엔드 점검을 통과하고 프로필마다 사유를 적는다', async () => {
    const { config, agents } = loaded({ chains: { default: ['claude', 'codex'] } });
    const registry = await openRegistry({ claude: working, codex: missing })(
      config,
      profilesInUse(agents),
    );
    const result = checkBackends(registry, agents);
    assert.equal(result.status, 'pass');
    assert.match(result.detail, /claude\(claude\): 사용 가능/);
    assert.match(result.detail, /codex\(codex\): 쓸 수 없음 \[auth\] CODEX_AUTH_JSON 이 없다/);
    assert.doesNotMatch(result.detail, /쓸 수 있는 프로필이 없는 에이전트/);
  });

  test('리뷰어만 쓸 수 있는 프로필이 없으면 통과로 두고 그 리뷰어를 적는다', async () => {
    const config = makeConfig({});
    const agents = makeDefaultAgents().map((agent) => ({
      ...agent,
      profiles: agent.name === 'general' ? ['codex'] : ['claude', 'codex'],
    }));
    assert.deepEqual(profilesInUse(agents), ['codex', 'claude']);
    const registry = await openRegistry({ claude: working, codex: missing })(
      config,
      profilesInUse(agents),
    );
    const result = checkBackends(registry, agents);
    assert.equal(result.status, 'pass');
    assert.match(result.detail, /쓸 수 있는 프로필이 없는 에이전트: general\./);
    assert.match(result.detail, /models/);
  });

  test('오케스트레이터가 쓸 수 있는 프로필이 없으면 다른 프로필이 돼도 실패한다', async () => {
    // 선별과 마무리가 모두 실패해 모든 리뷰가 온전하지 않은 것(partial)이 되고 승인이 나가지 않는다.
    const config = makeConfig({});
    const agents = makeDefaultAgents().map((agent) => ({
      ...agent,
      profiles: agent.name === 'orchestrator' ? ['codex'] : ['claude', 'codex'],
    }));
    const registry = await openRegistry({ claude: working, codex: missing })(
      config,
      profilesInUse(agents),
    );
    const result = checkBackends(registry, agents);
    assert.equal(result.status, 'fail');
    assert.equal(result.code, 'E_BACKEND_UNAVAILABLE');
    assert.match(result.detail, /오케스트레이터가 쓸 수 있는 프로필이 없습니다\./);
    assert.match(result.detail, /agents\.orchestrator\.models 나 chains 를 고치거나/);
    assert.match(result.detail, /claude\(claude\): 사용 가능/);
  });

  test('쓸 수 있는 프로필이 없으면 백엔드 점검이 실패한다', async () => {
    const { config, agents } = loaded({ chains: { default: ['codex'] } });
    const registry = await openRegistry({ claude: working, codex: missing })(
      config,
      profilesInUse(agents),
    );
    const result = checkBackends(registry, agents);
    assert.equal(result.status, 'fail');
    assert.equal(result.code, 'E_BACKEND_UNAVAILABLE');
    assert.match(result.detail, /자격 증명\(CLAUDE_CODE_OAUTH_TOKEN/);
  });

  test('런타임이 없어서 막힌 것이면 자격 증명을 넣으라고 안내하지 않는다', async () => {
    // 자격 증명은 있는데 네이티브 바이너리가 없는 경우다. 자격 증명 안내는 틀린 길로 보낸다.
    const notInstalled = createScriptedBackendModule({
      family: 'codex',
      handler: () => ({ status: 'failed', reason: 'unavailable', message: '없음', usage: null }),
      check: { ok: false, reason: 'unavailable', message: '바이너리를 찾지 못했다' },
    }).module;
    const { config, agents } = loaded({ chains: { default: ['codex'] } });
    const registry = await openRegistry({ claude: working, codex: notInstalled })(
      config,
      profilesInUse(agents),
    );
    const result = checkBackends(registry, agents);
    assert.equal(result.status, 'fail');
    assert.match(result.detail, /\[unavailable\] 바이너리를 찾지 못했다/);
    assert.doesNotMatch(result.detail, /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.match(result.detail, /런타임이 설치됐는지/);
  });

  test('지식 소스의 실행 파일이나 헤더 환경변수가 없으면 실패하고 값은 보여 주지 않는다', async () => {
    const config = makeConfig({
      knowledge: {
        sources: [
          { name: 'kb-cmd', type: 'command', run: ['./kb/search.sh'] },
          {
            name: 'kb-mcp',
            type: 'mcp',
            url: 'https://kb.example.com/mcp',
            // biome-ignore lint/suspicious/noTemplateCurlyInString: 설정 파일의 치환 문법이다
            headers: { Authorization: 'Bearer ${KB_TOKEN}', 'X-Team': '${KB_TEAM}' },
            tools: ['search'],
          },
        ],
      },
    });
    const result = await checkKnowledge(config, {
      configDirPath: '/repo/.github/code-review',
      env: { KB_TEAM: 'secret-team' },
      isExecutable: async () => false,
    });
    assert.equal(result.status, 'fail');
    assert.match(result.detail, /\.\/kb\/search\.sh/);
    assert.match(result.detail, /KB_TOKEN/);
    assert.doesNotMatch(result.detail, /KB_TEAM|secret-team/);

    const ok = await checkKnowledge(config, {
      configDirPath: '/repo/.github/code-review',
      env: { KB_TOKEN: 't', KB_TEAM: 'x' },
      isExecutable: async () => true,
    });
    assert.equal(ok.status, 'pass');
  });

  test('지식 소스가 없으면 건너뛴다', async () => {
    const result = await checkKnowledge(makeConfig(), {
      configDirPath: '/x',
      env: {},
      isExecutable: async () => true,
    });
    assert.equal(result.status, 'skip');
  });

  test('토큰이 있으면 계정을 보여 주고, 없으면 건너뛴다', async () => {
    const github = createFakeGitHub();
    const withToken = await checkGitHub(github.reader, makeConfig());
    assert.equal(withToken.status, 'pass');
    assert.match(withToken.detail, /identity\.botLogins/);
    assert.equal((await checkGitHub(null, null)).status, 'skip');
  });
});

describe('다이어그램 확인 점검', () => {
  const ok = async () => ({ status: 'ok' }) as const;

  test('파서가 돌면 통과이고 버전을 알린다', async () => {
    const result = await checkDiagrams({ check: ok, version: '12.3.0', githubVersion: null });
    assert.equal(result.status, 'pass');
    assert.equal(result.detail, 'mermaid 12.3.0 으로 게시 전에 다이어그램의 문법을 확인한다.');
  });

  test('파서를 읽지 못하면 실패가 아니라 건너뜀이고, 그림을 확인하지 않는다고 알린다', async () => {
    const result = await checkDiagrams({
      check: async () => ({ status: 'unavailable', message: "Cannot find package 'mermaid'" }),
      version: null,
      githubVersion: null,
    });
    assert.equal(result.status, 'skip');
    assert.match(result.detail, /Cannot find package 'mermaid'/);
    assert.match(result.detail, /다이어그램의 문법을 확인하지 않고 게시한다/);
  });

  test('live 면 GitHub 가 쓰는 버전과 견준다. 달라도 실패는 아니고 그 사실을 적는다', async () => {
    const withGitHub = (version: string | null) =>
      checkDiagrams({ check: ok, version: '12.3.0', githubVersion: async () => version });
    const same = await withGitHub('12.3.0');
    assert.equal(same.status, 'pass');
    assert.match(same.detail, /GitHub 도 같은 버전으로 그린다/);
    const newer = await withGitHub('12.5.0');
    assert.equal(newer.status, 'pass');
    assert.match(newer.detail, /⚠️ GitHub 는 12\.5\.0 으로 그린다/);
    const unreadable = await withGitHub(null);
    assert.equal(unreadable.status, 'pass');
    assert.match(unreadable.detail, /GitHub 가 쓰는 버전은 읽지 못했다/);
  });
});

describe('runDoctor', () => {
  test('모든 점검을 돌려 표의 줄을 만든다', async () => {
    const results = await runDoctor(deps());
    assert.deepEqual(
      results.map((r) => [r.name, r.status]),
      [
        ['Node', 'pass'],
        ['git', 'pass'],
        ['체크아웃', 'pass'],
        ['설정', 'pass'],
        ['백엔드', 'pass'],
        ['지식 소스', 'skip'],
        ['다이어그램 확인', 'pass'],
        ['GitHub 토큰', 'skip'],
      ],
    );
  });

  test('점검 하나가 예외를 던져도 나머지 점검을 돌린다', async () => {
    const results = await runDoctor(
      deps({
        git: fakeGit({
          hasPersistedCredentials: async () => {
            throw new Error('설정 파일을 읽지 못함');
          },
        }),
        isShallow: async () => {
          throw new Error('git 이 멈춤');
        },
      }),
    );
    assert.equal(statusOf(results, '체크아웃'), 'fail');
    assert.match(results.find((r) => r.name === '체크아웃')?.detail ?? '', /점검 중 오류/);
    assert.equal(statusOf(results, '설정'), 'pass');
    assert.equal(statusOf(results, '백엔드'), 'pass');
  });

  test('설정을 읽지 못하면 설정이 필요한 점검은 건너뛰고 UserError 의 코드를 남긴다', async () => {
    const results = await runDoctor(
      deps({
        loadConfig: async () => {
          throw new UserError('E_CONFIG_INVALID', '설정이 잘못됐습니다');
        },
        live: liveProbe(),
      }),
    );
    const config = results.find((r) => r.name === '설정');
    assert.equal(config?.status, 'fail');
    assert.equal(config?.code, 'E_CONFIG_INVALID');
    assert.equal(statusOf(results, '백엔드'), 'skip');
    assert.equal(statusOf(results, '실제 요청'), 'skip');
    assert.equal(statusOf(results, '지식 소스'), 'skip');
  });

  test('live 면 쓸 수 있는 프로필에만 구조화 출력 요청을 보내고 걸린 시간을 적는다', async () => {
    const scripted = createScriptedBackendModule({
      family: 'claude',
      handler: () => ({ status: 'ok', output: { ok: true, note: '응답' }, usage: null }),
    });
    let clock = 0;
    const results = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['claude', 'codex'] } }),
        openRegistry: openRegistry({ claude: scripted.module, codex: missing }),
        live: { ...liveProbe(), now: () => (clock += 1500) },
      }),
    );
    const live = results.filter((r) => r.name.startsWith('실제 요청'));
    assert.deepEqual(
      live.map((r) => [r.name, r.status]),
      [['실제 요청: claude', 'pass']],
    );
    assert.match(live[0]?.detail ?? '', /1\.5초/);
    const request = scripted.calls.find((call) => call.exec === 'none');
    assert.equal(request?.timeoutMs, 1000);
    assert.deepEqual(request?.outputSchema.required, ['ok', 'note']);
  });

  test('live 요청이 실패하면 사유를 적고 실패로 남긴다', async () => {
    const limited = createScriptedBackendModule({
      family: 'claude',
      handler: () => ({
        status: 'failed',
        reason: 'rate_limited',
        message: '한도 초과',
        usage: null,
      }),
    }).module;
    const results = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['claude', 'codex'] } }),
        openRegistry: openRegistry({ claude: limited, codex: missing }),
        live: liveProbe(),
      }),
    );
    const live = results.find((r) => r.name === '실제 요청: claude');
    assert.equal(live?.status, 'fail');
    assert.match(live?.detail ?? '', /\[rate_limited\] 한도 초과/);
  });
});

describe('명령 실행 점검 (live)', () => {
  test('계열마다 프로필 하나에 sandboxed 로 파일 목록을 묻고, 미리 둔 파일 이름을 답하면 통과다', async () => {
    const claude = listingBackend('claude');
    const codex = listingBackend('codex');
    const results = await runDoctor(
      deps({
        loadConfig: async () =>
          loaded({
            backends: { 'claude-2': { use: 'claude' } },
            chains: { default: ['claude', 'claude-2', 'codex'] },
          }),
        openRegistry: openRegistry({ claude: claude.module, codex: codex.module }),
        live: liveProbe(),
      }),
    );
    const exec = results.filter((r) => r.name.startsWith('명령 실행'));
    assert.deepEqual(
      exec.map((r) => [r.name, r.status]),
      [
        ['명령 실행: claude', 'pass'],
        ['명령 실행: codex', 'pass'],
      ],
    );
    const sandboxed = claude.calls.filter((call) => call.exec === 'sandboxed');
    assert.equal(sandboxed.length, 1);
    assert.equal(codex.calls.filter((call) => call.exec === 'sandboxed').length, 1);
    assert.deepEqual(await readdir(sandboxed[0]?.cwd ?? ''), ['doctor-probe.txt']);
  });

  test('codex 계열은 명령을 실행하지 못하면 실패, 그 밖의 계열은 사유와 함께 건너뜀이다', async () => {
    const results = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['claude', 'codex'] } }),
        openRegistry: openRegistry({
          claude: noSandboxBackend('claude').module,
          codex: noSandboxBackend('codex').module,
        }),
        live: liveProbe(),
      }),
    );
    const claude = results.find((r) => r.name === '명령 실행: claude');
    const codex = results.find((r) => r.name === '명령 실행: codex');
    assert.equal(claude?.status, 'skip');
    assert.match(claude?.detail ?? '', /샌드박스를 만들 수 없다/);
    assert.match(claude?.detail ?? '', /exec: sandboxed/);
    assert.equal(codex?.status, 'fail');
    assert.equal(codex?.code, 'E_BACKEND_UNAVAILABLE');
    assert.match(codex?.detail ?? '', /샌드박스를 만들 수 없다/);
  });

  test('codex 가 인증이나 한도로 실패하면 샌드박스 준비 스텝을 탓하지 않는다', async () => {
    const unauthorized = createScriptedBackendModule({
      family: 'codex',
      handler: () => ({
        status: 'failed',
        reason: 'auth',
        message: 'workspace routing discovery unauthorized (401)',
        usage: null,
      }),
    });
    const results = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['codex'] } }),
        openRegistry: openRegistry({ claude: working, codex: unauthorized.module }),
        live: liveProbe(),
      }),
    );
    const codex = results.find((r) => r.name === '명령 실행: codex');
    assert.equal(codex?.status, 'fail');
    assert.match(codex?.detail ?? '', /unauthorized \(401\)/);
    assert.match(codex?.detail ?? '', /샌드박스에 닿기 전에 실패했다/);
    assert.doesNotMatch(codex?.detail ?? '', /샌드박스 준비/);

    // 샌드박스를 만들지 못한 경우에는 그대로 스텝을 확인하라고 안내한다.
    const noSandbox = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['codex'] } }),
        openRegistry: openRegistry({ claude: working, codex: noSandboxBackend('codex').module }),
        live: liveProbe(),
      }),
    );
    assert.match(
      noSandbox.find((r) => r.name === '명령 실행: codex')?.detail ?? '',
      /샌드박스 준비/,
    );
  });

  test('답한 이름이 미리 둔 파일이 아니면 명령을 실행하지 못한 것으로 본다', async () => {
    const guessing = createScriptedBackendModule({
      family: 'codex',
      handler: () => ({ status: 'ok', output: { ok: true, note: 'README.md' }, usage: null }),
    });
    const results = await runDoctor(
      deps({
        loadConfig: async () => loaded({ chains: { default: ['codex'] } }),
        openRegistry: openRegistry({ claude: working, codex: guessing.module }),
        live: liveProbe(),
      }),
    );
    const codex = results.find((r) => r.name === '명령 실행: codex');
    assert.equal(codex?.status, 'fail');
    assert.match(codex?.detail ?? '', /README\.md/);
  });
});

describe('게시 경로 점검', () => {
  const ref = { owner: 'acme', name: 'app', number: makeRemotePullRequest().number };
  const file = {
    path: 'src/a.ts',
    previousPath: null,
    status: 'modified' as const,
    additions: 1,
    deletions: 0,
    patch: '@@ -1 +1 @@\n-a\n+b',
  };

  test('보류 리뷰를 만들고 파일 단위 스레드를 붙인 뒤 지운다. 아무것도 남지 않는다', async () => {
    const github = createFakeGitHub({ files: [file] });
    const result = await checkPublishPath({ reader: github.reader, writer: github.writer, ref });
    assert.equal(result.status, 'pass');
    assert.deepEqual(
      github.state.calls.map((call) => call.method),
      ['createPendingReview', 'addThread', 'deleteReview'],
    );
    const thread = github.state.calls[1];
    assert.ok(thread?.method === 'addThread');
    assert.equal(thread.input.path, 'src/a.ts');
    assert.deepEqual(thread.input.target, { kind: 'file' });
    assert.deepEqual(github.state.reviews, []);
    assert.deepEqual(github.state.threads, []);
  });

  test('스레드 붙이기가 실패해도 보류 리뷰를 지우고, 실패한 곳과 오류를 보여 준다', async () => {
    const github = createFakeGitHub({
      files: [file],
      failures: { rejectThreadsAt: [{ path: 'src/a.ts' }] },
    });
    const result = await checkPublishPath({ reader: github.reader, writer: github.writer, ref });
    assert.equal(result.status, 'fail');
    assert.match(result.detail, /파일 단위 스레드 붙이기/);
    assert.match(result.detail, /스레드를 달 수 없습니다/);
    assert.deepEqual(github.state.reviews, []);
  });

  test('보류 리뷰를 지우지 못하면 실패하고 손으로 지우라고 안내한다', async () => {
    const github = createFakeGitHub({ files: [file], failures: { failOnWriteCall: 3 } });
    const result = await checkPublishPath({ reader: github.reader, writer: github.writer, ref });
    assert.equal(result.status, 'fail');
    assert.match(result.detail, /보류 리뷰 지우기 에서 실패했다/);
    assert.match(result.detail, /Files changed 탭에서/);
  });

  test('쓰기 권한이 없으면 필요한 권한을 안내하며 실패한다', async () => {
    const github = createFakeGitHub({ files: [file] });
    const writer: GitHubWriter = {
      ...github.writer,
      createPendingReview: async () => {
        throw new GitHubRejectedError('forbidden', 'Resource not accessible by integration');
      },
    };
    const result = await checkPublishPath({ reader: github.reader, writer, ref });
    assert.equal(result.status, 'fail');
    assert.equal(result.code, 'E_PERMISSION');
    assert.match(result.detail, /보류 리뷰 만들기/);
    assert.match(result.detail, /pull-requests: write/);
  });

  test('이 계정의 보류 리뷰가 이미 있으면 건드리지 않고 건너뛴다', async () => {
    const pending = {
      id: 'PRR_1',
      author: 'github-actions',
      body: '',
      state: 'PENDING',
      commitSha: SHA_HEAD,
      submittedAt: null,
      url: 'u',
    };
    const github = createFakeGitHub({ files: [file], reviews: [pending] });
    const result = await checkPublishPath({ reader: github.reader, writer: github.writer, ref });
    assert.equal(result.status, 'skip');
    assert.deepEqual(github.state.calls, []);
    assert.deepEqual(github.state.reviews, [pending]);
  });

  test('pr-number 를 주면 runDoctor 가 게시 경로를 점검한다', async () => {
    const github = createFakeGitHub({ files: [file] });
    const results = await runDoctor(
      deps({
        github: github.reader,
        publish: { reader: github.reader, writer: github.writer, ref },
      }),
    );
    assert.equal(statusOf(results, '게시 경로'), 'pass');
    assert.equal(statusOf(await runDoctor(deps()), '게시 경로'), undefined);
  });
});

describe('reportDoctor', () => {
  function captureHost() {
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const host = createLocalHost(
      { inputs: {}, env: {} },
      { stdout: (text) => summary.push(text), stderr: () => {} },
    );
    return {
      host: { ...host, output: (name: string, value: string) => (outputs[name] = value) },
      outputs,
      summary,
    };
  }

  test('실패가 없으면 ok=true 를 내고 표를 요약에 남긴다', async () => {
    const { host, outputs, summary } = captureHost();
    await reportDoctor(host, [{ name: 'Node', status: 'pass', detail: 'v24' }]);
    assert.equal(outputs.ok, 'true');
    assert.match(summary.join(''), /\| Node \| ✅ 통과 \| v24 \|/);
  });

  test('실패가 있으면 ok=false 를 내고 첫 실패의 코드로 UserError 를 던진다', async () => {
    const { host, outputs } = captureHost();
    await assert.rejects(
      () =>
        reportDoctor(host, [
          { name: 'Node', status: 'pass', detail: 'v24' },
          { name: '백엔드', status: 'fail', detail: '없음', code: 'E_BACKEND_UNAVAILABLE' },
        ]),
      (error) => error instanceof UserError && error.code === 'E_BACKEND_UNAVAILABLE',
    );
    assert.equal(outputs.ok, 'false');
  });

  test('Actions 에서는 표가 잡 요약 파일로 가므로 결과를 스텝 로그에도 한 줄씩 남긴다', async () => {
    const { host } = captureHost();
    const logs: string[] = [];
    const summary: string[] = [];
    const actionsHost = {
      ...host,
      kind: 'actions' as const,
      env: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
      info: (message: string) => logs.push(message),
      appendSummary: async (markdown: string) => {
        summary.push(markdown);
      },
    };
    await assert.rejects(() =>
      reportDoctor(actionsHost, [
        { name: 'Node', status: 'pass', detail: 'v24' },
        { name: '실제 요청', status: 'skip', detail: 'live 가 꺼져 있다' },
        { name: '백엔드', status: 'fail', detail: '없음', code: 'E_BACKEND_UNAVAILABLE' },
      ]),
    );
    assert.deepEqual(logs, [
      '[통과] Node: v24',
      '[건너뜀] 실제 요청: live 가 꺼져 있다',
      '[실패] 백엔드 (E_BACKEND_UNAVAILABLE): 없음',
    ]);
    assert.equal(summary.length, 1);
  });

  test('표가 이미 로그에 나오는 곳(로컬, 잡 요약 파일이 없는 Actions)에서는 줄로 다시 남기지 않는다', async () => {
    const { host, summary } = captureHost();
    const logs: string[] = [];
    await reportDoctor({ ...host, info: (message: string) => logs.push(message) }, [
      { name: 'Node', status: 'pass', detail: 'v24' },
    ]);
    await reportDoctor(
      { ...host, kind: 'actions' as const, env: {}, info: (message: string) => logs.push(message) },
      [{ name: 'Node', status: 'pass', detail: 'v24' }],
    );
    assert.deepEqual(logs, []);
    assert.equal(summary.length, 2);
  });

  test('표의 칸에 든 세로줄과 줄바꿈을 이스케이프한다', () => {
    const table = renderDoctorTable([{ name: '설정', status: 'fail', detail: 'a|b\nc' }]);
    assert.match(table, /a\\\|b<br>c/);
  });
});
