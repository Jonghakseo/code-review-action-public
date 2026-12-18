import { type AnchorClaim, findChangedFile, resolveAnchor } from '../core/anchor.ts';
import { SEVERITY_NAME } from '../core/messages.ts';
import { isPending, selfResolvedMust, uncheckedListed } from '../core/previous.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import {
  FinalizeOutputSchema,
  normalizeRawFinding,
  normalizeRisk,
  type RawRisk,
} from '../core/schema/agent-io.ts';
import type {
  AgentRunRecord,
  ContextBundle,
  DiscardedFinding,
  FinalFinding,
  Note,
  PreviousOutcome,
  PreviousThread,
  ResultBundle,
} from '../core/schema/bundle.ts';
import { type AgentRole, SEVERITIES, type Verdict } from '../core/schema/common.ts';
import {
  type AgentSummary,
  composeSummary,
  decideStatus,
  failedReviewAgents,
  settleVerdict,
} from '../core/summary.ts';
import {
  applyFinalize,
  applyLimits,
  buildFindings,
  consolidateByLocation,
  countUnconsolidated,
  type ReviewerFindings,
} from '../core/synth.ts';
import type { CheckDiagram } from '../diagram/types.ts';
import { describeUnread, readDecisions } from './coverage.ts';
import type { KnowledgeProvider } from './knowledge.ts';
import { buildFinalizePrompt, type PromptDiff, promptPriority } from './prompt.ts';
import type { AgentRunner } from './types.ts';

/** 전체 리뷰(full.ts)와 재리뷰(rereview.ts)가 함께 쓰는 타입과 단계. */

export type FlowDeps = {
  runner: AgentRunner;
  knowledge: KnowledgeProvider;
  /** 줄 대조용 파일 내용. new 는 head 커밋, old 는 merge base 의 내용. 없으면 null. */
  readContent: (path: string, side: 'new' | 'old') => Promise<string | null>;
  /** PR 전체의 프롬프트용 diff. */
  diff: PromptDiff;
  /** 지난 리뷰 이후 변경의 프롬프트용 diff. 재리뷰에서만 쓴다. 없으면 null. */
  incrementalDiff: PromptDiff | null;
  /** mermaid 다이어그램의 문법을 확인한다. 게시 전에 그릴 수 없는 다이어그램을 가려낸다 (diagrams.ts). */
  checkDiagram: CheckDiagram;
  /** 전체 제한 시간. */
  signal: AbortSignal;
  /** 전체 제한 시간까지 남은 ms. 0 이하면 이미 닿았다. 보충 리뷰를 시작할지 정하는 데 쓴다 (catch-up.ts). */
  remainingMs: () => number;
  /**
   * 알려진 시크릿 값을 지운다. 리뷰어의 출력을 다른 에이전트의 프롬프트에 넣기 전에 쓴다.
   * 리뷰어가 환경이나 파일에서 읽은 시크릿을 글에 옮겨 적었을 수 있다.
   */
  redact: (text: string) => string;
  log: (message: string) => void;
};

/** result.json 중 흐름이 채우는 부분. */
export type FlowOutcome = Pick<
  ResultBundle,
  | 'status'
  | 'verdict'
  | 'proposedVerdict'
  | 'verdictCap'
  | 'verdictReason'
  | 'risk'
  | 'selection'
  | 'overview'
  | 'notes'
  | 'humanReview'
  | 'findings'
  | 'discarded'
  | 'previous'
  | 'metaAdvice'
>;

export type FlowResult =
  | { kind: 'reviewed'; outcome: FlowOutcome; reviewersRun: number; reviewersSucceeded: number }
  | { kind: 'nothing_to_do'; message: string };

/** 그 역할의 켜진 에이전트. 시스템 역할은 이름이 곧 역할이라 하나뿐이다. */
export function enabledAgent(bundle: ContextBundle, role: AgentRole): AgentDefinition | null {
  return bundle.agents.find((agent) => agent.role === role && agent.enabled) ?? null;
}

/**
 * 모델 출력을 지적으로 만들고 줄 대조한다.
 * 지적이 가리키는 파일 내용을 미리 읽어 두고(같은 파일과 쪽은 한 번), buildFindings 에는 순수 함수를 넘긴다.
 */
export async function anchorFindings(
  bundle: ContextBundle,
  deps: FlowDeps,
  outputs: readonly ReviewerFindings[],
): Promise<{ findings: FinalFinding[]; discarded: DiscardedFinding[] }> {
  const contents = new Map<string, Promise<string | null>>();
  const key = (path: string, side: 'new' | 'old') => `${side}\0${path}`;
  for (const output of outputs) {
    for (const raw of output.findings) {
      const normalized = normalizeRawFinding(raw);
      if (!normalized.ok) continue;
      const { path, side } = normalized.finding;
      const file = findChangedFile(bundle.files, path, side);
      if (file === null || contents.has(key(file.path, side))) continue;
      const readPath = side === 'old' ? (file.previousPath ?? file.path) : file.path;
      contents.set(key(file.path, side), deps.readContent(readPath, side));
    }
  }
  // 하나씩 await 하면 앞의 것을 기다리는 동안 뒤의 거부가 처리되지 않은 거부가 된다.
  const loaded = new Map<string, string | null>(
    await Promise.all([...contents].map(async ([name, pending]) => [name, await pending] as const)),
  );

  return buildFindings({
    outputs,
    headSha: bundle.pr.headSha,
    resolveAnchor: (claim: AnchorClaim) => {
      const file = findChangedFile(bundle.files, claim.path, claim.side);
      const content = file === null ? null : (loaded.get(key(file.path, claim.side)) ?? null);
      return resolveAnchor(claim, file, content);
    },
  });
}

/** 마무리(finalizeReview)의 결과. */
export type FinalizeResult = {
  findings: FinalFinding[];
  /** 마무리가 성공했으면 그 출력의 요약, 판정, 근거, humanReview. 실패했으면 null. */
  decision: {
    summary: string;
    verdict: Verdict;
    verdictReason: string;
    risk: RawRisk;
    humanReview: string | null;
  } | null;
  /** 마무리가 실패했거나 다루지 않은 지적이 있다. decideStatus 의 finalizeIncomplete 다. */
  incomplete: boolean;
  /** 마무리가 실패했으면 그 사유. 성공했으면 null. 알림에 적는다. */
  failure: string | null;
};

/**
 * 오케스트레이터의 마무리를 돌리고 지적에 반영한다 (readDecisions → applyFinalize → applyLimits).
 * - 전체 신호가 이미 켜졌으면 돌리지 않는다 (실패로 본다).
 * - 실패하면 줄이 겹치는 지적만 기계적으로 합친다 (consolidateByLocation → applyLimits).
 *   나머지 지적은 그대로 남는다 (verification.status 는 skipped).
 * - 파일을 읽지 않고 답한 항목은 쓰지 않는다 (coverage.ts 의 readDecisions). 그 지적은 다뤄지지 않은 채 남는다.
 * - existingThreads: 중복으로 가리킬 수 있는 이전 스레드. 끝나지 않은 것(isPending)과, 닫혔지만 outdated 가 아닌 것.
 *   이번 회차에 끝난 것으로 판정된 스레드는 부르는 쪽이 뺀다.
 * - deep 은 지적이 하나라도 있을 때 true 다. 지적이 없어도 돌린다 (요약과 판정).
 * 성공한 리뷰어(재리뷰면 재리뷰 에이전트)가 있을 때만 부른다.
 */
export async function finalizeReview(
  bundle: ContextBundle,
  deps: FlowDeps,
  input: {
    findings: readonly FinalFinding[];
    summaries: readonly AgentSummary[];
    previous: readonly PreviousOutcome[];
    existingThreads: readonly PreviousThread[];
    selection: ResultBundle['selection'];
    /** 마무리 전에 이미 아는 알림 (실패한 리뷰어, 읽지 않은 diff 등). 판정의 근거가 되는 사실이다. */
    notes: readonly Note[];
    /** 판정을 막는 이전 must(버그) 스레드의 지적 ID. */
    blockingPrevious: readonly string[];
  },
): Promise<FinalizeResult> {
  const { findings } = input;
  const fail = (failure: string): FinalizeResult => {
    deps.log(`마무리: 실패 (${failure}). 줄이 겹치는 지적만 합칩니다.`);
    const consolidated = applyLimits(
      consolidateByLocation(findings, input.existingThreads),
      bundle.config,
    );
    deps.log(`지적 처리: ${countDispositions(consolidated)}`);
    return { findings: consolidated, decision: null, incomplete: true, failure };
  };

  const orchestrator = enabledAgent(bundle, 'orchestrator');
  if (orchestrator === null) return fail('오케스트레이터가 꺼져 있음');
  if (deps.signal.aborted) return fail('전체 제한 시간에 닿음');

  const prompt = buildFinalizePrompt({
    agent: orchestrator,
    bundle,
    diff: deps.diff,
    findings,
    summaries: input.summaries,
    selection: input.selection,
    records: deps.runner.records(),
    existingThreads: input.existingThreads,
    previous: input.previous,
    notes: input.notes,
    blockingPrevious: input.blockingPrevious.length,
  });
  const outcome = await deps.runner.run({
    agent: orchestrator,
    label: 'orchestrator-finalize',
    systemPrompt: prompt.systemPrompt,
    prompt: deps.redact(prompt.prompt),
    schema: FinalizeOutputSchema,
    mcpServers: [],
    deep: findings.length > 0,
  });
  if (outcome.status !== 'ok') return fail(failureReason(outcome.record));

  const output = outcome.output;
  const existing = new Map(
    input.existingThreads.map((thread) => [thread.marker.id, thread.marker.severity]),
  );
  const { kept, unread } = readDecisions({
    decisions: output.findings,
    findings,
    existing,
    diff: deps.diff,
    toolInputs: outcome.toolInputs,
  });
  if (unread.length > 0) {
    const ids = unread.map((decision) => decision.ids[0] ?? '?').join(', ');
    deps.log(`마무리: 파일을 읽지 않고 답한 항목 ${unread.length}건은 쓰지 않습니다 (${ids}).`);
  }
  const settled = applyLimits(
    applyFinalize({ findings, decisions: kept, existing, profile: outcome.profile }),
    bundle.config,
  );
  deps.log(
    `마무리: 성공 (${outcome.profile}), ${describeFinalized(findings.length, settled)}, ${describeWork(outcome)}`,
  );
  for (const finding of settled) {
    if (finding.disposition !== 'dropped') continue;
    const detail =
      finding.failedChecks.length > 0
        ? ` (${finding.failedChecks.join(', ')})`
        : finding.duplicateOf === null
          ? ''
          : ` (${finding.duplicateOf})`;
    const note = finding.verification.reason ?? '';
    deps.log(
      `  ${finding.id} 버림: ${finding.dispositionReason ?? 'dropped'}${detail}${note === '' ? '' : ` — ${note.slice(0, 120)}`}`,
    );
  }
  deps.log(`지적 처리: ${countDispositions(settled)}`);

  return {
    findings: settled,
    decision: {
      summary: output.summary,
      verdict: output.verdict,
      verdictReason: output.verdictReason.trim(),
      risk: normalizeRisk(output.risk),
      humanReview: output.humanReview,
    },
    incomplete: countUnconsolidated(settled) > 0,
    failure: null,
  };
}

function countDispositions(findings: readonly FinalFinding[]): string {
  if (findings.length === 0) return '지적 없음';
  const counts = new Map<string, number>();
  for (const finding of findings) {
    const label =
      finding.dispositionReason === null
        ? finding.disposition
        : `${finding.disposition}(${finding.dispositionReason})`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts].map(([label, count]) => `${label} ${count}`);
  return `${findings.length}건 — ${parts.join(', ')}`;
}

/** 마무리 로그의 건수. 예: `지적 7건 → 게시 4건, 중복 2건, 체크 실패 1건 (unguarded), 분류 바뀜 1건`. */
function describeFinalized(total: number, findings: readonly FinalFinding[]): string {
  const kept = findings.filter((finding) => finding.disposition !== 'dropped');
  const duplicates = findings.filter(
    (finding) =>
      finding.dispositionReason === 'duplicate' ||
      finding.dispositionReason === 'duplicate_existing',
  ).length;
  const failed = findings.filter((finding) => finding.dispositionReason === 'check_failed');
  const failedChecks = [...new Set(failed.flatMap((finding) => finding.failedChecks))];
  const changed = kept.filter((finding) => finding.severity !== finding.originalSeverity).length;
  const unhandled = countUnconsolidated(findings);
  const parts = [`게시 ${kept.length}건`];
  if (duplicates > 0) parts.push(`중복 ${duplicates}건`);
  if (failed.length > 0) parts.push(`체크 실패 ${failed.length}건 (${failedChecks.join(', ')})`);
  if (changed > 0) parts.push(`분류 바뀜 ${changed}건`);
  if (unhandled > 0) parts.push(`다루지 않음 ${unhandled}건`);
  return `지적 ${total}건 → ${parts.join(', ')}`;
}

/**
 * 성공한 실행이 얼마나 일했는지 로그에 붙이는 말. 예: `도구 호출 12회, 41초`.
 *
 * 리뷰어가 저장소를 읽지 않고 diff 만 보고 끝냈는지를 로그에서 알아보려는 것이다.
 * 실제로 그런 실행은 도구 호출이 0~2회였고 10여 초 만에 끝났다.
 * 실행 기록(트랜스크립트)은 아티팩트라 저장 한도가 차면 남지 않는다. 로그는 남는다.
 */
export function describeWork(outcome: {
  toolInputs: readonly string[];
  record: AgentRunRecord;
}): string {
  return `도구 호출 ${outcome.toolInputs.length}회, ${Math.round(outcome.record.durationMs / 1000)}초`;
}

/** 로그와 알림에 쓰는 실패 사유. 마지막으로 실패한 시도의 것이다. */
export function failureReason(record: AgentRunRecord): string {
  const attempt = record.attempts.findLast((item) => item.status !== 'ok');
  if (attempt === undefined) return '시도할 수 있는 프로필이 없음';
  return attempt.message === null || attempt.message === ''
    ? `${attempt.reason ?? 'error'}`
    : `${attempt.reason ?? 'error'}: ${attempt.message}`;
}

const MAX_LISTED_FILES = 5;

/**
 * 결과에 붙이는 알림. 순서는 고정이다.
 * finalize 가 null 이면 마무리 알림을 넣지 않는다 (마무리 전이거나, 성공한 리뷰어가 없어 돌리지 않았다).
 */
export function collectNotes(input: {
  bundle: ContextBundle;
  deps: FlowDeps;
  records: readonly AgentRunRecord[];
  /** 오케스트레이터가 고르지 못해 모두 실행한 후보의 이름. 선별이 실패하지 않았으면 null. */
  selectionFallback: readonly string[] | null;
  /** 보충 리뷰 뒤에도 리뷰하지 못한 파일 (full.ts, rereview.ts). */
  unreadDiffs: readonly string[];
  finalize: FinalizeResult | null;
}): Note[] {
  const { bundle, deps } = input;
  const notes: Note[] = [];

  const failed = failedReviewAgents(input.records);
  if (failed.length > 0) {
    // 실패 사유는 적지 않는다. 리뷰이가 할 일이 없는 말이고, 로그(`  <이름>: 실패 (…)`)와 보고서의 에이전트 표에 있다.
    const names = failed.map((record) => `\`${record.agent}\``).join(', ');
    notes.push({
      kind: 'partial_failure',
      message: `${names} 리뷰어 실행 실패로 해당 관점의 검토가 빠짐.`,
    });
  }
  if (input.unreadDiffs.length > 0) {
    notes.push({
      kind: 'diff_unread',
      message: `리뷰하지 못한 파일이 ${input.unreadDiffs.length}개 있음: ${describeUnread(input.unreadDiffs)}. 사람이 따로 보는 것이 좋음.`,
    });
  }
  if (input.selectionFallback !== null) {
    notes.push({
      kind: 'selection_fallback',
      message: `오케스트레이터가 리뷰어를 고르지 못해 후보를 모두 실행했습니다: ${input.selectionFallback.join(', ')}.`,
    });
  }
  if (deps.signal.aborted) {
    notes.push({
      kind: 'deadline',
      message: `시간 제한(${bundle.config.limits.totalTimeoutMinutes}분)에 걸려 리뷰를 끝까지 하지 못함. 그때까지 본 내용만 포함함.`,
    });
  }
  if (bundle.mode === 'rereview') {
    const incremental = bundle.previous.incremental;
    if (incremental === null || incremental.status !== 'ok') {
      const why =
        incremental?.status === 'diverged'
          ? 'force-push 나 rebase 로 이력이 바뀌어서'
          : '지난 리뷰의 커밋과 비교하지 못해서';
      notes.push({
        kind: 'incremental_unavailable',
        message: `${why}, 지난 리뷰 이후에 바뀐 것만 따로 보지 못함. PR 전체를 다시 봄.`,
      });
    } else if (incremental.truncated) {
      notes.push({
        kind: 'incremental_truncated',
        message:
          '지난 리뷰 이후 바뀐 파일이 너무 많아 일부만 받았습니다. 빠진 파일은 전체 diff 로 봤습니다.',
      });
    }
    // 재리뷰는 스레드만 다시 본다. 판정 근거가 "이전 지적이 모두 해결됐다"고 말해도 본문 목록의 지적은 그 안에 없다.
    // 실제 PR 에서 상한으로 본문에 내린 지적 4건이 재리뷰 글에서 말없이 사라졌다 (2026-12-10).
    const unchecked = [
      ...uncheckedListed(bundle.previous.reviews, bundle.previous.threads).values(),
    ];
    if (unchecked.length > 0) {
      const bySeverity = SEVERITIES.flatMap((severity) => {
        const count = unchecked.filter((value) => value === severity).length;
        return count === 0 ? [] : [`${SEVERITY_NAME[severity]} ${count}건`];
      });
      notes.push({
        kind: 'previous_listed_unchecked',
        message: `지난 리뷰 본문에 목록으로만 적은 지적 ${unchecked.length}건(${bySeverity.join(', ')})은 줄 코멘트가 없어 재리뷰 대상에서 빠짐. 반영 여부는 지난 리뷰 본문에서 직접 확인해야 함.`,
      });
    }
  }
  const staleness = bundle.staleness;
  // 코드와 테스트가 겹칠 때만 알린다. 문서와 데이터(번역 파일 등)만 겹치면 리뷰한 동작은 그대로이고,
  // 내용이 부딪히면 git 충돌로 드러난다. 실제로 PR 마다 건드리는 Localizable.xcstrings 와 문서만 겹쳐
  // 승인과 함께 알림이 나왔고, 작성자는 그대로 머지했다 (2026-12-10).
  const overlappingCode =
    staleness === null || staleness.behindBy < 1
      ? []
      : staleness.overlappingFiles.filter((path) => promptPriority(path) < 2);
  if (staleness !== null && overlappingCode.length > 0) {
    const shown = overlappingCode
      .slice(0, MAX_LISTED_FILES)
      .map((path) => `\`${path}\``)
      .join(', ');
    const rest = overlappingCode.length - MAX_LISTED_FILES;
    // 승인과 함께 나와도 어긋나지 않게 쓴다. 리뷰를 다시 받으라는 말이 아니라 머지 전에 확인할 일이다.
    notes.push({
      kind: 'behind_base',
      message:
        `base 브랜치가 ${staleness.behindBy}커밋 앞서 있고, 그중에 이 PR 과 같은 코드 파일을 바꾼 것이 있음: ` +
        `${shown}${rest > 0 ? ` 외 ${rest}개` : ''}. 머지하기 전에 base 를 반영해서 함께 동작하는지 확인해야 함.`,
    });
  }
  notes.push(...deps.knowledge.notes());
  const finalize = input.finalize;
  if (finalize !== null && finalize.failure !== null) {
    notes.push({
      kind: 'finalize_incomplete',
      // 사유는 로그(`마무리: 실패 (…)`)에 있다.
      message: '지적 재확인에 실패해 줄이 겹치는 지적만 하나로 합침.',
    });
  } else if (finalize !== null) {
    const unhandled = countUnconsolidated(finalize.findings);
    if (unhandled > 0) {
      notes.push({
        kind: 'finalize_incomplete',
        message: `지적 ${unhandled}건은 재확인 없이 포함함.`,
      });
    }
  }
  return notes;
}

/**
 * 리뷰의 결론을 낸다: 알림, 상태(decideStatus), 요약(composeSummary), 판정(settleVerdict).
 * 판정은 오케스트레이터의 것(finalize.decision)이고, 코드는 사실에 맞춰 내리기만 한다.
 * finalize 가 null 이면 마무리를 돌리지 않은 것이다 (성공한 리뷰어가 없음). 판정은 settleVerdict 가 대신 정한다.
 */
export function concludeReview(
  bundle: ContextBundle,
  deps: FlowDeps,
  input: {
    findings: readonly FinalFinding[];
    finalize: FinalizeResult | null;
    summaries: readonly AgentSummary[];
    selection: ResultBundle['selection'];
    selectionFallback: readonly string[] | null;
    unreadDiffs: readonly string[];
    previous: readonly PreviousOutcome[];
    discarded: ResultBundle['discarded'];
    metaAdvice: string | null;
    reviewersSucceeded: number;
    /** 판정을 막는 이전 must(버그) 스레드의 지적 ID (previous.ts 의 unresolvedPreviousMust 결과의 marker.id). */
    blockingPrevious: readonly string[];
  },
): FlowOutcome {
  const { findings, finalize } = input;
  const records = deps.runner.records();
  const notes = collectNotes({
    bundle,
    deps,
    records,
    selectionFallback: input.selectionFallback,
    unreadDiffs: input.unreadDiffs,
    finalize,
  });
  const status = decideStatus({
    records,
    deadlineReached: deps.signal.aborted,
    knowledgeUnavailable: deps.knowledge.notes().length > 0,
    finalizeIncomplete: finalize?.incomplete ?? false,
    diffUnread: input.unreadDiffs.length > 0,
  });
  const decision = finalize?.decision ?? null;
  const summary = composeSummary({
    mode: bundle.mode,
    finalSummary: decision?.summary ?? null,
    summaries:
      decision === null
        ? input.summaries
        : [
            ...input.summaries,
            { agent: 'orchestrator', summary: '', humanReview: decision.humanReview },
          ],
    files: bundle.files,
    findings,
    outcomes: input.previous,
    selfResolvedMust: selfResolvedMust(bundle.previous.threads, input.previous, bundle.pr.author),
    blockingPrevious: input.blockingPrevious,
    config: bundle.config,
  });
  const proposed = decision?.verdict ?? null;
  const risk = decision?.risk ?? null;
  const settled = settleVerdict({
    proposed,
    findings,
    blockingPrevious: input.blockingPrevious,
    status,
    reviewersSucceeded: input.reviewersSucceeded,
    risk: risk?.level ?? null,
    config: bundle.config,
  });
  if (risk !== null) {
    // 영역 이름은 모델의 글이다. 로그에는 단계만 남긴다. 이름과 근거는 결과와 본문에 있다.
    const areas = risk.factors.map((factor) => factor.level).join(', ');
    deps.log(`위험도: ${risk.level}${areas === '' ? '' : ` (영역 ${areas})`}`);
  }
  deps.log(
    `결론: ${status}, 오케스트레이터 판정 ${proposed ?? '없음'}, 게시 판정 ${settled.verdict}` +
      `${settled.cap === null ? '' : ` (${settled.cap})`}${describeBlockingPrevious(input.blockingPrevious.length)}`,
  );
  return {
    status,
    verdict: settled.verdict,
    proposedVerdict: proposed,
    verdictCap: settled.cap,
    verdictReason: decision?.verdictReason ?? '',
    risk,
    selection: input.selection,
    overview: summary.overview,
    notes,
    humanReview: summary.humanReview,
    findings: [...findings],
    discarded: input.discarded,
    previous: [...input.previous],
    metaAdvice: input.metaAdvice,
  };
}

/** 결론 로그에 붙이는 말. 새 지적 없이 판정이 막혔을 때 그 이유가 로그에 남게 한다. */
function describeBlockingPrevious(count: number): string {
  return count > 0 ? `, 끝나지 않은 이전 버그 지적 ${count}건` : '';
}

/**
 * 중복으로 가리킬 수 있는 이 봇의 이전 스레드: 끝나지 않은 것(isPending)과, 닫혔지만 outdated 가 아닌 것.
 * settledThreadIds 는 이번 회차에 끝난 것으로 판정된 스레드다. 게시 단계가 닫으므로 뺀다.
 */
export function existingThreadsFor(
  bundle: ContextBundle,
  settledThreadIds: ReadonlySet<string> = new Set(),
): PreviousThread[] {
  return bundle.previous.threads.filter(
    (thread) =>
      !settledThreadIds.has(thread.threadId) &&
      (isPending(thread, bundle.pr.author) || !thread.isOutdated),
  );
}
