import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { BackendRegistry, ChainEntry } from '../backends/registry.ts';
import type { AgentRequest, AgentRunResult, TranscriptEvent } from '../backends/types.ts';
import { changedStrings } from '../core/prose.ts';
import { toPortableJsonSchema } from '../core/schema/agent-io.ts';
import type {
  AgentAttempt,
  AgentFailureReason,
  AgentRunRecord,
  AgentUsage,
} from '../core/schema/bundle.ts';
import type { Config } from '../core/schema/config.ts';
import type { AgentInvocation, AgentOutcome, AgentRunner } from './types.ts';

export type CreateRunnerInput = {
  registry: BackendRegistry;
  config: Config;
  /** 에이전트의 작업 디렉터리 (저장소 체크아웃). */
  repoDir: string;
  /** 에이전트가 cwd 밖에서 읽을 수 있는 디렉터리. */
  readableDirs: readonly string[];
  /** 트랜스크립트를 쓸 디렉터리. 실행마다 `<label>.jsonl` 을 쓴다. */
  transcriptsDir: string;
  /** 전체 제한 시간이나 취소를 알리는 신호. 켜지면 진행 중인 실행을 멈추고 새 실행을 시작하지 않는다. */
  signal: AbortSignal;
  log: (message: string) => void;
  /** 트랜스크립트와 실패 메시지에서 시크릿을 지운다. */
  redact: (text: string) => string;
  /** 현재 시각(ms). 실행 시간 측정에 쓴다. */
  now: () => number;
};

/** 백엔드가 신호를 무시할 때 더 기다려 주는 시간. */
const GRACE_MS = 30_000;

/** 이 사유로 실패한 프로필은 이번 리뷰에서 다시 쓰지 않는다. */
const BLOCKING_REASONS: ReadonlySet<AgentFailureReason> = new Set([
  'rate_limited',
  'auth',
  'unavailable',
]);

/** 트랜스크립트 한 이벤트의 문자열 필드 상한. */
const MAX_EVENT_CHARS = 4000;
/**
 * 실패 메시지 상한. 어댑터는 오류 문장 뒤에 stderr 를 넉넉히 붙여 온다.
 * 원인은 흔히 맨 앞(오류 문장)과 맨 끝(stderr 의 마지막 줄)에 있으므로, 넘치면 가운데를 줄인다.
 */
const MAX_MESSAGE_CHARS = 1000;
const MESSAGE_HEAD_CHARS = 400;

/** 검증 실패 메시지에 넣는 zod 이슈 수. */
const MAX_ISSUES_IN_MESSAGE = 3;

/**
 * AgentRunner 를 만든다. 계약은 `types.ts` 의 AgentRunner 주석에 있다. 여기에 더해:
 *
 * - 동시에 도는 실행은 `limits.concurrency` 개까지다. 넘으면 기다린다.
 * - 시도마다 제한 시간은 에이전트의 timeoutMinutes 다. 백엔드가 신호를 무시해도 제한 시간 + 30초가 지나면
 *   그 시도를 timeout 실패로 끝낸다. 전체 신호가 켜진 뒤 30초가 지나도 같은 식으로 aborted 로 끝낸다.
 *   실행이 영원히 매달리지 않는다.
 * - invocation.budgetMs 가 있으면 실행 전체(모든 프로필의 시도)가 그 안에서 끝난다. 시도마다의 제한 시간을
 *   남은 예산으로 줄이고, 시도를 시작할 때 예산이 남지 않았으면 timeout 으로 적고 뒤의 프로필도 시도하지 않는다.
 * - 실패 사유가 rate_limited, auth, unavailable 이면 registry.block 으로 그 프로필을 막는다.
 * - 막힌 프로필은 시도하지 않고 attempts 에 skipped 로 기록한다. 막혔는지는 시도 직전에 registry.blocked 로
 *   다시 읽는다. 함께 도는 다른 실행이 그사이에 막았을 수 있다.
 * - 전체 신호가 켜져 멈춘 시도는 aborted 다. 그 뒤 프로필은 시도하지 않는다.
 * - 백엔드가 예외를 던지면 (계약 위반) 그 시도를 error 실패로 기록하고 다음 프로필로 넘어간다.
 * - 트랜스크립트의 각 줄은 JSON 이다: `{ "at": <시작부터 ms>, "profile": "...", ...TranscriptEvent }`.
 *   문자열은 redact 를 거친 뒤 4,000자로 자른다. 실패 메시지는 redact 뒤 1,000자로 자른다.
 *   자른 뒤에 가리면 경계에 걸친 시크릿의 조각이 남으므로, 자르는 일은 여기서만 한다.
 *   쓰기에 실패해도 실행은 계속한다 (경고만 남긴다).
 * - 워치독이 포기한 시도가 뒤늦게 낸 이벤트는 버린다. 트랜스크립트는 이미 닫혔다.
 */
export function createAgentRunner(input: CreateRunnerInput): AgentRunner {
  const { registry, signal, redact, now, log } = input;
  const semaphore = createSemaphore(input.config.limits.concurrency);
  // 시작한 순서대로 자리를 잡아 두고, 끝난 것부터 채운다.
  const slots: (AgentRunRecord | null)[] = [];

  async function run<T>(invocation: AgentInvocation<T>): Promise<AgentOutcome<T>> {
    const slot = slots.push(null) - 1;
    await semaphore.acquire();
    try {
      const outcome = await runChain(invocation);
      slots[slot] = outcome.record;
      return outcome;
    } finally {
      semaphore.release();
    }
  }

  async function runChain<T>(invocation: AgentInvocation<T>): Promise<AgentOutcome<T>> {
    const { agent, label, schema } = invocation;
    const startedAt = now();
    const transcript = openTranscript(join(input.transcriptsDir, `${label}.jsonl`));
    const outputSchema = toPortableJsonSchema(schema);
    const attempts: AgentAttempt[] = [];
    let success: {
      entry: ChainEntry;
      output: T;
      usage: AgentUsage | null;
      toolInputs: string[];
    } | null = null;

    for (const entry of registry.entries(agent.profiles)) {
      const { profile, family } = entry;
      if (signal.aborted) {
        attempts.push(
          failedAttempt(entry, 'aborted', '전체 제한 시간이나 취소로 시작하지 않았습니다', 0),
        );
        break;
      }
      const blocked = registry.blocked(profile);
      if (blocked !== null) {
        attempts.push({
          profile,
          family,
          status: 'skipped',
          reason: blocked.reason,
          message: cleanMessage(blocked.message),
          durationMs: 0,
        });
        continue;
      }

      const agentTimeoutMs = agent.timeoutMinutes * 60_000;
      let timeoutMs = agentTimeoutMs;
      if (invocation.budgetMs !== undefined) {
        const left = invocation.budgetMs - (now() - startedAt);
        if (left <= 0) {
          attempts.push(failedAttempt(entry, 'timeout', '이 실행에 준 시간이 다 됐습니다', 0));
          break;
        }
        timeoutMs = Math.min(agentTimeoutMs, left);
      }

      const attemptStart = now();
      // 이 시도에서 한 도구 호출의 입력. 넣지 못한 diff 를 읽었는지 보는 데 쓴다.
      const toolInputs: string[] = [];
      const result = await attempt(entry, {
        label,
        systemPrompt: invocation.systemPrompt,
        prompt: invocation.prompt,
        cwd: input.repoDir,
        readableDirs: input.readableDirs,
        outputSchema,
        exec: agent.exec,
        network: agent.network,
        mcpServers: invocation.mcpServers,
        maxTurns: agent.maxTurns,
        deep: invocation.deep,
        timeoutMs,
        onEvent: (event) => {
          if (event.type === 'tool_call') toolInputs.push(event.input);
          // 어댑터가 알린 정보(어느 모델과 도구로 돌았는지, API 재시도, 권한 거부)는 로그에도 남긴다.
          // 실행 기록은 아티팩트라 저장 한도가 차면 남지 않는다. 그때 어느 모델로 돌았는지 알 길이 없었다.
          if (event.type === 'info') log(`  ${label} (${profile}): ${cleanMessage(event.message)}`);
          transcript.write(now() - startedAt, profile, event);
        },
      });
      const durationMs = elapsed(attemptStart, now());

      if (result.status === 'ok') {
        const parsed = schema.safeParse(result.output);
        if (parsed.success) {
          // 출력 스키마의 prose() 가 한 번 더 인코딩된 글을 되돌렸으면 남긴다. 얼마나 자주 일어나는지 로그로 센다.
          const restored = changedStrings(result.output, parsed.data);
          if (restored.length > 0) {
            log(
              `${label}: 한 번 더 인코딩된 글 ${restored.length}개를 되돌렸습니다 (${restored.slice(0, 5).join(', ')}${restored.length > 5 ? ' 외' : ''})`,
            );
          }
          attempts.push({ profile, family, status: 'ok', reason: null, message: null, durationMs });
          success = { entry, output: parsed.data, usage: result.usage, toolInputs };
          break;
        }
        const message = cleanMessage(
          `출력이 스키마에 맞지 않습니다: ${summarizeIssues(parsed.error)}`,
        );
        attempts.push(failedAttempt(entry, 'invalid_output', message, durationMs));
        transcript.write(now() - startedAt, profile, { type: 'error', message });
        log(`${label}: ${profile} 실패 (invalid_output) ${message}`);
        continue;
      }

      // 전체 신호로 멈췄으면 백엔드가 무슨 사유를 댔든 aborted 다. 다음 프로필도 시도하지 않는다.
      const reason: AgentFailureReason = signal.aborted ? 'aborted' : result.reason;
      const message = cleanMessage(result.message);
      attempts.push(failedAttempt(entry, reason, message, durationMs));
      transcript.write(now() - startedAt, profile, {
        type: 'error',
        message: `${reason}: ${message}`,
      });
      log(`${label}: ${profile} 실패 (${reason}) ${message}`);
      if (reason === 'aborted') break;
      if (BLOCKING_REASONS.has(reason)) registry.block(profile, reason, message);
    }

    await transcript.close();
    const record: AgentRunRecord = {
      agent: agent.name,
      role: agent.role,
      label,
      status: success === null ? 'failed' : 'ok',
      profile: success?.entry.profile ?? null,
      family: success?.entry.family ?? null,
      attempts,
      durationMs: elapsed(startedAt, now()),
      usage: success?.usage ?? null,
    };
    if (success === null) {
      log(`${label}: 모든 프로필이 실패했습니다`);
      return { status: 'failed', record };
    }
    return {
      status: 'ok',
      output: success.output,
      profile: success.entry.profile,
      family: success.entry.family,
      record,
      toolInputs: success.toolInputs,
    };
  }

  /** 시도 하나. 백엔드가 예외를 던지거나 끝나지 않아도 결과로 돌려준다. */
  async function attempt(
    entry: ChainEntry,
    request: Omit<AgentRequest, 'signal'>,
  ): Promise<AgentRunResult> {
    const controller = new AbortController();
    // 시도가 끝난 뒤(워치독이 포기한 경우 포함) 백엔드가 낸 이벤트는 버린다.
    let settled = false;
    const onEvent = (event: TranscriptEvent): void => {
      if (!settled) request.onEvent(event);
    };
    const timers: ReturnType<typeof setTimeout>[] = [];
    let onAbort = (): void => {};
    const watchdog = new Promise<AgentRunResult>((resolve) => {
      const giveUp = (reason: AgentFailureReason, message: string): void => {
        controller.abort();
        resolve({ status: 'failed', reason, message, usage: null });
      };
      timers.push(
        setTimeout(
          () => giveUp('timeout', '제한 시간이 지나도 백엔드가 멈추지 않아 끊었습니다'),
          request.timeoutMs + GRACE_MS,
        ),
      );
      onAbort = () => {
        controller.abort();
        timers.push(
          setTimeout(
            () => giveUp('aborted', '취소 뒤에도 백엔드가 멈추지 않아 끊었습니다'),
            GRACE_MS,
          ),
        );
      };
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    const running = (async (): Promise<AgentRunResult> => {
      try {
        return await entry.backend.run({ ...request, onEvent, signal: controller.signal });
      } catch (error) {
        return {
          status: 'failed',
          reason: 'error',
          message: `백엔드가 예외를 던졌습니다: ${error instanceof Error ? error.message : String(error)}`,
          usage: null,
        };
      }
    })();

    try {
      return await Promise.race([running, watchdog]);
    } finally {
      settled = true;
      signal.removeEventListener('abort', onAbort);
      for (const timer of timers) clearTimeout(timer);
    }
  }

  function openTranscript(path: string): {
    write: (at: number, profile: string, event: TranscriptEvent) => void;
    close: () => Promise<void>;
  } {
    let pending: Promise<void> = mkdir(input.transcriptsDir, { recursive: true }).then(() => {});
    let warned = false;
    return {
      write(at, profile, event) {
        const fields = Object.fromEntries(
          Object.entries(event).map(([key, value]) => [
            key,
            typeof value === 'string' ? truncate(redact(value), MAX_EVENT_CHARS) : value,
          ]),
        );
        const line = `${JSON.stringify({ at, profile, ...fields })}\n`;
        pending = pending
          .then(() => appendFile(path, line))
          .catch((error: unknown) => {
            if (warned) return;
            warned = true;
            log(
              `경고: 트랜스크립트를 쓰지 못했습니다 (${path}): ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      },
      close: () => pending,
    };
  }

  function cleanMessage(text: string): string {
    return truncateMiddle(redact(text), MAX_MESSAGE_CHARS, MESSAGE_HEAD_CHARS);
  }

  return {
    run,
    records: () => slots.filter((record): record is AgentRunRecord => record !== null),
  };
}

function failedAttempt(
  entry: ChainEntry,
  reason: AgentFailureReason,
  message: string,
  durationMs: number,
): AgentAttempt {
  return {
    profile: entry.profile,
    family: entry.family,
    status: 'failed',
    reason,
    message,
    durationMs,
  };
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 앞 head 글자와 뒤 (limit - head) 글자를 남기고 가운데를 줄인다. */
function truncateMiddle(text: string, limit: number, head: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, head)} … ${text.slice(text.length - (limit - head))}`;
}

function elapsed(from: number, to: number): number {
  return Math.max(0, Math.round(to - from));
}

function summarizeIssues(error: z.ZodError): string {
  const issues = error.issues.slice(0, MAX_ISSUES_IN_MESSAGE).map((issue) => {
    const path = issue.path.map(String).join('.');
    return `${path === '' ? '(최상위)' : path}: ${issue.message}`;
  });
  const rest = error.issues.length - MAX_ISSUES_IN_MESSAGE;
  return rest > 0 ? `${issues.join('; ')} 외 ${rest}건` : issues.join('; ');
}

function createSemaphore(limit: number): { acquire: () => Promise<void>; release: () => void } {
  let active = 0;
  const waiters: (() => void)[] = [];
  return {
    async acquire() {
      if (active < limit) {
        active += 1;
        return;
      }
      // 자리는 release 가 그대로 넘겨준다. active 는 바뀌지 않는다.
      await new Promise<void>((resolve) => waiters.push(resolve));
    },
    release() {
      const next = waiters.shift();
      if (next === undefined) active -= 1;
      else next();
    },
  };
}
