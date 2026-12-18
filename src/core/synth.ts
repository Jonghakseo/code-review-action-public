import { type AnchorClaim, isSuggestionCommittable } from './anchor.ts';
import { findingId } from './ids.ts';
import {
  cleanFindingBody,
  cleanFindingTitle,
  FINDING_CHECKS,
  type FinalizeOutput,
  type FindingCheck,
  type NormalizedFinding,
  normalizeRawFinding,
  type RawFinding,
  REQUIRED_CHECKS,
} from './schema/agent-io.ts';
import type { Anchor, DiscardedFinding, FinalFinding, PreviousThread } from './schema/bundle.ts';
import { SEVERITY_RANK, type Severity } from './schema/common.ts';
import type { Config } from './schema/config.ts';

/**
 * 합성. 리뷰어들이 낸 지적을 게시할 목록으로 만든다.
 *
 * 중복 정리와 확인은 오케스트레이터(모델)가 하고, 그 결과를 지적에 반영하는 규칙과 개수 상한은 여기서 코드로 집행한다.
 * 모델은 지적 ID 로만 가리킨다. 위치를 새로 만들지 못하고, 체크리스트의 답을 어떻게 쓸지도 바꾸지 못한다.
 * 모두 순수 함수이고, 같은 입력에는 같은 출력을 낸다.
 *
 * 지적은 버려도 목록에서 지우지 않는다. disposition 을 dropped 로 바꾸고 이유를 적는다.
 * 보고서(report.md)에서 무엇이 왜 빠졌는지 볼 수 있어야 프롬프트와 기준을 고칠 수 있다.
 * 한 번 dropped 가 된 지적은 뒤 단계가 건드리지 않는다.
 *
 * 흐름: buildFindings → (오케스트레이터 마무리) → applyFinalize → applyLimits
 * 마무리가 실패했으면: buildFindings → consolidateByLocation → applyLimits
 * 판정과 요약은 summary.ts, 재리뷰의 이전 지적 판정은 previous.ts 에 있다.
 */

/**
 * 지적의 정렬 순서. 상한을 적용할 때 "앞에서부터 남긴다"의 기준이다.
 * 심각도가 무거운 순 → 확인됨(confirmed) 우선 → 경로 → 줄 → ID.
 * 경로와 줄은 앵커가 있으면 앵커의 것, 없으면 claimed 의 것이다.
 */
export function compareFindings(a: FinalFinding, b: FinalFinding): number {
  const pa = sortPosition(a);
  const pb = sortPosition(b);
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    confirmedRank(a) - confirmedRank(b) ||
    compareStrings(pa.path, pb.path) ||
    pa.line - pb.line ||
    compareStrings(a.id, b.id)
  );
}

function confirmedRank(finding: FinalFinding): number {
  return finding.verification.status === 'confirmed' ? 0 : 1;
}

function sortPosition(finding: FinalFinding): { path: string; line: number } {
  const { anchor, claimed } = finding;
  if (anchor.kind === 'line') return { path: anchor.path, line: anchor.startLine };
  if (anchor.kind === 'file') return { path: anchor.path, line: claimed.startLine };
  return { path: claimed.path, line: claimed.startLine };
}

// 로캘에 따라 결과가 달라지지 않도록 코드 단위로 비교한다.
function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortFindings(findings: readonly FinalFinding[]): FinalFinding[] {
  return [...findings].sort(compareFindings);
}

/**
 * 정규화된 지적 하나를 FinalFinding 으로 만든다. 처음 상태는 다음과 같다.
 *
 * - id: findingId(headSha, reviewer, claimed 위치, category, title)
 * - sources: [reviewer]
 * - severity = originalSeverity = finding.severity
 * - verification: skipped (오케스트레이터가 다루기 전에는 "확인하지 못함"이다), checks: null, failedChecks: []
 * - suggestionCommittable: isSuggestionCommittable(anchor, suggestion)
 * - disposition: anchor.kind 가 line → inline, file → file, none → summary(unanchored)
 */
export function createFinding(input: {
  finding: NormalizedFinding;
  anchor: Anchor;
  reviewer: string;
  profile: string;
  family: string;
  headSha: string;
}): FinalFinding {
  const { finding, anchor, reviewer } = input;
  return {
    id: findingId({
      headSha: input.headSha,
      reviewer,
      path: finding.path,
      side: finding.side,
      startLine: finding.startLine,
      endLine: finding.endLine,
      category: finding.category,
      title: finding.title,
    }),
    reviewer,
    sources: [reviewer],
    profile: input.profile,
    family: input.family,
    title: finding.title,
    severity: finding.severity,
    originalSeverity: finding.severity,
    category: finding.category,
    body: finding.body,
    suggestion: finding.suggestion,
    suggestionCommittable: isSuggestionCommittable(anchor, finding.suggestion),
    evidence: finding.evidence,
    rule: finding.rule,
    claimed: {
      path: finding.path,
      side: finding.side,
      startLine: finding.startLine,
      endLine: finding.endLine,
      quote: finding.quote,
    },
    anchor,
    verification: { status: 'skipped', reason: null, profile: null },
    checks: null,
    failedChecks: [],
    disposition: anchor.kind === 'line' ? 'inline' : anchor.kind === 'file' ? 'file' : 'summary',
    dispositionReason: anchor.kind === 'none' ? 'unanchored' : null,
    duplicateOf: null,
  };
}

/** 리뷰어(또는 재리뷰 에이전트) 한 명이 낸 지적들. */
export type ReviewerFindings = {
  reviewer: string;
  /** 그 리뷰어가 실행된 백엔드 프로필과 계열. */
  profile: string;
  family: string;
  findings: readonly RawFinding[];
};

/**
 * 모델 출력을 지적 목록으로 만든다.
 *
 * outputs 를 주어진 순서대로, 각 출력의 지적을 나온 순서대로 본다.
 * 1. normalizeRawFinding 으로 다듬는다. 실패하면 discarded 에 사유와 함께 넣는다.
 * 2. resolveAnchor 로 위치를 대조하고 createFinding 으로 만든다.
 * 3. 같은 ID 가 이미 있으면 (같은 리뷰어가 같은 위치·분류·제목으로 다시 낸 것) discarded 에 넣는다.
 *    결과의 ID 는 서로 다르다.
 *
 * @param resolveAnchor 위치 대조 함수. 부르는 쪽이 필요한 파일 내용을 미리 읽어
 *   findChangedFile 과 resolveAnchor(anchor.ts)로 만든다. 이 함수는 I/O 를 하지 않는다.
 */
export function buildFindings(input: {
  outputs: readonly ReviewerFindings[];
  headSha: string;
  resolveAnchor: (claim: AnchorClaim) => Anchor;
}): { findings: FinalFinding[]; discarded: DiscardedFinding[] } {
  const byId = new Map<string, FinalFinding>();
  const discarded: DiscardedFinding[] = [];
  for (const output of input.outputs) {
    for (const raw of output.findings) {
      const normalized = normalizeRawFinding(raw);
      if (!normalized.ok) {
        discarded.push({ reviewer: output.reviewer, title: raw.title, reason: normalized.reason });
        continue;
      }
      const { finding } = normalized;
      const created = createFinding({
        finding,
        anchor: input.resolveAnchor({
          path: finding.path,
          side: finding.side,
          startLine: finding.startLine,
          endLine: finding.endLine,
          quote: finding.quote,
        }),
        reviewer: output.reviewer,
        profile: output.profile,
        family: output.family,
        headSha: input.headSha,
      });
      if (byId.has(created.id)) {
        discarded.push({
          reviewer: output.reviewer,
          title: finding.title,
          reason: '같은 리뷰어가 같은 지적을 다시 냄',
        });
        continue;
      }
      byId.set(created.id, created);
    }
  }
  return { findings: sortFindings([...byId.values()]), discarded };
}

export type FinalizeDecision = FinalizeOutput['findings'][number];

/**
 * 오케스트레이터의 마무리 출력을 지적 목록에 반영한다.
 *
 * decisions 를 나온 순서대로 본다. 항목마다:
 * 1. 첫 ID 가 대표다. 첫 ID 가 findings 에 없거나 앞 항목이 이미 다뤘으면 그 항목을 통째로 버린다
 *    (나머지 ID 는 다뤄지지 않은 채 남는다). 항목의 제목, 본문, 체크, suggestionOk 는 첫 ID 의 지적을 두고 쓴 것이라,
 *    다른 지적을 대표로 올리면 확인하지 않은 지적의 suggestion 이 "바로 적용" 블록으로 나간다.
 *    나머지 ID 중 findings 에 없는 것과 앞 항목이 이미 다룬 것은 뺀다.
 * 2. 대표가 아닌 지적: dropped(duplicate, duplicateOf = 대표 ID), verification.status = not_required.
 *    대표의 sources 에 그 지적의 reviewer 를 더한다 (대표의 reviewer 가 맨 앞, 나머지는 이름순, 중복 없이).
 * 3. 대표에 checks 와 verification.reason(= note 의 앞뒤 공백을 뗀 것. 비면 null), verification.profile 을 채운다.
 *    최종 심각도는 항목의 severity 다. 단 must 인데 pathTraced 가 거짓이면 should 다
 *    (버그라고 부르려면 일어나는 경로를 확인했어야 한다). 그리고:
 *    a. duplicateOf 가 existing 에 있고 그 스레드의 심각도가 최종 심각도보다 가볍지 않으면
 *       dropped(duplicate_existing, duplicateOf = 그 ID), status = not_required.
 *       스레드가 더 가벼우면 duplicateOf 를 무시하고 b 로 간다 (닫힌 nit 스레드의 "중복"으로 새 버그가 사라지지 않게 한다).
 *       existing 에 없는 값도 무시한다 (모델이 지어낸 ID).
 *    b. 아니고 REQUIRED_CHECKS 중 거짓이 있으면 dropped(check_failed), status = refuted,
 *       failedChecks = 거짓인 필수 항목 (FINDING_CHECKS 순).
 *    c. 통과하면 status = confirmed, severity = 최종 심각도. must 를 should 로 낮췄으면 failedChecks = ['pathTraced'].
 *       title, body 가 null 이 아니고 다듬은 뒤 비어 있지 않으면 그것으로 바꾼다 (normalizeRawFinding 과 같은 규칙).
 *       suggestionOk 가 false 면 suggestion 을 null, suggestionCommittable 을 false 로 한다.
 * 4. 어느 항목도 다루지 않은 지적은 그대로 둔다 (verification.status 는 skipped).
 *
 * originalSeverity 는 바꾸지 않는다. 결과는 compareFindings 순이다. 순수 함수다.
 */
export function applyFinalize(input: {
  findings: readonly FinalFinding[];
  decisions: readonly FinalizeDecision[];
  /** 중복으로 가리킬 수 있는 기존 스레드의 지적 ID → 그 스레드 마커의 심각도. */
  existing: ReadonlyMap<string, Severity>;
  /** 마무리를 돌린 백엔드 프로필. */
  profile: string;
}): FinalFinding[] {
  const byId = new Map(input.findings.map((finding) => [finding.id, finding]));
  const handled = new Set<string>();
  for (const decision of input.decisions) {
    const [firstId, ...restIds] = decision.ids;
    const first = firstId === undefined ? undefined : byId.get(firstId);
    if (first === undefined || handled.has(first.id)) continue;
    handled.add(first.id);
    const others: FinalFinding[] = [];
    for (const id of restIds) {
      const finding = byId.get(id);
      if (finding === undefined || handled.has(id)) continue;
      handled.add(id);
      others.push(finding);
    }

    let rep = first;
    for (const other of others) {
      byId.set(other.id, {
        ...drop(other, 'duplicate', first.id),
        verification: { status: 'not_required', reason: null, profile: null },
      });
      rep = { ...rep, sources: mergeSources(rep, other.reviewer) };
    }
    byId.set(rep.id, decide(rep, decision, input));
  }
  return sortFindings([...byId.values()]);
}

/** 대표 지적 하나에 마무리 항목을 적용한다 (applyFinalize 의 3번). */
function decide(
  finding: FinalFinding,
  decision: FinalizeDecision,
  context: { existing: ReadonlyMap<string, Severity>; profile: string },
): FinalFinding {
  const note = decision.note.trim();
  const checked: FinalFinding = { ...finding, checks: { ...decision.checks } };
  const verification = (status: FinalFinding['verification']['status']) => ({
    status,
    reason: note === '' ? null : note,
    profile: context.profile,
  });

  const untraced = isUntraced(decision);
  const severity = untraced ? 'should' : decision.severity;

  const existing = acceptedDuplicateOf(decision, context.existing);
  if (existing !== null) {
    return {
      ...drop(checked, 'duplicate_existing', existing),
      verification: verification('not_required'),
    };
  }

  const failedRequired = FINDING_CHECKS.filter(
    (check) => isRequiredCheck(check) && !decision.checks[check],
  );
  if (failedRequired.length > 0) {
    return {
      ...drop(checked, 'check_failed', null),
      verification: verification('refuted'),
      failedChecks: failedRequired,
    };
  }

  const title = decision.title === null ? '' : cleanFindingTitle(decision.title);
  const body = decision.body === null ? '' : cleanFindingBody(decision.body);
  return {
    ...checked,
    verification: verification('confirmed'),
    severity,
    failedChecks: untraced ? ['pathTraced'] : [],
    title: title === '' ? finding.title : title,
    body: body === '' ? finding.body : body,
    ...(decision.suggestionOk ? {} : { suggestion: null, suggestionCommittable: false }),
  };
}

/** must 인데 일어나는 경로를 확인하지 않았다. 최종 심각도는 should 다 (applyFinalize 의 3번). */
function isUntraced(decision: FinalizeDecision): boolean {
  return decision.severity === 'must' && !decision.checks.pathTraced;
}

/**
 * 마무리 항목의 duplicateOf 를 받아들이면 그 ID, 아니면 null (applyFinalize 의 3a).
 * existing 에 있고 그 스레드의 심각도가 최종 심각도보다 가볍지 않아야 받아들인다.
 * coverage.ts 의 readDecisions 도 이 규칙을 쓴다: 받아들여지는 중복만 파일을 읽었는지 검산하지 않는다.
 */
export function acceptedDuplicateOf(
  decision: FinalizeDecision,
  existing: ReadonlyMap<string, Severity>,
): string | null {
  const id = decision.duplicateOf;
  const threadSeverity = id === null ? undefined : existing.get(id);
  if (id === null || threadSeverity === undefined) return null;
  const severity = isUntraced(decision) ? 'should' : decision.severity;
  return SEVERITY_RANK[threadSeverity] <= SEVERITY_RANK[severity] ? id : null;
}

function isRequiredCheck(check: FindingCheck): boolean {
  return (REQUIRED_CHECKS as readonly FindingCheck[]).includes(check);
}

/**
 * 오케스트레이터의 마무리가 실패했을 때만 쓰는 정리. 위치만 본다. 뜻은 보지 않는다.
 * 정리 없이 리뷰어의 지적을 그대로 실으면 같은 문제가 리뷰어 수만큼 달리고, 이미 단 스레드 위에 다시 달린다.
 *
 * 줄 범위는 [anchor.startLine, anchor.line], 스레드는 [startLine ?? line, line]. "겹친다" = 같은 줄이 하나라도 있다.
 * 1. 기존 스레드와 겹침. 지적의 앵커가 line 이고, threads 중에 경로와 쪽이 같고 line 이 null 이 아닌 줄 스레드와 줄 범위가 겹치며,
 *    지적의 심각도가 그 스레드보다 무겁지 않으면 dropped(duplicate_existing, duplicateOf = 그 스레드의 지적 ID).
 *    여럿이면 threads 순서로 첫 스레드.
 * 2. 서로 겹침. 남은 지적을 compareFindings 순으로 보며 대표 목록을 만든다. 앵커가 line 인 지적이 어떤 대표와
 *    경로·쪽이 같고 줄 범위가 겹치면 dropped(duplicate, duplicateOf = 대표 ID), 대표의 sources 에 더한다. 대표끼리만 비교한다.
 * 앵커가 line 이 아닌 지적과 이미 버려진 지적은 건드리지 않는다. verification 은 바꾸지 않는다 (skipped 그대로).
 * 결과는 compareFindings 순이다. 순수 함수다.
 */
export function consolidateByLocation(
  findings: readonly FinalFinding[],
  threads: readonly PreviousThread[],
): FinalFinding[] {
  const result: FinalFinding[] = [];
  const reps: FinalFinding[] = [];
  for (const finding of sortFindings(findings)) {
    const range = lineSpan(finding);
    if (range === null || finding.disposition === 'dropped') {
      result.push(finding);
      continue;
    }
    const thread = threads.find(
      (candidate) =>
        candidate.subject === 'line' &&
        candidate.line !== null &&
        candidate.path === range.path &&
        candidate.side === range.side &&
        overlaps(range, { start: candidate.startLine ?? candidate.line, end: candidate.line }) &&
        SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[candidate.marker.severity],
    );
    if (thread !== undefined) {
      result.push(drop(finding, 'duplicate_existing', thread.marker.id));
      continue;
    }
    const repIndex = reps.findIndex((rep) => {
      const other = lineSpan(rep);
      return (
        other !== null &&
        other.path === range.path &&
        other.side === range.side &&
        overlaps(range, other)
      );
    });
    const rep = reps[repIndex];
    if (rep === undefined) {
      reps.push(finding);
      continue;
    }
    reps[repIndex] = { ...rep, sources: mergeSources(rep, finding.reviewer) };
    result.push(drop(finding, 'duplicate', rep.id));
  }
  return sortFindings([...result, ...reps]);
}

type LineSpan = { path: string; side: PreviousThread['side']; start: number; end: number };

function lineSpan(finding: FinalFinding): LineSpan | null {
  const { anchor } = finding;
  if (anchor.kind !== 'line') return null;
  return { path: anchor.path, side: anchor.side, start: anchor.startLine, end: anchor.line };
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/** 오케스트레이터가 다루지 않은 지적 수: 버려지지 않았고 verification.status 가 skipped. */
export function countUnconsolidated(findings: readonly FinalFinding[]): number {
  return findings.filter(
    (finding) => finding.disposition !== 'dropped' && finding.verification.status === 'skipped',
  ).length;
}

/** 대표의 reviewer 가 맨 앞, 나머지는 이름순, 중복 없이. */
function mergeSources(rep: FinalFinding, reviewer: string): string[] {
  const others = new Set([...rep.sources, reviewer]);
  others.delete(rep.reviewer);
  return [rep.reviewer, ...[...others].sort(compareStrings)];
}

function drop(
  finding: FinalFinding,
  reason: 'duplicate' | 'duplicate_existing' | 'check_failed',
  duplicateOf: string | null,
): FinalFinding {
  return { ...finding, disposition: 'dropped', dispositionReason: reason, duplicateOf };
}

/**
 * 개수 상한을 적용한다. 버려지지 않은 지적을 compareFindings 순으로 본다.
 *
 * 1. nit 상한. 심각도가 nit 인 지적을 disposition 과 상관없이 순서대로 세어,
 *    `limits.maxNit` 번째까지는 그대로 둔다. 그 뒤의 nit 중 disposition 이 inline 이나 file 인 것은
 *    summary(cap) 로 내린다. 이미 summary 인 것은 그대로 둔다.
 * 2. 전체 상한. 1번을 거친 뒤 disposition 이 inline 이나 file 인 지적을 순서대로 세어,
 *    `limits.maxInlineComments` 번째까지는 그대로 둔다. 그 뒤의 것은 summary(cap) 로 내린다.
 *
 * 처음부터 summary(unanchored)였던 지적의 dispositionReason 은 바꾸지 않는다. 결과는 compareFindings 순이다.
 */
export function applyLimits(findings: readonly FinalFinding[], config: Config): FinalFinding[] {
  const { maxNit, maxInlineComments } = config.limits;
  const counts = { nit: 0, posted: 0 };
  const result: FinalFinding[] = [];
  for (const finding of sortFindings(findings)) {
    if (finding.disposition === 'dropped') {
      result.push(finding);
      continue;
    }
    let next = finding;
    if (next.severity === 'nit') {
      counts.nit += 1;
      if (counts.nit > maxNit) next = toCapped(next);
    }
    if (next.disposition === 'inline' || next.disposition === 'file') {
      counts.posted += 1;
      if (counts.posted > maxInlineComments) next = toCapped(next);
    }
    result.push(next);
  }
  return result;
}

/** 인라인·파일 코멘트를 요약으로 내린다. 이미 요약인 지적은 사유를 그대로 둔다. */
function toCapped(finding: FinalFinding): FinalFinding {
  if (finding.disposition !== 'inline' && finding.disposition !== 'file') return finding;
  return { ...finding, disposition: 'summary', dispositionReason: 'cap' };
}
