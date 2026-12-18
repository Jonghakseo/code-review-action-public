import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import type { ContextBundle, Note } from '../core/schema/bundle.ts';
import type { ConfigInput } from '../core/schema/config.ts';
import { makeChangedFile, makeConfig, makeContextBundle } from '../testing/builders.ts';
import {
  type CommandRequest,
  type CommandResult,
  type CommandRunner,
  createKnowledgeProvider,
  knowledgeEnvNames,
} from './knowledge.ts';

let configDir: string;
before(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'cra-knowledge-'));
});
after(async () => {
  await rm(configDir, { recursive: true, force: true });
});

type Sources = NonNullable<NonNullable<ConfigInput['knowledge']>['sources']>;

function bundleWith(sources: Sources, overrides: Partial<ContextBundle> = {}): ContextBundle {
  return makeContextBundle({
    config: makeConfig({ knowledge: { sources } }),
    files: [
      makeChangedFile('src/pay.ts'),
      makeChangedFile('package-lock.json', { excludedBy: '**/package-lock.json' }),
    ],
    knowledgeDocuments: [
      { source: 'docs', path: 'docs/rules.md', content: '규칙', truncated: false },
      { source: 'other', path: 'docs/other.md', content: '다른 것', truncated: false },
    ],
    trustedConfigDir: configDir,
    ...overrides,
  });
}

/**
 * 쓰지 못한 지식 소스의 알림과 로그. 알림에는 사유를 적지 않는다 (리뷰이가 할 일이 없다). 사유는 로그에 남는다.
 */
function assertUnavailable(
  notes: readonly Note[],
  logs: readonly string[],
  name: string,
  reason: RegExp,
): void {
  const note = notes.find((item) => item.message.includes(`\`${name}\``));
  assert.equal(note?.kind, 'knowledge_unavailable');
  assert.equal(
    note?.message,
    `팀 규칙 문서(지식 소스 \`${name}\`)를 읽지 못해 그 기준으로는 보지 못함.`,
  );
  const logged = logs.filter((line) => line.startsWith(`지식 소스 ${name}: 쓰지 못함 (`));
  assert.ok(
    logged.some((line) => reason.test(line)),
    logged.join('\n'),
  );
}

function setup(
  bundle: ContextBundle,
  options: { env?: Record<string, string>; runCommand?: CommandRunner; signal?: AbortSignal } = {},
) {
  const masked: string[] = [];
  const logs: string[] = [];
  const provider = createKnowledgeProvider({
    bundle,
    env: options.env ?? {},
    maskSecret: (value) => masked.push(value),
    log: (message) => logs.push(message),
    signal: options.signal ?? new AbortController().signal,
    ...(options.runCommand === undefined ? {} : { runCommand: options.runCommand }),
  });
  return { provider, masked, logs };
}

/** 받은 요청을 기록하고 정해 준 결과를 돌려주는 실행기. */
function recordingRunner(result: (request: CommandRequest) => CommandResult) {
  const requests: CommandRequest[] = [];
  const run: CommandRunner = async (request) => {
    requests.push(request);
    // 동시에 들어온 요청이 겹치도록 한 박자 늦춘다.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return result(request);
  };
  return { run, requests };
}

const exited = (stdout: string, code = 0): CommandResult => ({
  kind: 'exited',
  code,
  signal: null,
  stdout: Buffer.from(stdout, 'utf8'),
  stderr: '',
});

async function rejectsWithCode(promise: Promise<unknown>, code: string, pattern?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isUserError(error));
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

describe('files 소스', () => {
  test('소스가 붙은 에이전트에게만 그 소스의 문서가 간다', async () => {
    const { provider } = setup(
      bundleWith([{ name: 'docs', type: 'files', paths: ['docs/**'], attachTo: ['security'] }]),
    );
    const security = await provider.forAgent('security');
    assert.deepEqual(
      security.documents.map((document) => document.path),
      ['docs/rules.md'],
    );
    assert.deepEqual((await provider.forAgent('general')).documents, []);
    assert.deepEqual(provider.notes(), []);
  });
});

describe('command 소스', () => {
  const source = {
    name: 'kb',
    type: 'command' as const,
    run: ['/usr/bin/kb', '--json'],
    env: ['KB_TOKEN'],
    attachTo: ['general', 'security'],
  };

  test('두 에이전트가 동시에 요청해도 한 번만 실행하고 출력을 함께 쓴다', async () => {
    const runner = recordingRunner(() => exited('지식 결과'));
    const { provider } = setup(bundleWith([source]), { runCommand: runner.run });
    const [general, security] = await Promise.all([
      provider.forAgent('general'),
      provider.forAgent('security'),
    ]);
    assert.equal(runner.requests.length, 1);
    const expected = [{ source: 'kb', output: '지식 결과', truncated: false }];
    assert.deepEqual(general.commandOutputs, expected);
    assert.deepEqual(security.commandOutputs, expected);
    assert.deepEqual((await provider.forAgent('perf')).commandOutputs, []);
  });

  test('허용 목록의 환경변수만 넘기고 소스의 env 값을 가린다. stdin 에 PR 정보를 준다', async () => {
    const runner = recordingRunner(() => exited('ok'));
    const { provider, masked } = setup(bundleWith([source]), {
      env: { PATH: '/bin', KB_TOKEN: 'kb-secret-value', GITHUB_TOKEN: 'gh-secret', OTHER: 'x' },
      runCommand: runner.run,
    });
    await provider.forAgent('general');

    const [request] = runner.requests;
    assert.deepEqual(request?.env, { PATH: '/bin', KB_TOKEN: 'kb-secret-value' });
    assert.deepEqual(masked, ['kb-secret-value']);
    assert.equal(request?.file, '/usr/bin/kb');
    assert.deepEqual(request?.args, ['--json']);
    assert.equal(request?.cwd, configDir);
    assert.equal(request?.timeoutMs, 60_000);
    assert.deepEqual(JSON.parse(request?.stdin ?? ''), {
      repo: { owner: 'acme', name: 'app' },
      pr: {
        number: 7,
        title: '결제 재시도 로직 추가',
        author: 'alice',
        baseRef: 'main',
        headRef: 'feature/retry',
        headSha: 'a'.repeat(40),
      },
      files: ['src/pay.ts'],
      repoDir: '/repo',
    });
  });

  test('./ 로 시작하는 명령은 설정 디렉터리 기준 경로로 바꾸고, 밖을 가리키면 거부한다', async () => {
    const runner = recordingRunner(() => exited('ok'));
    const inside = setup(bundleWith([{ ...source, run: ['./kb/search.sh'] }]), {
      runCommand: runner.run,
    });
    await inside.provider.forAgent('general');
    assert.equal(runner.requests[0]?.file, join(configDir, 'kb/search.sh'));

    const outside = setup(bundleWith([{ ...source, run: ['./../evil.sh'] }]), {
      runCommand: runner.run,
    });
    await rejectsWithCode(outside.provider.forAgent('general'), 'E_EXTENSION_INVALID', /밖/);
  });

  test('./ 로 시작하지 않아도 / 가 든 상대 경로는 설정 디렉터리 안인지 검사한다', async () => {
    const runner = recordingRunner(() => exited('ok'));
    for (const path of ['../../x', 'kb/../../x']) {
      const { provider } = setup(bundleWith([{ ...source, run: [path] }]), {
        runCommand: runner.run,
      });
      await rejectsWithCode(provider.forAgent('general'), 'E_EXTENSION_INVALID', /밖/);
    }
    assert.equal(runner.requests.length, 0);

    const inside = setup(bundleWith([{ ...source, run: ['kb/search.sh'] }]), {
      runCommand: runner.run,
    });
    await inside.provider.forAgent('general');
    assert.equal(runner.requests[0]?.file, join(configDir, 'kb/search.sh'));
  });

  test('/ 가 없는 이름과 절대 경로는 그대로 실행한다', async () => {
    const runner = recordingRunner(() => exited('ok'));
    for (const file of ['node', '/opt/tools/kb']) {
      const { provider } = setup(bundleWith([{ ...source, run: [file] }]), {
        runCommand: runner.run,
      });
      await provider.forAgent('general');
    }
    assert.deepEqual(
      runner.requests.map((request) => request.file),
      ['node', '/opt/tools/kb'],
    );
  });

  test('stdout 이 maxBytes 를 넘으면 잘라서 truncated 로 표시한다. 글자를 깨뜨리지 않는다', async () => {
    const runner = recordingRunner(() => exited('가나다라'));
    const { provider } = setup(bundleWith([{ ...source, maxBytes: 7 }]), {
      runCommand: runner.run,
    });
    const knowledge = await provider.forAgent('general');
    assert.deepEqual(knowledge.commandOutputs, [{ source: 'kb', output: '가나', truncated: true }]);
  });

  test('실패하면 required 가 아니면 알림을 남기고 그 소스 없이 계속한다', async () => {
    const runner = recordingRunner(() => exited('', 2));
    const { provider, logs } = setup(bundleWith([source]), { runCommand: runner.run });
    assert.deepEqual((await provider.forAgent('general')).commandOutputs, []);
    await provider.forAgent('security');
    const notes = provider.notes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.kind, 'knowledge_unavailable');
    assertUnavailable(provider.notes(), logs, 'kb', /kb.*종료 코드 2/);
  });

  test('required 소스가 실패하면 UserError 다', async () => {
    const runner = recordingRunner(() => ({ kind: 'timeout', stderr: '' }));
    const { provider } = setup(bundleWith([{ ...source, required: true }]), {
      runCommand: runner.run,
    });
    await rejectsWithCode(provider.forAgent('general'), 'E_EXTENSION_INVALID', /kb/);
  });

  test('설정 디렉터리가 base 에 없으면 실행하지 않고 쓰지 못한 소스로 친다', async () => {
    const runner = recordingRunner(() => exited('ok'));
    const { provider, logs } = setup(bundleWith([source], { trustedConfigDir: null }), {
      runCommand: runner.run,
    });
    assert.deepEqual((await provider.forAgent('general')).commandOutputs, []);
    assert.equal(runner.requests.length, 0);
    assertUnavailable(provider.notes(), logs, 'kb', /설정 디렉터리/);
  });

  test('기본 실행기는 셸 없이 실행하고 stdin 과 허용된 환경변수만 받는다', async () => {
    const script =
      "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{" +
      'const files=JSON.parse(s).files;' +
      'process.stdout.write(JSON.stringify({files,kb:process.env.KB_TOKEN??null,gh:process.env.GITHUB_TOKEN??null}));' +
      "process.stderr.write('경고');})";
    const { provider, logs } = setup(
      bundleWith([{ ...source, run: [process.execPath, '-e', script] }]),
      { env: { KB_TOKEN: 'kb-secret-value', GITHUB_TOKEN: 'gh-secret' } },
    );
    const knowledge = await provider.forAgent('general');
    assert.deepEqual(JSON.parse(knowledge.commandOutputs[0]?.output ?? ''), {
      files: ['src/pay.ts'],
      kb: 'kb-secret-value',
      gh: null,
    });
    assert.ok(logs.some((line) => line.includes('경고')));
  });

  test('기본 실행기는 제한 시간을 넘긴 명령을 죽이고 실패로 본다', async () => {
    const { provider, logs } = setup(
      bundleWith([
        { ...source, run: [process.execPath, '-e', 'setTimeout(()=>{},60000)'], timeoutSeconds: 1 },
      ]),
    );
    const knowledge = await provider.forAgent('general');
    assert.deepEqual(knowledge.commandOutputs, []);
    assertUnavailable(provider.notes(), logs, 'kb', /1초/);
  });

  test('기본 실행기는 stdout 을 쥔 손자 프로세스가 있어도 제한 시간에 끝낸다', async () => {
    const { provider, logs } = setup(
      bundleWith([{ ...source, run: ['/bin/sh', '-c', 'sleep 8; echo hi'], timeoutSeconds: 1 }]),
    );
    const started = Date.now();
    const knowledge = await provider.forAgent('general');
    assert.ok(Date.now() - started < 3_000, `${Date.now() - started}ms`);
    assert.deepEqual(knowledge.commandOutputs, []);
    assertUnavailable(provider.notes(), logs, 'kb', /1초/);
  });

  test('기본 실행기가 제한 시간에 명령을 끝내면 손자 프로세스도 남지 않는다', async () => {
    const pidFile = join(configDir, 'grandchild.pid');
    const { provider } = setup(
      bundleWith([
        {
          ...source,
          run: ['/bin/sh', '-c', 'sleep 8 & echo $! > grandchild.pid; wait'],
          timeoutSeconds: 1,
        },
      ]),
    );
    await provider.forAgent('general');
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    assert.ok(pid > 0);
    assert.equal(await gone(pid), true, `손자 프로세스 ${pid} 가 남아 있다`);
  });

  test('기본 실행기는 명령이 뒤에 띄운 프로세스를 성공한 뒤에도 남기지 않는다', async () => {
    const pidFile = join(configDir, 'background.pid');
    const { provider } = setup(
      bundleWith([
        {
          ...source,
          run: ['/bin/sh', '-c', 'sleep 38 >/dev/null 2>&1 & echo $! > background.pid; echo hi'],
          timeoutSeconds: 10,
        },
      ]),
    );
    const knowledge = await provider.forAgent('general');
    assert.deepEqual(knowledge.commandOutputs, [
      { source: 'kb', output: 'hi\n', truncated: false },
    ]);
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    assert.ok(pid > 0);
    assert.equal(await gone(pid), true, `뒤에 띄운 프로세스 ${pid} 가 남아 있다`);
  });

  test('기본 실행기는 손자가 stdout 을 쥐고 있어도 명령이 끝나면 곧바로 성공으로 본다', async () => {
    const pidFile = join(configDir, 'holder.pid');
    const { provider } = setup(
      bundleWith([
        {
          ...source,
          run: ['/bin/sh', '-c', 'sleep 37 & echo $! > holder.pid; echo hi'],
          timeoutSeconds: 5,
        },
      ]),
    );
    const started = Date.now();
    const knowledge = await provider.forAgent('general');
    assert.ok(Date.now() - started < 2_000, `${Date.now() - started}ms`);
    assert.deepEqual(knowledge.commandOutputs, [
      { source: 'kb', output: 'hi\n', truncated: false },
    ]);
    assert.deepEqual(provider.notes(), []);
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    assert.equal(await gone(pid), true, `손자 프로세스 ${pid} 가 남아 있다`);
  });

  test('기본 실행기는 큰 출력을 자르지 않고 모두 받는다', async () => {
    const size = 600_000;
    const { provider } = setup(
      bundleWith([
        {
          ...source,
          run: [process.execPath, '-e', `process.stdout.write('x'.repeat(${size}))`],
          maxBytes: 1_000_000,
        },
      ]),
    );
    const knowledge = await provider.forAgent('general');
    assert.equal(knowledge.commandOutputs[0]?.output.length, size);
    assert.equal(knowledge.commandOutputs[0]?.truncated, false);
  });

  test('전체 신호가 켜지면 기본 실행기는 명령을 곧바로 멈추고 쓰지 못한 소스로 친다', async () => {
    const controller = new AbortController();
    const { provider, logs } = setup(
      bundleWith([{ ...source, run: ['/bin/sh', '-c', 'sleep 8; echo hi'], timeoutSeconds: 30 }]),
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const knowledge = await provider.forAgent('general');
    assert.ok(Date.now() - started < 3_000, `${Date.now() - started}ms`);
    assert.deepEqual(knowledge.commandOutputs, []);
    assertUnavailable(provider.notes(), logs, 'kb', /전체 제한 시간/);
  });

  test('전체 신호가 이미 켜져 있으면 명령을 실행하지 않는다', async () => {
    const controller = new AbortController();
    controller.abort();
    const pidFile = join(configDir, 'never.txt');
    const { provider } = setup(
      bundleWith([{ ...source, run: ['/bin/sh', '-c', 'echo ran > never.txt'] }]),
      { signal: controller.signal },
    );
    assert.deepEqual((await provider.forAgent('general')).commandOutputs, []);
    await assert.rejects(readFile(pidFile, 'utf8'), { code: 'ENOENT' });
  });

  test('기본 실행기는 실행할 수 없는 명령을 실패로 본다', async () => {
    const { provider, logs } = setup(bundleWith([{ ...source, run: ['/없는/명령'] }]));
    assert.deepEqual((await provider.forAgent('general')).commandOutputs, []);
    assertUnavailable(provider.notes(), logs, 'kb', /실행하지 못했습니다/);
  });
});

describe('mcp 소스', () => {
  const source = {
    name: 'wiki',
    type: 'mcp' as const,
    url: 'https://mcp.example.com/mcp',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 설정 파일의 치환 문법이다
    headers: { Authorization: 'Bearer ${WIKI_TOKEN}', 'X-Team': 'pay' },
    tools: ['search'],
    attachTo: ['general'],
  };

  test('헤더의 환경변수를 치환해 서버 명세를 만들고 치환한 값을 가린다', async () => {
    const { provider, masked } = setup(bundleWith([source]), {
      env: { WIKI_TOKEN: 'wiki-secret-value' },
    });
    const knowledge = await provider.forAgent('general');
    assert.deepEqual(knowledge.mcpServers, [
      {
        name: 'wiki',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer wiki-secret-value', 'X-Team': 'pay' },
        tools: ['search'],
        timeoutSeconds: 60,
      },
    ]);
    assert.deepEqual(masked, ['wiki-secret-value']);
    assert.deepEqual((await provider.forAgent('security')).mcpServers, []);
  });

  test('없는 변수가 있으면 그 소스를 빼고 알림을 남긴다', async () => {
    const { provider, logs } = setup(bundleWith([source]));
    assert.deepEqual((await provider.forAgent('general')).mcpServers, []);
    await provider.forAgent('general');
    assert.equal(provider.notes().length, 1);
    assertUnavailable(provider.notes(), logs, 'wiki', /WIKI_TOKEN/);
  });

  test('required 인데 없는 변수가 있으면 UserError 다', async () => {
    const { provider } = setup(bundleWith([{ ...source, required: true }]));
    await rejectsWithCode(provider.forAgent('general'), 'E_EXTENSION_INVALID', /WIKI_TOKEN/);
  });
});

describe('knowledgeEnvNames', () => {
  test('command 의 env 와 MCP 헤더가 참조하는 이름을 모은다', () => {
    const config = makeConfig({
      knowledge: {
        sources: [
          { name: 'kb', type: 'command', run: ['kb'], env: ['KB_TOKEN'] },
          {
            name: 'wiki',
            type: 'mcp',
            url: 'https://mcp.example.com/mcp',
            // biome-ignore lint/suspicious/noTemplateCurlyInString: 설정 파일의 치환 문법이다
            headers: { A: '${ONE} ${TWO}' },
            tools: ['search'],
          },
          { name: 'docs', type: 'files', paths: ['docs/**'] },
        ],
      },
    });
    assert.deepEqual(knowledgeEnvNames(config.knowledge.sources), ['KB_TOKEN', 'ONE', 'TWO']);
  });
});

/** 프로세스가 사라졌는지. SIGKILL 뒤 정리될 때까지 잠깐 기다린다. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 20; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
