import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions } from '@openai/codex-sdk';
import {
  buildCodexInvocation,
  type CodexSdk,
  classifyCodexFailure,
  collectTurn,
  createCodexModule,
  linuxSandboxProblem,
  toRunResult,
} from './codex.ts';
import type { AgentRequest, BackendContext, TranscriptEvent } from './types.ts';

// ── 보조 ──────────────────────────────────────────────────────────────────

const tempDirs: string[] = [];
after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-backend-test-'));
  tempDirs.push(dir);
  return dir;
}

function jwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const NOW_SECONDS = Math.floor(Date.now() / 1000);

function authJson(overrides: { exp?: number; mode?: string | null; apiKey?: string } = {}): string {
  return JSON.stringify({
    ...(overrides.mode === null ? {} : { auth_mode: overrides.mode ?? 'chatgpt' }),
    OPENAI_API_KEY: overrides.apiKey ?? null,
    tokens: {
      id_token: jwt({ email: 'dev@example.com' }),
      access_token: jwt({ exp: overrides.exp ?? NOW_SECONDS + 86_400 }),
      refresh_token: 'refresh-secret',
      account_id: 'account-1',
      login_owner_id: 'owner-1',
    },
    last_refresh: '2026-01-01T00:00:00Z',
  });
}

function makeRequest(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    label: 'security',
    systemPrompt: '시스템 프롬프트',
    prompt: '리뷰한다',
    cwd: '/work/repo',
    readableDirs: ['/work/diff'],
    outputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    exec: 'none',
    network: false,
    mcpServers: [],
    maxTurns: 10,
    deep: false,
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

async function makeContext(overrides: Partial<BackendContext> = {}) {
  const masked: string[] = [];
  const context: BackendContext = {
    profile: 'codex',
    auth: 'subscription',
    model: null,
    effort: null,
    options: {},
    env: { CODEX_AUTH_JSON: authJson() },
    systemEnv: { PATH: '/usr/bin', HOME: '/home/runner' },
    tempDir: await tempDir(),
    log: () => {},
    maskSecret: (value) => masked.push(value),
    ...overrides,
  };
  return { context, masked };
}

type Script = (input: {
  options: CodexOptions;
  thread: ThreadOptions;
  turn: TurnOptions;
}) => AsyncIterable<ThreadEvent>;

/** 정해 준 이벤트를 내는 가짜 SDK. 받은 옵션을 calls 에 남긴다. */
function fakeSdk(script: Script) {
  const calls: Array<{ options: CodexOptions; thread: ThreadOptions; prompt: string }> = [];
  class Codex {
    readonly options: CodexOptions;
    constructor(options: CodexOptions) {
      this.options = options;
    }
    startThread(thread: ThreadOptions) {
      const options = this.options;
      return {
        async runStreamed(prompt: string, turn: TurnOptions) {
          calls.push({ options, thread, prompt });
          return { events: script({ options, thread, turn }) };
        },
      };
    }
  }
  const sdk: CodexSdk = { Codex };
  return { loadSdk: async () => sdk, calls };
}

async function* events(...list: ThreadEvent[]): AsyncGenerator<ThreadEvent> {
  yield* list;
}

const USAGE = {
  input_tokens: 100,
  cached_input_tokens: 40,
  cache_write_input_tokens: 0,
  output_tokens: 20,
  reasoning_output_tokens: 5,
};

function completedWith(text: string): ThreadEvent[] {
  return [
    { type: 'thread.started', thread_id: 't1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } },
    { type: 'turn.completed', usage: USAGE },
  ];
}

const noLinux = { platform: 'darwin' as const };

// ── 옵션 변환 ─────────────────────────────────────────────────────────────

describe('buildCodexInvocation', () => {
  const mcpRequest = makeRequest({
    network: true,
    mcpServers: [
      {
        name: 'kb',
        url: 'https://kb.example.com/mcp',
        headers: { Authorization: 'Bearer header-secret', 'X.Team': 'team-secret' },
        tools: ['search', 'read_page'],
        timeoutSeconds: 30,
      },
    ],
  });
  const invocation = buildCodexInvocation({
    request: mcpRequest,
    codexHome: '/tmp/codex-home',
    systemEnv: { PATH: '/usr/bin', HOME: '/home/runner' },
    credentialEnv: {},
    model: 'gpt-5.5',
    effort: 'high',
  });

  test('읽기 전용 샌드박스, 승인 없음, 셸 네트워크 끔으로 돈다', () => {
    assert.equal(invocation.thread.sandboxMode, 'read-only');
    assert.equal(invocation.thread.approvalPolicy, 'never');
    assert.equal(invocation.thread.networkAccessEnabled, false);
    assert.equal(invocation.thread.skipGitRepoCheck, true);
    assert.equal(invocation.thread.workingDirectory, '/work/repo');
    assert.deepEqual(invocation.thread.additionalDirectories, ['/work/diff']);
    assert.equal(invocation.thread.model, 'gpt-5.5');
    assert.equal(invocation.options.config?.model_reasoning_effort, 'high');
  });

  test('저장소 지시 파일과 키링을 쓰지 않고 셸 환경변수를 줄이는 설정을 넣는다', () => {
    const config = invocation.options.config ?? {};
    assert.equal(config.developer_instructions, '시스템 프롬프트');
    assert.equal(config.project_doc_max_bytes, 0);
    assert.deepEqual(config.history, { persistence: 'none' });
    assert.equal(config.cli_auth_credentials_store, 'file');
    assert.deepEqual(config.shell_environment_policy, {
      inherit: 'core',
      ignore_default_excludes: false,
    });
    assert.deepEqual(config.features, { apps: false });
    // 저장소의 .agents/skills, .codex/skills 의 설명이 developer 메시지로 올라가지 않게 한다.
    assert.deepEqual(config.skills, { include_instructions: false });
  });

  test('env 에는 시스템 변수, CODEX_HOME, MCP 헤더 변수만 있다', () => {
    const env = invocation.options.env ?? {};
    assert.deepEqual(Object.keys(env).sort(), [
      'CODEX_HOME',
      'CRA_MCP_0_HEADER_0',
      'CRA_MCP_0_HEADER_1',
      'HOME',
      'PATH',
    ]);
    assert.equal(env.CODEX_HOME, '/tmp/codex-home');
  });

  test('MCP 헤더 값은 명령줄 설정에 없고 환경변수로 가리킨다', () => {
    const commandLine = JSON.stringify([
      invocation.options.config,
      invocation.options.configOverrides,
    ]);
    assert.ok(!commandLine.includes('header-secret'));
    assert.ok(!commandLine.includes('team-secret'));
    assert.equal(invocation.options.env?.CRA_MCP_0_HEADER_0, 'Bearer header-secret');
    assert.deepEqual(invocation.options.configOverrides, [
      'mcp_servers.kb={"url" = "https://kb.example.com/mcp", "env_http_headers" = {"Authorization" = "CRA_MCP_0_HEADER_0", "X.Team" = "CRA_MCP_0_HEADER_1"}, "enabled_tools" = ["search", "read_page"], "tool_timeout_sec" = 30}',
    ]);
  });

  test('network 가 true 면 웹 검색만 켜고, false 면 끈다', () => {
    assert.equal(invocation.thread.webSearchMode, 'live');
    const offline = buildCodexInvocation({
      request: makeRequest(),
      codexHome: '/h',
      systemEnv: {},
      credentialEnv: {},
      model: null,
      effort: null,
    });
    assert.equal(offline.thread.webSearchMode, 'disabled');
    assert.equal(offline.thread.networkAccessEnabled, false);
    assert.equal('model' in offline.thread, false);
    assert.equal('model_reasoning_effort' in (offline.options.config ?? {}), false);
  });
});

// ── 자격 증명과 CODEX_HOME ────────────────────────────────────────────────

describe('create 와 dispose', () => {
  test('CODEX_HOME 의 auth.json 은 refresh 토큰만 비어 있고 권한은 0600 이다. dispose 뒤에는 없다', async () => {
    const { loadSdk, calls } = fakeSdk(() => events(...completedWith('{}')));
    const { context, masked } = await makeContext();
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    await backend.run(makeRequest());
    const codexHome = calls[0]?.options.env?.CODEX_HOME ?? '';
    const authPath = join(codexHome, 'auth.json');

    const original = JSON.parse(context.env.CODEX_AUTH_JSON ?? '');
    const written = JSON.parse(await readFile(authPath, 'utf8'));
    assert.deepEqual(written, {
      ...original,
      tokens: { ...original.tokens, refresh_token: '' },
    });
    assert.equal((await stat(authPath)).mode & 0o777, 0o600);
    assert.ok(masked.includes(original.tokens.access_token));
    assert.ok(masked.includes(original.tokens.id_token));
    assert.ok(masked.includes('refresh-secret'));

    await backend.dispose?.();
    assert.equal(existsSync(codexHome), false);
  });

  test('api-key 프로필은 OPENAI_API_KEY 를 CODEX_API_KEY 로 넘기고 auth.json 을 쓰지 않는다', async () => {
    const { loadSdk, calls } = fakeSdk(() => events(...completedWith('{}')));
    const { context, masked } = await makeContext({
      auth: 'api-key',
      env: { OPENAI_API_KEY: 'sk-test' },
    });
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    await backend.run(makeRequest());
    const env = calls[0]?.options.env ?? {};
    assert.equal(env.CODEX_API_KEY, 'sk-test');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(existsSync(join(env.CODEX_HOME ?? '', 'auth.json')), false);
    assert.ok(masked.includes('sk-test'));
  });

  test('api-key 프로필에 둘 다 있으면 CODEX_API_KEY 를 쓴다', async () => {
    const { loadSdk, calls } = fakeSdk(() => events(...completedWith('{}')));
    const { context } = await makeContext({
      auth: 'api-key',
      env: { OPENAI_API_KEY: 'sk-openai', CODEX_API_KEY: 'sk-codex' },
    });
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    await backend.run(makeRequest());
    assert.equal(calls[0]?.options.env?.CODEX_API_KEY, 'sk-codex');
  });

  test('effort 가 codex 에서 쓸 수 없는 값이면 create 가 E_CONFIG_INVALID 로 던진다', async () => {
    const { loadSdk } = fakeSdk(() => events());
    const module = createCodexModule({ loadSdk, ...noLinux });
    const { context } = await makeContext({ effort: 'extreme' });
    await assert.rejects(Promise.resolve(module.create(context)), { code: 'E_CONFIG_INVALID' });
    const { context: valid } = await makeContext({ effort: 'xhigh' });
    await module.create(valid);
  });

  test('실패 메시지를 자르지 않는다 (가린 뒤 자르는 것은 실행기다)', () => {
    const stderr = `unexpected status 500 ${'e'.repeat(3000)}`;
    const result = toRunResult({
      message: null,
      usage: null,
      completed: false,
      turnFailed: stderr,
      lastError: null,
      thrown: null,
    });
    assert.equal(result.status === 'failed' && result.message, stderr);
  });

  test('credentialEnv 는 auth 종류에 맞는 이름을 돌려준다', () => {
    const module = createCodexModule();
    assert.deepEqual(module.credentialEnv?.('subscription'), ['CODEX_AUTH_JSON']);
    assert.deepEqual(module.credentialEnv?.('api-key'), ['OPENAI_API_KEY', 'CODEX_API_KEY']);
  });
});

describe('check', () => {
  async function checkWith(
    env: Record<string, string>,
    deps: Parameters<typeof createCodexModule>[0] = {},
  ) {
    const { loadSdk } = fakeSdk(() => events());
    const { context } = await makeContext({ env });
    const backend = await createCodexModule({ loadSdk, ...noLinux, ...deps }).create(context);
    return backend.check();
  }

  test('정상 파일이면 ok 다', async () => {
    assert.deepEqual(await checkWith({ CODEX_AUTH_JSON: authJson() }), { ok: true });
  });

  test('변수가 없으면 missing_credentials 다', async () => {
    const result = await checkWith({});
    assert.equal(result.ok === false && result.reason, 'missing_credentials');
  });

  test('JSON 이 아니면 missing_credentials 다', async () => {
    const result = await checkWith({ CODEX_AUTH_JSON: 'not json' });
    assert.equal(result.ok === false && result.reason, 'missing_credentials');
    assert.match(result.ok === false ? result.message : '', /JSON/);
  });

  test('API 키 모드의 auth.json 을 subscription 프로필에 주면 missing_credentials 다', async () => {
    const result = await checkWith({
      CODEX_AUTH_JSON: authJson({ mode: null, apiKey: 'sk-file' }),
    });
    assert.equal(result.ok === false && result.reason, 'missing_credentials');
    assert.match(result.ok === false ? result.message : '', /api-key/);
  });

  test('access 토큰이 만료됐으면 갱신 잡을 돌리라고 답한다', async () => {
    const result = await checkWith({ CODEX_AUTH_JSON: authJson({ exp: NOW_SECONDS - 60 }) });
    assert.equal(result.ok === false && result.reason, 'missing_credentials');
    assert.match(result.ok === false ? result.message : '', /codex-auth/);
  });

  test('SDK 가 실행 파일을 찾지 못하면 unavailable 이다', async () => {
    const result = await checkWith(
      { CODEX_AUTH_JSON: authJson() },
      {
        loadSdk: async () => ({
          Codex: class {
            constructor() {
              throw new Error('Unable to locate Codex CLI binaries.');
            }
            startThread(): never {
              throw new Error('쓰이지 않는다');
            }
          },
        }),
      },
    );
    assert.equal(result.ok === false && result.reason, 'unavailable');
  });

  test('Linux 에서 AppArmor 가 user namespace 를 막으면 unavailable 이고 고칠 명령을 알려 준다', async () => {
    const sysctls: Record<string, string> = {
      'kernel.unprivileged_userns_clone': '1',
      'kernel.apparmor_restrict_unprivileged_userns': '1',
    };
    const result = await checkWith(
      { CODEX_AUTH_JSON: authJson() },
      { platform: 'linux', readSysctl: async (name) => sysctls[name] ?? null },
    );
    assert.equal(result.ok === false && result.reason, 'unavailable');
    assert.match(
      result.ok === false ? result.message : '',
      /sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0/,
    );
  });
});

describe('linuxSandboxProblem', () => {
  test('설정이 없거나 허용돼 있으면 문제가 없다', () => {
    assert.equal(
      linuxSandboxProblem({
        'kernel.unprivileged_userns_clone': null,
        'kernel.apparmor_restrict_unprivileged_userns': '0',
        'user.max_user_namespaces': '63000',
      }),
      null,
    );
  });

  test('막힌 항목마다 고칠 명령을 적는다', () => {
    const message =
      linuxSandboxProblem({
        'kernel.unprivileged_userns_clone': '0',
        'kernel.apparmor_restrict_unprivileged_userns': null,
        'user.max_user_namespaces': '0',
      }) ?? '';
    assert.match(message, /kernel\.unprivileged_userns_clone=1/);
    assert.match(message, /user\.max_user_namespaces=/);
  });
});

// ── 이벤트 → 결과 ─────────────────────────────────────────────────────────

describe('collectTurn 과 toRunResult', () => {
  async function resultOf(list: ThreadEvent[], thrown?: Error) {
    const transcript: TranscriptEvent[] = [];
    const outcome = await collectTurn(
      async () => ({
        events: (async function* () {
          yield* list;
          if (thrown) throw thrown;
        })(),
      }),
      (event) => transcript.push(event),
    );
    return { result: toRunResult(outcome), transcript };
  }

  test('마지막 응답의 JSON 과 사용량을 돌려준다', async () => {
    const { result } = await resultOf(completedWith('{"findings":[]}'));
    assert.deepEqual(result, {
      status: 'ok',
      output: { findings: [] },
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
        costUsd: null,
        turns: null,
      },
    });
  });

  test('응답이 JSON 이 아니면 invalid_output 이고 사용량은 남긴다', async () => {
    const { result } = await resultOf(completedWith('찾은 것이 없습니다'));
    assert.equal(result.status === 'failed' && result.reason, 'invalid_output');
    assert.equal(result.usage?.inputTokens, 100);
  });

  test('응답 없이 턴이 끝나면 invalid_output 이다', async () => {
    const { result } = await resultOf([{ type: 'turn.completed', usage: USAGE }]);
    assert.equal(result.status === 'failed' && result.reason, 'invalid_output');
  });

  test('turn.failed 의 메시지로 분류하고, 뒤따르는 종료 코드 예외보다 먼저 본다', async () => {
    const { result } = await resultOf(
      [
        { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' },
        {
          type: 'turn.failed',
          error: { message: 'You’ve hit your usage limit. Try again at 6:26 PM.' },
        },
      ],
      new Error('Codex Exec exited with code 1: Reading prompt from stdin...'),
    );
    assert.equal(result.status === 'failed' && result.reason, 'rate_limited');
    assert.match(result.status === 'failed' ? result.message : '', /usage limit/);
  });

  test('turn.failed 가 없으면 마지막 error 이벤트, 그것도 없으면 예외로 분류한다', async () => {
    const fromError = await resultOf(
      [{ type: 'error', message: 'unexpected status 401 Unauthorized: Missing bearer' }],
      new Error('Codex Exec exited with code 1: '),
    );
    assert.equal(fromError.result.status === 'failed' && fromError.result.reason, 'auth');
    const fromThrown = await resultOf([], new Error('spawn /x/codex ENOENT'));
    assert.equal(fromThrown.result.status === 'failed' && fromThrown.result.reason, 'unavailable');
  });

  test('트랜스크립트에 응답, 명령과 출력, MCP 호출, 오류를 자르지 않고 남긴다 (가린 뒤 자르는 것은 실행기다)', async () => {
    const { transcript } = await resultOf([
      {
        type: 'item.started',
        item: {
          id: 'c',
          type: 'command_execution',
          command: 'rg foo',
          aggregated_output: '',
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          id: 'c',
          type: 'command_execution',
          command: 'rg foo',
          aggregated_output: 'x'.repeat(5000),
          exit_code: 1,
          status: 'completed',
        },
      },
      {
        type: 'item.started',
        item: {
          id: 'm',
          type: 'mcp_tool_call',
          server: 'kb',
          tool: 'search',
          arguments: { q: 'a' },
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          id: 'm',
          type: 'mcp_tool_call',
          server: 'kb',
          tool: 'search',
          arguments: { q: 'a' },
          error: { message: '없음' },
          status: 'failed',
        },
      },
      { type: 'item.completed', item: { id: 'e', type: 'error', message: '경고' } },
      ...completedWith('{}'),
    ]);
    assert.deepEqual(transcript[0], { type: 'tool_call', tool: 'shell', input: 'rg foo' });
    const shellResult = transcript[1];
    assert.equal(shellResult?.type === 'tool_result' && shellResult.isError, true);
    assert.equal(shellResult?.type === 'tool_result' && shellResult.output, 'x'.repeat(5000));
    assert.deepEqual(transcript[2], { type: 'tool_call', tool: 'kb.search', input: '{"q":"a"}' });
    assert.deepEqual(transcript[3], {
      type: 'tool_result',
      tool: 'kb.search',
      output: '없음',
      isError: true,
    });
    assert.deepEqual(transcript[4], { type: 'error', message: '경고' });
    assert.deepEqual(transcript[5], { type: 'text', text: '{}' });
  });
});

describe('classifyCodexFailure', () => {
  const cases: Array<[string, string]> = [
    ['You’ve hit your usage limit. Upgrade to Pro', 'rate_limited'],
    ['exceeded retry limit, last status: 429 Too Many Requests', 'rate_limited'],
    ['Quota exceeded. Check your plan and billing details.', 'rate_limited'],
    [
      'Your access token could not be refreshed because your refresh token was already used.',
      'auth',
    ],
    ['error code: refresh_token_reused', 'auth'],
    ['token_invalidated', 'auth'],
    ['unexpected status 401 Unauthorized: Missing bearer', 'auth'],
    // 호스티드 러너에서 잘못된 access 토큰으로 돌렸을 때 실제로 나온 문구다 (codex 0.174.0).
    ['workspace routing discovery unauthorized (401)', 'auth'],
    ['exceeded retry limit, last status: 401 Unauthorized', 'auth'],
    ['Selected model is at capacity. Please try a different model.', 'overloaded'],
    ['We’re currently experiencing high demand, which may cause temporary errors.', 'overloaded'],
    ['exceeded retry limit, last status: 503 Service Unavailable', 'overloaded'],
    ['Unable to locate Codex CLI binaries.', 'unavailable'],
    ['bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted', 'unavailable'],
    ['something else went wrong', 'error'],
  ];
  for (const [message, reason] of cases) {
    test(`"${message.slice(0, 40)}" 는 ${reason} 다`, () => {
      assert.equal(classifyCodexFailure(message), reason);
    });
  }
});

// ── 취소와 제한 시간 ──────────────────────────────────────────────────────

describe('run 의 취소와 제한 시간', () => {
  /** 신호가 켜질 때까지 기다렸다가 SDK 처럼 예외를 던진다. */
  const hang: Script = ({ turn }) =>
    (async function* () {
      yield { type: 'turn.started' } as const;
      await new Promise<void>((resolve) => {
        turn.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('The operation was aborted');
    })();

  test('취소 신호가 켜지면 aborted 다', async () => {
    const { loadSdk } = fakeSdk(hang);
    const { context } = await makeContext();
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await backend.run(makeRequest({ signal: controller.signal }));
    assert.equal(result.status === 'failed' && result.reason, 'aborted');
  });

  test('제한 시간을 넘기면 timeout 이다', async () => {
    const { loadSdk } = fakeSdk(hang);
    const { context } = await makeContext();
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    const result = await backend.run(makeRequest({ timeoutMs: 30 }));
    assert.equal(result.status === 'failed' && result.reason, 'timeout');
  });

  test('자격 증명이 없으면 실행하지 않고 auth 로 답한다', async () => {
    const { loadSdk, calls } = fakeSdk(() => events(...completedWith('{}')));
    const { context } = await makeContext({ env: {} });
    const backend = await createCodexModule({ loadSdk, ...noLinux }).create(context);
    const result = await backend.run(makeRequest());
    assert.equal(result.status === 'failed' && result.reason, 'auth');
    assert.equal(calls.length, 0);
  });
});
