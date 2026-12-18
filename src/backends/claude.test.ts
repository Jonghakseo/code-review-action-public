import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, mock, test } from 'node:test';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  buildClaudeEnv,
  buildClaudeOptions,
  createClaudeModule,
  createMessageReader,
  FIXED_ENV,
  findClaudeBinary,
  type OptionsContext,
  type QueryFn,
} from './claude.ts';
import type { AgentRequest, AgentRunResult, BackendContext, TranscriptEvent } from './types.ts';

let tempDir: string;
before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cra-claude-'));
});
after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

// ── 보조 함수 ─────────────────────────────────────────────────────────────

function makeRequest(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    label: 'security',
    systemPrompt: '너는 리뷰어다.',
    prompt: '이 PR 을 리뷰해라.',
    cwd: '/work/repo',
    readableDirs: ['/work/review'],
    outputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    exec: 'none',
    network: false,
    mcpServers: [],
    maxTurns: 30,
    deep: false,
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

function makeContext(overrides: Partial<BackendContext> = {}): BackendContext {
  return {
    profile: 'claude',
    auth: 'subscription',
    model: null,
    effort: null,
    options: {},
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token' },
    systemEnv: { PATH: '/usr/bin', HOME: '/home/runner' },
    tempDir,
    log: () => {},
    maskSecret: () => {},
    ...overrides,
  };
}

function optionsContext(overrides: Partial<OptionsContext> = {}): OptionsContext {
  const { auth, model, env, systemEnv } = makeContext();
  return {
    auth,
    model,
    env,
    systemEnv,
    tempDir: '/tmp/backends/claude',
    effort: 'high',
    ...overrides,
  };
}

const foundBinary = async () => '/opt/claude';

/** 테스트에 필요한 필드만 채운 SDK 메시지. 나머지 필드는 어댑터가 읽지 않는다. */
function sdk(message: Record<string, unknown>): SDKMessage {
  return message as unknown as SDKMessage;
}

const modelUsage = {
  'claude-sonnet': {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadInputTokens: 300,
    cacheCreationInputTokens: 20,
    webSearchRequests: 0,
    costUSD: 0.1,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  },
  'claude-haiku': {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0.01,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  },
};

function successResult(extra: Record<string, unknown> = {}): SDKMessage {
  return sdk({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 4,
    result: '',
    total_cost_usd: 0.11,
    modelUsage,
    structured_output: { findings: [] },
    ...extra,
  });
}

function errorResult(subtype: string, extra: Record<string, unknown> = {}): SDKMessage {
  return sdk({
    type: 'result',
    subtype,
    is_error: true,
    num_turns: 2,
    total_cost_usd: 0,
    modelUsage: {},
    errors: ['문제가 있었다'],
    ...extra,
  });
}

function assistant(content: unknown[], error?: string): SDKMessage {
  return sdk({
    type: 'assistant',
    message: { content },
    parent_tool_use_id: null,
    ...(error ? { error } : {}),
  });
}

function read(messages: SDKMessage[], thrown: string | null = null) {
  const events: TranscriptEvent[] = [];
  const reader = createMessageReader((event) => events.push(event));
  for (const message of messages) reader.read(message);
  return { result: reader.finish(thrown), events };
}

function assertFailed(result: AgentRunResult, reason: string): void {
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, reason);
}

/** 정해 둔 메시지를 내보내는 가짜 query. hang 이면 메시지를 낸 뒤 취소될 때까지 기다린다. */
function fakeQuery(messages: SDKMessage[], options: { hang?: boolean } = {}) {
  const calls: Options[] = [];
  let closed = 0;
  let notifyStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const query: QueryFn = ({ options: queryOptions }) => {
    calls.push(queryOptions);
    notifyStarted();
    const signal = queryOptions.abortController?.signal;
    async function* generate(): AsyncGenerator<SDKMessage> {
      for (const message of messages) yield message;
      if (options.hang && signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        throw new Error('aborted by user');
      }
    }
    return Object.assign(generate(), {
      close() {
        closed += 1;
      },
    });
  };
  return { query, calls, started, closed: () => closed };
}

// ── 옵션 변환 ─────────────────────────────────────────────────────────────

describe('buildClaudeOptions', () => {
  test('기본 요청에는 읽기·검색 도구만 있고 쓰기 도구와 Bash 가 없다', () => {
    const options = buildClaudeOptions(makeRequest(), optionsContext(), '/tmp/config');
    assert.deepEqual(options.tools, ['Read', 'Grep', 'Glob']);
    assert.deepEqual(options.allowedTools, ['Read', 'Grep', 'Glob']);
    for (const tool of [
      'Bash',
      'Edit',
      'Write',
      'NotebookEdit',
      'Agent',
      'WebFetch',
      'WebSearch',
    ]) {
      assert.ok(!(options.allowedTools ?? []).includes(tool), tool);
    }
    assert.ok(options.disallowedTools?.includes('Write'));
    assert.ok(options.disallowedTools?.includes('Agent'));
    assert.equal(options.sandbox, undefined);
  });

  test('격리와 권한 옵션을 켠다', () => {
    const options = buildClaudeOptions(makeRequest(), optionsContext(), '/tmp/config');
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.persistSession, false);
    assert.equal(options.permissionMode, 'dontAsk');
    assert.equal(options.permissionPrompts, 'none');
    assert.equal(options.verbatimPrompts, true);
    assert.equal(options.systemPrompt, '너는 리뷰어다.');
    assert.equal(options.cwd, '/work/repo');
    assert.deepEqual(options.additionalDirectories, ['/work/review']);
    assert.equal(options.maxTurns, 30);
    assert.equal(options.fallbackModel, undefined);
    assert.deepEqual(options.outputFormat, {
      type: 'json_schema',
      schema: makeRequest().outputSchema,
    });
    const settings = options.settings;
    assert.ok(typeof settings === 'object');
    assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true);
    assert.ok(settings.permissions?.deny?.includes('Read(//proc/**)'));
  });

  test('model 이 null 이면 옵션에 넣지 않고, 값이 있으면 넣는다. effort 는 언제나 넣는다', () => {
    const unset = buildClaudeOptions(makeRequest(), optionsContext(), '/tmp/config');
    assert.ok(!('model' in unset));
    assert.equal(unset.effort, 'high');
    const set = buildClaudeOptions(
      makeRequest(),
      optionsContext({ model: 'claude-opus', effort: 'max' }),
      '/c',
    );
    assert.equal(set.model, 'claude-opus');
    assert.equal(set.effort, 'max');
  });

  test('exec 가 sandboxed 면 Bash 와 실패 시 멈추는 샌드박스 설정이 들어간다', () => {
    const options = buildClaudeOptions(
      makeRequest({ exec: 'sandboxed' }),
      optionsContext(),
      '/tmp/config',
    );
    assert.ok(options.tools && Array.isArray(options.tools) && options.tools.includes('Bash'));
    assert.ok(options.allowedTools?.includes('Bash'));
    assert.equal(options.sandbox?.enabled, true);
    assert.equal(options.sandbox?.failIfUnavailable, true);
    assert.equal(options.sandbox?.allowUnsandboxedCommands, false);
    assert.deepEqual(options.sandbox?.network?.allowedDomains, []);
    assert.equal(options.sandbox?.network?.strictAllowlist, true);
    // 백엔드 임시 루트(다른 프로필의 codex-home 포함)는 셸이 읽지도 쓰지도 못한다.
    assert.deepEqual(options.sandbox?.filesystem?.denyWrite, [
      '/work/repo',
      '/work/review',
      '/tmp/backends',
    ]);
    assert.deepEqual(options.sandbox?.filesystem?.denyRead, ['/tmp/backends']);
  });

  test('network 면 웹 도구가 들어간다', () => {
    const options = buildClaudeOptions(
      makeRequest({ network: true }),
      optionsContext(),
      '/tmp/config',
    );
    assert.ok(options.allowedTools?.includes('WebSearch'));
    assert.ok(options.allowedTools?.includes('WebFetch'));
  });

  test('MCP 서버는 http 로 넘기고 허용 도구만 허용 목록에 넣는다', () => {
    const request = makeRequest({
      mcpServers: [
        {
          name: 'kb',
          url: 'https://kb.example.com/mcp',
          headers: { Authorization: 'Bearer secret' },
          tools: ['search', 'fetch_doc'],
          timeoutSeconds: 30,
        },
      ],
    });
    const options = buildClaudeOptions(request, optionsContext(), '/tmp/config');
    assert.deepEqual(options.allowedTools, [
      'Read',
      'Grep',
      'Glob',
      'mcp__kb__search',
      'mcp__kb__fetch_doc',
    ]);
    assert.deepEqual(options.mcpServers?.kb, {
      type: 'http',
      url: 'https://kb.example.com/mcp',
      headers: { Authorization: 'Bearer secret' },
      timeout: 30_000,
      alwaysLoad: true,
    });
    assert.equal(options.mcpServersDelivery, 'initialize');
  });
});

describe('buildClaudeEnv', () => {
  test('systemEnv, context.env, 고정 변수 말고는 넣지 않는다', () => {
    process.env.CRA_CLAUDE_LEAK_PROBE = 'leak';
    try {
      const context = makeContext();
      const env = buildClaudeEnv(context, '/tmp/config');
      const allowed = new Set([
        ...Object.keys(context.systemEnv),
        ...Object.keys(context.env),
        ...Object.keys(FIXED_ENV),
        'CLAUDE_CONFIG_DIR',
      ]);
      for (const key of Object.keys(env)) assert.ok(allowed.has(key), key);
      assert.equal(env.CRA_CLAUDE_LEAK_PROBE, undefined);
      assert.equal(env.CLAUDE_CONFIG_DIR, '/tmp/config');
      assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'oauth-token');
    } finally {
      delete process.env.CRA_CLAUDE_LEAK_PROBE;
    }
  });

  test('api-key 프로필에는 OAuth 토큰을 넘기지 않는다', () => {
    const env = buildClaudeEnv(
      makeContext({
        auth: 'api-key',
        env: { ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' },
      }),
      '/tmp/config',
    );
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  });

  test('구독 프로필에는 API 키를 넘기지 않는다', () => {
    const env = buildClaudeEnv(
      makeContext({ env: { ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' } }),
      '/tmp/config',
    );
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'oauth');
  });
});

// ── 결과 변환 ─────────────────────────────────────────────────────────────

describe('createMessageReader', () => {
  test('성공 결과의 구조화 출력과 사용량을 돌려준다', () => {
    const { result } = read([successResult()]);
    assert.deepEqual(result, {
      status: 'ok',
      output: { findings: [] },
      usage: {
        inputTokens: 430,
        outputTokens: 55,
        cachedInputTokens: 300,
        costUsd: 0.11,
        turns: 4,
      },
    });
  });

  test('성공 결과인데 구조화 출력이 없으면 invalid_output 이다', () => {
    const { result } = read([successResult({ structured_output: undefined })]);
    assertFailed(result, 'invalid_output');
    assert.equal(result.usage?.turns, 4);
  });

  test('rate_limit_event 가 rejected 면 rate_limited 다', () => {
    const { result } = read([
      sdk({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
      }),
      successResult({ is_error: true, result: 'limit reached', structured_output: undefined }),
    ]);
    assertFailed(result, 'rate_limited');
  });

  test('allowed 상태의 rate_limit_event 는 실패로 보지 않는다', () => {
    const { result } = read([
      sdk({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }),
      successResult(),
    ]);
    assert.equal(result.status, 'ok');
  });

  const assistantErrors: [string, string][] = [
    ['rate_limit', 'rate_limited'],
    ['authentication_failed', 'auth'],
    ['oauth_org_not_allowed', 'auth'],
    ['account_on_hold', 'auth'],
    ['billing_error', 'auth'],
    ['overloaded', 'overloaded'],
    ['server_error', 'error'],
  ];
  for (const [error, reason] of assistantErrors) {
    test(`assistant 메시지의 error 가 ${error} 면 ${reason} 다`, () => {
      const { result } = read([
        assistant([{ type: 'text', text: 'API Error: 무언가' }], error),
        successResult({
          is_error: true,
          result: 'API Error: 무언가',
          structured_output: undefined,
        }),
      ]);
      assertFailed(result, reason);
      if (result.status === 'failed') assert.equal(result.message, 'API Error: 무언가');
    });
  }

  test('error_max_turns 는 max_turns 다', () => {
    assertFailed(read([errorResult('error_max_turns')]).result, 'max_turns');
  });

  test('error_max_structured_output_retries 는 invalid_output 이다', () => {
    assertFailed(
      read([errorResult('error_max_structured_output_retries')]).result,
      'invalid_output',
    );
  });

  test('샌드박스를 쓸 수 없어 시작하지 못하면 unavailable 이다', () => {
    const { result } = read([
      errorResult('error_during_execution', {
        startup_failure_reason: 'sandbox_required_unavailable',
        errors: ['sandbox required but unavailable: bwrap not found'],
      }),
    ]);
    assertFailed(result, 'unavailable');
  });

  test('그 밖의 실패는 error 이고 SDK 의 오류 문장을 담는다', () => {
    const { result } = read([
      errorResult('error_during_execution', { errors: ['무언가 잘못됐다'] }),
    ]);
    assertFailed(result, 'error');
    if (result.status === 'failed') assert.equal(result.message, '무언가 잘못됐다');
  });

  test('결과 없이 스트림이 던지면 error 이고 던진 문장을 담는다', () => {
    const { result } = read([], 'spawn ENOENT');
    assertFailed(result, 'error');
    if (result.status === 'failed') {
      assert.equal(result.message, 'spawn ENOENT');
      assert.equal(result.usage, null);
    }
  });

  test('글, 도구 호출, 도구 결과를 트랜스크립트로 알리고 자르지 않는다 (가린 뒤 자르는 것은 실행기다)', () => {
    const long = 'x'.repeat(5000);
    const { events } = read([
      assistant([
        { type: 'text', text: '파일을 본다' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/work/repo/a.ts' } },
      ]),
      sdk({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: long }],
        },
      }),
      successResult(),
    ]);
    assert.deepEqual(events[0], { type: 'text', text: '파일을 본다' });
    assert.deepEqual(events[1], {
      type: 'tool_call',
      tool: 'Read',
      input: '{"file_path":"/work/repo/a.ts"}',
    });
    const toolResult = events[2];
    assert.equal(toolResult?.type, 'tool_result');
    if (toolResult?.type === 'tool_result') {
      assert.equal(toolResult.tool, 'Read');
      assert.equal(toolResult.isError, false);
      assert.equal(toolResult.output, long);
    }
  });

  test('답을 내는 도구(StructuredOutput)의 호출은 tool_call 이 아니라 answer 로 알린다', () => {
    // 답에는 읽지 못한 파일의 경로가 적힐 수 있다. 도구 호출로 세면 그 파일을 읽은 것으로 잘못 본다.
    const { events } = read([
      assistant([
        { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'x' } },
        {
          type: 'tool_use',
          id: 't2',
          name: 'StructuredOutput',
          input: { summary: '`src/big.ts` 는 읽지 못했다', findings: [] },
        },
      ]),
      successResult(),
    ]);
    assert.deepEqual(events, [
      { type: 'tool_call', tool: 'Grep', input: '{"pattern":"x"}' },
      { type: 'answer', text: '{"summary":"`src/big.ts` 는 읽지 못했다","findings":[]}' },
    ]);
  });
});

// ── 모듈 ──────────────────────────────────────────────────────────────────

describe('createClaudeModule', () => {
  test('자격 증명 변수 이름은 auth 마다 하나다', () => {
    const module = createClaudeModule({ query: fakeQuery([]).query, findBinary: foundBinary });
    assert.equal(module.family, 'claude');
    assert.deepEqual(module.credentialEnv?.('subscription'), ['CLAUDE_CODE_OAUTH_TOKEN']);
    assert.deepEqual(module.credentialEnv?.('api-key'), ['ANTHROPIC_API_KEY']);
  });

  test('자격 증명이 없으면 check 가 missing_credentials 다', async () => {
    const module = createClaudeModule({ query: fakeQuery([]).query, findBinary: foundBinary });
    const backend = await module.create(
      makeContext({ auth: 'api-key', env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }),
    );
    const check = await backend.check();
    assert.equal(check.ok, false);
    if (!check.ok) assert.equal(check.reason, 'missing_credentials');
    assert.deepEqual(await (await module.create(makeContext())).check(), { ok: true });
  });

  test('effort 가 claude 에서 쓸 수 없는 값이면 create 가 E_CONFIG_INVALID 로 던진다', () => {
    const module = createClaudeModule({ query: fakeQuery([]).query, findBinary: foundBinary });
    assert.throws(() => module.create(makeContext({ effort: 'extreme' })), {
      code: 'E_CONFIG_INVALID',
    });
  });

  test('effort 를 적지 않은 프로필은 high 로 돌고, 적었으면 그 값으로 돈다', async () => {
    // 런타임 기본값으로 돌린 실제 PR 5건에서 리뷰어들이 저장소를 거의 읽지 않고 10~17초 만에 끝냈다.
    const effortOf = async (effort: string | null) => {
      const fake = fakeQuery([successResult()]);
      const module = createClaudeModule({ query: fake.query, findBinary: foundBinary });
      const backend = await module.create(makeContext({ effort }));
      await backend.run(makeRequest());
      return fake.calls[0]?.effort;
    };
    assert.equal(await effortOf(null), 'high');
    assert.equal(await effortOf('low'), 'low');
  });

  test('깊이 따져야 하는 실행(deep)은 effort 를 적지 않은 프로필에서 xhigh 로 돈다', async () => {
    // 틀린 전제에 기댄 실제 지적 3건을 high 의 검증자는 6번 모두 통과시켰고, xhigh 의 검증자는 6번 중 5번 걸렀다.
    const effortOf = async (effort: string | null, deep: boolean) => {
      const fake = fakeQuery([successResult()]);
      const module = createClaudeModule({ query: fake.query, findBinary: foundBinary });
      const backend = await module.create(makeContext({ effort }));
      await backend.run(makeRequest({ deep }));
      return fake.calls[0]?.effort;
    };
    assert.equal(await effortOf(null, true), 'xhigh');
    assert.equal(await effortOf(null, false), 'high');
    // 프로필에 적은 값은 실행의 종류와 상관없이 그대로 쓴다.
    assert.equal(await effortOf('medium', true), 'medium');
  });

  test('run 은 결과를 돌려주고 실행마다 만든 설정 디렉터리를 지운다', async () => {
    const fake = fakeQuery([successResult()]);
    const backend = await createClaudeModule({ query: fake.query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const result = await backend.run(makeRequest());
    assert.equal(result.status, 'ok');
    const configDir = fake.calls[0]?.env?.CLAUDE_CONFIG_DIR;
    assert.ok(configDir?.startsWith(tempDir));
    assert.deepEqual(await readdir(tempDir), []);
    assert.equal(fake.closed(), 1);
  });

  test('동시에 돈 실행은 서로 다른 설정 디렉터리를 쓴다', async () => {
    const fake = fakeQuery([successResult()]);
    const backend = await createClaudeModule({ query: fake.query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const results = await Promise.all([backend.run(makeRequest()), backend.run(makeRequest())]);
    assert.deepEqual(
      results.map((result) => result.status),
      ['ok', 'ok'],
    );
    assert.notEqual(fake.calls[0]?.env?.CLAUDE_CONFIG_DIR, fake.calls[1]?.env?.CLAUDE_CONFIG_DIR);
  });

  test('취소 신호가 켜지면 멈추고 aborted 다', async () => {
    const fake = fakeQuery([], { hang: true });
    const backend = await createClaudeModule({ query: fake.query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const controller = new AbortController();
    const running = backend.run(makeRequest({ signal: controller.signal }));
    await fake.started;
    controller.abort();
    assertFailed(await running, 'aborted');
    assert.ok(fake.closed() >= 1);
  });

  test('이미 취소된 신호면 SDK 를 부르지 않고 aborted 다', async () => {
    const fake = fakeQuery([successResult()]);
    const backend = await createClaudeModule({ query: fake.query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const controller = new AbortController();
    controller.abort();
    assertFailed(await backend.run(makeRequest({ signal: controller.signal })), 'aborted');
    assert.equal(fake.calls.length, 0);
  });

  test('제한 시간이 지나면 멈추고 timeout 이다', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const fake = fakeQuery([], { hang: true });
      const backend = await createClaudeModule({
        query: fake.query,
        findBinary: foundBinary,
      }).create(makeContext());
      const running = backend.run(makeRequest({ timeoutMs: 1000 }));
      await fake.started;
      mock.timers.tick(1000);
      assertFailed(await running, 'timeout');
      assert.ok(fake.closed() >= 1);
    } finally {
      mock.timers.reset();
    }
  });

  test('네이티브 바이너리를 찾지 못하면 check 가 unavailable 이고 설치 안내를 준다', async () => {
    const module = createClaudeModule({
      query: fakeQuery([]).query,
      findBinary: async () => null,
    });
    const check = await (await module.create(makeContext())).check();
    assert.equal(check.ok, false);
    if (!check.ok) {
      assert.equal(check.reason, 'unavailable');
      assert.match(check.message, /선택 의존성/);
    }
  });

  test('기본 바이너리 탐색은 설치된 플랫폼 패키지의 claude 를 찾는다', async () => {
    const path = await findClaudeBinary();
    assert.ok(
      path?.endsWith(`claude-agent-sdk-${process.platform}-${process.arch}/claude`),
      path ?? 'null',
    );
  });

  test('준비 중에 온 취소 신호도 놓치지 않고 aborted 다', async () => {
    const fake = fakeQuery([], { hang: true });
    const backend = await createClaudeModule({ query: fake.query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const controller = new AbortController();
    // run 은 첫 await(SDK 읽기, 설정 디렉터리 만들기)에서 멈춘다. 그사이에 취소한다.
    const running = backend.run(makeRequest({ signal: controller.signal, timeoutMs: 200 }));
    controller.abort();
    assertFailed(await running, 'aborted');
    assert.deepEqual(await readdir(tempDir), []);
  });

  test('SDK 가 던지면 stderr 를 자르지 않고 실패 메시지에 붙인다 (자르는 것은 실행기다)', async () => {
    const stderr = `${'e'.repeat(3000)}\n끝줄`;
    const query: QueryFn = ({ options }) => {
      options.stderr?.(stderr);
      async function* generate(): AsyncGenerator<SDKMessage> {
        yield* [];
        throw new Error('Claude Code process exited with code 1');
      }
      return Object.assign(generate(), { close() {} });
    };
    const backend = await createClaudeModule({ query, findBinary: foundBinary }).create(
      makeContext(),
    );
    const result = await backend.run(makeRequest());
    assertFailed(result, 'error');
    if (result.status === 'failed') {
      assert.ok(result.message.includes(stderr), `길이 ${result.message.length}`);
    }
  });
});
