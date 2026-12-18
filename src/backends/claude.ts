import { access, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type {
  EffortLevel,
  Options,
  SDKAssistantMessageError,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKStartupFailureReason,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { UserError } from '../core/errors.ts';
import type { AgentFailureReason, AgentUsage } from '../core/schema/bundle.ts';
import type { BackendAuth } from '../core/schema/config.ts';
import { CLAUDE_CREDENTIAL_ENV } from './runtime-credentials.ts';
import type {
  AgentBackend,
  AgentRequest,
  AgentRunResult,
  BackendContext,
  BackendModule,
  TranscriptEvent,
} from './types.ts';

/**
 * Claude Agent SDK 어댑터. SDK 옵션을 고른 근거는 `docs/design/backend-claude.md` 에 있다.
 */

/** SDK 의 `query` 중 이 어댑터가 쓰는 부분. 테스트에서 가짜를 넣는다. */
export type QueryFn = (params: {
  prompt: string;
  options: Options;
}) => AsyncIterable<SDKMessage> & {
  close(): void;
};

const CREDENTIAL_ENV: Readonly<Record<BackendAuth, string>> = CLAUDE_CREDENTIAL_ENV;

/**
 * 에이전트 프로세스에 늘 넣는 변수. 모두 Claude Code 바이너리에 이름이 있는 것을 확인했다.
 * 하위 프로세스 자격 증명 지우기, 텔레메트리·오류 보고·자동 업데이트 끄기, 파일 기억과 CLAUDE.md 읽기 끄기,
 * 시작 실패(샌드박스 없음 등)를 결과 메시지로 받기.
 */
export const FIXED_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
  CLAUDE_AGENT_SDK_CLIENT_APP: 'code-review-action',
};

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WEB_TOOLS = ['WebSearch', 'WebFetch'];
/** tools 목록에 없어 이미 쓸 수 없지만, 쓰기와 하위 에이전트는 어떤 경우에도 막으려고 한 번 더 적는다. */
const FORBIDDEN_TOOLS = ['Agent', 'Edit', 'Write', 'NotebookEdit'];

/** 파일 도구와 샌드박스 명령이 읽으면 안 되는 경로. 작업 디렉터리 밖 읽기 차단과 겹치는 이중 방어다. */
const SENSITIVE_READ_RULES = [
  'Read(//proc/**)',
  'Read(//sys/**)',
  'Read(~/.claude/**)',
  'Read(~/.codex/**)',
  'Read(~/.ssh/**)',
  'Read(~/.aws/**)',
  'Read(~/.config/gh/**)',
  'Read(~/.docker/**)',
  'Read(~/.git-credentials)',
  'Read(~/.netrc)',
  'Read(~/.npmrc)',
];

const EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[];

/** outputFormat 을 주면 SDK 가 답을 받으려고 붙이는 도구. 에이전트는 이 도구를 불러 답을 낸다. */
const ANSWER_TOOL = 'StructuredOutput';

/**
 * 프로필에 effort 를 적지 않았을 때 쓰는 값. 런타임 기본값에 맡기지 않는다.
 *
 * 런타임 기본값으로 돌린 실제 PR 5건에서 리뷰어들이 10~23초 만에 끝냈다. 그중 하나(파일 26개, +1970줄)를
 * 같은 입력으로 다시 돌려 실행 기록을 봤다. 리뷰어 한 명 기준으로 이렇다.
 * - 런타임 기본값: 도구 호출 0~2회, 6~17초. 지적 없음. 요약에 "열어서 확인한 주변 코드도 없습니다"라고 적었다.
 * - high: 도구 호출 10~15회, 41~52초. 지워진 이름의 남은 참조와 호출하는 쪽을 찾아 읽었고,
 *   기본값이 놓친 지적(PR 이 바꾼 화면을 예전대로 설명하는 문서 한 줄)을 찾았다.
 * API 요금으로 환산한 비용은 리뷰어 한 명에 $0.24~0.27 에서 $0.38~0.44 가 됐다. 늘어난 턴은 프롬프트를 캐시로 읽는다.
 * 프롬프트의 "할 일"에 조사 절차를 못박는 것도 재어 봤다. 런타임 기본값에서는 도구 호출이 0~2회 그대로였다.
 */
const DEFAULT_EFFORT: EffortLevel = 'high';

/**
 * 깊이 따져야 하는 실행(AgentRequest.deep)에 쓰는 값. 오케스트레이터의 마무리처럼 지적의 전제를
 * 하나씩 확인해야 하는 실행이다. 프로필에 effort 가 없을 때만 쓴다.
 *
 * 아래는 지적마다 따로 돌던 검증자로 잰 것이다. 확인하는 일의 강도에 대한 근거라 그대로 둔다.
 * 실제 PR 에서 리뷰어 셋이 낸 지적 넷이 같은 틀린 전제에 기댔다 ("바뀌기 전에는 백그라운드에서 돌았다").
 * 그 전제가 틀렸다는 근거는 PR 본문과 PR 이 고친 문서에 있었다. high 의 검증자는 넷을 모두 통과시켰다.
 * 같은 곳을 짚은 지적 셋을 정해 두고 검증자만 강도를 바꿔 두 번씩 돌렸다 (지적 하나 기준).
 * - high: 6번 모두 confirmed. 도구 호출 2~6회, 11~15초, $0.04~0.06. 바뀌기 전의 동작은 확인하지 않았다.
 * - xhigh: 6번 중 5번 refuted. 도구 호출 7~12회, 35~63초, $0.09~0.19. 전제를 나눠 맞는 것과 틀린 것을 가렸다.
 * - max: 끝난 5번 모두 refuted. 도구 호출 25~37회, 285~473초, 약 $0.8. 지적 하나에 5분이 넘는다.
 * 맞는 지적 하나는 xhigh 에서도 두 번 모두 confirmed 였다 (10~16초).
 * 검증자의 지침에 "바뀌기 전의 동작도 확인한다", "본문이 든 근거를 읽는다"를 더하는 것도 재어 봤다.
 * high 에서 15번 중 3번만 걸렀다. 지침은 바꾸지 않았다.
 */
const DEEP_EFFORT: EffortLevel = 'xhigh';

/**
 * stderr 를 붙잡아 두는 상한. 메모리를 지키려는 것이다. 실패 메시지는 실행기가 가린 뒤 줄인다.
 * 넘치면 앞쪽을 줄 단위로 버린다. 줄 중간을 자르면 그 줄의 시크릿 조각이 남아 가리개가 찾지 못한다.
 */
const MAX_STDERR_CHARS = 1_000_000;

export function createClaudeModule(
  deps: { query?: QueryFn; findBinary?: () => Promise<string | null> } = {},
): BackendModule {
  // prepare, publish 가 SDK 를 읽지 않도록 실제로 쓸 때 불러온다.
  const loadQuery = async (): Promise<QueryFn> =>
    deps.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;

  return {
    apiVersion: 1,
    family: 'claude',
    credentialEnv: (auth) => [CREDENTIAL_ENV[auth]],
    create(context) {
      const effort = parseEffort(context);
      return createBackend(context, effort, loadQuery, deps.findBinary ?? findClaudeBinary);
    },
  };
}

export default createClaudeModule();

function parseEffort(context: BackendContext): EffortLevel | null {
  if (context.effort === null) return null;
  const level = EFFORT_LEVELS.find((value) => value === context.effort);
  if (level === undefined) {
    throw new UserError(
      'E_CONFIG_INVALID',
      `프로필 ${context.profile} 의 effort 값 "${context.effort}" 는 claude 에서 쓸 수 없습니다. ${EFFORT_LEVELS.join(', ')} 중 하나로 고치세요.`,
    );
  }
  return level;
}

function createBackend(
  context: BackendContext,
  effort: EffortLevel | null,
  loadQuery: () => Promise<QueryFn>,
  findBinary: () => Promise<string | null>,
): AgentBackend {
  const credential = CREDENTIAL_ENV[context.auth];
  return {
    async check() {
      if (context.env[credential] === undefined) {
        return {
          ok: false,
          reason: 'missing_credentials',
          message: `${credential} 환경변수가 없습니다. 시크릿을 넣거나 프로필 ${context.profile} 을 체인이나 에이전트의 models 에서 빼세요.`,
        };
      }
      try {
        await loadQuery();
      } catch (error) {
        return {
          ok: false,
          reason: 'unavailable',
          message: `Claude Agent SDK 를 읽지 못했습니다: ${errorText(error)}`,
        };
      }
      // 바이너리가 없으면 query() 가 실행마다 던진다. 여기서 막아야 실행마다 실패하고 넘어가지 않는다.
      if ((await findBinary()) === null) {
        return {
          ok: false,
          reason: 'unavailable',
          message: `Claude Code 네이티브 바이너리(@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch})를 찾지 못했습니다. 의존성 설치에서 runtimes/claude 나 그 선택 의존성이 빠졌습니다. 터미널에서는 저장소 루트에서 npm ci 를 옵션 없이 다시 돌리세요.`,
        };
      }
      return { ok: true };
    },
    run: (request) => runOnce(request, context, effort, loadQuery),
  };
}

async function runOnce(
  request: AgentRequest,
  context: BackendContext,
  effort: EffortLevel | null,
  loadQuery: () => Promise<QueryFn>,
): Promise<AgentRunResult> {
  if (request.signal.aborted) return failed('aborted', '시작 전에 취소됐습니다.', null);
  const controller = new AbortController();
  const reader = createMessageReader(request.onEvent);
  let stopped: 'aborted' | 'timeout' | null = null;
  let handle: ReturnType<QueryFn> | null = null;
  let stderrTail = '';
  const stop = (reason: 'aborted' | 'timeout') => {
    if (stopped !== null) return;
    stopped = reason;
    controller.abort();
    handle?.close();
  };
  // 첫 await 보다 먼저 등록한다. 준비 중에 온 취소를 놓치지 않는다.
  const onAbort = () => stop('aborted');
  request.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
  let configDir: string | null = null;
  let thrown: string | null = null;
  try {
    const query = await loadQuery();
    // 실행마다 설정 디렉터리를 따로 둔다. 동시 실행이 설정 파일을 함께 쓰지 않게 한다.
    configDir = await mkdtemp(join(context.tempDir, 'claude-run-'));
    if (stopped === null) {
      handle = query({
        prompt: request.prompt,
        options: {
          ...buildClaudeOptions(
            request,
            { ...context, effort: effort ?? (request.deep ? DEEP_EFFORT : DEFAULT_EFFORT) },
            configDir,
          ),
          abortController: controller,
          stderr: (data) => {
            stderrTail = keepTail(stderrTail + data);
          },
        },
      });
      for await (const message of handle) reader.read(message);
    }
  } catch (error) {
    thrown = stderrTail === '' ? errorText(error) : `${errorText(error)}\n${stderrTail.trim()}`;
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
    // 정상 종료여도 부른다. 하위 프로세스가 남지 않게 한다.
    handle?.close();
    if (configDir !== null) await rm(configDir, { recursive: true, force: true });
  }
  if (stopped === 'timeout') {
    return failed(
      'timeout',
      `제한 시간 ${request.timeoutMs}ms 를 넘겨 멈췄습니다.`,
      reader.usage(),
    );
  }
  if (stopped === 'aborted') return failed('aborted', '취소 신호로 멈췄습니다.', reader.usage());
  return reader.finish(thrown);
}

// ── 요청 → SDK 옵션 ───────────────────────────────────────────────────────

export type OptionsContext = Pick<
  BackendContext,
  'auth' | 'model' | 'env' | 'systemEnv' | 'tempDir'
> & {
  effort: EffortLevel;
};

/** 요청을 SDK 옵션으로 바꾼다. abortController 와 stderr 는 실행할 때 붙인다. */
export function buildClaudeOptions(
  request: AgentRequest,
  context: OptionsContext,
  configDir: string,
): Options {
  const sandboxed = request.exec === 'sandboxed';
  const tools = [
    ...READ_TOOLS,
    ...(sandboxed ? ['Bash'] : []),
    ...(request.network ? WEB_TOOLS : []),
  ];
  const mcpTools = request.mcpServers.flatMap((server) =>
    server.tools.map((tool) => `mcp__${server.name}__${tool}`),
  );
  const options: Options = {
    cwd: request.cwd,
    additionalDirectories: [...request.readableDirs],
    systemPrompt: request.systemPrompt,
    // 프롬프트에는 PR 내용이 들어 있다. `@경로` 펼치기와 슬래시 명령 해석을 끈다.
    verbatimPrompts: true,
    tools,
    allowedTools: [...tools, ...mcpTools],
    disallowedTools: FORBIDDEN_TOOLS,
    permissionMode: 'dontAsk',
    permissionPrompts: 'none',
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    settings: {
      permissions: {
        deny: SENSITIVE_READ_RULES,
        blockReadsOutsideWorkingDirectories: true,
      },
    },
    mcpServers: Object.fromEntries(
      request.mcpServers.map((server) => [
        server.name,
        {
          type: 'http' as const,
          url: server.url,
          headers: { ...server.headers },
          timeout: server.timeoutSeconds * 1000,
          // 도구 검색(ToolSearch)을 주지 않으므로 도구를 뒤로 미루지 않고 처음부터 싣는다.
          alwaysLoad: true,
        },
      ]),
    ),
    // 헤더(시크릿)를 명령줄이 아니라 stdin 으로 넘긴다.
    mcpServersDelivery: 'initialize',
    outputFormat: { type: 'json_schema', schema: { ...request.outputSchema } },
    maxTurns: request.maxTurns,
    env: buildClaudeEnv(context, configDir),
    effort: context.effort,
  };
  if (context.model !== null) options.model = context.model;
  if (sandboxed) {
    options.sandbox = {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [], strictAllowlist: true },
      // 백엔드 임시 루트에는 다른 프로필의 자격 증명과 설정(codex-home 등)이 있다. 셸이 읽거나 고치지 못하게 한다.
      // 이 프로필의 설정 디렉터리도 그 아래지만, 그것을 쓰는 것은 샌드박스 밖의 claude 프로세스다.
      // 쓰기 허용 목록을 비우는 옵션은 SDK 에 없다 (allowWrite 는 더하기만 한다).
      filesystem: {
        denyWrite: [request.cwd, ...request.readableDirs, dirname(context.tempDir)],
        denyRead: [dirname(context.tempDir)],
      },
      credentials: {
        envVars: Object.values(CREDENTIAL_ENV).map((name) => ({ name, mode: 'deny' as const })),
      },
    };
  }
  return options;
}

/**
 * SDK 의 env 는 프로세스 환경을 통째로 바꾼다. 허용된 변수만 넣는다.
 * Claude Code 는 ANTHROPIC_API_KEY 가 있으면 구독 토큰보다 먼저 쓰므로, 고르지 않은 자격 증명은 지운다.
 */
export function buildClaudeEnv(
  context: Pick<BackendContext, 'auth' | 'env' | 'systemEnv'>,
  configDir: string,
): Record<string, string> {
  const env: Record<string, string> = {
    ...context.systemEnv,
    ...context.env,
    ...FIXED_ENV,
    CLAUDE_CONFIG_DIR: configDir,
  };
  for (const [auth, name] of Object.entries(CREDENTIAL_ENV)) {
    if (auth !== context.auth) delete env[name];
  }
  return env;
}

// ── SDK 메시지 → 결과 ─────────────────────────────────────────────────────

const ASSISTANT_ERROR_REASONS: Readonly<Record<SDKAssistantMessageError, AgentFailureReason>> = {
  authentication_failed: 'auth',
  oauth_org_not_allowed: 'auth',
  account_on_hold: 'auth',
  verification_required: 'auth',
  billing_error: 'auth',
  cloud_credential_error: 'auth',
  rate_limit: 'rate_limited',
  overloaded: 'overloaded',
  invalid_request: 'error',
  model_not_found: 'error',
  server_error: 'error',
  unknown: 'error',
  max_output_tokens: 'error',
};

const STARTUP_FAILURE_REASONS: Partial<
  Readonly<Record<SDKStartupFailureReason, AgentFailureReason>>
> = {
  sandbox_required_unavailable: 'unavailable',
  shell_tool_missing: 'unavailable',
  cli_version_too_old: 'unavailable',
  temp_dir_unusable: 'unavailable',
  org_signin_ended: 'auth',
  gateway_signin_required: 'auth',
  gateway_access_denied: 'auth',
  consumer_terms_review_in_terminal: 'auth',
  consumer_terms_accept_on_web: 'auth',
};

export type MessageReader = {
  read(message: SDKMessage): void;
  /** 결과 메시지가 있었으면 사용량. */
  usage(): AgentUsage | null;
  /** 스트림이 끝난 뒤 결과를 만든다. thrown 은 스트림이 던진 오류의 설명이다. */
  finish(thrown: string | null): AgentRunResult;
};

/** SDK 메시지를 읽어 트랜스크립트를 알리고, 끝나면 결과를 만든다. */
export function createMessageReader(onEvent: (event: TranscriptEvent) => void): MessageReader {
  const toolNames = new Map<string, string>();
  let result: SDKResultMessage | null = null;
  let apiError: { reason: AgentFailureReason; message: string } | null = null;
  let rateLimit: SDKRateLimitInfo | null = null;
  let retryError: SDKAssistantMessageError | null = null;
  // 자르지 않고 넘긴다. 실행기가 시크릿을 가린 뒤 자른다.
  const emit = onEvent;

  const usage = (): AgentUsage | null => (result === null ? null : toUsage(result));

  return {
    read(message) {
      switch (message.type) {
        case 'assistant': {
          const texts: string[] = [];
          for (const block of message.message.content) {
            if (block.type === 'text') {
              texts.push(block.text);
              emit({ type: 'text', text: block.text });
            } else if (block.type === 'tool_use') {
              toolNames.set(block.id, block.name);
              const input = JSON.stringify(block.input);
              emit(
                block.name === ANSWER_TOOL
                  ? { type: 'answer', text: input }
                  : { type: 'tool_call', tool: block.name, input },
              );
            }
          }
          if (message.error !== undefined) {
            const text = texts.join('\n').trim();
            apiError = {
              reason: ASSISTANT_ERROR_REASONS[message.error],
              message: text === '' ? `API 오류: ${message.error}` : text,
            };
            emit({ type: 'error', message: `API 오류(${message.error}): ${text}` });
          }
          return;
        }
        case 'user': {
          const content = message.message.content;
          if (typeof content === 'string') return;
          for (const block of content) {
            if (block.type !== 'tool_result') continue;
            emit({
              type: 'tool_result',
              tool: toolNames.get(block.tool_use_id) ?? 'unknown',
              output: toolResultText(block.content),
              isError: block.is_error === true,
            });
          }
          return;
        }
        case 'rate_limit_event': {
          const info = message.rate_limit_info;
          if (info.status === 'rejected') {
            rateLimit = info;
            emit({
              type: 'error',
              message: `사용 한도에 걸렸습니다: ${info.rateLimitType ?? '종류 모름'}`,
            });
          }
          return;
        }
        case 'system': {
          if (message.subtype === 'init') {
            const servers = message.mcp_servers
              .map((server) => `${server.name}=${server.status}`)
              .join(', ');
            emit({
              type: 'info',
              message: `세션 시작: model=${message.model} tools=${message.tools.join(',')} mcp=[${servers}] key=${message.apiKeySource}`,
            });
          } else if (message.subtype === 'api_retry') {
            retryError = message.error;
            emit({
              type: 'info',
              message: `API 재시도 ${message.attempt}/${message.max_retries}: ${message.error}`,
            });
          } else if (message.subtype === 'permission_denied') {
            emit({ type: 'info', message: `권한 거부: ${message.tool_name}` });
          }
          return;
        }
        case 'result': {
          result = message;
          if (message.subtype !== 'success' || message.is_error) {
            emit({
              type: 'error',
              message: `실행 실패(${message.subtype}): ${resultText(message)}`,
            });
          }
          return;
        }
        default:
          return;
      }
    },
    usage,
    finish(thrown) {
      const used = usage();
      if (result !== null && result.subtype === 'success' && !result.is_error) {
        if (result.structured_output === undefined || result.structured_output === null) {
          return failed('invalid_output', '구조화 출력 없이 끝났습니다.', used);
        }
        return { status: 'ok', output: result.structured_output, usage: used };
      }
      if (result?.subtype === 'error_max_turns') {
        return failed('max_turns', `턴 수 상한에 닿았습니다 (${result.num_turns}턴).`, used);
      }
      if (result?.subtype === 'error_max_structured_output_retries') {
        return failed(
          'invalid_output',
          `구조화 출력을 만들지 못했습니다: ${resultText(result)}`,
          used,
        );
      }
      const startup =
        result !== null && result.subtype !== 'success' ? result.startup_failure_reason : undefined;
      const startupReason = startup === undefined ? undefined : STARTUP_FAILURE_REASONS[startup];
      if (startupReason !== undefined && result !== null) {
        return failed(
          startupReason,
          `시작하지 못했습니다(${startup}): ${resultText(result)}`,
          used,
        );
      }
      if (apiError !== null) return failed(apiError.reason, apiError.message, used);
      if (rateLimit !== null) {
        return failed(
          'rate_limited',
          `사용 한도에 걸렸습니다: ${rateLimit.rateLimitType ?? '종류 모름'}`,
          used,
        );
      }
      const message =
        (result === null ? null : resultText(result)) || thrown || '결과 메시지 없이 끝났습니다.';
      if (retryError !== null) return failed(ASSISTANT_ERROR_REASONS[retryError], message, used);
      return failed('error', message, used);
    },
  };
}

function toUsage(result: SDKResultMessage): AgentUsage {
  // modelUsage 는 하위 호출까지 포함한 합계다 (d.ts 가 토큰·비용 집계에 이 필드를 권한다).
  // inputTokens 는 캐시에서 읽은 것과 캐시에 쓴 것을 포함한 전체 입력이다.
  let input = 0;
  let output = 0;
  let cached = 0;
  for (const model of Object.values(result.modelUsage)) {
    input += model.inputTokens + model.cacheReadInputTokens + model.cacheCreationInputTokens;
    output += model.outputTokens;
    cached += model.cacheReadInputTokens;
  }
  return {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    costUsd: result.total_cost_usd,
    turns: result.num_turns,
  };
}

function resultText(result: SDKResultMessage): string {
  return result.subtype === 'success' ? result.result : result.errors.join('; ');
}

type ToolResultBlock = Extract<
  Exclude<SDKUserMessage['message']['content'], string>[number],
  { type: 'tool_result' }
>;

function toolResultText(content: ToolResultBlock['content']): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  return content
    .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
    .join('\n');
}

function keepTail(text: string): string {
  if (text.length <= MAX_STDERR_CHARS) return text;
  const start = text.length - MAX_STDERR_CHARS;
  const lineStart = text.indexOf('\n', start);
  return lineStart === -1 ? '' : text.slice(lineStart + 1);
}

/**
 * SDK 가 실행할 네이티브 바이너리를 찾는다. 못 찾으면 null.
 * SDK(sdk.mjs)와 같은 방법이다: SDK 파일 기준 createRequire 로 플랫폼 패키지의 `claude` 를 풀고 있는지 본다.
 * Linux 는 glibc 와 musl 패키지 중 있는 것을 쓴다.
 */
export async function findClaudeBinary(): Promise<string | null> {
  const require = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const packages = process.platform === 'linux' ? [base, `${base}-musl`] : [base];
  for (const name of packages) {
    try {
      const path = require.resolve(`${name}/claude`);
      await access(path);
      return path;
    } catch {
      // 다음 후보를 본다.
    }
  }
  return null;
}

function failed(
  reason: AgentFailureReason,
  message: string,
  usage: AgentUsage | null,
): AgentRunResult {
  return { status: 'failed', reason, message, usage };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
