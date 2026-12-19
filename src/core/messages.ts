import type { VerificationStatus } from './marker.ts';
import type { ReviewerSkipReason, SkipReason } from './plan.ts';
import type { FindingCheck } from './schema/agent-io.ts';
import type {
  AgentAttempt,
  AnchorFallbackReason,
  Disposition,
  DispositionReason,
  Note,
  ReviewerSelection,
} from './schema/bundle.ts';
import type {
  PreviousStatus,
  ReviewDepth,
  ReviewMode,
  RiskLevel,
  Severity,
  Verdict,
  VerdictCap,
} from './schema/common.ts';

/**
 * PR 과 보고서에 보이는 문구. render.ts 가 쓴다.
 *
 * SEVERITY_LABEL 과 SEVERITY_NAME 은 뱃지 주소에 들어간다. 뱃지 주소에는 이 파일의 표기와 건수만 들어간다.
 */

/** 영어 표기. 뱃지의 왼쪽과 표에 쓴다. */
export const SEVERITY_LABEL: Readonly<Record<Severity, string>> = {
  must: 'Must',
  should: 'Should',
  nit: 'Nit',
};

/** 한국어 이름. 문장과 뱃지의 오른쪽에 쓴다. */
export const SEVERITY_NAME: Readonly<Record<Severity, string>> = {
  must: '버그',
  should: '고쳐야 함',
  nit: '하면 좋음',
};

/** 뱃지 색 (shields.io 의 16진 색). */
export const SEVERITY_COLOR: Readonly<Record<Severity, string>> = {
  must: 'd1242f',
  should: 'bc4c00',
  nit: '0969da',
};

/** 목록 안에서 뱃지 대신 쓰는 글자 표기의 아이콘. 목록 안의 뱃지는 줄 높이를 흐트린다. */
export const SEVERITY_ICON: Readonly<Record<Severity, string>> = {
  must: '🔴',
  should: '🟠',
  nit: '🔵',
};

export const VERDICT_LABEL: Readonly<Record<Verdict, string>> = {
  approve: '✅ 승인',
  request_changes: '⛔ 수정 요청',
  comment: '💬 코멘트',
};

/** 판정의 이름. 판정 뱃지와 문장에 쓴다. */
export const VERDICT_NAME: Readonly<Record<Verdict, string>> = {
  approve: '승인',
  request_changes: '수정 요청',
  comment: '코멘트',
};

export const VERDICT_COLOR: Readonly<Record<Verdict, string>> = {
  approve: '1a7f37',
  request_changes: 'd1242f',
  comment: '57606a',
};

/** 위험도의 이름. 위험도 뱃지와 문장에 쓴다. */
export const RISK_NAME: Readonly<Record<RiskLevel, string>> = {
  low: '낮음',
  medium: '보통',
  high: '높음',
  very_high: '매우 높음',
};

/** 위험도 뱃지의 색. 판정 뱃지 옆에 놓인다. 승인의 초록과 헷갈리지 않게 낮음은 회색이다. */
export const RISK_COLOR: Readonly<Record<RiskLevel, string>> = {
  low: '57606a',
  medium: '9a6700',
  high: 'bc4c00',
  very_high: 'd1242f',
};

/**
 * 게시한 판정이 오케스트레이터의 판정과 다른 이유. 본문의 판정 근거 아래 한 줄이 된다.
 * proposed 는 오케스트레이터의 판정 이름(VERDICT_NAME), posted 는 게시한 판정이다.
 * head_moved, denied 는 게시 단계에서 생긴다.
 */
export const VERDICT_CAP_TEXT: Readonly<
  Record<VerdictCap | 'head_moved' | 'denied', (proposed: string, posted: Verdict) => string>
> = {
  no_decision: (_proposed, posted) =>
    posted === 'request_changes'
      ? '판정을 내리지 못함. 끝나지 않은 버그 지적이 있어 수정 요청으로 남김.'
      : '판정을 내리지 못해 코멘트로 남김.',
  no_reviewer: () => '리뷰를 끝낸 리뷰어가 없어 코멘트로 남김.',
  partial: (proposed) =>
    `판정은 **${proposed}**임. 다만 리뷰가 온전히 끝나지 않아 코멘트로 남김. 이유는 아래 알림에 있음.`,
  must_open: (proposed) =>
    `판정은 **${proposed}**임. 다만 끝나지 않은 버그 지적이 있어 코멘트로 남김.`,
  must_overruled: (proposed) =>
    `판정은 **${proposed}**임. 다만 리뷰어가 버그로 본 지적 중에 확인 단계에서 빠지거나 낮아진 것이 있어 코멘트로 남김.`,
  not_allowed: (proposed) => `판정은 **${proposed}**임. 저장소 설정상 이 판정은 코멘트로만 남김.`,
  risk: (proposed) =>
    `판정은 **${proposed}**임. 위험도가 AI 승인 한도를 넘어 코멘트로 남김. 사람이 확인해야 함.`,
  risk_unknown: (proposed) =>
    `판정은 **${proposed}**임. 위험도를 정하지 못해 코멘트로 남김. 이 저장소는 위험도가 정해져야 AI 승인이 가능함.`,
  head_moved: () => '리뷰한 뒤에 새 커밋이 올라와 코멘트로 남김.',
  denied: () => 'GitHub 가 이 판정을 받지 않아 코멘트로 남김.',
};

/**
 * 알림을 누가 읽어야 하는지.
 * - author: PR 작성자와 리뷰를 읽는 사람. 할 일이 생기거나, 리뷰를 어디까지 믿을지가 달라지는 것.
 * - operator: 이 액션을 설치하고 운영하는 사람. 설정이나 실행 환경의 일.
 *
 * 결과를 partial 로 만드는 알림은 모두 author 다. 승인하지 않은 이유를 본문에서 찾을 수 있어야 한다.
 */
export const NOTE_AUDIENCE: Readonly<Record<Note['kind'], 'author' | 'operator'>> = {
  partial_failure: 'author',
  diff_unread: 'author',
  deadline: 'author',
  knowledge_unavailable: 'author',
  finalize_incomplete: 'author',
  incremental_unavailable: 'author',
  behind_base: 'author',
  head_moved: 'author',
  previous_must_open: 'author',
  previous_listed_unchecked: 'author',
  changes_requested_kept: 'author',
  dismiss_denied: 'author',
  selection_fallback: 'operator',
  incremental_truncated: 'operator',
  comment_rejected: 'operator',
  verdict_denied: 'operator',
  bot_login_mismatch: 'operator',
};

/** 지적 코멘트의 서명과 보고서에 쓰는 확인 상태. */
export const VERIFICATION_LABEL: Readonly<Record<VerificationStatus, string>> = {
  confirmed: '오케스트레이터가 확인함',
  uncertain: '판단 보류 (예전 리뷰)',
  refuted: '체크리스트에서 걸러짐',
  skipped: '오케스트레이터가 확인하지 못함',
  not_required: '중복으로 정리됨',
};

/** 체크리스트 항목의 사람 말. */
export const CHECK_LABEL: Readonly<Record<FindingCheck, string>> = {
  codeMatches: '코드가 지적과 같음',
  causedByChange: '이 PR 의 변경',
  pathTraced: '일어나는 경로 확인',
  unguarded: '막는 곳 없음',
  unintended: '의도한 동작 아님',
};

/** 리뷰 구성 표의 "고른 방법". */
export const SELECTION_BY_LABEL: Readonly<Record<ReviewerSelection['by'], string>> = {
  always: '항상',
  paths: '규칙 (경로)',
  labels: '규칙 (라벨)',
  orchestrator: '오케스트레이터',
  fallback: '오케스트레이터 실패로 모두 실행',
};

/** 실행하지 않은 리뷰어의 이유. not_selected 는 오케스트레이터가 후보 중에서 고르지 않은 것이다. */
export const REVIEWER_SKIP_LABEL: Readonly<Record<ReviewerSkipReason | 'not_selected', string>> = {
  disabled: '꺼져 있음',
  light_depth: '작은 변경이라 상시 리뷰어만 실행',
  no_knowledge: '붙은 지식 소스 없음',
  no_rule_matched: '맞는 규칙 없음',
  not_selected: '오케스트레이터가 고르지 않음',
};

export const ANCHOR_REASON_LABEL: Readonly<Record<AnchorFallbackReason, string>> = {
  file_not_in_diff: '이 PR 이 바꾼 파일이 아님',
  quote_not_found: '인용한 코드를 파일에서 찾지 못함',
  outside_hunks: '바뀐 줄 밖임',
  no_patch: 'GitHub 가 이 파일의 diff 를 주지 않음',
};

export const DISPOSITION_LABEL: Readonly<Record<Disposition, string>> = {
  inline: '줄 코멘트',
  file: '파일 코멘트',
  summary: '본문 목록',
  dropped: '버림',
};

export const DISPOSITION_REASON_LABEL: Readonly<Record<DispositionReason, string>> = {
  duplicate: '같은 리뷰의 다른 지적과 같은 문제',
  duplicate_existing: '이미 달린 스레드와 같은 문제',
  check_failed: '체크리스트의 필수 항목이 거짓',
  cap: '지적 수 상한을 넘음',
  unanchored: '달 위치가 없음',
  outside_current_diff: '게시할 때의 diff 에 그 줄이 없음',
  comment_rejected: 'GitHub 가 코멘트를 받지 않음',
};

export const PREVIOUS_STATUS_LABEL: Readonly<Record<PreviousStatus, string>> = {
  resolved: '해결됨',
  accepted: '설명 수용',
  unresolved: '미해결',
};

export const MODE_LABEL: Readonly<Record<ReviewMode, string>> = {
  full: '전체 리뷰',
  rereview: '재리뷰',
};

export const DEPTH_LABEL: Readonly<Record<ReviewDepth, string>> = {
  light: '가볍게',
  standard: '표준',
};

export const ATTEMPT_STATUS_LABEL: Readonly<Record<AgentAttempt['status'], string>> = {
  ok: '성공',
  failed: '실패',
  skipped: '건너뜀',
};

export const TEXT = {
  reviewTitle: 'AI 코드 리뷰',
  noFindings: '지적 없음',
  verdictBadgeLeft: '판정',
  verdictAlt: (verdict: string) => `판정: ${verdict}`,
  countAlt: (name: string, count: number) => `${name} ${count}건`,
  verdictReason: '판정',
  risk: '위험도',
  riskAlt: (risk: string) => `위험도: ${risk}`,
  overview: '변경 요약',
  findings: '지적',
  findingsHeaders: ['지적', '리뷰어'],
  notes: '알림',
  operatorNotes: (count: number) => `운영 알림 ${count}건`,
  humanReview: '사람 리뷰 권장',
  previous: '이전 지적',
  previousCounts: (settled: number, open: number) => `끝남 ${settled} · 남음 ${open}`,
  settledFold: (count: number) => `끝난 지적 ${count}건`,
  needsHumanCheck: '사람 확인 필요',
  thread: '스레드',
  listed: '줄에 달지 못한 지적',
  listedFold: (count: number) => `${count}건 펼치기`,
  more: (count: number) => `외 ${count}건`,
  metaAdvice: '설계 제안',
  composition: '리뷰 구성',
  compositionSummary: (names: string) => `리뷰 구성 · 리뷰어 ${names}`,
  /**
   * 마지막 열의 제목은 글자 사이에 U+2060(WORD JOINER)을 넣어 줄이 바뀌지 않게 한다. 이 열의 칸은 `2건` 처럼 짧다.
   * 긴 열에 너비를 빼앗기면 열이 그 칸 너비까지 줄고, 한글은 글자마다 줄을 바꿀 수 있어 제목이 `지` / `적` 두 줄로 꺾인다
   * (2026-12-09 에 1280px 창에서 확인).
   */
  compositionHeaders: ['리뷰어', '고른 방법', '지\u2060적'],
  /** 보고서의 리뷰 구성 (재리뷰). wholeDiff 는 지난 리뷰 이후의 변경을 구하지 못해 PR 전체를 본 경우다. */
  compositionRereview: (wholeDiff: boolean) =>
    wholeDiff
      ? '재리뷰 에이전트가 이전 지적과 PR 전체의 변경을 봄.'
      : '재리뷰 에이전트가 이전 지적과 지난 리뷰 이후의 변경을 봄.',
  notRun: '실행하지 않음',
  /**
   * 수와 `건` 사이에도 U+2060 을 넣는다. 지적이 두 자리면 칸이 제목(`지적`)보다 넓어, 좁아진 열에서 `11` / `건` 으로 꺾였다
   * (2026-12-10 에 실제 리뷰를 1280px 창에서 확인).
   */
  reviewerFindings: (count: number) => `${count}\u2060건`,
  reviewerFailed: '실패',
  omitted: '본문이 길어서 일부 절을 뺌. 전체는 실행 로그의 보고서에 있음.',
  reviewers: '리뷰어',
  backends: '백엔드',
  commit: '커밋',
  round: (round: number) => `${round}회차`,
  runLog: '실행 로그',
  /**
   * 재리뷰 본문의 꼬리말 앞 한 줄: 무엇을 봤는지와 전체 리뷰를 받는 방법. 재리뷰의 본문에는 리뷰 구성 절이 없고 이 줄이 대신한다.
   * 예전에는 리뷰 구성 한 줄("…지난 리뷰 이후의 변경을 봄")과 이 줄이 같은 말을 두 번 했다.
   * wholeDiff 면 알림("PR 전체를 다시 봄")과 어긋나지 않게 쓴다.
   */
  rereviewHint: (wholeDiff: boolean) =>
    `${wholeDiff ? '이번 재리뷰는 이전 지적과 PR 전체의 변경을 봄.' : '재리뷰는 이전 지적과 지난 리뷰 이후의 변경만 봄.'} ` +
    '전문 리뷰어까지 다시 돌리려면 전체 리뷰를 요청하면 됨 (`/review full` 코멘트를 받는 워크플로면 그 코멘트로, 아니면 워크플로를 `mode: full` 로 실행).',
  severityChanged: (from: string, to: string) => `${from} → ${to}`,
  fileAnchorNotice: (location: string, reason: string) =>
    `> 줄에 달지 못함. ${reason}. 리뷰어가 짚은 위치는 ${location} 임.`,
  suggestionNotCommittable: '제안 코드 (위치를 줄 단위로 확인하지 못해 바로 적용할 수는 없음)',
  evidenceAndChecks: '근거와 확인',
  evidence: '근거',
  checks: '오케스트레이터의 확인',
  merged: '함께 묶은 지적',
  checkPassed: '✅',
  checkFailed: '❌',
  threadReplySignature: '재리뷰: 아직 해결되지 않았다고 봄.',
  threadReplyAccepted: '재리뷰: 설명을 받아들임.',
  threadReplyAcceptedNeedsHuman:
    '재리뷰: 설명이 타당하다고 봄. 버그 지적이라 닫지는 않음. 작성자가 아닌 사람이 확인한 뒤 닫아야 함.',
  threadReplyResolvedNeedsHuman:
    '재리뷰: 해결된 것으로 봄. 버그 지적인데 지적한 줄도, 근거로 든 위치도 바뀌지 않아 닫지는 않음. 작성자가 아닌 사람이 확인한 뒤 닫아야 함.',
  previousMustOpen: (count: number) => `끝나지 않은 이전 버그 지적이 ${count}건 있음`,
  previousMustOpenTail:
    '. 작성자가 아닌 사람이 스레드를 닫거나, 코드를 고친 뒤 재리뷰에서 해결로 확인되면 끝남.',
  noReason: '(근거 없음)',
  reportTitle: '코드 리뷰 보고서',
  reportSummary: '개요',
  reportAgents: '에이전트 실행',
  reportFindings: '지적',
  reportDiscarded: '지적으로 만들지 못한 출력',
  reportPrevious: '이전 지적의 판정',
  reportNotes: '알림',
  status: { complete: '완료', partial: '일부' },
  yes: '예',
  no: '아니오',
  none: '없음',
} as const;

/** 건너뜀 알림 코멘트의 첫 줄. */
export const SKIP_ANNOUNCE_TITLE = '### AI 코드 리뷰를 건너뜀';

/** 사유마다: 왜 건너뛰었는지 한 문장 + 할 수 있는 일 한 문장. 숫자는 넣지 않는다 (사유의 이름만 받는다). */
export const SKIP_REASON_TEXT: Readonly<Record<SkipReason, string>> = {
  not_open: 'PR 이 열려 있지 않음. PR 을 다시 연 뒤에 요청하면 됨.',
  fork: '포크에서 온 PR 은 리뷰하지 않음. 같은 저장소의 브랜치에서 PR 을 열면 됨.',
  author: '작성자가 설정의 `gate.skipAuthors` 에 있음. 리뷰가 필요하면 설정에서 작성자를 빼면 됨.',
  label: '설정의 `gate.skipLabels` 에 있는 라벨이 붙어 있음. 라벨을 뗀 뒤에 다시 요청하면 됨.',
  missing_label:
    '설정의 `gate.requireLabels` 에 있는 라벨이 없음. 라벨을 붙인 뒤에 다시 요청하면 됨.',
  no_reviewable_files:
    '바뀐 파일이 모두 리뷰 대상에서 빠짐. 리뷰가 필요하면 설정의 `gate.ignorePaths` 와 `gate.useDefaultIgnores` 를 확인하면 됨.',
  too_many_files:
    '리뷰 대상 파일이 설정의 `gate.maxChangedFiles` 보다 많음. PR 을 나누거나 상한을 올린 뒤에 다시 요청하면 됨.',
  too_many_lines:
    '리뷰 대상 줄이 설정의 `gate.maxChangedLines` 보다 많음. PR 을 나누거나 상한을 올린 뒤에 다시 요청하면 됨.',
};
