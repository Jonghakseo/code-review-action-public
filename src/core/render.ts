import {
  formatFindingMarker,
  formatListedMarker,
  formatOutcomesMarker,
  formatReviewMarker,
  removeMarkers,
} from './marker.ts';
import {
  ANCHOR_REASON_LABEL,
  ATTEMPT_STATUS_LABEL,
  CHECK_LABEL,
  DEPTH_LABEL,
  DISPOSITION_LABEL,
  DISPOSITION_REASON_LABEL,
  MODE_LABEL,
  NOTE_AUDIENCE,
  PREVIOUS_STATUS_LABEL,
  REVIEWER_SKIP_LABEL,
  RISK_COLOR,
  RISK_NAME,
  SELECTION_BY_LABEL,
  SEVERITY_COLOR,
  SEVERITY_ICON,
  SEVERITY_LABEL,
  SEVERITY_NAME,
  TEXT,
  VERDICT_CAP_TEXT,
  VERDICT_COLOR,
  VERDICT_LABEL,
  VERDICT_NAME,
  VERIFICATION_LABEL,
} from './messages.ts';
import { fenceFor, sanitizeModelLine, sanitizeModelText } from './sanitize.ts';
import { FINDING_CHECKS } from './schema/agent-io.ts';
import type {
  AgentRunRecord,
  FinalFinding,
  Note,
  PreviousOutcome,
  PreviousThread,
  ResultBundle,
  ReviewerSelection,
} from './schema/bundle.ts';
import {
  type RiskLevel,
  SEVERITIES,
  SEVERITY_RANK,
  type Severity,
  type Verdict,
  type VerdictCap,
} from './schema/common.ts';
import { failedReviewAgents, succeededReviewAgents } from './summary.ts';
import { compareFindings } from './synth.ts';

/**
 * GitHub 에 올릴 글을 만든다. 게시 단계와 보고서가 쓴다. 모두 순수 함수다.
 *
 * 규칙:
 * - 입력(`result.json`)의 문자열은 모두 믿지 않는다. 모델이 쓴 글(제목, 본문, 요약, 판정 근거)뿐 아니라
 *   알림 문구, 이름, 경로도 sanitize.ts 를 거쳐 넣는다. 코드(수정 제안, 인용)는 코드 블록 안에 넣는다.
 *   경로와 커밋처럼 글이 아닌 값은 인라인 코드로 넣는다.
 * - 마커는 여기서만 붙인다. 글의 맨 끝에, 마커마다 한 줄씩 둔다 (marker.ts 의 위치 규칙).
 *   마커 바로 앞 줄은 마커가 아닌 줄이어야 한다 (서명이나 꼬리말).
 * - 같은 입력에는 같은 글이 나온다. 시각이나 난수를 쓰지 않는다.
 * - 이미지는 badgeUrl 이 만든 shields.io 뱃지뿐이다. 뱃지 주소에는 messages.ts 의 표기와 건수만 들어간다.
 *   모델이나 PR 이 정한 글(제목, 이름, 경로)은 주소에 넣지 않는다. 모델의 글에 든 이미지 문법은 sanitize.ts 가 무력화한다.
 */

/** GitHub 코멘트 본문의 한도는 65,536자다. 여유를 두고 자른다. */
export const REVIEW_BODY_MAX_CHARS = 60_000;

/** 요약 목록에 적는 지적 수의 상한. 넘으면 "외 N건"으로 줄인다. */
export const SUMMARY_LIST_MAX_ITEMS = 30;

/** 모델이 쓴 긴 글의 상한. 한 글이 본문을 다 차지하지 않게 한다. */
const LONG_TEXT_MAX_CHARS = 10_000;
/** 목록 한 줄(알림, 근거, 제목)의 상한. */
const LINE_MAX_CHARS = 500;
/**
 * 본문이 길 때 목록을 줄이는 차례. bodyLimit 은 목록 지적의 본문을 줄이는 길이다 (0 이면 본문을 뺀다).
 * 묶인 지적의 줄(withMerged)이 가장 먼저 빠진다. 대표의 본문보다 덜 중요하고, 보고서의 지적 표에 남는다.
 */
const LISTED_STEPS = [
  { bodyLimit: Number.POSITIVE_INFINITY, withMerged: true },
  { bodyLimit: Number.POSITIVE_INFINITY, withMerged: false },
  { bodyLimit: 500, withMerged: false },
  { bodyLimit: 0, withMerged: false },
] as const;
/** 이보다 많은 목록은 `<details>` 로 접는다. */
const OPEN_LIST_MAX_ITEMS = 5;

/** shields.io 정적 뱃지의 주소. GitHub 가 그림을 대신 가져온다. */
const BADGE_ORIGIN = 'https://img.shields.io/badge/';

/**
 * 지적 코멘트의 제목 줄. 이미 게시된 코멘트를 이 형식으로 읽는다.
 * - 지금: `![Must · 버그](https://img.shields.io/badge/…)<br>**제목**`. 뱃지 아래 줄에 제목이 온다.
 * - 2026-12-10 까지: 뱃지와 제목 사이가 `<br>` 가 아니라 공백이다 (한 줄에 나란히).
 * - 예전: `**[Must] 제목**`. 심각도 표기에 없어진 Question 이 있다.
 */
const TITLE_LINE =
  /^!\[[^\]\n]*\]\(https:\/\/img\.shields\.io\/badge\/[^\s)]*\)(?: |<br>)\*\*(.*)\*\*$/;
const LEGACY_TITLE_LINE = /^\*\*\[(?:Must|Should|Nit|Question)\] (.*)\*\*$/;
const SIGNATURE_LINE = /^<sub>.*<\/sub>$/;

/**
 * shields.io 정적 뱃지의 주소: `https://img.shields.io/badge/<왼쪽>-<오른쪽>-<색>?style=<모양>`.
 * 왼쪽과 오른쪽 글의 `-` 는 `--`, `_` 는 `__` 로 바꾼 뒤 encodeURIComponent 한다 (shields.io 는 하나짜리를 구분자로 읽는다).
 * 넣는 글은 코드가 정한 표기와 건수뿐이다. 모델이나 PR 의 글을 넣지 않는다.
 */
export function badgeUrl(
  left: string,
  right: string,
  color: string,
  style: 'flat-square' | 'for-the-badge',
): string {
  const part = (text: string) => encodeURIComponent(text.replace(/-/g, '--').replace(/_/g, '__'));
  return `${BADGE_ORIGIN}${part(left)}-${part(right)}-${color}?style=${style}`;
}

/** 지적의 분류 뱃지. 대체 글은 `Must · 버그`. */
function severityBadge(severity: Severity): string {
  const label = SEVERITY_LABEL[severity];
  const name = SEVERITY_NAME[severity];
  return `![${label} · ${name}](${badgeUrl(label, name, SEVERITY_COLOR[severity], 'flat-square')})`;
}

/** 분류별 건수 뱃지. 대체 글은 `버그 2건`. */
function countBadge(severity: Severity, count: number): string {
  const name = SEVERITY_NAME[severity];
  const url = badgeUrl(
    `${SEVERITY_LABEL[severity]} ${name}`,
    String(count),
    SEVERITY_COLOR[severity],
    'flat-square',
  );
  return `![${TEXT.countAlt(name, count)}](${url})`;
}

/** 판정 뱃지. 대체 글은 `판정: 승인`. */
function verdictBadge(verdict: Verdict): string {
  const name = VERDICT_NAME[verdict];
  const url = badgeUrl(TEXT.verdictBadgeLeft, name, VERDICT_COLOR[verdict], 'for-the-badge');
  return `![${TEXT.verdictAlt(name)}](${url})`;
}

/** 위험도 뱃지. 판정 뱃지 옆에 놓인다. 대체 글은 `위험도: 높음`. */
function riskBadge(level: RiskLevel): string {
  const name = RISK_NAME[level];
  return `![${TEXT.riskAlt(name)}](${badgeUrl(TEXT.risk, name, RISK_COLOR[level], 'for-the-badge')})`;
}

/**
 * 지적 하나의 코멘트 본문. 인라인 코멘트와 파일 단위 코멘트에 같이 쓴다.
 *
 * 구성 (위에서 아래로):
 * 1. 제목 줄: 분류 뱃지, 줄바꿈, 굵은 제목 (`![Must · 버그](…)<br>**제목**`). 뱃지 아래 줄에 제목이 온다.
 *    줄바꿈은 `<br>` 로 쓴다. 문단을 나누면(빈 줄) 뱃지와 제목 사이가 제목과 본문 사이만큼 벌어진다.
 *    `<br>` 면 제목이 뱃지 바로 아래에 붙는다 (2026-12-10 에 실제 줄 코멘트에서 두 꼴을 견줘 봤다).
 * 2. 앵커가 file 이면 위치 안내 한 줄: 모델이 말한 위치(`경로` L시작-L끝)와 줄에 달지 못한 이유.
 * 3. 본문. mermaid 와 코드 블록이 들어 있을 수 있다 (sanitize.ts 가 안전한 mermaid 만 남긴다).
 * 4. 수정 제안이 있으면: suggestionCommittable 이면 ```suggestion 블록, 아니면 "제안 코드" 라는 말과 함께
 *    일반 코드 블록 (울타리는 fenceFor 로 고른다).
 * 5. 근거(evidence), 함께 묶은 지적(merged), 체크리스트(checks) 중 하나라도 있으면 `<details>` "근거와 확인":
 *    근거 목록, 묶은 지적마다 제목·리뷰어·위치 (잘못 묶인 지적이 PR 에서 보이게 한다),
 *    체크리스트 항목마다 ✅ 나 ❌ 와 오케스트레이터의 note. 모두 없으면 넣지 않는다.
 * 6. 서명 줄 (`<sub>` 로 감싼 작은 글씨): 리뷰어 이름들, 분류가 리뷰어의 것과 다르면 `Should → Must`,
 *    오케스트레이터가 다루지 못했으면(verification.status 가 skipped) 그 사실.
 * 7. 지적 마커.
 */
export function renderFindingComment(
  finding: FinalFinding,
  /** 이 지적에 묶인 지적: dropped(duplicate) 이고 duplicateOf 가 이 지적의 ID 인 것. */
  merged: readonly FinalFinding[] = [],
): string {
  const parts = [`${severityBadge(finding.severity)}<br>**${line(finding.title)}**`];
  if (finding.anchor.kind === 'file') {
    const { claimed } = finding;
    parts.push(
      TEXT.fileAnchorNotice(
        location(claimed.path, claimed.startLine, claimed.endLine),
        ANCHOR_REASON_LABEL[finding.anchor.reason],
      ),
    );
  }
  parts.push(sanitizeModelText(finding.body));
  if (finding.suggestion !== null) {
    parts.push(renderSuggestion(finding.suggestion, finding.suggestionCommittable));
  }
  parts.push(renderFindingDetails(finding, merged));
  const marker = formatFindingMarker({
    id: finding.id,
    reviewer: finding.reviewer,
    sources: finding.sources,
    severity: finding.severity,
    category: finding.category,
    verification: finding.verification.status,
  });
  parts.push(`${findingSignature(finding)}\n${marker}`);
  return joinBlocks(parts);
}

/**
 * renderFindingComment 가 만든 본문에서 제목과 본문을 되찾는다. 재리뷰 때 이전 지적을 에이전트에게 보여 주는 데 쓴다.
 * 지금의 제목 줄과 예전 제목 줄 둘(뱃지와 제목이 한 줄에 나란한 것, `**[Must] 제목**`)을 모두 읽는다. 이미 게시된 코멘트가 있다.
 * 본문은 제목 줄, 서명 줄, 마커를 뺀 나머지다 (`<details>` 는 남는다). 이 봇의 코멘트가 아니면 (제목 줄이 없으면) null.
 */
export function parseFindingComment(body: string): { title: string; body: string } | null {
  const lines = removeMarkers(body).split('\n');
  const first = lines[0]?.trim() ?? '';
  const title = TITLE_LINE.exec(first) ?? LEGACY_TITLE_LINE.exec(first);
  if (title === null || title[1] === undefined) return null;
  const rest = lines.slice(1);
  while (rest.length > 0 && (rest.at(-1) ?? '').trim() === '') rest.pop();
  if (SIGNATURE_LINE.test((rest.at(-1) ?? '').trim())) rest.pop();
  return { title: title[1], body: rest.join('\n').trim() };
}

/**
 * 게시한 지적 코멘트에서 근거 목록의 항목을 렌더한 그대로 읽는다 (renderFindingDetails 의 "근거"). 없으면 빈 배열.
 *
 * `<summary>근거와 확인</summary>` 바로 뒤의 `**근거**` 목록만 읽는다. 이 줄은 코드만 만든다.
 * 모델이 쓴 글은 원시 HTML 이 무력화되므로, 본문에 같은 모양의 목록이 있어도 근거로 읽히지 않는다.
 * 항목은 sanitizeModelLine 을 거친 글이다. 평범한 `경로:줄` 은 그대로 남는다.
 * 예전 형식(접힌 절이 없던 때)의 코멘트에서는 읽지 않는다.
 */
export function parseFindingEvidence(body: string): string[] {
  const lines = removeMarkers(body).split('\n');
  const summary = `<summary>${TEXT.evidenceAndChecks}</summary>`;
  const start = lines.findLastIndex((text) => text.trim() === summary);
  if (start === -1) return [];
  let index = start + 1;
  while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1;
  if ((lines[index] ?? '').trim() !== `**${TEXT.evidence}**`) return [];
  index += 1;
  while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1;
  const items: string[] = [];
  for (; index < lines.length; index += 1) {
    const text = lines[index] ?? '';
    if (!text.startsWith('- ')) break;
    items.push(text.slice(2).trim());
  }
  return items;
}

/**
 * 재리뷰가 이전 지적의 스레드에 다는 답글의 종류. 꼬리말이 다르다.
 * - unresolved            : 아직 남았다.
 * - accepted              : 답글의 설명을 받아들였다. 게시 단계가 이어서 스레드를 닫는다.
 * - accepted_needs_human  : 설명은 받아들였지만 must 를 엄격하게 보는 설정이라 닫지 않는다.
 * - resolved_needs_human  : 해결됐다고 봤지만 must 를 엄격하게 보는 설정이고, 그 줄도 근거 위치도 바뀌지 않아 닫지 않는다.
 */
export type ThreadReplyKind =
  | 'unresolved'
  | 'accepted'
  | 'accepted_needs_human'
  | 'resolved_needs_human';

const THREAD_REPLY_SIGNATURE: Record<ThreadReplyKind, string> = {
  unresolved: TEXT.threadReplySignature,
  accepted: TEXT.threadReplyAccepted,
  accepted_needs_human: TEXT.threadReplyAcceptedNeedsHuman,
  resolved_needs_human: TEXT.threadReplyResolvedNeedsHuman,
};

/**
 * 재리뷰가 이전 지적의 스레드에 다는 답글.
 * note 는 재리뷰 에이전트가 쓴 판단 근거다 (모델의 글. 무력화해서 넣는다).
 */
export function renderThreadReply(note: string, kind: ThreadReplyKind = 'unresolved'): string {
  const text = sanitizeModelText(note);
  return `${text === '' ? TEXT.noReason : text}\n\n<sub>${THREAD_REPLY_SIGNATURE[kind]}</sub>`;
}

export type ReviewBodyInput = {
  result: ResultBundle;
  /** 게시 단계가 확정한 판정. 오케스트레이터의 판정(result.proposedVerdict)보다 낮을 수 있다. */
  verdict: Verdict;
  /**
   * 게시한 판정이 오케스트레이터의 판정보다 낮은 이유. 낮추지 않았으면 null.
   * VerdictCap 은 settleVerdict 가 준다. head_moved 는 리뷰 뒤에 새 커밋이 올라와서, denied 는 GitHub 가 판정을 받지 않아서다.
   */
  cap: VerdictCap | 'head_moved' | 'denied' | null;
  /** 게시 단계에서 생긴 알림. result.notes 뒤에 붙는다. */
  extraNotes: readonly Note[];
  /**
   * 본문의 목록에 적을 지적. disposition 이 summary 인 것과, 게시 단계가 줄에 달지 못해 내린 것이다.
   * 게시 단계가 정해서 넘긴다. 내린 것에는 dispositionReason 을 outside_current_diff 나
   * comment_rejected 로 채워 넘긴다. 목록에 적는 이유는 dispositionReason 으로만 정한다.
   */
  listedFindings: readonly FinalFinding[];
  /** 워크플로 실행 주소. 모르면 null. */
  runUrl: string | null;
};

/**
 * 리뷰 본문.
 *
 * 구성 (위에서 아래로. 내용이 없는 절은 넣지 않는다):
 * 1. 제목, 판정 뱃지, 위험도 뱃지 (result.risk 가 있으면), 분류별 건수 뱃지 (PR 에 보이는 지적만 센다. 없으면 "지적 없음").
 *    리뷰가 온전하지 않다는 표시는 머리말에 두지 않는다. 그 이유는 3번 알림이 말한다.
 * 2. 판정 근거 (인용 블록): 오케스트레이터의 verdictReason. cap 이 있으면 판정을 낮춘 이유를 한 줄 더한다.
 *    result.risk 가 있으면 위험도 문단을 더한다: 단계, 근거가 된 영역의 이름, 틀렸을 때 일어나는 일.
 *    영역마다의 근거(why)는 보고서에만 싣는다.
 * 3. 알림: notes + extraNotes 중 NOTE_AUDIENCE 가 author 인 것.
 * 4. 변경 요약 (result.overview).
 * 5. 지적 표: 줄이나 파일에 달린 지적(inline, file. listedFindings 에 든 것은 뺀다)이 2건 이상일 때.
 *    열은 둘이다: 지적(분류 뱃지와 제목, 아랫줄에 위치), 리뷰어. 심각도 순. SUMMARY_LIST_MAX_ITEMS 까지.
 *    뱃지를 혼자 한 열에 두지 않는다. GitHub 는 표 안의 그림을 칸 너비에 맞춰 줄인다. 그림만 있는 열은
 *    경로가 긴 열에 너비를 빼앗겨, 1280px 창에서 뱃지가 22px 로 줄어 읽을 수 없었다 (2026-12-09 에 확인).
 *    글과 같은 칸에 있으면 제 크기로 그려진다.
 * 6. 사람 리뷰 권장 (result.humanReview).
 * 7. 이전 지적의 판정 (result.previous): 끝난 것(settled)과 남은 것으로 나눠 제목과 링크.
 *    남은 것 중 에이전트가 resolved 나 accepted 로 본 것은 "사람 확인 필요"로 표시한다.
 * 8. 줄에 달지 못한 지적 (listedFindings): 분류, 제목, 위치와 이유(dispositionReason), 그 지적에 묶인 지적
 *    (mergedInto. 제목과 리뷰어 한 줄), 본문. SUMMARY_LIST_MAX_ITEMS 까지.
 *    묶인 지적은 대표의 코멘트에만 적힌다. 대표가 줄에 달리지 못하면 이 줄이 없을 때 PR 어디에도 보이지 않는다.
 * 9. 설계 제안 (result.metaAdvice).
 * 10. 리뷰 구성 (전체 리뷰만): `<details>` 안에 리뷰어마다 고른 방법(과 그 이유), 지적 수의 표와 실행하지 않은 리뷰어.
 *     `<summary>` 에 실행한 리뷰어 이름이 보인다. 재리뷰에는 없다 (12번의 한 줄이 대신한다).
 *     고른 방법과 이유는 한 칸에 쓴다. 짧은 글만 든 열은 좁은 창에서 한두 글자 너비로 줄어 낱말이 글자마다 꺾인다.
 * 11. 운영 알림 (`<details>`, 접힘): NOTE_AUDIENCE 가 operator 인 알림. 리뷰이가 할 일이 없는 설정과 실행 환경의 일이다.
 * 12. 꼬리말 (`<sub>`): 쓴 백엔드, 리뷰한 커밋, 회차, 실행 로그 링크.
 *     재리뷰면 꼬리말 앞에 한 줄을 적는다: 무엇을 봤는지(지난 리뷰 이후의 변경, 구하지 못했으면 PR 전체)와
 *     전체 리뷰를 요청하는 방법.
 * 13. 리뷰 마커, 목록 마커 (listedFindings 가 있으면. 본문이 잘려도 전부 적는다), 판정 마커 (result.previous 가 있으면).
 *
 * 목록 안의 분류는 뱃지가 아니라 글자 표기(`🔴 버그`)다. 목록 안의 뱃지는 줄 높이를 흐트린다.
 *
 * 전체가 REVIEW_BODY_MAX_CHARS 를 넘으면 8번 목록의 묶인 지적 줄을 빼고, 본문을 줄이고 (LISTED_STEPS),
 * 그래도 넘으면 목록 항목을 뒤에서부터 뺀다.
 * 그래도 넘으면 5번 표와 10번 리뷰 구성을 빼고, 그다음 꼬리말 앞의 절을 뒤에서부터 뺀다 (11번이 가장 먼저 빠진다).
 * 뺐으면 생략했다고 적는다.
 * 1, 2, 3번과 꼬리말, 마커는 어떤 경우에도 잘리지 않는다.
 * 모델이 쓴 긴 글(요약, 설계 제안)은 처음부터 LONG_TEXT_MAX_CHARS 로 자른다.
 */
export function renderReviewBody(input: ReviewBodyInput): string {
  const { result } = input;
  const allNotes = [...result.notes, ...input.extraNotes];
  const notes = section(
    TEXT.notes,
    limitedList(
      allNotes.filter((note) => NOTE_AUDIENCE[note.kind] === 'author').map((n) => n.message),
    ),
  );
  const operatorMessages = allNotes
    .filter((note) => NOTE_AUDIENCE[note.kind] === 'operator')
    .map((n) => n.message);
  const operatorNotes =
    operatorMessages.length === 0
      ? ''
      : details(TEXT.operatorNotes(operatorMessages.length), limitedList(operatorMessages));
  // 알림은 머리말, 판정 근거와 함께 잘리지 않는다. 머리말에 리뷰가 온전하지 않다는 표시가 없으므로,
  // 알림까지 빠지면 리뷰가 온전하지 않다는 사실이 PR 어디에도 남지 않는다.
  const header = joinBlocks([renderHeader(input), renderVerdictReason(input), notes]);
  const listedIds = new Set(input.listedFindings.map((finding) => finding.id));
  const overview = section(
    TEXT.overview,
    sanitizeModelText(truncate(result.overview, LONG_TEXT_MAX_CHARS)),
  );
  const findingTable = renderFindingTable(
    result.findings.filter(
      (finding) =>
        (finding.disposition === 'inline' || finding.disposition === 'file') &&
        !listedIds.has(finding.id),
    ),
  );
  const humanReview = section(TEXT.humanReview, limitedList(result.humanReview));
  const previous = renderPrevious(result.previous);
  const metaAdvice =
    result.metaAdvice === null
      ? ''
      : section(
          TEXT.metaAdvice,
          sanitizeModelText(truncate(result.metaAdvice, LONG_TEXT_MAX_CHARS)),
        );
  const composition = renderComposition(result);
  const blocksWith = (listed: string, extras: boolean) => [
    overview,
    extras ? findingTable : '',
    humanReview,
    previous,
    listed,
    metaAdvice,
    extras ? composition : '',
    operatorNotes,
  ];

  const markers = [
    formatReviewMarker({
      run: result.runId,
      head: result.pr.headSha,
      mode: result.mode,
      round: result.round,
      risk: result.risk?.level ?? null,
    }),
    formatListedMarker(
      Object.fromEntries(input.listedFindings.map((finding) => [finding.id, finding.severity])),
    ),
    formatOutcomesMarker(
      Object.fromEntries(result.previous.map((outcome) => [outcome.findingId, outcome.status])),
    ),
  ].filter((marker) => marker !== '');
  const footer = renderFooter(result, input.runUrl);
  const tail = [
    result.mode === 'rereview'
      ? `${TEXT.rereviewHint(reviewedWholeDiff(result))}\n\n${footer}`
      : footer,
    ...markers,
  ].join('\n');
  const assemble = (blocks: readonly string[]) => joinBlocks([header, ...blocks, tail]);
  const fits = (body: string) => body.length <= REVIEW_BODY_MAX_CHARS;

  const total = input.listedFindings.length;
  const shown = input.listedFindings.slice(0, SUMMARY_LIST_MAX_ITEMS);
  const merged = mergedInto(result.findings);
  for (const { bodyLimit, withMerged } of LISTED_STEPS) {
    const listed = renderListed(
      shown,
      total - shown.length,
      bodyLimit,
      withMerged ? merged : new Map(),
    );
    const body = assemble(blocksWith(listed, true));
    if (fits(body)) return body;
  }
  for (let count = shown.length - 1; count >= 0; count -= 1) {
    const listed = renderListed(shown.slice(0, count), total - count, 0, new Map());
    const body = assemble(blocksWith(listed, true));
    if (fits(body)) return body;
  }
  const blocks = blocksWith(renderListed([], total, 0, new Map()), false);
  if (findingTable !== '' || composition !== '') {
    const body = assemble([...blocks, TEXT.omitted]);
    if (fits(body)) return body;
  }
  while (blocks.length > 0) {
    blocks.pop();
    const body = assemble([...blocks, TEXT.omitted]);
    if (fits(body)) return body;
  }
  return assemble([TEXT.omitted]);
}

/**
 * 보고서 (`report.md`, 잡 요약). 리뷰가 어떻게 진행됐는지를 사람이 보고 프롬프트와 기준을 고치는 용도다.
 *
 * 들어가는 것: 방식·깊이·회차·게시 판정·오케스트레이터의 판정과 근거·판정을 낮춘 이유(result.verdictCap), 리뷰 구성,
 * 에이전트 실행 표 (이름, 상태, 프로필, 시도와 실패 사유, 시간, 토큰. 실행 이름(label)이 에이전트 이름과 다르면
 * 이름 뒤에 괄호로 적는다: 오케스트레이터의 선별과 마무리를 가른다),
 * 지적 표 (ID, 심각도, 리뷰어, 위치, 거짓으로 답한 체크, 확인 상태, 처리와 그 이유. 버린 것도 전부),
 * 지적으로 만들지 못한 출력 (result.discarded), 이전 지적의 판정, 알림.
 */
export function renderReport(result: ResultBundle): string {
  const summary = table(
    ['항목', '값'],
    [
      ['PR', `#${result.pr.number}`],
      ['방식', MODE_LABEL[result.mode]],
      ['깊이', DEPTH_LABEL[result.depth]],
      ['회차', String(result.round)],
      ['판정', VERDICT_LABEL[result.verdict]],
      [
        '오케스트레이터 판정',
        result.proposedVerdict === null ? TEXT.none : VERDICT_LABEL[result.proposedVerdict],
      ],
      ['판정 근거', line(result.verdictReason) || '-'],
      [
        '판정을 낮춘 이유',
        result.verdictCap === null
          ? '-'
          : VERDICT_CAP_TEXT[result.verdictCap](
              VERDICT_NAME[result.proposedVerdict ?? result.verdict],
              result.verdict,
            ),
      ],
      [
        '위험도',
        result.risk === null
          ? '-'
          : [
              `${RISK_NAME[result.risk.level]}. ${line(result.risk.worstCase)}`,
              ...result.risk.factors.map(
                (factor) =>
                  `${line(factor.area)} (${RISK_NAME[factor.level]}): ${line(factor.why)}`,
              ),
            ].join('<br>'),
      ],
      ['상태', TEXT.status[result.status]],
      ['커밋', inlineCode(result.pr.headSha)],
      ['실행 ID', inlineCode(result.runId)],
      ['소요', formatDuration(result.durationMs)],
      ['작성', inlineCode(result.createdAt)],
    ],
  );
  const composition = compositionContent(result);
  const agents = table(
    ['에이전트', '역할', '상태', '프로필', '시도', '시간', '토큰'],
    result.agents.map((run) => [
      run.label === run.agent ? line(run.agent) : `${line(run.agent)} (${line(run.label)})`,
      run.role,
      ATTEMPT_STATUS_LABEL[run.status],
      run.profile === null ? '-' : line(run.profile),
      run.attempts.map(formatAttempt).join('<br>'),
      formatDuration(run.durationMs),
      formatUsage(run),
    ]),
  );
  const findings = table(
    ['ID', '심각도', '제목', '리뷰어', '위치', '확인', '검증', '처리'],
    result.findings.map((finding) => [
      inlineCode(finding.id),
      severityCell(finding),
      line(finding.title),
      finding.sources.map(line).join(', '),
      findingLocation(finding),
      checksCell(finding),
      verificationCell(finding),
      dispositionCell(finding),
    ]),
  );
  const discarded = table(
    ['리뷰어', '제목', '이유'],
    result.discarded.map((item) => [line(item.reviewer), line(item.title), line(item.reason)]),
  );
  const previous = table(
    ['ID', '심각도', '제목', '판정', '끝남', '근거'],
    result.previous.map((outcome) => [
      inlineCode(outcome.findingId),
      SEVERITY_LABEL[outcome.severity],
      line(outcome.title),
      PREVIOUS_STATUS_LABEL[outcome.status],
      outcome.settled ? TEXT.yes : TEXT.no,
      line(outcome.note),
    ]),
  );
  const notes = bulletList(result.notes.map((note) => line(note.message)));

  return joinBlocks([
    `# ${TEXT.reportTitle}`,
    `## ${TEXT.reportSummary}\n\n${summary}`,
    composition === '' ? '' : `## ${TEXT.composition}\n\n${composition}`,
    `## ${TEXT.reportAgents}\n\n${agents || TEXT.none}`,
    `## ${TEXT.reportFindings}\n\n${findings || TEXT.none}`,
    discarded === '' ? '' : `## ${TEXT.reportDiscarded}\n\n${discarded}`,
    previous === '' ? '' : `## ${TEXT.reportPrevious}\n\n${previous}`,
    notes === '' ? '' : `## ${TEXT.reportNotes}\n\n${notes}`,
  ]);
}

/**
 * 지적 ID → 그 지적에 묶인 지적 (dropped(duplicate) 이고 duplicateOf 가 그 ID). compareFindings 순.
 * 게시 단계는 대표의 코멘트에, 리뷰 본문은 목록으로 내린 대표의 항목에 적는다.
 */
export function mergedInto(findings: readonly FinalFinding[]): Map<string, FinalFinding[]> {
  const merged = new Map<string, FinalFinding[]>();
  for (const finding of [...findings].sort(compareFindings)) {
    if (finding.disposition !== 'dropped' || finding.dispositionReason !== 'duplicate') continue;
    if (finding.duplicateOf === null) continue;
    merged.set(finding.duplicateOf, [...(merged.get(finding.duplicateOf) ?? []), finding]);
  }
  return merged;
}

// ── 리뷰 본문의 절 ────────────────────────────────────────────────────────

function renderHeader(input: ReviewBodyInput): string {
  const { result } = input;
  const verdict =
    result.risk === null
      ? verdictBadge(input.verdict)
      : `${verdictBadge(input.verdict)} ${riskBadge(result.risk.level)}`;
  const visible = result.findings.filter((finding) => finding.disposition !== 'dropped');
  const counts = SEVERITIES.map((severity) => ({
    severity,
    count: visible.filter((finding) => finding.severity === severity).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ severity, count }) => countBadge(severity, count));
  const tally = counts.length === 0 ? TEXT.noFindings : counts.join(' ');
  return `### ${TEXT.reviewTitle}\n\n${verdict}\n\n${tally}`;
}

/** 판정 근거와, 판정을 낮췄으면 그 이유. 인용 블록 하나에 문단으로 나눠 넣는다. */
function renderVerdictReason(input: ReviewBodyInput): string {
  const { result, cap } = input;
  const paragraphs: string[] = [];
  const reason = cap === 'no_decision' ? '' : line(result.verdictReason);
  if (reason !== '') paragraphs.push(`**${TEXT.verdictReason}** ${reason}`);
  if (cap !== null) {
    const proposed = VERDICT_NAME[result.proposedVerdict ?? input.verdict];
    paragraphs.push(VERDICT_CAP_TEXT[cap](proposed, input.verdict));
  }
  if (result.risk !== null) paragraphs.push(renderRisk(result.risk));
  return paragraphs.map((paragraph) => `> ${paragraph}`).join('\n>\n');
}

/** 위험도 한 문단: 단계, 근거가 된 영역의 이름, 틀렸을 때 일어나는 일. 영역 이름과 글은 모델이 쓴 것이라 한 줄로 가린다. */
function renderRisk(risk: NonNullable<ResultBundle['risk']>): string {
  const areas = risk.factors.map((factor) => line(factor.area)).filter((area) => area !== '');
  const head = `**${TEXT.risk}** ${RISK_NAME[risk.level]}${areas.length === 0 ? '' : ` · ${areas.join(', ')}`}`;
  const worstCase = line(risk.worstCase);
  return worstCase === '' ? head : `${head}<br>${worstCase}`;
}

function renderFindingTable(findings: readonly FinalFinding[]): string {
  if (findings.length < 2) return '';
  const sorted = [...findings].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
  const shown = sorted.slice(0, SUMMARY_LIST_MAX_ITEMS);
  const rows = shown.map((finding) => [
    `${severityBadge(finding.severity)} ${line(finding.title)}<br>${findingAt(finding)}`,
    finding.sources.map(line).join(', '),
  ]);
  const hidden = sorted.length - shown.length;
  return section(
    TEXT.findings,
    joinBlocks([table(TEXT.findingsHeaders, rows), hidden > 0 ? TEXT.more(hidden) : '']),
  );
}

function renderPrevious(outcomes: readonly PreviousOutcome[]): string {
  if (outcomes.length === 0) return '';
  const settled = outcomes.filter((outcome) => outcome.settled);
  const open = outcomes.filter((outcome) => !outcome.settled);
  const item = (outcome: PreviousOutcome) => {
    const parts = [
      severityText(outcome.severity),
      line(outcome.title),
      PREVIOUS_STATUS_LABEL[outcome.status],
    ];
    if (!outcome.settled && outcome.status !== 'unresolved')
      parts.push(`**${TEXT.needsHumanCheck}**`);
    const url = safeUrl(outcome.url);
    if (url !== null) parts.push(`[${TEXT.thread}](${url})`);
    return parts.join(' · ');
  };
  const blocks = [limitedList(open.map(item), false)];
  if (settled.length > 0) {
    blocks.push(details(TEXT.settledFold(settled.length), limitedList(settled.map(item), false)));
  }
  return section(
    `${TEXT.previous} (${TEXT.previousCounts(settled.length, open.length)})`,
    joinBlocks(blocks),
  );
}

function renderListed(
  findings: readonly FinalFinding[],
  hidden: number,
  bodyLimit: number,
  merged: ReadonlyMap<string, readonly FinalFinding[]>,
): string {
  const total = findings.length + hidden;
  if (total === 0) return '';
  const items = findings.map((finding) => {
    const head = [
      `${severityText(finding.severity)} · **${line(finding.title)}**`,
      listedLocation(finding),
    ];
    const others = merged.get(finding.id) ?? [];
    if (others.length > 0) {
      const names = others.map((other) => `${line(other.title)} (${line(other.reviewer)})`);
      head.push(`${TEXT.merged}: ${names.join(' · ')}`);
    }
    const body = bodyLimit > 0 ? sanitizeModelText(truncate(finding.body, bodyLimit)) : '';
    return joinBlocks([head.join('\n'), body]);
  });
  if (hidden > 0) items.push(TEXT.more(hidden));
  const content = joinBlocks(items);
  return section(
    `${TEXT.listed} (${total}건)`,
    findings.length > OPEN_LIST_MAX_ITEMS ? details(TEXT.listedFold(total), content) : content,
  );
}

/** 위치와, 목록으로 내린 이유. 이유는 dispositionReason 으로만 정한다. */
function listedLocation(finding: FinalFinding): string {
  const { anchor, dispositionReason } = finding;
  const at = findingAt(finding);
  if (dispositionReason === null) return at;
  const reason =
    dispositionReason === 'unanchored' && anchor.kind !== 'line'
      ? ANCHOR_REASON_LABEL[anchor.reason]
      : DISPOSITION_REASON_LABEL[dispositionReason];
  return `${at} · ${reason}`;
}

/** 지적의 위치. 줄에 달렸으면 그 줄, 아니면 리뷰어가 말한 위치. */
function findingAt(finding: FinalFinding): string {
  const { anchor, claimed } = finding;
  return anchor.kind === 'line'
    ? location(anchor.path, anchor.startLine, anchor.line)
    : location(claimed.path, claimed.startLine, claimed.endLine);
}

/** 리뷰 구성. 전체 리뷰면 접힌 표, 재리뷰면 한 줄. 전체 리뷰인데 고른 것도 뺀 것도 없으면 빈 문자열. */
function renderComposition(result: ResultBundle): string {
  // 재리뷰의 본문에는 싣지 않는다. 꼬리말 앞의 한 줄(TEXT.rereviewHint)이 같은 것을 말한다.
  if (result.mode === 'rereview') return '';
  const content = compositionContent(result);
  if (content === '') return content;
  const names = result.selection.selected.map((selection) => line(selection.name));
  return details(
    TEXT.compositionSummary(names.length === 0 ? TEXT.none : names.join(', ')),
    content,
  );
}

/**
 * 재리뷰가 지난 리뷰 이후의 변경 대신 PR 전체를 봤는지. 증분을 구하지 못했을 때다 (알림의 종류로 안다. 문장은 읽지 않는다).
 */
function reviewedWholeDiff(result: ResultBundle): boolean {
  return result.notes.some((note) => note.kind === 'incremental_unavailable');
}

/** 리뷰 구성의 내용: 리뷰어 표와 실행하지 않은 리뷰어. 재리뷰면 한 줄 (보고서에만 싣는다). */
function compositionContent(result: ResultBundle): string {
  if (result.mode === 'rereview') {
    return `**${TEXT.composition}** · ${TEXT.compositionRereview(reviewedWholeDiff(result))}`;
  }
  const { selected, skipped } = result.selection;
  const rows = selected.map((selection) => {
    const reason = selectionReason(selection);
    const how = `**${SELECTION_BY_LABEL[selection.by]}**`;
    return [
      line(selection.name),
      reason === '' ? how : `${how} · ${reason}`,
      reviewerResult(result, selection.name),
    ];
  });
  const notRun = skipped.length === 0 ? '' : `${TEXT.notRun}: ${skippedByReason(skipped)}`;
  return joinBlocks([table(TEXT.compositionHeaders, rows), notRun]);
}

/**
 * 실행하지 않은 리뷰어를 사유별로 묶는다. 같은 사유를 리뷰어마다 되풀이면 읽기 힘들다
 * ("오케스트레이터가 고르지 않음" 이 한 리뷰에 다섯 번 나왔다). 사유는 처음 나온 순서, 리뷰어는 받은 순서다.
 */
function skippedByReason(skipped: ResultBundle['selection']['skipped']): string {
  const groups = new Map<string, string[]>();
  for (const skip of skipped) {
    const names = groups.get(skip.reason);
    if (names) names.push(skip.name);
    else groups.set(skip.reason, [skip.name]);
  }
  return [...groups]
    .map(([reason, names]) => `${names.map(line).join(', ')} (${skipReasonLabel(reason)})`)
    .join(' · ');
}

/** 고른 이유. 오케스트레이터가 쓴 글이나, 맞은 glob·라벨. 없으면 빈 문자열. */
function selectionReason(selection: ReviewerSelection): string {
  if (selection.reason.trim() === '') return '';
  switch (selection.by) {
    case 'orchestrator':
      return line(selection.reason);
    case 'paths':
    case 'labels':
      return inlineCode(truncate(selection.reason, LINE_MAX_CHARS));
    default:
      return '';
  }
}

const SKIP_LABELS: ReadonlyMap<string, string> = new Map(Object.entries(REVIEWER_SKIP_LABEL));

function skipReasonLabel(reason: string): string {
  return SKIP_LABELS.get(reason) ?? line(reason);
}

/** 리뷰어의 결과: 실패, 또는 그 리뷰어가 sources 에 든 버려지지 않은 지적 수. 실행 기록이 없으면 `-`. */
function reviewerResult(result: ResultBundle, name: string): string {
  // 보충 리뷰가 있으면 한 리뷰어의 실행이 둘 이상이다. 하나라도 성공했으면 그 리뷰어는 성공이다.
  if (!succeededReviewAgents(result.agents).includes(name)) {
    const failed = failedReviewAgents(result.agents).some((record) => record.agent === name);
    return failed ? TEXT.reviewerFailed : '-';
  }
  const count = result.findings.filter(
    (finding) => finding.disposition !== 'dropped' && finding.sources.includes(name),
  ).length;
  return TEXT.reviewerFindings(count);
}

function renderFooter(result: ResultBundle, runUrl: string | null): string {
  const backends = [
    ...new Set(result.agents.flatMap((run) => (run.profile === null ? [] : [line(run.profile)]))),
  ];
  const parts: string[] = [];
  if (backends.length > 0) parts.push(`${TEXT.backends} ${backends.join(', ')}`);
  parts.push(`${TEXT.commit} ${inlineCode(result.pr.headSha.slice(0, 7))}`);
  parts.push(`${TEXT.round(result.round)} ${MODE_LABEL[result.mode]}`);
  const url = runUrl === null ? null : safeUrl(runUrl);
  if (url !== null) parts.push(`[${TEXT.runLog}](${url})`);
  return `<sub>${parts.join(' · ')}</sub>`;
}

// ── 지적 코멘트의 부품 ────────────────────────────────────────────────────

function renderSuggestion(suggestion: string, committable: boolean): string {
  const code = suggestion.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const fence = fenceFor(code);
  const block = (info: string) =>
    code === '' ? `${fence}${info}\n${fence}` : `${fence}${info}\n${code}\n${fence}`;
  return committable ? block('suggestion') : `${TEXT.suggestionNotCommittable}\n\n${block('')}`;
}

/** 근거, 함께 묶은 지적, 체크리스트를 접어 둔 절. 모두 없으면 빈 문자열. */
function renderFindingDetails(finding: FinalFinding, merged: readonly FinalFinding[]): string {
  const blocks: string[] = [];
  if (finding.evidence.length > 0) {
    blocks.push(`**${TEXT.evidence}**\n\n${bulletList(finding.evidence.map(line))}`);
  }
  if (merged.length > 0) {
    const items = merged.map(
      (other) => `${line(other.title)} (${line(other.reviewer)}, ${findingAt(other)})`,
    );
    blocks.push(`**${TEXT.merged}**\n\n${limitedList(items, false)}`);
  }
  const { checks } = finding;
  if (checks !== null) {
    const items = FINDING_CHECKS.map(
      (check) => `${checks[check] ? TEXT.checkPassed : TEXT.checkFailed} ${CHECK_LABEL[check]}`,
    );
    blocks.push(`**${TEXT.checks}** ${items.join(' · ')}`);
    const note = finding.verification.reason;
    if (note !== null) blocks.push(sanitizeModelText(truncate(note, LONG_TEXT_MAX_CHARS)));
  }
  return blocks.length === 0 ? '' : details(TEXT.evidenceAndChecks, joinBlocks(blocks));
}

function findingSignature(finding: FinalFinding): string {
  const parts = [`${TEXT.reviewers} ${finding.sources.map(line).join(', ')}`];
  if (finding.severity !== finding.originalSeverity) {
    parts.push(
      TEXT.severityChanged(
        SEVERITY_LABEL[finding.originalSeverity],
        SEVERITY_LABEL[finding.severity],
      ),
    );
  }
  if (finding.verification.status === 'skipped') parts.push(VERIFICATION_LABEL.skipped);
  return `<sub>${parts.join(' · ')}</sub>`;
}

/** 목록 안의 분류 표기. 예: `🔴 버그`. */
function severityText(severity: Severity): string {
  return `${SEVERITY_ICON[severity]} ${SEVERITY_NAME[severity]}`;
}

// ── 보고서의 부품 ─────────────────────────────────────────────────────────

function severityCell(finding: FinalFinding): string {
  const severity = SEVERITY_LABEL[finding.severity];
  return finding.severity === finding.originalSeverity
    ? severity
    : TEXT.severityChanged(SEVERITY_LABEL[finding.originalSeverity], severity);
}

/** 거짓으로 답한 체크 항목. 없거나 답하지 않았으면 `-`. */
function checksCell(finding: FinalFinding): string {
  const { checks } = finding;
  if (checks === null) return '-';
  const failed = FINDING_CHECKS.filter((check) => !checks[check]);
  return failed.length === 0 ? '-' : failed.join(', ');
}

function findingLocation(finding: FinalFinding): string {
  const { anchor, claimed } = finding;
  if (anchor.kind === 'line') {
    return `${location(anchor.path, anchor.startLine, anchor.line)} (${anchor.match})`;
  }
  const claimedAt = location(claimed.path, claimed.startLine, claimed.endLine);
  return `${claimedAt} (${anchor.kind}: ${ANCHOR_REASON_LABEL[anchor.reason]})`;
}

function verificationCell(finding: FinalFinding): string {
  const { verification } = finding;
  const parts = [VERIFICATION_LABEL[verification.status]];
  if (verification.profile !== null) parts.push(`(${line(verification.profile)})`);
  if (verification.reason !== null) parts.push(`: ${line(verification.reason)}`);
  return parts.join(' ');
}

function dispositionCell(finding: FinalFinding): string {
  const parts = [DISPOSITION_LABEL[finding.disposition]];
  if (finding.dispositionReason !== null) {
    parts.push(`(${DISPOSITION_REASON_LABEL[finding.dispositionReason]})`);
  }
  if (finding.duplicateOf !== null) parts.push(`→ ${inlineCode(finding.duplicateOf)}`);
  return parts.join(' ');
}

function formatAttempt(attempt: AgentRunRecord['attempts'][number]): string {
  const parts = [`${line(attempt.profile)}: ${ATTEMPT_STATUS_LABEL[attempt.status]}`];
  if (attempt.reason !== null) parts.push(`(${attempt.reason})`);
  if (attempt.message !== null) parts.push(line(attempt.message));
  parts.push(formatDuration(attempt.durationMs));
  return parts.join(' ');
}

function formatUsage(run: AgentRunRecord): string {
  if (run.usage === null) return '-';
  const { usage } = run;
  const parts = [
    `입력 ${formatNumber(usage.inputTokens)}`,
    `출력 ${formatNumber(usage.outputTokens)}`,
    `캐시 ${formatNumber(usage.cachedInputTokens)}`,
  ];
  if (usage.costUsd !== null) parts.push(`$${usage.costUsd.toFixed(2)}`);
  return parts.join(' / ');
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}초`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}분 ${whole % 60}초`;
}

function formatNumber(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 마크다운 표. 행이 없으면 빈 문자열.
 * GFM 은 인라인 코드보다 먼저 `|` 로 칸을 나눈다. 인라인 코드 안의 `|` 도 칸을 나눠 코드가 깨지므로
 * `|` 를 모두 문자 참조로 바꾼다. 칸 안의 글에는 줄바꿈이 없다 (line 과 inlineCode 가 지운다).
 */
function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  if (rows.length === 0) return '';
  const cell = (text: string) => text.replace(/\|/g, '&#124;') || ' ';
  const row = (cells: readonly string[]) => `| ${cells.map(cell).join(' | ')} |`;
  return [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n');
}

// ── 공통 ──────────────────────────────────────────────────────────────────

/** 믿지 않는 한 줄짜리 글. 길면 자른다. */
function line(text: string): string {
  return sanitizeModelLine(truncate(text, LINE_MAX_CHARS));
}

/** 경로나 SHA 같은 값을 인라인 코드로 넣는다. 안의 백틱보다 긴 백틱으로 감싼다. */
function inlineCode(value: string): string {
  const text = value.replace(/[\r\n]+/g, ' ');
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
  const ticks = '`'.repeat(longest + 1);
  const padded = /^[` ]|[` ]$/.test(text) ? ` ${text} ` : text;
  return `${ticks}${padded}${ticks}`;
}

function location(path: string, startLine: number, endLine: number): string {
  const lines = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  return `${inlineCode(path)} ${lines}`;
}

/**
 * 판정을 막고 있는 이전 must(버그) 지적을 알리는 한 줄 (알림 `previous_must_open` 의 문장).
 * threads 는 previous.ts 의 unresolvedPreviousMust 결과다. 비어 있으면 안 된다.
 *
 * 전체 리뷰에는 이전 지적의 판정 목록이 없고, 작성자가 닫은 스레드는 PR 화면에서 접혀 있다.
 * 새 지적이 없는데 판정이 막힌 이유와 그 스레드를 찾을 길을 이 줄이 준다.
 * 링크는 한 줄 상한(LINE_MAX_CHARS) 안에 온전히 들어가는 만큼만 넣고, 나머지는 건수로 적는다.
 */
export function renderPreviousMustNote(threads: readonly PreviousThread[]): string {
  const head = TEXT.previousMustOpen(threads.length);
  const tail = TEXT.previousMustOpenTail;
  const rest = (shown: number) => (shown < threads.length ? ` 외 ${threads.length - shown}건` : '');
  const links: string[] = [];
  for (const [index, thread] of threads.entries()) {
    const url = safeUrl(thread.url);
    if (url === null) break;
    const next = [...links, `[스레드 ${index + 1}](${url})`];
    const length = `${head} (${next.join(', ')}${rest(next.length)})${tail}`.length;
    if (length > LINE_MAX_CHARS) break;
    links.push(next.at(-1) ?? '');
  }
  return links.length === 0
    ? `${head}${tail}`
    : `${head} (${links.join(', ')}${rest(links.length)})${tail}`;
}

/** 링크로 넣어도 되는 주소. 마크다운 링크 문법을 깨는 문자가 있으면 null. */
function safeUrl(url: string): string | null {
  return /^https?:\/\/[^\s<>()[\]`'"\\]+$/.test(url) ? url : null;
}

function section(title: string, content: string): string {
  return content.trim() === '' ? '' : `#### ${title}\n\n${content}`;
}

function details(summary: string, content: string): string {
  return `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;
}

function bulletList(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join('\n');
}

/** 믿지 않는 글의 목록. SUMMARY_LIST_MAX_ITEMS 까지 적고 나머지는 "외 N건"으로 줄인다. */
function limitedList(items: readonly string[], sanitize = true): string {
  const shown = items
    .slice(0, SUMMARY_LIST_MAX_ITEMS)
    .map((item) => (sanitize ? line(item) : item))
    .filter((item) => item !== '');
  const hidden = items.length - Math.min(items.length, SUMMARY_LIST_MAX_ITEMS);
  return bulletList(hidden > 0 ? [...shown, TEXT.more(hidden)] : shown);
}

function joinBlocks(blocks: readonly string[]): string {
  return blocks.filter((block) => block.trim() !== '').join('\n\n');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  // 서로게이트 쌍의 반쪽을 남기지 않는다.
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}
