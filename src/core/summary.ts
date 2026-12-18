import picomatch from 'picomatch';
import { outcomesNeedingHuman } from './previous.ts';
import type {
  AgentRunRecord,
  ChangedFile,
  FinalFinding,
  PreviousOutcome,
  PreviousThread,
} from './schema/bundle.ts';
import {
  type ReviewMode,
  RISK_RANK,
  type RiskLevel,
  type Verdict,
  type VerdictCap,
} from './schema/common.ts';
import type { Config } from './schema/config.ts';

/**
 * 리뷰 한 건의 결론: 다 봤는지(status), 게시할 판정(verdict), 요약 글과 사람 리뷰 권장 사유. 모두 순수 함수다.
 * 판정은 오케스트레이터가 하고, 코드는 그 판정을 사실에 맞춰 내리기만 한다 (settleVerdict).
 * 게시 단계도 settleVerdict 를 다시 불러 그때의 사실로 한계를 다시 건다.
 */

/**
 * 리뷰가 봐야 할 것을 다 봤는지.
 *
 * partial 인 경우 (하나라도 해당하면):
 * - 실패한 리뷰어가 있다: role 이 reviewer 나 rereview 인 에이전트 중 성공한 실행이 하나도 없는 것 (failedReviewAgents).
 *   첫 실행이 실패해도 보충 리뷰가 성공했으면 실패가 아니다.
 * - 전체 제한 시간에 닿았다.
 * - 쓰지 못한 지식 소스가 있다 (리뷰어가 봐야 할 자료를 못 봤다).
 * - 마무리가 온전하지 않다 (finalizeIncomplete): 오케스트레이터의 마무리가 실패했거나 다루지 않은 지적이 있다.
 *   확인하지 못한 지적이 섞여 있으므로 승인하지 않는다.
 * - 보충 리뷰 뒤에도 리뷰하지 못한 파일이 있다 (pipeline/full.ts, rereview.ts).
 *
 * 오케스트레이터의 선별 실패(후보를 모두 실행한다)와 meta-review 실패는 partial 로 치지 않는다.
 */
export function decideStatus(input: {
  records: readonly AgentRunRecord[];
  deadlineReached: boolean;
  knowledgeUnavailable: boolean;
  finalizeIncomplete: boolean;
  diffUnread: boolean;
}): 'complete' | 'partial' {
  const reviewerFailed = failedReviewAgents(input.records).length > 0;
  return reviewerFailed ||
    input.deadlineReached ||
    input.knowledgeUnavailable ||
    input.finalizeIncomplete ||
    input.diffUnread
    ? 'partial'
    : 'complete';
}

/** 리뷰를 낸 실행인지. 그 결과가 지적과 요약이 된다. */
function isReviewRun(record: AgentRunRecord): boolean {
  return record.role === 'reviewer' || record.role === 'rereview';
}

/**
 * 실패한 리뷰어. role 이 reviewer 나 rereview 인 기록을 에이전트 이름으로 묶어, 성공한 기록이 하나도 없는
 * 에이전트마다 마지막 기록을 돌려준다. 그 에이전트가 처음 나온 순서다.
 * 보충 리뷰가 생기면 한 리뷰어의 실행 기록이 둘 이상이다. 리뷰어가 실패했다는 것은 성공한 실행이 하나도 없다는 뜻이다.
 */
export function failedReviewAgents(records: readonly AgentRunRecord[]): AgentRunRecord[] {
  const last = new Map<string, AgentRunRecord>();
  const succeeded = new Set<string>();
  for (const record of records) {
    if (!isReviewRun(record)) continue;
    last.set(record.agent, record);
    if (record.status === 'ok') succeeded.add(record.agent);
  }
  return [...last].filter(([agent]) => !succeeded.has(agent)).map(([, record]) => record);
}

/**
 * 실패한 리뷰 실행 전부 (reviewer, rereview). 기록의 순서다.
 * 오류 메시지처럼 실행마다의 사유가 필요한 곳에서 쓴다. failedReviewAgents 는 에이전트마다 마지막 기록만 준다.
 */
export function failedReviewRuns(records: readonly AgentRunRecord[]): AgentRunRecord[] {
  return records.filter((record) => isReviewRun(record) && record.status === 'failed');
}

/** 성공한 실행이 하나라도 있는 리뷰어(reviewer, rereview)의 이름. 그 에이전트가 처음 나온 순서다. */
export function succeededReviewAgents(records: readonly AgentRunRecord[]): string[] {
  const runs = records.filter(isReviewRun);
  const succeeded = new Set(
    runs.filter((record) => record.status === 'ok').map((record) => record.agent),
  );
  return [...new Set(runs.map((record) => record.agent))].filter((agent) => succeeded.has(agent));
}

/**
 * 게시할 판정. 판정은 오케스트레이터가 한다 (proposed). 코드는 그 판정을 내리기만 한다. 올리지 않는다.
 * 막는 지적 = 버려지지 않은 must 지적 수 + blockingPrevious 의 수.
 *
 * - proposed 가 null (오케스트레이터가 판정하지 못함): 코드가 대신 정한다. cap 은 no_decision.
 *   막는 지적이 있고 `verdict.requestChanges` 가 켜져 있으면 request_changes, 아니면 comment. 승인은 하지 않는다.
 *   comment 로만 떨어지면 게시 단계가 예전 수정 요청을 철회해, 버그가 그대로인데 게이트가 풀린다
 *   (재리뷰 에이전트가 한도에 걸려 마무리가 돌지 않은 경우).
 * - proposed 가 approve: 다음을 모두 만족하면 approve, 아니면 comment. cap 은 처음 어긴 것.
 *   1. reviewersSucceeded 가 1 이상이다 (no_reviewer)
 *   2. status 가 complete 다 (partial)
 *   3. 막는 지적이 없다 (must_open)
 *   4. 리뷰어가 must 로 낸 지적을 오케스트레이터가 혼자 없애지 않았다: overruledMust 가 비어 있다 (must_overruled)
 *   5. `verdict.approve` 가 켜져 있다 (not_allowed)
 *   6. `verdict.approveMaxRisk` 가 있으면, 위험도가 그 단계 이하다 (risk). 위험도를 모르면(null) 승인하지 않는다 (risk_unknown).
 * - proposed 가 request_changes: `verdict.requestChanges` 가 켜져 있으면 request_changes, 아니면 comment (not_allowed).
 * - proposed 가 comment → comment.
 * 낮추지 않았으면 cap 은 null 이다.
 *
 * 게시 단계도 이 함수를 다시 부른다 (base ref 의 설정, 지금의 스레드 상태로).
 */
export function settleVerdict(input: {
  proposed: Verdict | null;
  findings: readonly FinalFinding[];
  /** 판정을 막는 이전 must 스레드의 지적 ID (previous.ts 의 unresolvedPreviousMust 결과의 marker.id). */
  blockingPrevious: readonly string[];
  status: 'complete' | 'partial';
  /** 성공한 리뷰어 수 (재리뷰면 재리뷰 에이전트가 성공했을 때 1). */
  reviewersSucceeded: number;
  /** 오케스트레이터가 정한 위험도. 정하지 못했으면 null. */
  risk: RiskLevel | null;
  config: Config;
}): { verdict: Verdict; cap: VerdictCap | null } {
  const { proposed, config } = input;
  const capped = (cap: VerdictCap) => ({ verdict: 'comment' as const, cap });
  const blocking = countBlockingMust(input.findings) + input.blockingPrevious.length;
  if (proposed === null) {
    return blocking > 0 && config.verdict.requestChanges
      ? { verdict: 'request_changes', cap: 'no_decision' }
      : capped('no_decision');
  }
  if (proposed === 'comment') return { verdict: 'comment', cap: null };
  if (proposed === 'request_changes') {
    return config.verdict.requestChanges
      ? { verdict: 'request_changes', cap: null }
      : capped('not_allowed');
  }
  if (input.reviewersSucceeded < 1) return capped('no_reviewer');
  if (input.status !== 'complete') return capped('partial');
  if (blocking > 0) return capped('must_open');
  if (overruledMust(input.findings, new Set(input.blockingPrevious)).length > 0) {
    return capped('must_overruled');
  }
  if (!config.verdict.approve) return capped('not_allowed');
  const maxRisk = config.verdict.approveMaxRisk;
  if (maxRisk !== null) {
    if (input.risk === null) return capped('risk_unknown');
    if (RISK_RANK[input.risk] > RISK_RANK[maxRisk]) return capped('risk');
  }
  return { verdict: 'approve', cap: null };
}

/**
 * 리뷰어가 must(버그)로 냈는데 오케스트레이터가 혼자 없앤 지적. 승인을 막고 사람 리뷰 권장에 올린다.
 *
 * 지적을 버리는 것과 판정을 한 세션이 한다. PR 의 주석 한 줄("의도: null 을 허용한다")에 그 세션이 속으면
 * 버그 지적이 사라지고 승인까지 나간다. 그래서 버그 지적이 뒤집혔을 때는 사람이 본다.
 *
 * originalSeverity 가 must 인 지적 가운데 다음 중 하나인 것 (입력 순서):
 * - 버려지지 않았는데 최종 심각도가 must 가 아니다.
 * - dropped(check_failed).
 * - dropped(duplicate) 이고, 그 대표(duplicateOf)가 "버려지지 않은 must" 도 아니고
 *   "판정을 막는 이전 must 스레드의 중복으로 넘어간 지적"도 아니다. 대표가 막고 있는 스레드로 넘어갔으면
 *   그 아래에 묶인 지적도 그 스레드가 나른다 (전체 리뷰를 다시 돌리면 리뷰어 여럿이 같은 버그를 다시 낸다).
 * - dropped(duplicate_existing) 이고, 그 스레드(duplicateOf)가 판정을 막는 이전 must 스레드(blockingPrevious)가 아니다.
 *   막고 있는 버그 스레드의 중복이면 그 스레드가 승인을 막는다. 더 가벼운 스레드나 이미 끝난 스레드의 중복이면
 *   아무것도 막지 않는다: 오케스트레이터가 "같은 문제"라고 한 것만으로 리뷰어의 버그 지적이 사라진다.
 *   지적을 다시 달지는 않는다 (설명을 받아들여 닫은 지적이 다시 달리지 않게). 승인만 막고 사람에게 알린다.
 * verification.status 가 skipped 인 지적은 해당하지 않는다 (오케스트레이터가 다루지 않았다).
 */
export function overruledMust(
  findings: readonly FinalFinding[],
  blockingPrevious: ReadonlySet<string>,
): FinalFinding[] {
  // 그 문제가 아직 승인을 막고 있는 지적: 버려지지 않은 must 이거나, 판정을 막는 이전 must 스레드의 중복으로 넘어간 지적.
  const carried = new Set(
    findings
      .filter(
        (finding) =>
          isBlockingMust(finding) ||
          (finding.disposition === 'dropped' &&
            finding.dispositionReason === 'duplicate_existing' &&
            finding.duplicateOf !== null &&
            blockingPrevious.has(finding.duplicateOf)),
      )
      .map((finding) => finding.id),
  );
  return findings.filter((finding) => {
    if (finding.originalSeverity !== 'must' || finding.verification.status === 'skipped') {
      return false;
    }
    if (finding.disposition !== 'dropped') return finding.severity !== 'must';
    if (finding.dispositionReason === 'check_failed') return true;
    if (finding.dispositionReason === 'duplicate') {
      return finding.duplicateOf === null || !carried.has(finding.duplicateOf);
    }
    if (finding.dispositionReason === 'duplicate_existing') return !carried.has(finding.id);
    return false;
  });
}

/** 에이전트 한 명의 출력에서 요약에 쓰는 부분. */
export type AgentSummary = {
  agent: string;
  summary: string;
  humanReview: string | null;
};

/**
 * 리뷰 본문에 들어갈 변경 요약과 사람 리뷰 권장 사유를 만든다.
 *
 * overview:
 * - finalSummary (오케스트레이터가 쓴 요약) 를 다듬은 것이 비어 있지 않으면 그것.
 * - 아니면 full: 이름이 `general` 인 에이전트의 summary. 없거나 비어 있으면 이름순으로 처음 나오는 비어 있지 않은 summary.
 * - rereview: 재리뷰 에이전트의 summary.
 * - 쓸 것이 없으면 빈 문자열.
 *
 * humanReview (이 순서로, 해당하는 것만):
 * 1. 버려지지 않은 must 지적이 있다 → "버그 지적이 N건 있음."
 * 2. overruledMust 가 있다 → "리뷰어가 버그로 본 지적 N건이 확인 단계에서 빠지거나 낮아짐. 사람이 확인해야 함: "제목", "제목""
 *    (제목은 3개까지, 더 있으면 " 외 N건". 제목은 모델의 글이다. 게시할 때 무력화된다).
 * 3. outcomesNeedingHuman 이 있다 → "작성자의 설명이나 수정을 사람이 확인해야 하는 이전 버그 지적이 N건 있음."
 *    4번에서 세는 스레드의 판정은 여기서 빼고 센다 (같은 스레드를 두 번 세지 않는다).
 * 4. selfResolvedMust 가 있다 → "작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 N건 있음.
 *    다른 사람이 확인한 뒤 스레드를 다시 닫아야 함."
 * 5. 리뷰 대상 파일이 `humanReview.paths` 의 glob 에 맞는다 →
 *    "사람 리뷰가 필요한 경로가 바뀜: `a`, `b`" (경로순으로 5개까지, 더 있으면 " 외 N개").
 * 6. 에이전트가 낸 humanReview. 이 글은 모델이 쓴 것이다 (게시할 때 무력화된다).
 *    - 오케스트레이터의 것(부르는 쪽이 summaries 에 `agent: 'orchestrator'` 로 넣는다)이 비어 있지 않으면 그것만 싣는다.
 *      오케스트레이터는 리뷰어들의 humanReview 를 받아 겹치는 것을 합쳐 쓴다. 리뷰어마다의 글을 따로 실으면 같은 말이
 *      리뷰어 수만큼 되풀이된다 (실제 리뷰에서 다섯 항목이 같은 내용이었다). 목록으로 쓴 글은 항목마다 나눈다 (listItems).
 *    - 없으면 (마무리 실패, null) 리뷰어의 것을 에이전트 이름순으로 "이름: 내용". 같은 문장은 한 번만 넣는다.
 */
export function composeSummary(input: {
  mode: ReviewMode;
  /** 오케스트레이터가 쓴 요약. 마무리에 실패했으면 null. */
  finalSummary: string | null;
  summaries: readonly AgentSummary[];
  files: readonly ChangedFile[];
  findings: readonly FinalFinding[];
  outcomes: readonly PreviousOutcome[];
  /** 작성자가 스스로 닫았지만 끝나지 않은 must 스레드 (previous.ts 의 selfResolvedMust). */
  selfResolvedMust: readonly PreviousThread[];
  /** 판정을 막는 이전 must 스레드의 지적 ID (settleVerdict 의 같은 이름 입력). */
  blockingPrevious: readonly string[];
  config: Config;
}): { overview: string; humanReview: string[] } {
  const summaries = [...input.summaries].sort((a, b) => compareText(a.agent, b.agent));
  const humanReview: string[] = [];

  const must = countBlockingMust(input.findings);
  if (must > 0) humanReview.push(`버그 지적이 ${must}건 있음.`);

  const overruled = overruledMust(input.findings, new Set(input.blockingPrevious));
  if (overruled.length > 0) {
    const titles = overruled
      .slice(0, MAX_LISTED_TITLES)
      .map((finding) => `"${finding.title}"`)
      .join(', ');
    const rest = overruled.length - MAX_LISTED_TITLES;
    humanReview.push(
      `리뷰어가 버그로 본 지적 ${overruled.length}건이 확인 단계에서 빠지거나 낮아짐. 사람이 확인해야 함: ${titles}${rest > 0 ? ` 외 ${rest}건` : ''}`,
    );
  }

  const selfResolved = new Set(input.selfResolvedMust.map((thread) => thread.threadId));
  const needingHuman = outcomesNeedingHuman(input.outcomes).filter(
    (outcome) => !selfResolved.has(outcome.threadId),
  ).length;
  if (needingHuman > 0) {
    humanReview.push(
      `작성자의 설명이나 수정을 사람이 확인해야 하는 이전 버그 지적이 ${needingHuman}건 있음.`,
    );
  }

  if (selfResolved.size > 0) {
    humanReview.push(
      `작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 ${selfResolved.size}건 있음. 다른 사람이 확인한 뒤 스레드를 다시 닫아야 함.`,
    );
  }

  const globs = input.config.humanReview.paths;
  const paths =
    globs.length === 0
      ? []
      : [
          ...new Set(
            input.files
              .filter(
                (file) =>
                  file.excludedBy === null && picomatch.isMatch(file.path, globs, { dot: true }),
              )
              .map((file) => file.path),
          ),
        ].sort(compareText);
  if (paths.length > 0) {
    const shown = paths
      .slice(0, MAX_LISTED_PATHS)
      .map((path) => `\`${path}\``)
      .join(', ');
    const rest = paths.length - MAX_LISTED_PATHS;
    humanReview.push(`사람 리뷰가 필요한 경로가 바뀜: ${shown}${rest > 0 ? ` 외 ${rest}개` : ''}`);
  }

  const consolidated = listItems(
    cleanProse(summaries.find((summary) => summary.agent === 'orchestrator')?.humanReview ?? ''),
  );
  if (consolidated.length > 0) {
    humanReview.push(...consolidated);
  } else {
    const seen = new Set<string>();
    for (const { agent, humanReview: text } of summaries) {
      const sentence = cleanProse(text ?? '');
      if (sentence === '' || seen.has(sentence)) continue;
      seen.add(sentence);
      humanReview.push(`${agent}: ${sentence}`);
    }
  }

  const finalSummary = cleanProse(input.finalSummary ?? '');
  const overview = finalSummary !== '' ? finalSummary : pickOverview(input.mode, summaries);
  return { overview, humanReview };
}

/**
 * 모델이 목록으로 쓴 글을 항목으로 나눈다. 빈 글이면 빈 배열이다.
 * 목록 표시(`- `, `* `, `1. `)로 시작하는 줄이 둘 이상이면 그 줄마다 한 항목이고, 목록 앞의 글도 한 항목이다.
 * 표시 없이 이어지는 줄은 앞 항목에 붙인다. 목록 줄이 하나 이하면 글 전체가 한 항목이다 (문장 안의 `-` 를 목록으로 보지 않는다).
 * 글 전체가 목록 줄 하나로 시작하면 (항목이 하나뿐인 목록) 그 표시만 뗀다. 그대로 두면 본문에 `- - …` 로 게시된다.
 *
 * 목록 표시 앞의 글자 `\n`(역슬래시와 n)은 줄바꿈으로 읽는다. 모델이 구조화 출력의 줄바꿈을 한 번 더 이스케이프해 낸 것이다.
 * 실제 리뷰에서 사람 리뷰 권장이 `- - 첫째…\n- 둘째…` 한 줄로 게시됐다. 목록 표시가 뒤따르지 않는 `\n` 은 글로 둔다 (코드를 말하는 문장).
 */
function listItems(text: string): string[] {
  if (text === '') return [];
  const normalized = text.replace(ESCAPED_LIST_BREAK, '\n');
  const lines = normalized.split('\n');
  const marked = lines.filter((line) => LIST_MARKER.test(line)).length;
  if (marked < 2) {
    return [
      marked === 1 && LIST_MARKER.test(normalized)
        ? normalized.replace(LIST_MARKER, '')
        : normalized,
    ];
  }
  const items: string[] = [];
  for (const line of lines) {
    const content = line.replace(LIST_MARKER, '').trim();
    if (content === '') continue;
    const last = items.length - 1;
    if (LIST_MARKER.test(line) || last < 0) items.push(content);
    else items[last] = `${items[last]} ${content}`;
  }
  return items;
}

const LIST_MARKER = /^\s{0,3}(?:[-*]|\d{1,2}[.)])\s+/;
/** 글자 `\n` 뒤에 목록 표시가 오는 자리. */
const ESCAPED_LIST_BREAK = /\\n(?=\s{0,3}(?:[-*]|\d{1,2}[.)])\s+)/g;

const MAX_LISTED_PATHS = 5;
const MAX_LISTED_TITLES = 3;

/** summaries 는 이름순으로 정렬돼 있다. */
function pickOverview(mode: ReviewMode, summaries: readonly AgentSummary[]): string {
  const textOf = (agent: string) =>
    cleanProse(summaries.find((summary) => summary.agent === agent)?.summary ?? '');
  if (mode === 'rereview') return textOf('rereview');
  const general = textOf('general');
  if (general !== '') return general;
  return summaries.map((summary) => cleanProse(summary.summary)).find((text) => text !== '') ?? '';
}

/**
 * 글 끝에 붙은 JSON 꼬리. 닫는 따옴표, `,"이름":값` 이 하나 이상, 닫는 괄호가 차례로 와서 글이 끝난다.
 * 예: `…읽지 못했다.","extra":null}]`
 */
const JSON_TAIL =
  /"\s*(?:,\s*"[A-Za-z_]\w*"\s*:\s*(?:null|true|false|-?\d+(?:\.\d+)?|"[^"\n]*"|\[\s*\]|\{\s*\})\s*)+[}\]]+\s*$/;

/**
 * 에이전트가 쓴 글(summary, humanReview)의 앞뒤 공백과, 끝에 이어 쓴 JSON 꼬리를 뗀다.
 *
 * 실제 리뷰에서 humanReview 가 `…읽지 못했다.","extra":null}]` 로 끝났고 그대로 게시됐다.
 * 모델이 구조화 출력의 마지막 문자열을 닫지 않고 JSON 을 그 안에 이어 쓴 것이다. 문자열이라 스키마는 통과한다.
 * 글이 JSON 예시로 끝나는 경우와 가리려고, 꼬리 앞의 글에 닫히지 않은 괄호가 있으면 그대로 둔다.
 */
function cleanProse(text: string): string {
  const trimmed = text.trim();
  const match = JSON_TAIL.exec(trimmed);
  if (match === null) return trimmed;
  const head = trimmed.slice(0, match.index);
  const opened = head.match(/[{[]/g)?.length ?? 0;
  const closed = head.match(/[}\]]/g)?.length ?? 0;
  return opened > closed ? trimmed : head.trimEnd();
}

function isBlockingMust(finding: FinalFinding): boolean {
  return finding.severity === 'must' && finding.disposition !== 'dropped';
}

function countBlockingMust(findings: readonly FinalFinding[]): number {
  return findings.filter(isBlockingMust).length;
}

/** 로캘과 상관없이 같은 결과를 내는 문자열 비교. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
