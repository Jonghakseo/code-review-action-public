import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CodexOptions,
  ModelReasoningEffort,
  ThreadEvent,
  ThreadItem,
  ThreadOptions,
  TurnOptions,
  Usage,
} from '@openai/codex-sdk';
import {
  authFileSecrets,
  type ChatgptAuthFile,
  parseChatgptAuthFile,
  readJwtExpiry,
  serializeAuthFile,
  withoutRefreshToken,
} from '../codex-auth/auth-file.ts';
import { UserError } from '../core/errors.ts';
import type { AgentFailureReason, AgentUsage } from '../core/schema/bundle.ts';
import type { BackendAuth } from '../core/schema/config.ts';
import { CODEX_CREDENTIAL_ENV } from './runtime-credentials.ts';
import type {
  AgentBackend,
  AgentRequest,
  AgentRunResult,
  BackendCheck,
  BackendContext,
  BackendModule,
  McpServerSpec,
  TranscriptEvent,
} from './types.ts';

/**
 * Codex 어댑터. `@openai/codex-sdk` 로 `codex exec` 를 띄운다.
 * 어떤 옵션과 설정 키를 왜 골랐는지는 docs/design/backend-codex.md 에 있다.
 */

// ── SDK 경계 ───────────────────────────────────────────────────────────────

type CodexThreadLike = {
  runStreamed(input: string, options: TurnOptions): Promise<{ events: AsyncIterable<ThreadEvent> }>;
};
type CodexLike = { startThread(options: ThreadOptions): CodexThreadLike };
export type CodexSdk = { Codex: new (options: CodexOptions) => CodexLike };

export type CodexModuleDeps = {
  /** SDK 를 읽는다. 테스트에서 가짜를 넣는다. */
  loadSdk?: () => Promise<CodexSdk>;
  platform?: NodeJS.Platform;
  /** `kernel.foo` 같은 sysctl 값. 없으면 null. */
  readSysctl?: (name: string) => Promise<string | null>;
};

// ── 자격 증명 ──────────────────────────────────────────────────────────────

export type CodexCredential =
  | {
      ok: true;
      /** 에이전트 프로세스에 넘길 자격 증명 변수. */
      env: Record<string, string>;
      /** CODEX_HOME 에 쓸 인증 파일 (refresh 토큰을 비운 것). api-key 면 null. */
      authFile: ChatgptAuthFile | null;
      /** 가려야 할 값. */
      secrets: string[];
    }
  | { ok: false; message: string };

/** 프로필의 자격 증명을 해석한다. 순수 함수. */
export function resolveCodexCredential(
  auth: BackendAuth,
  env: Readonly<Record<string, string>>,
  now: Date,
): CodexCredential {
  if (auth === 'api-key') {
    // codex exec 는 CODEX_API_KEY 만 인증에 읽는다. OPENAI_API_KEY 는 그 이름으로 옮겨 넘긴다.
    const key = env.CODEX_API_KEY || env.OPENAI_API_KEY;
    if (!key) {
      return { ok: false, message: 'OPENAI_API_KEY 나 CODEX_API_KEY 가 없다.' };
    }
    return { ok: true, env: { CODEX_API_KEY: key }, authFile: null, secrets: [key] };
  }
  const text = env.CODEX_AUTH_JSON;
  if (!text) {
    return { ok: false, message: 'CODEX_AUTH_JSON 이 없다. auth.json 내용을 시크릿으로 넣는다.' };
  }
  const parsed = parseChatgptAuthFile(text);
  if (!parsed.ok) return { ok: false, message: `CODEX_AUTH_JSON: ${parsed.message}` };
  const expiresAt = readJwtExpiry(parsed.file.tokens.access_token);
  if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      message: `CODEX_AUTH_JSON 의 access 토큰이 ${expiresAt.toISOString()} 에 만료됐다. 갱신 잡(actions/codex-auth)을 돌려 시크릿을 새로 쓴다.`,
    };
  }
  return {
    ok: true,
    env: {},
    authFile: withoutRefreshToken(parsed.file),
    secrets: authFileSecrets(parsed.file),
  };
}

// ── 요청 → Codex 옵션 ─────────────────────────────────────────────────────

export type CodexInvocation = { options: CodexOptions; thread: ThreadOptions };

/**
 * 요청을 SDK 옵션으로 바꾼다. 순수 함수.
 *
 * - env 를 주면 SDK 는 process.env 를 물려받지 않는다. 시스템 변수, CODEX_HOME, 자격 증명, MCP 헤더 변수만 넘긴다.
 * - MCP 헤더 값은 명령줄(-c)에 넣지 않는다. 값은 이 어댑터가 만든 환경변수에 넣고 env_http_headers 로 가리킨다.
 */
export function buildCodexInvocation(input: {
  request: AgentRequest;
  codexHome: string;
  systemEnv: Readonly<Record<string, string>>;
  credentialEnv: Readonly<Record<string, string>>;
  model: string | null;
  effort: string | null;
}): CodexInvocation {
  const { request } = input;
  const mcpEnv: Record<string, string> = {};
  const mcpOverrides = request.mcpServers.map((server, serverIndex) => {
    const headers: Record<string, string> = {};
    Object.entries(server.headers).forEach(([name, value], headerIndex) => {
      const envName = `CRA_MCP_${serverIndex}_HEADER_${headerIndex}`;
      mcpEnv[envName] = value;
      headers[name] = envName;
    });
    return mcpServerOverride(server, headers);
  });

  return {
    options: {
      env: {
        ...input.systemEnv,
        ...mcpEnv,
        ...input.credentialEnv,
        CODEX_HOME: input.codexHome,
      },
      config: {
        // SDK 에는 시스템 프롬프트 옵션이 없다. developer 역할 메시지로 넣는다.
        developer_instructions: request.systemPrompt,
        // PR 이 바꾼 AGENTS.md 를 읽지 않는다. 0 이면 프로젝트 문서를 읽지 않는다 (core/src/agents_md.rs).
        project_doc_max_bytes: 0,
        // 저장소의 .agents/skills, .codex/skills 에 있는 SKILL.md 설명이 developer 메시지의
        // <skills_instructions> 로 올라가지 않게 한다. PR 작성자가 지시를 developer 권한으로 올릴 수 있다.
        skills: { include_instructions: false },
        history: { persistence: 'none' },
        // 인증 파일을 키링이 아니라 CODEX_HOME 의 파일에서만 읽고 쓴다.
        cli_auth_credentials_store: 'file',
        // 샌드박스 안의 명령에는 PATH, HOME 같은 기본 변수만 보이고 KEY·SECRET·TOKEN 이 든 이름은 지운다.
        shell_environment_policy: { inherit: 'core', ignore_default_excludes: false },
        // 앱(커넥터)은 샌드박스의 네트워크 차단을 받지 않는 바깥 통로다.
        features: { apps: false },
        check_for_update_on_startup: false,
        analytics: { enabled: false },
        ...(input.effort === null ? {} : { model_reasoning_effort: input.effort }),
      },
      configOverrides: mcpOverrides,
    },
    thread: {
      ...(input.model === null ? {} : { model: input.model }),
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      skipGitRepoCheck: true,
      workingDirectory: request.cwd,
      additionalDirectories: [...request.readableDirs],
      networkAccessEnabled: false,
      webSearchMode: request.network ? 'live' : 'disabled',
    },
  };
}

/**
 * `mcp_servers.<name>={...}` 한 줄. SDK 의 config 객체는 키를 점으로 이어 붙여서
 * 점이 든 헤더 이름을 망가뜨린다. 그래서 인라인 테이블로 직접 쓴다.
 */
function mcpServerOverride(server: McpServerSpec, envHeaders: Record<string, string>): string {
  const table = inlineTable({
    url: JSON.stringify(server.url),
    env_http_headers: inlineTable(
      Object.fromEntries(
        Object.entries(envHeaders).map(([name, envName]) => [name, JSON.stringify(envName)]),
      ),
    ),
    enabled_tools: `[${server.tools.map((tool) => JSON.stringify(tool)).join(', ')}]`,
    tool_timeout_sec: String(server.timeoutSeconds),
  });
  return `mcp_servers.${server.name}=${table}`;
}

/** 값은 이미 TOML 로 쓴 문자열이다. 키는 따옴표로 감싼다 (JSON 문자열은 TOML 기본 문자열이다). */
function inlineTable(entries: Record<string, string>): string {
  const parts = Object.entries(entries).map(([key, value]) => `${JSON.stringify(key)} = ${value}`);
  return `{${parts.join(', ')}}`;
}

// ── 이벤트 스트림 → 결과 ──────────────────────────────────────────────────
// 트랜스크립트와 실패 메시지는 자르지 않고 넘긴다. 실행기가 시크릿을 가린 뒤 자른다.

export type TurnOutcome = {
  /** 마지막 agent_message. 구조화 출력이면 JSON 문자열이다. */
  message: string | null;
  usage: Usage | null;
  completed: boolean;
  /** turn.failed 의 메시지. */
  turnFailed: string | null;
  /** 마지막 error 이벤트. 재연결 중의 경고도 이 이벤트로 온다. */
  lastError: string | null;
  /** 스트림이 던진 예외 (종료 코드와 stderr, 실행 파일 없음 등). */
  thrown: string | null;
};

/** 이벤트를 끝까지 읽고 트랜스크립트를 남긴다. 예외를 던지지 않는다. */
export async function collectTurn(
  start: () => Promise<{ events: AsyncIterable<ThreadEvent> }>,
  onEvent: (event: TranscriptEvent) => void,
): Promise<TurnOutcome> {
  const outcome: TurnOutcome = {
    message: null,
    usage: null,
    completed: false,
    turnFailed: null,
    lastError: null,
    thrown: null,
  };
  try {
    const { events } = await start();
    for await (const event of events) {
      switch (event.type) {
        case 'item.started':
          emitStarted(event.item, onEvent);
          break;
        case 'item.completed':
          if (event.item.type === 'agent_message') outcome.message = event.item.text;
          emitCompleted(event.item, onEvent);
          break;
        case 'turn.completed':
          outcome.completed = true;
          outcome.usage = event.usage;
          break;
        case 'turn.failed':
          outcome.turnFailed = event.error.message;
          onEvent({ type: 'error', message: event.error.message });
          break;
        case 'error':
          outcome.lastError = event.message;
          onEvent({ type: 'error', message: event.message });
          break;
        default:
          break;
      }
    }
  } catch (error) {
    outcome.thrown = error instanceof Error ? error.message : String(error);
  }
  return outcome;
}

function emitStarted(item: ThreadItem, onEvent: (event: TranscriptEvent) => void): void {
  if (item.type === 'command_execution') {
    onEvent({ type: 'tool_call', tool: 'shell', input: item.command });
  } else if (item.type === 'mcp_tool_call') {
    onEvent({
      type: 'tool_call',
      tool: `${item.server}.${item.tool}`,
      input: JSON.stringify(item.arguments) ?? '',
    });
  }
}

function emitCompleted(item: ThreadItem, onEvent: (event: TranscriptEvent) => void): void {
  switch (item.type) {
    case 'agent_message':
      onEvent({ type: 'text', text: item.text });
      break;
    case 'command_execution':
      onEvent({
        type: 'tool_result',
        tool: 'shell',
        output: item.aggregated_output,
        isError: item.status === 'failed' || (item.exit_code ?? 0) !== 0,
      });
      break;
    case 'mcp_tool_call':
      onEvent({
        type: 'tool_result',
        tool: `${item.server}.${item.tool}`,
        output: item.error?.message ?? JSON.stringify(item.result?.content ?? null),
        isError: item.status === 'failed',
      });
      break;
    case 'web_search':
      onEvent({ type: 'tool_call', tool: 'web_search', input: item.query });
      break;
    case 'error':
      onEvent({ type: 'error', message: item.message });
      break;
    default:
      break;
  }
}

/** 이벤트를 다 읽은 뒤의 결과. 취소와 제한 시간은 부르는 쪽이 먼저 가린다. */
export function toRunResult(outcome: TurnOutcome): AgentRunResult {
  const usage = outcome.usage === null ? null : toAgentUsage(outcome.usage);
  // codex 가 직접 낸 메시지(turn.failed, error 이벤트)로 분류한다. stderr 가 붙은 예외는 그것이 없을 때만 본다.
  const failure =
    outcome.turnFailed ??
    (outcome.completed
      ? null
      : (outcome.lastError ?? outcome.thrown ?? '턴이 끝나기 전에 스트림이 닫혔다.'));
  if (failure !== null) {
    return {
      status: 'failed',
      reason: classifyCodexFailure(failure),
      message: failure.trim(),
      usage,
    };
  }
  if (outcome.message === null) {
    return { status: 'failed', reason: 'invalid_output', message: '최종 응답이 없다.', usage };
  }
  try {
    return { status: 'ok', output: JSON.parse(outcome.message), usage };
  } catch {
    return {
      status: 'failed',
      reason: 'invalid_output',
      message: `최종 응답이 JSON 이 아니다: ${outcome.message.trim()}`,
      usage,
    };
  }
}

function toAgentUsage(usage: Usage): AgentUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    costUsd: null,
    turns: null,
  };
}

/**
 * 실패 메시지 분류표. 위에서부터 처음 맞는 것을 쓴다.
 * 출처는 codex 0.174.0 소스다: codex-rs/protocol/src/error.rs (CodexErr 의 Display),
 * codex-rs/login/src/auth/manager.rs (refresh 실패 코드와 문구), codex-sdk dist/index.js (실행 파일 탐색 오류).
 */
const FAILURE_PATTERNS: ReadonlyArray<{ reason: AgentFailureReason; pattern: RegExp }> = [
  // UsageLimitReached("You’ve hit your usage limit..."), 크레딧·지출 상한, QuotaExceeded,
  // RateLimitExceeded("rate limit exceeded: ..."), RetryLimit("exceeded retry limit, last status: 429 ...").
  {
    reason: 'rate_limited',
    pattern:
      /hit your usage limit|out of credits|spend cap|spend limit|quota exceeded|rate limit exceeded|last status: 429|unexpected status 429/i,
  },
  // refresh 실패 코드, UnexpectedStatus 401, UsageNotIncluded("...upgrade to Plus...").
  // "workspace routing discovery unauthorized (401)" 는 소스의 Display 문구에 없다.
  // 호스티드 러너에서 잘못된 access 토큰으로 돌렸을 때 실제로 나온 문구다. 재시도 끝의 401 도 함께 받는다.
  {
    reason: 'auth',
    pattern:
      /refresh_token_(?:reused|expired|invalidated)|token_invalidated|refresh token|sign in again|unexpected status 401|last status: 401|401 unauthorized|unauthorized \(401\)|not logged in|upgrade to plus/i,
  },
  // ServerOverloaded("Selected model is at capacity"), PolicyCapacityUnavailable, InternalServerError("high demand"), 5xx.
  {
    reason: 'overloaded',
    pattern:
      /at capacity|capacity (?:is )?unavailable|high demand|overloaded|last status: 5\d\d|unexpected status 5\d\d/i,
  },
  // SDK 가 실행 파일을 못 찾음, 실행 실패, 샌드박스 준비 실패.
  {
    reason: 'unavailable',
    pattern:
      /unable to locate codex cli|unsupported platform|ENOENT|EACCES|sandbox error|codex-linux-sandbox|bwrap|landlock|seccomp/i,
  },
];

export function classifyCodexFailure(message: string): AgentFailureReason {
  return FAILURE_PATTERNS.find(({ pattern }) => pattern.test(message))?.reason ?? 'error';
}

// ── Linux 샌드박스 ────────────────────────────────────────────────────────

export type LinuxSandboxSysctls = {
  'kernel.unprivileged_userns_clone': string | null;
  'kernel.apparmor_restrict_unprivileged_userns': string | null;
  'user.max_user_namespaces': string | null;
};

const SANDBOX_SYSCTLS = [
  'kernel.unprivileged_userns_clone',
  'kernel.apparmor_restrict_unprivileged_userns',
  'user.max_user_namespaces',
] as const;

/**
 * Linux 의 읽기 전용 샌드박스(bubblewrap)는 unprivileged user namespace 가 필요하다.
 * 검사 항목은 openai/codex-action 의 action.yml 스텝 "Enable Linux user namespaces for bubblewrap" 과 같다.
 * 값이 없는 항목(그 커널에 없는 설정)은 통과로 본다. 막혀 있으면 고칠 방법을 담은 메시지를 돌려준다.
 */
export function linuxSandboxProblem(sysctls: LinuxSandboxSysctls): string | null {
  const fixes: string[] = [];
  const clone = sysctls['kernel.unprivileged_userns_clone'];
  if (clone !== null && clone !== '1')
    fixes.push('sudo sysctl -w kernel.unprivileged_userns_clone=1');
  const apparmor = sysctls['kernel.apparmor_restrict_unprivileged_userns'];
  if (apparmor !== null && apparmor !== '0') {
    fixes.push('sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0');
  }
  if (sysctls['user.max_user_namespaces'] === '0') {
    fixes.push('sudo sysctl -w user.max_user_namespaces=10000');
  }
  if (fixes.length === 0) return null;
  return `Codex 의 Linux 샌드박스(bubblewrap)가 쓸 user namespace 가 막혀 있다. 리뷰 스텝 앞에 다음을 실행하는 스텝을 둔다: ${fixes.join(' && ')}`;
}

async function readProcSysctl(name: string): Promise<string | null> {
  try {
    return (await readFile(`/proc/sys/${name.replaceAll('.', '/')}`, 'utf8')).trim();
  } catch {
    return null;
  }
}

// ── 모듈 ──────────────────────────────────────────────────────────────────

/** SDK 의 ModelReasoningEffort 값 (`@openai/codex-sdk` index.d.ts). */
const EFFORT_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const satisfies readonly ModelReasoningEffort[];

/** 잘못된 값은 실행마다 error 로 실패하고 프로필이 막히지 않으므로, 만들 때 막는다. */
function assertEffort(context: BackendContext): void {
  if (context.effort === null) return;
  if (EFFORT_LEVELS.some((level) => level === context.effort)) return;
  throw new UserError(
    'E_CONFIG_INVALID',
    `프로필 ${context.profile} 의 effort 값 "${context.effort}" 는 codex 에서 쓸 수 없습니다. ${EFFORT_LEVELS.join(', ')} 중 하나로 고치세요.`,
  );
}

function failed(reason: AgentFailureReason, message: string): AgentRunResult {
  return { status: 'failed', reason, message, usage: null };
}

export function createCodexModule(deps: CodexModuleDeps = {}): BackendModule {
  const loadSdk = deps.loadSdk ?? (() => import('@openai/codex-sdk'));
  const platform = deps.platform ?? process.platform;
  const readSysctl = deps.readSysctl ?? readProcSysctl;

  return {
    apiVersion: 1,
    family: 'codex',
    credentialEnv: (auth) => [...CODEX_CREDENTIAL_ENV[auth]],

    async create(context: BackendContext): Promise<AgentBackend> {
      assertEffort(context);
      const credential = resolveCodexCredential(context.auth, context.env, new Date());
      const codexHome = join(context.tempDir, 'codex-home');
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      if (credential.ok) {
        for (const secret of credential.secrets) context.maskSecret(secret);
        if (credential.authFile !== null) {
          await writeFile(join(codexHome, 'auth.json'), serializeAuthFile(credential.authFile), {
            mode: 0o600,
          });
        }
      }

      /** SDK 를 읽고 실행 파일을 찾는다. Codex 생성자가 실행 파일을 찾지 못하면 던진다. */
      async function openCodex(options: CodexOptions): Promise<CodexLike | string> {
        try {
          const sdk = await loadSdk();
          return new sdk.Codex(options);
        } catch (error) {
          return `Codex 를 시작할 수 없다: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      return {
        async check(): Promise<BackendCheck> {
          if (!credential.ok) {
            return { ok: false, reason: 'missing_credentials', message: credential.message };
          }
          const opened = await openCodex({ env: { ...context.systemEnv, CODEX_HOME: codexHome } });
          if (typeof opened === 'string') {
            return { ok: false, reason: 'unavailable', message: opened };
          }
          if (platform === 'linux') {
            const values = await Promise.all(SANDBOX_SYSCTLS.map((name) => readSysctl(name)));
            const problem = linuxSandboxProblem({
              'kernel.unprivileged_userns_clone': values[0] ?? null,
              'kernel.apparmor_restrict_unprivileged_userns': values[1] ?? null,
              'user.max_user_namespaces': values[2] ?? null,
            });
            if (problem !== null) return { ok: false, reason: 'unavailable', message: problem };
          }
          return { ok: true };
        },

        async run(request: AgentRequest): Promise<AgentRunResult> {
          if (!credential.ok) return failed('auth', credential.message);
          if (request.signal.aborted) return failed('aborted', '시작 전에 취소됐다.');
          const invocation = buildCodexInvocation({
            request,
            codexHome,
            systemEnv: context.systemEnv,
            credentialEnv: credential.env,
            model: context.model,
            effort: context.effort,
          });
          const codex = await openCodex(invocation.options);
          if (typeof codex === 'string') return failed('unavailable', codex);

          const timeout = AbortSignal.timeout(request.timeoutMs);
          const signal = AbortSignal.any([request.signal, timeout]);
          context.log(`codex 실행 시작: ${request.label}`);
          const outcome = await collectTurn(
            () =>
              codex
                .startThread(invocation.thread)
                .runStreamed(request.prompt, { outputSchema: request.outputSchema, signal }),
            request.onEvent,
          );
          const usage = outcome.usage === null ? null : toAgentUsage(outcome.usage);
          if (request.signal.aborted) {
            return { status: 'failed', reason: 'aborted', message: '취소됐다.', usage };
          }
          if (timeout.aborted) {
            return {
              status: 'failed',
              reason: 'timeout',
              message: `제한 시간 ${Math.round(request.timeoutMs / 1000)}초를 넘겼다.`,
              usage,
            };
          }
          return toRunResult(outcome);
        },

        async dispose(): Promise<void> {
          await rm(codexHome, { recursive: true, force: true });
        },
      };
    },
  };
}

export default createCodexModule();
