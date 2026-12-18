import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUserError } from '../core/errors.ts';
import { NameSchema } from '../core/schema/common.ts';
import { BUILTIN_BACKEND_PROFILES, BUILTIN_DEFAULT_CHAIN } from '../core/schema/config.ts';
import { makeAgent } from '../testing/builders.ts';
import { createMemoryTree } from '../testing/memory-tree.ts';
import {
  agentsInUse,
  type LoadedConfig,
  loadConfig,
  parseAgentFile,
  profilesInUse,
  readConfigFile,
} from './load.ts';

const DIR = '.github/code-review';
let builtinAgentsDir = '';

before(async () => {
  builtinAgentsDir = await mkdtemp(join(tmpdir(), 'cra-agents-'));
  const files: Record<string, string> = {
    'orchestrator.md':
      '---\ndescription: 오케스트레이터\n---\n공통.\n\n# 선별\n\n선별 지침.\n\n# 마무리\n\n마무리 지침.\n',
    'rereview.md': '---\ndescription: 재리뷰\n---\n재리뷰 지침.\n',
    'meta-review.md': '---\ndescription: 메타 리뷰\n---\n메타 리뷰 지침.\n',
    'general.md':
      '---\ndescription: 일반 리뷰어\nactivation:\n  always: true\n---\n일반 리뷰 지침.\n',
    'knowledge.md': '---\ndescription: 사내 지식\nrequiresKnowledge: true\n---\n지식 지침.\n',
    'plain.md': '---\nactivation:\n  labels: [plain]\n---\n라벨로만 도는 리뷰어.\n',
    'README.txt': '정의 파일이 아니다',
  };
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(builtinAgentsDir, name), text);
  }
});

after(async () => {
  await rm(builtinAgentsDir, { recursive: true, force: true });
});

function load(files: Record<string, string>): Promise<LoadedConfig> {
  return loadConfig({
    tree: createMemoryTree(files, 'base(1a2b3c4)'),
    configDir: DIR,
    builtinAgentsDir,
  });
}

function withConfig(yaml: string, extra: Record<string, string> = {}): Promise<LoadedConfig> {
  return load({ [`${DIR}/config.yml`]: yaml, ...extra });
}

/** UserError(E_CONFIG_INVALID) 로 거부되고, 메시지에 모든 조각이 들어 있다. */
async function rejectsWith(promise: Promise<unknown>, ...parts: string[]): Promise<string> {
  let message = '';
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isUserError(error), String(error));
    assert.equal(error.code, 'E_CONFIG_INVALID');
    message = error.message;
    for (const part of parts) assert.ok(message.includes(part), `"${part}" 이 없다:\n${message}`);
    return true;
  });
  return message;
}

function agent(loaded: LoadedConfig, name: string) {
  const found = loaded.agents.find((a) => a.name === name);
  assert.ok(found, `${name} 이 없다`);
  return found;
}

describe('설정 파일 읽기', () => {
  test('설정 파일이 없으면 기본값과 내장 프로필 네 개, 기본 체인이 들어 있다', async () => {
    const { config, warnings } = await load({});
    assert.deepEqual(config.backends, BUILTIN_BACKEND_PROFILES);
    assert.deepEqual(config.chains, { default: BUILTIN_DEFAULT_CHAIN });
    assert.equal(config.limits.maxInlineComments, 15);
    assert.deepEqual(config.gate.skipLabels, ['skip-ai-review']);
    assert.deepEqual(warnings, []);
  });

  test('읽은 설정 파일의 경로를 알려 주고, 설정 파일이 없으면 null 이다', async () => {
    assert.equal((await load({})).configPath, null);
    assert.equal((await withConfig('version: 1\n')).configPath, `${DIR}/config.yml`);
    assert.equal(
      (await load({ [`${DIR}/config.yaml`]: 'version: 1\n' })).configPath,
      `${DIR}/config.yaml`,
    );
  });

  test('config.yaml 확장자도 읽는다', async () => {
    const config = await readConfigFile(
      createMemoryTree({ [`${DIR}/config.yaml`]: 'verdict:\n  approve: true\n' }),
      DIR,
    );
    assert.equal(config.verdict.approve, true);
  });

  test('빈 설정 파일은 기본값이다', async () => {
    const { config } = await withConfig('# 주석만 있다\n');
    assert.equal(config.version, 1);
  });

  test('config.yml 과 config.yaml 이 둘 다 있으면 오류다', async () => {
    await rejectsWith(
      load({ [`${DIR}/config.yml`]: '', [`${DIR}/config.yaml`]: '' }),
      `${DIR}/config.yml`,
      `${DIR}/config.yaml`,
    );
  });

  test('오타 난 키는 위치와 쓸 수 있는 항목을 알려 준다', async () => {
    await rejectsWith(
      withConfig('gate:\n  skipAuthor: [me]\n'),
      `${DIR}/config.yml 의 gate.skipAuthor (2번째 줄): 모르는 항목입니다. gate 에 쓸 수 있는 항목: skipAuthors, skipLabels,`,
      'base(1a2b3c4)',
    );
  });

  test('지식 소스 안의 오타는 그 type 의 항목을 알려 준다', async () => {
    await rejectsWith(
      withConfig(
        'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: [a]\n      maxByte: 3\n',
      ),
      'knowledge.sources[0].maxByte (6번째 줄): 모르는 항목입니다. knowledge.sources[0] 에 쓸 수 있는 항목: name, type, paths, maxBytes, attachTo',
    );
  });

  test('틀린 타입은 기대한 타입과 지금 값을 알려 주고, 위반이 여러 개면 모두 보여 준다', async () => {
    await rejectsWith(
      withConfig('limits:\n  concurrency: "많이"\nverdict:\n  approve: 1\n'),
      'limits.concurrency (2번째 줄): 형식이 다릅니다. 필요한 형식: 숫자. 지금 값: 문자열.',
      'verdict.approve (4번째 줄): 형식이 다릅니다. 필요한 형식: true 또는 false. 지금 값: 숫자.',
    );
  });

  test('범위를 벗어난 값과 이름 규칙 위반을 알려 준다', async () => {
    await rejectsWith(
      withConfig('limits:\n  concurrency: 0\nchains:\n  Fast: [claude]\n'),
      'limits.concurrency (2번째 줄): 1 이상이어야 합니다.',
      'chains.Fast (4번째 줄): 키가 규칙에 맞지 않습니다. 소문자, 숫자, 하이픈만',
    );
  });

  test('형식이 맞지 않으면 그 항목의 설명을 붙인다', async () => {
    await rejectsWith(
      withConfig(
        'knowledge:\n  sources:\n    - {name: kb, type: mcp, url: "http://kb", tools: [search], attachTo: 3}\n',
      ),
      'knowledge.sources[0].url (3번째 줄): 형식이 맞지 않습니다 (url). 항목 설명: MCP 서버 주소',
      'knowledge.sources[0].attachTo (3번째 줄): 쓸 수 있는 형식 중 어느 것에도 맞지 않습니다. 항목 설명: 이 소스를 받을 에이전트.',
    );
  });

  test('중복 키는 줄과 칸을 알려 준다', async () => {
    await rejectsWith(
      withConfig('gate:\n  skipLabels: []\n  skipLabels: [a]\n'),
      `${DIR}/config.yml:3:3: 같은 키가 두 번 나옵니다`,
    );
  });

  test('YAML 문법 오류는 줄과 칸을 알려 준다', async () => {
    await rejectsWith(
      withConfig('gate:\n  skipLabels: [a\n'),
      `${DIR}/config.yml:`,
      'YAML 문법 오류',
    );
  });

  test('사용자 프로필이 같은 이름의 내장 프로필을 대신하고, 사용자 체인이 기본 체인을 대신한다', async () => {
    const { config } = await withConfig(
      'backends:\n  claude:\n    use: claude\n    model: opus\n  mine:\n    use: ./backends/mine.mjs\nchains:\n  default: [mine, claude]\n  fast: [codex]\n',
    );
    assert.equal(config.backends.claude?.model, 'opus');
    assert.deepEqual(config.backends.codex, BUILTIN_BACKEND_PROFILES.codex);
    assert.equal(config.backends.mine?.use, './backends/mine.mjs');
    assert.deepEqual(config.chains, { default: ['mine', 'claude'], fast: ['codex'] });
  });
});

describe('참조 검사', () => {
  test('체인이 없는 프로필을 가리키면 오류다', async () => {
    await rejectsWith(
      withConfig('chains:\n  default: [claude, nope]\n'),
      `${DIR}/config.yml 의 chains.default[1]: 프로필 'nope' 이 없습니다.`,
    );
  });

  test('에이전트 정의가 없는 체인을 가리키면 오류다', async () => {
    await rejectsWith(
      load({ [`${DIR}/agents/api.md`]: '---\nchain: fast\n---\n지침.\n' }),
      `${DIR}/agents/api.md (base(1a2b3c4)) 의 chain: 체인 'fast' 이 없습니다.`,
    );
  });

  test('덮어쓰기가 없는 체인을 가리키면 오류다', async () => {
    await rejectsWith(
      withConfig('agents:\n  general:\n    chain: fast\n'),
      `${DIR}/config.yml 의 agents.general.chain: 체인 'fast' 이 없습니다.`,
    );
  });

  test('config.agents 가 없는 에이전트를 가리키면 오류다', async () => {
    await rejectsWith(
      withConfig('agents:\n  security:\n    enabled: false\n'),
      `agents.security: 에이전트 'security' 이 없습니다. 있는 에이전트: general, knowledge,`,
    );
  });

  test('지식 소스의 attachTo 가 없는 에이전트를 가리키면 오류다', async () => {
    await rejectsWith(
      withConfig(
        'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: ["docs/**"]\n      attachTo: [general, ghost]\n',
      ),
      `knowledge.sources[0].attachTo[1]: 에이전트 'ghost' 이 없습니다.`,
    );
  });

  test('지식 소스 이름이 겹치면 오류다', async () => {
    await rejectsWith(
      withConfig(
        'knowledge:\n  sources:\n    - {name: kb, type: files, paths: [a]}\n    - {name: kb, type: command, run: [./kb.sh]}\n',
      ),
      `knowledge.sources[1].name: 'kb' 이 knowledge.sources[0] 와 겹칩니다.`,
    );
  });

  test('시스템 역할의 정의가 없으면 오류다', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cra-agents-'));
    try {
      await writeFile(join(dir, 'rereview.md'), '재리뷰 지침.');
      await writeFile(join(dir, 'general.md'), '일반 지침.');
      const loading = loadConfig({
        tree: createMemoryTree({}),
        configDir: DIR,
        builtinAgentsDir: dir,
      });
      const message = await rejectsWith(loading, "'orchestrator'", "'meta-review'");
      assert.ok(!message.includes("'rereview'"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('프로필의 use 가 내장 이름도 ./ 경로도 아니면 오류다', async () => {
    await rejectsWith(
      withConfig('backends:\n  mine:\n    use: backends/mine.mjs\n'),
      `backends.mine.use: 'backends/mine.mjs' 는 쓸 수 없습니다.`,
    );
  });

  test('위반이 여러 개면 모두 보여 준다', async () => {
    await rejectsWith(
      withConfig('chains:\n  default: [nope]\nagents:\n  ghost: {}\n'),
      'chains.default[0]',
      'agents.ghost',
    );
  });
});

describe('에이전트 정의', () => {
  test('내장 정의를 읽고 limits 로 빈 값을 채우며 이름순으로 돌려준다', async () => {
    const loaded = await withConfig('limits:\n  agentTimeoutMinutes: 7\n  maxTurns: 30\n');
    assert.deepEqual(
      loaded.agents.map((a) => a.name),
      ['general', 'knowledge', 'meta-review', 'orchestrator', 'plain', 'rereview'],
    );
    const general = agent(loaded, 'general');
    assert.equal(general.source, 'builtin');
    assert.equal(general.role, 'reviewer');
    assert.equal(general.timeoutMinutes, 7);
    assert.equal(general.maxTurns, 30);
    assert.deepEqual(general.activation, { always: true, paths: [], labels: [], when: '' });
    assert.deepEqual(general.profiles, BUILTIN_DEFAULT_CHAIN);
    assert.equal(general.instructions, '일반 리뷰 지침.');
    assert.equal(agent(loaded, 'orchestrator').role, 'orchestrator');
  });

  test('같은 이름의 사용자 정의가 내장 정의를 통째로 대신한다', async () => {
    const loaded = await load({
      [`${DIR}/agents/general.md`]: '---\ndescription: 우리 팀 리뷰어\n---\n우리 지침.\n',
      [`${DIR}/agents/sub/nested.md`]: '하위 디렉터리는 보지 않는다.',
      [`${DIR}/agents/notes.txt`]: '마크다운이 아니다.',
    });
    const general = agent(loaded, 'general');
    assert.equal(general.source, 'custom');
    assert.equal(general.description, '우리 팀 리뷰어');
    assert.equal(general.instructions, '우리 지침.');
    // 내장 정의의 always 가 남지 않는다. activation 이 없으니 오케스트레이터에 맡긴다.
    assert.deepEqual(general.activation, {
      always: false,
      paths: [],
      labels: [],
      when: '우리 팀 리뷰어',
    });
    assert.equal(loaded.agents.length, 6);
  });

  test('config.agents 가 적은 필드만 덮는다', async () => {
    const loaded = await withConfig(
      'agents:\n  general:\n    exec: sandboxed\n    timeoutMinutes: 3\n    activation:\n      paths: ["src/**"]\n',
    );
    const general = agent(loaded, 'general');
    assert.equal(general.exec, 'sandboxed');
    assert.equal(general.timeoutMinutes, 3);
    assert.equal(general.maxTurns, 60);
    assert.equal(general.network, false);
    assert.deepEqual(general.activation, {
      always: false,
      paths: ['src/**'],
      labels: [],
      when: '',
    });
    assert.equal(general.description, '일반 리뷰어');
  });

  test('시스템 역할의 activation 은 무시하고 알린다', async () => {
    const loaded = await load({
      [`${DIR}/config.yml`]: 'agents:\n  rereview:\n    activation: {always: true}\n',
      [`${DIR}/agents/orchestrator.md`]:
        '---\nactivation:\n  always: true\n---\n우리 오케스트레이터.\n',
    });
    const off = { always: false, paths: [], labels: [], when: '' };
    assert.deepEqual(agent(loaded, 'orchestrator').activation, off);
    assert.deepEqual(agent(loaded, 'rereview').activation, off);
    assert.equal(loaded.warnings.length, 2);
    assert.ok(loaded.warnings.some((w) => w.includes("'orchestrator'")));
    assert.ok(loaded.warnings.some((w) => w.includes('agents.rereview.activation')));
  });

  test('켜져 있는데 실행 조건이 없는 리뷰어는 알린다', async () => {
    const loaded = await withConfig('agents:\n  knowledge:\n    activation: {when: ""}\n');
    assert.deepEqual(loaded.warnings.length, 1);
    assert.ok(loaded.warnings[0]?.includes("'knowledge'"));
  });

  test('꺼진 에이전트를 덮으면 알린다', async () => {
    const loaded = await withConfig(
      'agents:\n  general:\n    enabled: false\n    exec: sandboxed\n',
    );
    assert.equal(agent(loaded, 'general').enabled, false);
    assert.equal(loaded.warnings.length, 1);
    assert.ok(loaded.warnings[0]?.includes('agents.general'));
  });
});

describe('모델과 폴백 (models)', () => {
  test('models 의 단계를 풀어 profiles 를 만들고, 프로필/모델은 모델만 바꾼 파생 프로필이 된다', async () => {
    const loaded = await load({
      [`${DIR}/agents/ui.md`]:
        '---\nmodels: [claude/claude-opus-5-5, claude/claude-sonnet-5-5, codex]\n---\n화면을 본다.\n',
    });
    const { config } = loaded;
    assert.deepEqual(agent(loaded, 'ui').profiles, [
      'claude-claude-opus-5-5',
      'claude-claude-sonnet-5-5',
      'codex',
    ]);
    assert.deepEqual(config.backends['claude-claude-opus-5-5'], {
      ...BUILTIN_BACKEND_PROFILES.claude,
      model: 'claude-opus-5-5',
    });
    assert.equal(config.backends['claude-claude-sonnet-5-5']?.model, 'claude-sonnet-5-5');
    assert.equal(config.backends['claude-claude-sonnet-5-5']?.auth, 'subscription');
    // 원래 프로필은 그대로다.
    assert.deepEqual(config.backends.claude, BUILTIN_BACKEND_PROFILES.claude);
  });

  test('파생 프로필은 원래 프로필의 어댑터, 자격 증명 종류, 옵션을 물려받는다', async () => {
    const { config } = await withConfig(
      'backends:\n  team:\n    use: codex\n    auth: api-key\n    effort: high\n    env: [TEAM_KEY]\nagents:\n  general:\n    models: [team/gpt-5.5]\n',
    );
    assert.deepEqual(config.backends['team-gpt-5-5'], {
      use: 'codex',
      auth: 'api-key',
      model: 'gpt-5.5',
      effort: 'high',
      env: ['TEAM_KEY'],
      options: {},
    });
  });

  test('같은 단계를 두 에이전트가 쓰면 파생 프로필은 하나다', async () => {
    const loaded = await withConfig(
      'agents:\n  general:\n    models: [claude/opus]\n  knowledge:\n    models: [claude/opus, claude]\n',
    );
    assert.deepEqual(agent(loaded, 'general').profiles, ['claude-opus']);
    assert.deepEqual(agent(loaded, 'knowledge').profiles, ['claude-opus', 'claude']);
    assert.deepEqual(
      Object.keys(loaded.config.backends).filter((name) => name.startsWith('claude-opus')),
      ['claude-opus'],
    );
  });

  test('이름이 부딪치면 뒤에 숫자를 붙이고, 모델이 원래 프로필과 같으면 원래 프로필을 쓴다', async () => {
    const loaded = await withConfig(
      'backends:\n  claude-opus:\n    use: codex\n  pinned:\n    use: claude\n    model: opus\nagents:\n  general:\n    models: [claude/opus, claude/Opus, pinned/opus]\n',
    );
    assert.deepEqual(agent(loaded, 'general').profiles, [
      'claude-opus-2',
      'claude-opus-3',
      'pinned',
    ]);
    assert.equal(loaded.config.backends['claude-opus']?.use, 'codex');
    assert.equal(loaded.config.backends['claude-opus-2']?.model, 'opus');
    assert.equal(loaded.config.backends['claude-opus-3']?.model, 'Opus');
  });

  test('긴 모델 이름은 40자 안으로 잘라 이름 규칙에 맞춘다', async () => {
    const model = 'Vendor/Very_Long.Model-Name--2026-12-01-preview-extended';
    const loaded = await withConfig(
      `agents:\n  general:\n    models: ["claude/${model}", "claude/${model}x"]\n`,
    );
    const profiles = agent(loaded, 'general').profiles;
    assert.equal(profiles.length, 2);
    assert.notEqual(profiles[0], profiles[1]);
    for (const name of profiles) {
      assert.ok(NameSchema.safeParse(name).success, name);
      assert.ok(name.length <= 40, name);
    }
    assert.equal(profiles[0], 'claude-vendor-very-long-model-name-2026');
    assert.equal(profiles[1], 'claude-vendor-very-long-model-name-202-2');
    assert.equal(loaded.config.backends[profiles[1] ?? '']?.model, `${model}x`);
  });

  test('덮어쓰기의 models 가 정의 파일의 models 와 chain 을 이긴다', async () => {
    const loaded = await load({
      [`${DIR}/config.yml`]:
        'chains:\n  fast: [codex]\nagents:\n  ui:\n    models: [claude-api]\n    chain: fast\n',
      [`${DIR}/agents/ui.md`]: '---\nmodels: [codex]\nchain: fast\n---\n화면을 본다.\n',
    });
    assert.deepEqual(agent(loaded, 'ui').profiles, ['claude-api']);
  });

  test('정의 파일의 models 는 덮어쓰기의 chain 을 이긴다', async () => {
    const loaded = await load({
      [`${DIR}/config.yml`]: 'chains:\n  fast: [codex]\nagents:\n  ui:\n    chain: fast\n',
      [`${DIR}/agents/ui.md`]: '---\nmodels: [claude-api]\n---\n화면을 본다.\n',
    });
    assert.deepEqual(agent(loaded, 'ui').profiles, ['claude-api']);
  });

  test('models 가 없으면 chain 을 쓴다', async () => {
    const loaded = await withConfig(
      'chains:\n  fast: [codex, claude]\nagents:\n  general:\n    chain: fast\n',
    );
    assert.deepEqual(agent(loaded, 'general').profiles, ['codex', 'claude']);
    assert.deepEqual(agent(loaded, 'knowledge').profiles, BUILTIN_DEFAULT_CHAIN);
  });

  test('chains 의 단계에 프로필/모델을 쓸 수 있고, chains 의 값은 푼 프로필 이름이 된다', async () => {
    const loaded = await withConfig('chains:\n  default: [claude/opus, codex/gpt-5.5, claude]\n');
    assert.deepEqual(loaded.config.chains.default, ['claude-opus', 'codex-gpt-5-5', 'claude']);
    assert.deepEqual(agent(loaded, 'general').profiles, ['claude-opus', 'codex-gpt-5-5', 'claude']);
    assert.equal(loaded.config.backends['codex-gpt-5-5']?.use, 'codex');
  });

  test('없는 프로필을 가리키면 어느 파일의 어느 위치인지 적는다', async () => {
    await rejectsWith(
      load({
        [`${DIR}/config.yml`]: 'agents:\n  general:\n    models: [claude, opus/x]\n',
        [`${DIR}/agents/ui.md`]: '---\nmodels: [claude, opus]\n---\n화면을 본다.\n',
      }),
      `${DIR}/config.yml 의 agents.general.models[1]: 프로필 'opus' 이 없습니다. backends 에 정의하거나 있는 프로필(claude, codex, claude-api, codex-api)을 쓰세요.`,
      `${DIR}/agents/ui.md (base(1a2b3c4)) 의 models[1]: 프로필 'opus' 이 없습니다.`,
    );
  });
});

describe('덮어쓰기의 지침과 실행 조건', () => {
  test('덮어쓰기의 instructions 를 본문 뒤에 붙인다', async () => {
    const loaded = await withConfig(
      'agents:\n  general:\n    instructions: |\n      로그 문구는 영어로 쓴다.\n',
    );
    assert.equal(
      agent(loaded, 'general').instructions,
      '일반 리뷰 지침.\n\n## 이 저장소의 추가 지침\n\n로그 문구는 영어로 쓴다.',
    );
  });

  test('오케스트레이터의 추가 지침은 선별과 마무리에 모두 들어가도록 # 절로 붙인다', async () => {
    const loaded = await withConfig(
      'agents:\n  orchestrator:\n    instructions: 승인은 하지 않는다.\n',
    );
    assert.ok(
      agent(loaded, 'orchestrator').instructions.endsWith(
        '마무리 지침.\n\n# 이 저장소의 추가 지침\n\n승인은 하지 않는다.',
      ),
    );
  });

  test('activation 이 없는 리뷰어의 when 은 description 이고, description 도 없으면 정해 둔 문장이다', async () => {
    const loaded = await load({ [`${DIR}/agents/bare.md`]: '설명 없는 리뷰어.' });
    assert.deepEqual(agent(loaded, 'knowledge').activation, {
      always: false,
      paths: [],
      labels: [],
      when: '사내 지식',
    });
    assert.equal(agent(loaded, 'bare').activation.when, '이 리뷰어의 관점이 필요한 변경이 있을 때');
    assert.deepEqual(agent(loaded, 'plain').activation.when, '');
    assert.deepEqual(loaded.warnings, []);
  });

  test('오케스트레이터를 끄면 오류다', async () => {
    await rejectsWith(
      withConfig('agents:\n  orchestrator:\n    enabled: false\n'),
      `${DIR}/config.yml 의 agents.orchestrator.enabled: 오케스트레이터는 끌 수 없습니다.`,
      'agents.orchestrator.enabled 를 지우세요.',
    );
    await rejectsWith(
      load({
        [`${DIR}/agents/orchestrator.md`]: '---\nenabled: false\n---\n우리 오케스트레이터.\n',
      }),
      `${DIR}/agents/orchestrator.md (base(1a2b3c4)) 의 enabled: 오케스트레이터는 끌 수 없습니다.`,
    );
  });

  test('다른 시스템 역할과 리뷰어는 끌 수 있다', async () => {
    const loaded = await withConfig(
      'agents:\n  meta-review:\n    enabled: false\n  general:\n    enabled: false\n',
    );
    assert.equal(agent(loaded, 'meta-review').enabled, false);
    assert.equal(agent(loaded, 'general').enabled, false);
  });
});

describe('내장 에이전트 정의', () => {
  test('저장소의 agents/ 를 모두 읽는다', async () => {
    const loaded = await loadConfig({
      tree: createMemoryTree({}),
      configDir: DIR,
      builtinAgentsDir: fileURLToPath(new URL('../../agents/', import.meta.url)),
    });
    assert.deepEqual(
      loaded.agents.filter((a) => a.role === 'reviewer').map((a) => a.name),
      [
        'concurrency',
        'contracts',
        'database',
        'failure-scenarios',
        'general',
        'knowledge',
        'security',
        'ui',
      ],
    );
    assert.deepEqual(
      loaded.agents.filter((a) => a.role !== 'reviewer').map((a) => a.name),
      ['meta-review', 'orchestrator', 'rereview'],
    );
    const orchestrator = agent(loaded, 'orchestrator');
    assert.match(orchestrator.instructions, /^# 선별$/m);
    assert.match(orchestrator.instructions, /^# 마무리$/m);
    assert.deepEqual(loaded.warnings, []);
    for (const a of loaded.agents) assert.ok(a.profiles.length > 0, a.name);
  });
});

describe('parseAgentFile', () => {
  test('front matter 가 없으면 전체가 본문이고 나머지는 기본값이다', () => {
    const parsed = parseAgentFile('api-compat', '\n응답 형식을 본다.\n', 'x.md');
    assert.deepEqual(parsed, {
      name: 'api-compat',
      role: 'reviewer',
      description: '',
      activation: null,
      models: null,
      chain: 'default',
      exec: 'none',
      network: false,
      timeoutMinutes: null,
      maxTurns: null,
      requiresKnowledge: false,
      enabled: true,
      instructions: '응답 형식을 본다.',
    });
  });

  test('front matter 의 값을 읽는다', () => {
    const parsed = parseAgentFile(
      'orchestrator',
      '---\nname: orchestrator\ntimeoutMinutes: 2\nmaxTurns: 9\nmodels: [claude/opus, codex]\nactivation:\n  labels: [x]\n---\n판정.',
      'x.md',
    );
    assert.equal(parsed.role, 'orchestrator');
    assert.equal(parsed.timeoutMinutes, 2);
    assert.equal(parsed.maxTurns, 9);
    assert.deepEqual(parsed.models, ['claude/opus', 'codex']);
    assert.deepEqual(parsed.activation, { always: false, paths: [], labels: ['x'], when: '' });
  });

  test('name 이 파일 이름과 다르면 오류다', () => {
    assert.throws(
      () => parseAgentFile('security', '---\nname: secure\n---\n본문', 'agents/security.md'),
      (error: unknown) =>
        isUserError(error) &&
        error.message.includes('agents/security.md') &&
        error.message.includes("'secure'"),
    );
  });

  test('본문이 비면 오류다', () => {
    assert.throws(
      () => parseAgentFile('empty', '---\ndescription: 빈 것\n---\n  \n', 'agents/empty.md'),
      (error: unknown) => isUserError(error) && error.message.includes('본문이 비어 있습니다'),
    );
  });

  test('front matter 가 스키마에 맞지 않으면 파일과 줄을 알려 준다', () => {
    assert.throws(
      () => parseAgentFile('x', '---\ndescription: 설명\nexec: always\n---\n본문', 'agents/x.md'),
      (error: unknown) =>
        isUserError(error) &&
        error.code === 'E_CONFIG_INVALID' &&
        error.message.includes(
          'agents/x.md 의 exec (3번째 줄): 다음 중 하나여야 합니다: "none", "sandboxed"',
        ),
    );
  });

  test('사용자 정의 리뷰어 예시를 읽을 수 있다', async () => {
    const text = await readFile(
      new URL('../../templates/config/agents/example-reviewer.md', import.meta.url),
      'utf8',
    );
    const parsed = parseAgentFile('example-reviewer', text, 'example-reviewer.md');
    assert.equal(parsed.role, 'reviewer');
    assert.deepEqual(parsed.activation?.labels, ['api']);
    assert.ok(parsed.instructions.includes('## 나쁜 지적의 예'));
  });

  test('이름 규칙에 맞지 않는 파일 이름은 오류다', () => {
    assert.throws(() => parseAgentFile('My_Agent', '본문', 'agents/My_Agent.md'), isUserError);
  });
});

describe('files 지식 소스', () => {
  const docs = {
    [`${DIR}/config.yml`]:
      'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: ["docs/**/*.md", ".rules/*"]\n',
    'docs/b.md': 'B',
    'docs/a.md': 'A',
    'docs/sub/c.md': 'C',
    'docs/skip.txt': '안 맞는다',
    '.rules/x': 'X',
  };

  test('glob 에 맞는 파일을 점 파일까지 경로순으로 읽는다', async () => {
    const { knowledgeDocuments } = await load(docs);
    assert.deepEqual(
      knowledgeDocuments.map((d) => [d.source, d.path, d.content, d.truncated]),
      [
        ['docs', '.rules/x', 'X', false],
        ['docs', 'docs/a.md', 'A', false],
        ['docs', 'docs/b.md', 'B', false],
        ['docs', 'docs/sub/c.md', 'C', false],
      ],
    );
  });

  test('maxBytes 를 넘으면 마지막 문서를 문자 경계에서 자르고 그 뒤 문서는 뺀다', async () => {
    const { knowledgeDocuments } = await load({
      [`${DIR}/config.yml`]:
        'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: ["docs/*"]\n      maxBytes: 8\n',
      'docs/1.md': 'ab',
      // 한글은 3바이트다. 남은 6바이트에 두 글자가 들어가고, 7바이트째에서 자르면 셋째 글자가 깨진다.
      'docs/2.md': '가나다라',
      'docs/3.md': '안 들어간다',
    });
    assert.deepEqual(knowledgeDocuments, [
      { source: 'docs', path: 'docs/1.md', content: 'ab', truncated: false },
      { source: 'docs', path: 'docs/2.md', content: '가나', truncated: true },
    ]);
  });

  test('멀티바이트 문자 중간에서 끊기면 그 문자 앞에서 자른다', async () => {
    const { knowledgeDocuments } = await load({
      [`${DIR}/config.yml`]:
        'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: ["d.md"]\n      maxBytes: 5\n',
      'd.md': '가나다',
    });
    assert.deepEqual(knowledgeDocuments, [
      { source: 'docs', path: 'd.md', content: '가', truncated: true },
    ]);
  });

  test('맞는 파일이 없으면 문서 없이 알린다', async () => {
    const { knowledgeDocuments, warnings } = await load({
      [`${DIR}/config.yml`]:
        'knowledge:\n  sources:\n    - name: docs\n      type: files\n      paths: ["nowhere/**"]\n',
    });
    assert.deepEqual(knowledgeDocuments, []);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]?.includes("'docs'"));
  });

  test('소스는 설정에 적힌 순서로 담는다', async () => {
    const { knowledgeDocuments } = await load({
      [`${DIR}/config.yml`]:
        'knowledge:\n  sources:\n    - {name: second, type: files, paths: [z.md]}\n    - {name: first, type: files, paths: [a.md]}\n',
      'a.md': 'A',
      'z.md': 'Z',
    });
    assert.deepEqual(
      knowledgeDocuments.map((d) => d.source),
      ['second', 'first'],
    );
  });
});

describe('쓰이는 에이전트와 프로필', () => {
  test('꺼진 에이전트는 빼고, 프로필은 처음 나온 순서로 한 번씩 모은다', () => {
    const agents = [
      makeAgent('general', { profiles: ['claude', 'codex'] }),
      makeAgent('off', { enabled: false, profiles: ['claude-api'] }),
      makeAgent('orchestrator', { profiles: ['codex', 'claude'] }),
    ];
    const inUse = agentsInUse({ agents });
    assert.deepEqual(
      inUse.map((agent) => agent.name),
      ['general', 'orchestrator'],
    );
    assert.deepEqual(profilesInUse(inUse), ['claude', 'codex']);
  });
});

describe('없어진 설정', () => {
  const GUIDE = '옮기는 방법: docs/guide/operations.md 의 "올릴 때 고칠 것"';

  test('최상위 verify 는 지우라고 하고 확인에 쓸 모델을 어디서 정하는지 알려 준다', async () => {
    const message = await rejectsWith(
      withConfig('verify:\n  severities: [must]\n'),
      'verify (1번째 줄): 모르는 항목입니다.',
      '이 항목은 없어졌습니다. 지우세요. 지적의 확인은 오케스트레이터가 합니다. 확인에 쓸 모델은 `agents.orchestrator.models` 로 정합니다.',
      GUIDE,
    );
    assert.equal(message.split(GUIDE).length, 2, '옮기는 방법은 한 번만 붙인다');
  });

  test('최상위 filters 는 체크리스트로 거른다고 알려 준다', async () => {
    await rejectsWith(
      withConfig('filters:\n  minConfidence: 75\n'),
      '이 항목은 없어졌습니다. 지우세요. 확신 점수 대신 오케스트레이터의 체크리스트로 거릅니다.',
      GUIDE,
    );
  });

  test('limits.maxQuestion 은 질문 분류가 없어졌다고 알려 준다', async () => {
    await rejectsWith(
      withConfig('limits:\n  maxQuestion: 1\n'),
      '이 항목은 없어졌습니다. 지우세요. 질문 분류가 없어졌습니다.',
      GUIDE,
    );
  });

  test('덮어쓰기의 activation.router 는 when 에 적으라고 한다', async () => {
    await rejectsWith(
      withConfig('agents:\n  general:\n    activation:\n      router: true\n'),
      'agents.general.activation.router',
      '`router` 는 없어졌습니다. `when` 에 언제 이 리뷰어가 필요한지 한두 문장으로 적으세요. 오케스트레이터가 그 글을 읽고 고릅니다.',
      GUIDE,
    );
  });

  test('정의 파일 front matter 의 activation.router 도 when 에 적으라고 한다', async () => {
    await rejectsWith(
      load({ [`${DIR}/agents/ui.md`]: '---\nactivation:\n  router: true\n---\n화면을 본다.\n' }),
      'activation.router',
      '`router` 는 없어졌습니다. `when` 에',
      GUIDE,
    );
  });

  for (const name of ['router', 'verifier']) {
    test(`agents.${name} 덮어쓰기는 오케스트레이터에 적으라고 한다`, async () => {
      await rejectsWith(
        withConfig(`agents:\n  ${name}:\n    chain: default\n`),
        `에이전트 '${name}' 이 없습니다.`,
        '`router` / `verifier` 역할은 없어졌습니다. 리뷰어를 고르고 지적을 확인하는 일은 오케스트레이터가 합니다. 모델이나 지침은 `agents.orchestrator` 에 적으세요.',
        GUIDE,
      );
    });
  }

  test('agents.dependencies 와 attachTo 의 dependencies 는 contracts 로 바뀌었다고 알려 준다', async () => {
    const message = await rejectsWith(
      withConfig(
        'agents:\n  dependencies:\n    enabled: false\nknowledge:\n  sources:\n    - name: kb\n      type: files\n      paths: ["docs/**"]\n      attachTo: [dependencies]\n',
      ),
      'agents.dependencies',
      'knowledge.sources[0].attachTo[0]',
      GUIDE,
    );
    assert.equal(
      message.split('`dependencies` 리뷰어는 `contracts` 로 이름이 바뀌었습니다.').length,
      3,
    );
    assert.equal(message.split(GUIDE).length, 2);
  });

  test('없어진 키가 아닌 오류에는 옮기는 방법을 붙이지 않는다', async () => {
    const message = await rejectsWith(withConfig('agents:\n  nope:\n    enabled: false\n'));
    assert.ok(!message.includes(GUIDE), message);
  });

  for (const name of ['router', 'verifier']) {
    test(`사용자 정의 ${name}.md 는 오류다`, async () => {
      await rejectsWith(
        load({ [`${DIR}/agents/${name}.md`]: '---\ndescription: 예전 역할\n---\n지침.\n' }),
        `${DIR}/agents/${name}.md: router / verifier 역할은 없어졌습니다. 리뷰어를 고르고 지적을 확인하는 일은 오케스트레이터가 합니다. 지침을 옮기려면 agents/orchestrator.md 를 두거나 설정의 agents.orchestrator.instructions 에 적고, 이 파일은 지우세요.`,
      );
    });
  }

  test('사용자 정의 dependencies.md 는 리뷰어로 읽고 이름이 바뀌었다고 알린다', async () => {
    const loaded = await load({
      [`${DIR}/agents/dependencies.md`]: '---\ndescription: 의존성\n---\n의존성을 본다.\n',
    });
    assert.equal(agent(loaded, 'dependencies').role, 'reviewer');
    assert.ok(
      loaded.warnings.includes(
        `${DIR}/agents/dependencies.md: 내장 리뷰어 dependencies 는 contracts 로 이름이 바뀌었습니다. 이 파일은 사용자 정의 리뷰어 dependencies 로 돕니다. 내장 contracts 를 대신하려면 파일 이름을 contracts.md 로 바꾸세요.`,
      ),
      loaded.warnings.join('\n'),
    );
  });
});

describe('파생 프로필의 이름', () => {
  test('이름만 있는 단계는 파생 프로필을 가리키지 못하고, 순서와 관계없이 같은 오류다', async () => {
    for (const steps of ['[claude/x, claude-x]', '[claude-x, claude/x]']) {
      const message = await rejectsWith(
        withConfig(`chains:\n  default: ${steps}\n`),
        "프로필 'claude-x' 이 없습니다",
      );
      assert.ok(!message.includes("프로필 'claude' 이 없습니다"), message);
    }
  });
});

describe('오류 글의 읽은 곳', () => {
  test('한국어 이름 뒤의 조사는 붙이고, 커밋이나 괄호 뒤는 띄운다', async () => {
    const bad = { [`${DIR}/config.yml`]: 'nope: 1\n' };
    const korean = loadConfig({
      tree: createMemoryTree(bad, '작업 트리'),
      configDir: DIR,
      builtinAgentsDir,
    });
    await rejectsWith(korean, '(작업 트리에서 읽음)');
    const commit = loadConfig({
      tree: createMemoryTree(bad, '커밋 abc1234'),
      configDir: DIR,
      builtinAgentsDir,
    });
    await rejectsWith(commit, '(커밋 abc1234 에서 읽음)');
  });

  test('맞는 파일이 없다는 알림도 같은 규칙이다', async () => {
    const loaded = await loadConfig({
      tree: createMemoryTree(
        {
          [`${DIR}/config.yml`]:
            'knowledge:\n  sources:\n    - name: kb\n      type: files\n      paths: ["docs/**"]\n',
        },
        '작업 트리',
      ),
      configDir: DIR,
      builtinAgentsDir,
    });
    assert.ok(
      loaded.warnings.some((warning) => warning.includes('파일이 작업 트리에 없습니다')),
      loaded.warnings.join('\n'),
    );
  });
});
