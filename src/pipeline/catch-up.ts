import { renderAnnotatedDiff } from '../core/diff.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import type { ChangedFile, ContextBundle } from '../core/schema/bundle.ts';
import { unreadDiffFiles } from './coverage.ts';
import { describeWork, enabledAgent, type FlowDeps, failureReason } from './flow.ts';
import { type PromptDiff, promptPriority } from './prompt.ts';
import type { AgentInvocation, AgentOutcome } from './types.ts';

/**
 * 보충 리뷰. 전체를 보는 리뷰어(재리뷰면 재리뷰 에이전트)가 읽지 않은 파일을, 그 diff 를 프롬프트에 직접 넣어
 * 같은 에이전트에게 다시 맡긴다. 프롬프트에 넣은 diff 는 읽었는지 따질 필요가 없다.
 *
 * 첫 실행은 지금처럼 에이전트가 저장소를 스스로 읽는다 (docs/design/decisions.md D36).
 * 읽지 않은 파일만 메우므로 첫 실행의 품질은 그대로 두고 누락만 줄인다.
 * 설계는 docs/design/architecture.md 5.1, 5.2 절이다.
 */

/** 보충 리뷰 한 번에 프롬프트로 넣는 diff 의 크기 상한 (UTF-8 바이트). */
export const CATCH_UP_CHUNK_BYTES = 120_000;
/** 리뷰 한 건에서 돌리는 보충 리뷰의 수 상한. 실제 상한은 이 값과 `limits.concurrency` 중 작은 쪽이다 (한 차례에 다 돈다). */
export const CATCH_UP_MAX_RUNS = 8;
/** 한 실행에 담은 diff 사이의 구분자 `\n\n` 의 바이트 수. */
const SEPARATOR_BYTES = 2;

/** 보충 리뷰 한 번이 맡는 변경. */
export type CatchUpChunk = {
  /** 이 실행이 리뷰할 파일의 경로. */
  paths: string[];
  /**
   * 이 실행에 주는 diff. 보통은 inline 에 diff 가 들어 있고 (inlined 에 그 파일들) files 는 비어 있다.
   * 혼자서 CATCH_UP_CHUNK_BYTES 를 넘는 파일은 프롬프트에 넣지 않는다: inline 이 비어 있고 files 에 그 파일 하나가 있다.
   * parts, removed, excluded 는 늘 비어 있다.
   */
  diff: PromptDiff;
};

/**
 * 보충할 파일을 실행 단위로 나눈다. 순수 함수다.
 *
 * - 대상은 sources 중 리뷰 대상(excludedBy 가 null)이고 경로가 missing 에 있는 파일이다.
 *   missing 에 있는데 sources 에 없거나 리뷰 대상이 아닌 경로, 통째로 지워진 파일, patch 가 없는 파일(넣을 diff 가 없다)은 left 다.
 * - 순서는 promptPriority 가 작은 것부터, 같으면 sources 의 순서다 (코드가 먼저 보충된다).
 * - 파일마다 주석 달린 diff 의 크기를 재어 CATCH_UP_CHUNK_BYTES 까지 한 실행에 담는다 (파일 사이의 구분자도 센다).
 *   넘치면 새 실행을 연다.
 *   혼자서 넘는 파일은 실행 하나를 혼자 쓰고, 프롬프트 대신 given 의 diff 파일을 읽게 한다. 그 파일이 없으면 left 다.
 * - maxChunks 를 넘는 실행은 버리고 그 경로를 left 에 넣는다. left 는 missing 의 순서다.
 */
export function planCatchUp(input: {
  /** 그 역할이 받은 diff. 프롬프트에 넣지 못하는 큰 파일은 여기서 diff 파일을 찾아 읽게 한다 (files 와 inlined). */
  given: Pick<PromptDiff, 'files' | 'inlined'>;
  /** given 을 만든 변경 파일 (전체 리뷰는 bundle.files, 재리뷰의 증분은 지난 리뷰 이후의 변경 파일). */
  sources: readonly ChangedFile[];
  /** 보충할 파일의 경로. */
  missing: readonly string[];
  /** 만들 수 있는 실행 수. 0 이면 모두 left 다. */
  maxChunks: number;
}): { chunks: CatchUpChunk[]; left: string[] } {
  const wanted = new Set(input.missing);
  const diffFile = new Map(
    [...input.given.files, ...input.given.inlined].map((item) => [item.path, item.file]),
  );
  const targets = input.sources
    .map((file, index) => ({ file, index }))
    .filter(
      ({ file }) =>
        file.excludedBy === null &&
        file.status !== 'removed' &&
        file.patch !== null &&
        wanted.has(file.path),
    )
    .sort((a, b) => promptPriority(a.file.path) - promptPriority(b.file.path) || a.index - b.index);

  type Group =
    | { kind: 'inline'; items: Array<{ path: string; content: string }>; bytes: number }
    | { kind: 'file'; path: string; file: string };
  const groups: Group[] = [];
  let open: Extract<Group, { kind: 'inline' }> | null = null;
  for (const { file } of targets) {
    const content = renderAnnotatedDiff(file);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > CATCH_UP_CHUNK_BYTES) {
      const found = diffFile.get(file.path);
      if (found !== undefined) groups.push({ kind: 'file', path: file.path, file: found });
      continue;
    }
    // 파일 사이의 구분자(`\n\n`)도 프롬프트에 들어간다.
    if (open !== null && open.bytes + SEPARATOR_BYTES + bytes <= CATCH_UP_CHUNK_BYTES) {
      open.items.push({ path: file.path, content });
      open.bytes += SEPARATOR_BYTES + bytes;
      continue;
    }
    open = { kind: 'inline', items: [{ path: file.path, content }], bytes };
    groups.push(open);
  }

  const chunks = groups.slice(0, Math.max(0, input.maxChunks)).map((group): CatchUpChunk => {
    const empty = { parts: [], removed: [], excluded: [] };
    if (group.kind === 'file') {
      return {
        paths: [group.path],
        diff: {
          inline: '',
          inlined: [],
          files: [{ path: group.path, file: group.file }],
          ...empty,
        },
      };
    }
    return {
      paths: group.items.map((item) => item.path),
      diff: {
        inline: group.items.map((item) => item.content).join('\n\n'),
        inlined: group.items.flatMap((item) => {
          const file = diffFile.get(item.path);
          return file === undefined ? [] : [{ path: item.path, file }];
        }),
        files: [],
        ...empty,
      },
    };
  });
  const covered = new Set(chunks.flatMap((chunk) => chunk.paths));
  return { chunks, left: input.missing.filter((path) => !covered.has(path)) };
}

/** 보충 리뷰를 시작하려면 이만큼은 쓸 수 있어야 한다. 이보다 적으면 시작해도 끝내지 못한다. */
export const CATCH_UP_MIN_MS = 3 * 60_000;

/**
 * 보충 리뷰에 줄 수 있는 시간 (ms): 전체 제한 시간까지 남은 시간에서 마무리의 몫을 뺀 것.
 * 마무리의 몫은 켜진 오케스트레이터의 제한 시간이다 (꺼져 있으면 0. 마무리가 돌지 않는다).
 * 보충 리뷰가 가장 필요한 큰 PR 이 시간 여유가 가장 적다. 보충 리뷰가 시간을 다 쓰면 마무리가 돌지 못해
 * 모든 지적이 확인 없이 실린다. 그것은 파일 몇 개를 못 본 것보다 나쁘다.
 */
export function catchUpBudgetMs(
  deps: Pick<FlowDeps, 'remainingMs'>,
  bundle: ContextBundle,
): number {
  const orchestrator = enabledAgent(bundle, 'orchestrator');
  return deps.remainingMs() - (orchestrator === null ? 0 : orchestrator.timeoutMinutes * 60_000);
}

/** 보충 리뷰를 시작해도 되는지. 취소 신호가 켜지지 않았고, 쓸 수 있는 시간이 CATCH_UP_MIN_MS 이상이어야 한다. */
export function canCatchUp(
  deps: Pick<FlowDeps, 'signal' | 'remainingMs'>,
  bundle: ContextBundle,
): boolean {
  return !deps.signal.aborted && catchUpBudgetMs(deps, bundle) >= CATCH_UP_MIN_MS;
}

/**
 * 빠진 파일을 보충 리뷰로 메운다: 시작할 수 있는지 보고, 실행 단위로 나누고, 한꺼번에 돌린다.
 * 실행 수는 CATCH_UP_MAX_RUNS 와 limits.concurrency 중 작은 쪽까지다 (한 차례에 다 돈다).
 * 모든 실행에 같은 시간 예산(시작할 때 잰 catchUpBudgetMs)을 준다. 프로필 폴백까지 합쳐 그 안에서 끝난다.
 * 시작하지 못했거나 담을 파일이 없으면 results 는 빈 배열이고 ran 은 false 다.
 */
export async function catchUp<T>(
  deps: Pick<FlowDeps, 'runner' | 'log' | 'signal' | 'remainingMs'>,
  input: {
    bundle: ContextBundle;
    agent: AgentDefinition;
    given: Pick<PromptDiff, 'files' | 'inlined'>;
    sources: readonly ChangedFile[];
    missing: readonly string[];
    invocation: (chunk: CatchUpChunk) => Omit<AgentInvocation<T>, 'agent' | 'label' | 'budgetMs'>;
    describe: (output: T) => string;
  },
): Promise<{
  ran: boolean;
  results: Array<{ chunk: CatchUpChunk; outcome: AgentOutcome<T>; read: string[] }>;
}> {
  const { bundle, agent, missing } = input;
  if (missing.length === 0) return { ran: false, results: [] };
  if (!canCatchUp(deps, bundle)) {
    logNoCatchUp(deps, bundle, missing.length);
    return { ran: false, results: [] };
  }
  const budgetMs = catchUpBudgetMs(deps, bundle);
  const plan = planCatchUp({
    given: input.given,
    sources: input.sources,
    missing,
    maxChunks: Math.min(CATCH_UP_MAX_RUNS, bundle.config.limits.concurrency),
  });
  logCatchUpPlan(deps.log, agent, missing.length, plan);
  if (plan.chunks.length === 0) return { ran: false, results: [] };
  const results = await runCatchUp(deps, {
    agent,
    chunks: plan.chunks,
    invocation: (chunk) => ({ ...input.invocation(chunk), budgetMs }),
    describe: input.describe,
  });
  return { ran: true, results };
}

/**
 * 보충 리뷰를 시작하지 못한 이유를 로그에 남긴다. 취소 신호가 켜진 경우는 제한 시간 알림이 따로 있어 적지 않는다.
 * "리뷰하지 못한 것으로 남는다"고 쓰지 않는다: 주인이 모두 실패한 경우에는 그 파일이 알림에 나오지 않는다.
 */
function logNoCatchUp(
  deps: Pick<FlowDeps, 'signal' | 'remainingMs' | 'log'>,
  bundle: ContextBundle,
  count: number,
): void {
  if (deps.signal.aborted) return;
  const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
  deps.log(
    `보충 리뷰를 돌릴 시간이 없습니다 (쓸 수 있는 시간 ${minutes(catchUpBudgetMs(deps, bundle))}분, 필요한 시간 ${minutes(CATCH_UP_MIN_MS)}분). ` +
      `읽지 않은 파일 ${count}개는 보충하지 못합니다.`,
  );
}

/**
 * 보충 리뷰를 몇 번에 나눠 돌리는지와 담지 못한 파일을 로그에 남긴다.
 * 담을 수 있는 파일이 하나도 없으면 (예: diff 가 없는 큰 파일뿐) 돌리지 않는다. 그때는 담지 못한 파일만 적는다.
 */
function logCatchUpPlan(
  log: (message: string) => void,
  agent: AgentDefinition,
  missing: number,
  plan: { chunks: readonly CatchUpChunk[]; left: readonly string[] },
): void {
  if (plan.chunks.length > 0) {
    log(
      `보충 리뷰 (${agent.name}): 읽지 않은 파일 ${missing}개를 ${plan.chunks.length}번에 나눠 다시 리뷰합니다.`,
    );
  }
  if (plan.left.length > 0) log(`보충 리뷰에 담지 못한 파일: ${plan.left.length}개.`);
}

/**
 * 보충 리뷰를 한꺼번에 돌린다. 동시 실행 수는 runner 가 조절한다.
 * 라벨은 `<에이전트 이름>.catch-up-<1부터의 순번>` 이다 (트랜스크립트 파일 이름이 된다).
 * read 는 그 실행이 본 파일이다: 성공했으면 chunk.paths 에서 unreadDiffFiles({ diff: chunk.diff, toolInputs }) 를 뺀 것
 * (inline 이면 전부). 실패했으면 빈 배열이다.
 */
async function runCatchUp<T>(
  deps: Pick<FlowDeps, 'runner' | 'log'>,
  input: {
    agent: AgentDefinition;
    chunks: readonly CatchUpChunk[];
    /** 실행 하나의 프롬프트와 스키마. agent 와 label 은 이 함수가 채운다. */
    invocation: (chunk: CatchUpChunk) => Omit<AgentInvocation<T>, 'agent' | 'label'>;
    /** 성공한 실행의 로그 한 줄에 붙일 말 (예: `지적 2건`). */
    describe: (output: T) => string;
  },
): Promise<Array<{ chunk: CatchUpChunk; outcome: AgentOutcome<T>; read: string[] }>> {
  const { agent } = input;
  return Promise.all(
    input.chunks.map(async (chunk, index) => {
      const label = `${agent.name}.catch-up-${index + 1}`;
      const outcome = await deps.runner.run({ ...input.invocation(chunk), agent, label });
      if (outcome.status !== 'ok') {
        deps.log(`  ${label}: 실패 (${failureReason(outcome.record)})`);
        return { chunk, outcome, read: [] };
      }
      deps.log(
        `  ${label}: 성공 (${outcome.profile}), ${input.describe(outcome.output)}, ${describeWork(outcome)}`,
      );
      const unread = new Set(unreadDiffFiles({ diff: chunk.diff, toolInputs: outcome.toolInputs }));
      return { chunk, outcome, read: chunk.paths.filter((path) => !unread.has(path)) };
    }),
  );
}
