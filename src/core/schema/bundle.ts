import { z } from 'zod';
import {
  FindingIdSchema,
  FindingMarkerSchema,
  ListedMarkerSchema,
  ReviewMarkerSchema,
  RunIdSchema,
  VerificationStatusSchema,
} from '../marker.ts';
import { AgentDefinitionSchema } from './agent-def.ts';
import { FINDING_CHECKS, FindingChecksSchema, RawRiskSchema } from './agent-io.ts';
import {
  AgentRoleSchema,
  CategorySchema,
  DiffSideSchema,
  FamilySchema,
  NameSchema,
  PreviousStatusSchema,
  ReviewDepthSchema,
  ReviewModeSchema,
  SeveritySchema,
  ShaSchema,
  VerdictCapSchema,
  VerdictSchema,
} from './common.ts';
import { ConfigSchema } from './config.ts';

/**
 * 단계 사이를 오가는 두 파일의 스키마.
 *
 * - `context.json` (ContextBundle): prepare 가 쓰고 review 가 읽는다. 같은 잡의 작업 디렉터리에 있다.
 *   리뷰에 필요한 모든 입력이 들어 있어서, 이 파일만 있으면 review 를 다시 돌릴 수 있다.
 * - `result.json` (ResultBundle): review 가 쓰고 publish 가 읽는다. 아티팩트로 다른 잡에 넘어간다.
 *   publish 는 이 파일을 믿지 않고 스키마로 다시 검증한다.
 *
 * 읽는 쪽이 이해할 수 없게 형식을 바꿀 때만 BUNDLE_SCHEMA_VERSION 을 올린다.
 */
export const BUNDLE_SCHEMA_VERSION = 2;

/** 작업 디렉터리 안의 파일·디렉터리 이름. 단계들이 같은 이름을 쓰도록 한곳에 둔다. */
export const WORK_FILES = {
  context: 'context.json',
  /** review 가 만드는 결과 디렉터리. 이 디렉터리 전체가 아티팩트로 올라간다. */
  resultDir: 'result',
  result: 'result.json',
  report: 'report.md',
  transcriptsDir: 'transcripts',
  /** 프롬프트에 다 넣지 못한 파일별 diff 를 에이전트가 읽도록 써 두는 디렉터리. */
  diffDir: 'diff',
  /** 설정 디렉터리를 base ref 에서 꺼내 둔 곳. */
  trustedConfigDir: 'trusted-config',
} as const;

// ── 공통 ──────────────────────────────────────────────────────────────────

export const RepoRefSchema = z.object({
  owner: z.string().min(1),
  name: z.string().min(1),
});
export type RepoRef = z.infer<typeof RepoRefSchema>;

export const PullRequestSchema = z.object({
  number: z.int().positive(),
  /** GraphQL 노드 ID. 게시에 쓴다. */
  nodeId: z.string().min(1),
  url: z.string(),
  title: z.string(),
  /** PR 본문. 없으면 빈 문자열. */
  body: z.string(),
  /** 작성자 로그인. GitHub 가 준 표기 그대로. */
  author: z.string(),
  labels: z.array(z.string()),
  draft: z.boolean(),
  state: z.enum(['open', 'closed', 'merged']),
  baseRef: z.string(),
  /** base 브랜치의 끝 커밋. 설정과 지식 문서를 여기서 읽는다. */
  baseSha: ShaSchema,
  headRef: z.string(),
  /** 리뷰하는 커밋. 작업 트리가 이 커밋이다. */
  headSha: ShaSchema,
  /** baseSha 와 headSha 의 공통 조상. PR diff 의 기준이다. */
  mergeBaseSha: ShaSchema,
  isFork: z.boolean(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;

export const FileStatusSchema = z.enum([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);
export type FileStatus = z.infer<typeof FileStatusSchema>;

export const ChangedFileSchema = z.object({
  /** 바뀐 뒤의 경로. 삭제된 파일이면 삭제 전 경로. */
  path: z.string().min(1),
  /** 이름이 바뀌었거나 복사된 파일의 이전 경로. */
  previousPath: z.string().nullable(),
  status: FileStatusSchema,
  additions: z.int().min(0),
  deletions: z.int().min(0),
  /**
   * GitHub 가 준 unified diff 의 hunk 들 (`@@` 로 시작).
   * 인라인 코멘트를 달 수 있는 줄의 기준이다. 바이너리이거나 너무 크면 null.
   */
  patch: z.string().nullable(),
  /** 리뷰 대상에서 뺀 이유(맞은 glob). 리뷰 대상이면 null. */
  excludedBy: z.string().nullable(),
});
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

// ── 이전 리뷰 상태 ────────────────────────────────────────────────────────

export const ThreadCommentSchema = z.object({
  author: z.string(),
  /** 이 봇이 쓴 코멘트인지. */
  isBot: z.boolean(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
});
export type ThreadComment = z.infer<typeof ThreadCommentSchema>;

/**
 * 지적의 근거 위치 하나. 지적 코멘트의 근거 목록에서 `경로:줄` 이나 `경로:시작-끝` 꼴인 항목을 읽은 것이다
 * (core/evidence.ts 의 parseEvidenceLocation). 줄 번호는 그 지적을 단 리뷰의 head 커밋 기준이다.
 */
export const EvidenceLocationSchema = z.object({
  path: z.string().min(1),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
});
export type EvidenceLocation = z.infer<typeof EvidenceLocationSchema>;

/** 이 봇이 이전에 단 지적 스레드 하나. */
export const PreviousThreadSchema = z.object({
  /** GraphQL 노드 ID. */
  threadId: z.string().min(1),
  marker: FindingMarkerSchema,
  /** 봇 코멘트의 제목. 렌더된 본문에서 복원한 것이다. */
  title: z.string(),
  /** 봇 코멘트의 본문. 마커와 서명을 뺀 것이다. */
  body: z.string(),
  path: z.string(),
  /** line = 줄에 단 스레드, file = 파일 단위 스레드. */
  subject: z.enum(['line', 'file']),
  side: DiffSideSchema,
  /**
   * 현재 diff 기준 마지막 줄. 줄 스레드인데 null 이면 코드가 바뀌어 위치를 잃은 것이다.
   * 파일 단위 스레드는 항상 null 이다.
   */
  line: z.int().positive().nullable(),
  /** 여러 줄 스레드의 첫 줄. 한 줄 스레드면 null 이다 (범위는 [line, line]). */
  startLine: z.int().positive().nullable(),
  /** 이 지적이 게시된 리뷰의 회차. 리뷰를 찾지 못하면 null. */
  round: z.int().positive().nullable(),
  isResolved: z.boolean(),
  /** 스레드를 닫은 계정 (GitHub 가 준 표기). 닫히지 않았으면 null. */
  resolvedBy: z.string().nullable(),
  /** 코멘트가 달린 줄이 그 뒤에 바뀌었는지. */
  isOutdated: z.boolean(),
  /**
   * 이 지적을 단 리뷰가 본 head 커밋 (첫 코멘트가 속한 리뷰의 마커). 그 리뷰를 찾지 못하면 null.
   * 근거 위치의 줄 번호가 이 커밋 기준이다. 이 값이 없는 예전 번들은 null 로 읽는다.
   */
  postedHead: ShaSchema.nullable().default(null),
  /** 지적 코멘트의 근거 목록 중 위치로 읽은 것. 이 값이 없는 예전 번들은 빈 것으로 읽는다. */
  evidence: z.array(EvidenceLocationSchema).default([]),
  /**
   * 지적을 단 뒤에 근거 위치의 줄이 바뀌었는지 (core/evidence.ts 의 touchesEvidence).
   * prepare 와 publish 가 GitHub 의 비교 API 로 각각 계산한다 (stages/evidence-changes.ts).
   * 필요할 때만 계산하고, 계산하지 않았거나 알 수 없으면 false 다. 이 값이 없는 예전 번들은 false 로 읽는다.
   */
  evidenceChanged: z.boolean().default(false),
  /** 봇의 첫 코멘트 뒤에 달린 답글. */
  replies: z.array(ThreadCommentSchema),
  url: z.string(),
});
export type PreviousThread = z.infer<typeof PreviousThreadSchema>;

/** 이 봇이 이전에 게시한 리뷰 하나. */
export const PreviousReviewSchema = z.object({
  /** GraphQL 노드 ID. */
  reviewId: z.string().min(1),
  marker: ReviewMarkerSchema,
  /**
   * 그 리뷰가 본문 목록으로만 알린 지적과 심각도 (목록 마커). 스레드가 없어 재리뷰가 다시 보지 않는다.
   * 이 값이 없는 예전 번들은 빈 것으로 읽는다.
   */
  listed: ListedMarkerSchema.default({}),
  /** GitHub 리뷰 상태 (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED). */
  state: z.string(),
  submittedAt: z.string(),
  url: z.string(),
});
export type PreviousReview = z.infer<typeof PreviousReviewSchema>;

/** 지난 리뷰 이후의 변경. */
export const IncrementalDiffSchema = z.object({
  /** 지난 리뷰가 본 커밋. */
  fromSha: ShaSchema,
  /**
   * ok = fromSha 뒤에 커밋이 쌓였다. files 가 그 변경이다.
   * diverged = force-push 나 rebase 로 이력이 갈라졌다. 증분을 만들 수 없다.
   * unavailable = 비교에 실패했다 (커밋이 사라짐 등).
   */
  status: z.enum(['ok', 'diverged', 'unavailable']),
  files: z.array(ChangedFileSchema),
  /** GitHub 가 파일 목록을 다 주지 않았다 (비교 API 는 300개까지만 준다). files 는 일부다. */
  truncated: z.boolean(),
});
export type IncrementalDiff = z.infer<typeof IncrementalDiffSchema>;

/** base 브랜치가 PR 보다 얼마나 앞서 있는지. rebase 대신 요약에 알린다. */
export const StalenessSchema = z.object({
  /** base 에만 있는 커밋 수. */
  behindBy: z.int().min(0),
  /** 그 커밋들이 건드린 파일 중 이 PR 도 바꾼 파일. */
  overlappingFiles: z.array(z.string()),
});
export type Staleness = z.infer<typeof StalenessSchema>;

/** `files` 지식 소스에서 읽은 문서 하나. base ref 의 내용이다. */
export const KnowledgeDocumentSchema = z.object({
  source: NameSchema,
  path: z.string(),
  content: z.string(),
  /** 소스의 maxBytes 때문에 잘렸는지. */
  truncated: z.boolean(),
});
export type KnowledgeDocument = z.infer<typeof KnowledgeDocumentSchema>;

// ── context.json ──────────────────────────────────────────────────────────

export const ContextBundleSchema = z.object({
  schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
  createdAt: z.string(),
  repo: RepoRefSchema,
  pr: PullRequestSchema,
  mode: ReviewModeSchema,
  depth: ReviewDepthSchema,
  /** 이 PR에서 몇 번째 리뷰인지. 이전 봇 리뷰 수 + 1. */
  round: z.int().positive(),
  trigger: z.object({
    event: z.string(),
    action: z.string().nullable(),
    actor: z.string(),
  }),
  /** PR 의 모든 변경 파일. 리뷰 대상이 아닌 파일도 excludedBy 와 함께 들어 있다. */
  files: z.array(ChangedFileSchema),
  previous: z.object({
    reviews: z.array(PreviousReviewSchema),
    /** 이 봇의 모든 지적 스레드. 해결된 것도 포함한다. */
    threads: z.array(PreviousThreadSchema),
    /** 재리뷰일 때만 있다. */
    incremental: IncrementalDiffSchema.nullable(),
  }),
  staleness: StalenessSchema.nullable(),
  /** 이 봇의 계정으로 본 로그인들. normalizeLogin 을 거친 값이다. */
  botLogins: z.array(z.string()),
  /** base ref 에서 읽어 기본값과 내장 프로필을 채운 설정. */
  config: ConfigSchema,
  /** 내장 정의와 사용자 정의를 합치고 덮어쓰기를 적용한 에이전트 정의. 꺼진 것도 들어 있다. */
  agents: z.array(AgentDefinitionSchema),
  knowledgeDocuments: z.array(KnowledgeDocumentSchema),
  /** 저장소 체크아웃의 절대 경로. 에이전트의 작업 디렉터리다. */
  repoDir: z.string().min(1),
  /**
   * 설정 디렉터리를 base ref 에서 꺼내 둔 절대 경로. 설정 디렉터리가 base 에 없으면 null.
   * 사용자 정의 백엔드 모듈과 지식 명령을 여기서 찾는다.
   */
  trustedConfigDir: z.string().nullable(),
});
export type ContextBundle = z.infer<typeof ContextBundleSchema>;

// ── 지적의 최종 모양 ──────────────────────────────────────────────────────

export const ANCHOR_FALLBACK_REASONS = [
  /** 그 파일이 PR 의 변경 파일이 아니다. */
  'file_not_in_diff',
  /** 인용문이 파일에 없다. */
  'quote_not_found',
  /** 위치는 찾았지만 diff 의 hunk 밖이다. */
  'outside_hunks',
  /** GitHub 가 이 파일의 patch 를 주지 않았다 (바이너리, 대용량). */
  'no_patch',
] as const;
export const AnchorFallbackReasonSchema = z.enum(ANCHOR_FALLBACK_REASONS);
export type AnchorFallbackReason = z.infer<typeof AnchorFallbackReasonSchema>;

/**
 * 지적을 GitHub 의 어디에 달지. 줄 대조(src/core/anchor.ts)의 결과다.
 * - line: 인용문이 파일 내용과 맞았고 diff 안에 있다. 인라인 코멘트로 단다.
 * - file: 파일은 PR 에 있지만 줄을 확정하지 못했다. 파일 단위 코멘트로 단다.
 * - none: 파일이 PR 에 없다. 요약에 적는다.
 */
export const AnchorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('line'),
    path: z.string(),
    side: DiffSideSchema,
    /** 범위의 첫 줄. 한 줄이면 line 과 같다. */
    startLine: z.int().positive(),
    /** 범위의 마지막 줄. */
    line: z.int().positive(),
    /**
     * 위치를 얼마나 확인했는지.
     * exact = 인용문이 startLine 에서 시작해 범위 전체를 덮는다. 범위가 통째로 확인됐다.
     * anchored = 인용문이 모델이 말한 범위 안에서 시작한다. 범위의 끝은 모델의 말을 따랐다.
     * relocated = 인용문을 다른 줄에서 찾아 그리로 옮겼다. 범위는 인용문이 맞은 줄들이다.
     * clamped = 범위가 hunk 를 벗어나 hunk 안으로 잘랐다.
     */
    match: z.enum(['exact', 'anchored', 'relocated', 'clamped']),
  }),
  z.object({
    kind: z.literal('file'),
    path: z.string(),
    reason: AnchorFallbackReasonSchema,
  }),
  z.object({
    kind: z.literal('none'),
    reason: AnchorFallbackReasonSchema,
  }),
]);
export type Anchor = z.infer<typeof AnchorSchema>;

/**
 * 오케스트레이터가 지적을 어떻게 확인했는지.
 * - confirmed: 체크리스트를 통과했다.
 * - refuted: 필수 항목이 거짓이라 버렸다.
 * - skipped: 오케스트레이터가 다루지 못했다 (마무리 실패, 빠뜨림).
 * - not_required: 다른 지적이나 기존 스레드의 중복으로 정리됐다.
 * - uncertain: 예전 마커를 읽을 때만 나온다.
 */
export const VerificationSchema = z.object({
  status: VerificationStatusSchema,
  /** 오케스트레이터의 note. 다루지 못했으면 null. */
  reason: z.string().nullable(),
  /** 마무리를 돌린 백엔드 프로필. 다루지 못했으면 null. */
  profile: NameSchema.nullable(),
});
export type Verification = z.infer<typeof VerificationSchema>;

/**
 * 지적을 어디에 보일지.
 * - inline: 줄에 다는 코멘트. file: 파일 단위 코멘트. summary: 리뷰 본문의 목록.
 * - dropped: PR 에 보이지 않는다. 보고서(report.md)에만 남는다.
 */
export const DispositionSchema = z.enum(['inline', 'file', 'summary', 'dropped']);
export type Disposition = z.infer<typeof DispositionSchema>;

export const DISPOSITION_REASONS = [
  /** 오케스트레이터가 같은 리뷰의 다른 지적과 같은 문제로 묶었다. duplicateOf 가 대표 지적이다. (dropped) */
  'duplicate',
  /** 오케스트레이터가 이미 달린 스레드와 같은 문제로 봤다. duplicateOf 가 그 지적이다. (dropped) */
  'duplicate_existing',
  /** 체크리스트의 필수 항목이 거짓이다. failedChecks 에 그 항목이 있다. (dropped) */
  'check_failed',
  /** 개수 상한을 넘었다. (summary) */
  'cap',
  /** 달 위치가 없다. (summary) */
  'unanchored',
  /** (게시 단계) 게시할 때의 diff 에 그 줄이 없다. (summary) */
  'outside_current_diff',
  /** (게시 단계) GitHub 가 코멘트를 받지 않았다. (summary) */
  'comment_rejected',
] as const;
export const DispositionReasonSchema = z.enum(DISPOSITION_REASONS);
export type DispositionReason = z.infer<typeof DispositionReasonSchema>;

export const FinalFindingSchema = z.object({
  id: FindingIdSchema,
  /** 대표 리뷰어. */
  reviewer: NameSchema,
  /** 같은 문제를 지적한 리뷰어 전부. 대표 리뷰어를 포함한다. */
  sources: z.array(NameSchema).min(1),
  /** 대표 리뷰어가 실행된 백엔드 프로필과 그 계열. */
  profile: NameSchema,
  family: FamilySchema,
  title: z.string(),
  /** 최종 심각도. 오케스트레이터가 정한다. */
  severity: SeveritySchema,
  /** 리뷰어가 낸 심각도. */
  originalSeverity: SeveritySchema,
  category: CategorySchema,
  body: z.string(),
  suggestion: z.string().nullable(),
  /**
   * suggestion 을 GitHub 의 "바로 적용" 블록으로 게시해도 되는지.
   * 범위가 통째로 확인됐고(anchor.match = exact) 바뀐 뒤 쪽(RIGHT)일 때만 true 다.
   * false 면 일반 코드 블록으로 보여 준다.
   */
  suggestionCommittable: z.boolean(),
  evidence: z.array(z.string()),
  rule: z.string().nullable(),
  /** 모델이 말한 위치. 디버깅과 평가를 위해 원본을 남긴다. */
  claimed: z.object({
    path: z.string(),
    side: z.enum(['new', 'old']),
    startLine: z.int().positive(),
    endLine: z.int().positive(),
    quote: z.string(),
  }),
  anchor: AnchorSchema,
  verification: VerificationSchema,
  /** 오케스트레이터가 답한 체크리스트. 다루지 못했으면 null. */
  checks: FindingChecksSchema.nullable(),
  /** 거짓이라 지적을 버리거나 낮추게 한 항목. FINDING_CHECKS 순. 없으면 빈 배열. */
  failedChecks: z.array(z.enum(FINDING_CHECKS)),
  disposition: DispositionSchema,
  dispositionReason: DispositionReasonSchema.nullable(),
  /** duplicate 면 대표 지적의 ID, duplicate_existing 이면 기존 스레드의 지적 ID. 그 밖에는 null. */
  duplicateOf: z.string().nullable(),
});
export type FinalFinding = z.infer<typeof FinalFindingSchema>;

// ── 재리뷰 판정 ───────────────────────────────────────────────────────────

/**
 * 이전 지적 하나에 대한 재리뷰의 판정. src/core/previous.ts 의 settlePrevious 가 만든다.
 * 스레드를 닫을지, 답글을 달지는 게시 단계가 이 값과 base ref 의 설정, 그때의 스레드 상태로 정한다.
 */
export const PreviousOutcomeSchema = z.object({
  findingId: FindingIdSchema,
  threadId: z.string().min(1),
  severity: SeveritySchema,
  title: z.string(),
  url: z.string(),
  /** 재리뷰 에이전트의 판정. */
  status: PreviousStatusSchema,
  /** 에이전트가 쓴 판단 근거. 모델의 글이다. */
  note: z.string(),
  /**
   * 이 판정으로 지적이 끝났다고 볼 수 있는지 (previous.ts 의 isSettled). 보고서에 보여 주는 값이다.
   * 게시 단계는 이 값을 믿지 않고 그때의 스레드 상태로 다시 계산한다.
   */
  settled: z.boolean(),
  /**
   * 지난 리뷰 이후 이 스레드의 파일이 바뀌었는지. 알 수 없으면(증분을 만들지 못함) true 다.
   * 게시 단계가 끝나지 않은 스레드에 답글을 달지 정하는 데만 쓴다 (previous.ts 의 shouldReply).
   * 이 값이 없는 예전 결과는 true 로 읽는다.
   */
  fileChanged: z.boolean().default(true),
});
export type PreviousOutcome = z.infer<typeof PreviousOutcomeSchema>;

// ── 에이전트 실행 기록 ────────────────────────────────────────────────────

export const AGENT_FAILURE_REASONS = [
  /** 구독 한도나 rate limit 에 걸렸다. */
  'rate_limited',
  /** 자격 증명이 없거나 거부됐다. */
  'auth',
  /** 서비스 과부하. */
  'overloaded',
  /** 제한 시간을 넘겼다. */
  'timeout',
  /** 전체 제한 시간이나 취소 신호로 중단됐다. */
  'aborted',
  /** 출력이 스키마에 맞지 않는다. */
  'invalid_output',
  /** 턴 수 상한에 닿았다. */
  'max_turns',
  /** 런타임을 시작하지 못했다 (바이너리 없음, 샌드박스 불가). */
  'unavailable',
  /** 그 밖의 오류. */
  'error',
] as const;
export const AgentFailureReasonSchema = z.enum(AGENT_FAILURE_REASONS);
export type AgentFailureReason = z.infer<typeof AgentFailureReasonSchema>;

export const AgentUsageSchema = z.object({
  inputTokens: z.int().min(0),
  outputTokens: z.int().min(0),
  cachedInputTokens: z.int().min(0),
  /** 런타임이 알려 준 추정 비용. 모르면 null. 구독 인증에서는 실제 청구액이 아니다. */
  costUsd: z.number().min(0).nullable(),
  turns: z.int().min(0).nullable(),
});
export type AgentUsage = z.infer<typeof AgentUsageSchema>;

export const AgentAttemptSchema = z.object({
  profile: NameSchema,
  family: FamilySchema,
  /** skipped = 이번 실행에서 이미 막힌 프로필이라 시도하지 않았다. */
  status: z.enum(['ok', 'failed', 'skipped']),
  reason: AgentFailureReasonSchema.nullable(),
  message: z.string().nullable(),
  durationMs: z.int().min(0),
});
export type AgentAttempt = z.infer<typeof AgentAttemptSchema>;

export const AgentRunRecordSchema = z.object({
  agent: NameSchema,
  role: AgentRoleSchema,
  /** 실행을 구분하는 이름. 트랜스크립트 파일 이름이기도 하다. 예: `security`, `orchestrator-finalize`. */
  label: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  status: z.enum(['ok', 'failed']),
  /** 성공한 시도의 프로필과 계열. 실패했으면 null. */
  profile: NameSchema.nullable(),
  family: FamilySchema.nullable(),
  attempts: z.array(AgentAttemptSchema),
  durationMs: z.int().min(0),
  usage: AgentUsageSchema.nullable(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecordSchema>;

// ── result.json ───────────────────────────────────────────────────────────

export const NOTE_KINDS = [
  /** 일부 리뷰어가 실패했다. */
  'partial_failure',
  /** 오케스트레이터가 리뷰어를 고르지 못해 후보를 모두 돌렸다. */
  'selection_fallback',
  /** 전체 제한 시간에 닿아 남은 실행을 멈췄다. */
  'deadline',
  /** 증분 diff 를 만들지 못해 전체 diff 로 재리뷰했다. */
  'incremental_unavailable',
  /** 증분 diff 의 파일 목록이 잘렸다. */
  'incremental_truncated',
  /** base 브랜치가 앞서 있다. */
  'behind_base',
  /** 지식 소스를 쓰지 못했다. */
  'knowledge_unavailable',
  /** 오케스트레이터가 취합하지 못했거나 일부 지적을 다루지 않았다. */
  'finalize_incomplete',
  /** 보충 리뷰 뒤에도 리뷰하지 못한 파일이 있다. */
  'diff_unread',
  /** (게시 단계) 리뷰 뒤에 새 커밋이 올라왔다. */
  'head_moved',
  /** 재리뷰가 다시 보지 않은 이전 지적이 있다 (지난 회차에 본문 목록으로만 알려 스레드가 없다). */
  'previous_listed_unchecked',
  /** (게시 단계) GitHub 가 거부한 코멘트를 요약으로 내렸다. */
  'comment_rejected',
  /** (게시 단계) 승인이나 수정 요청이 거부돼 COMMENT 로 게시했다. */
  'verdict_denied',
  /** (게시 단계) 이 봇의 예전 승인·수정 요청을 철회하지 못했다. */
  'dismiss_denied',
  /** (게시 단계) 게시 계정이 prepare 가 본 봇 계정에 없다. 다음 리뷰가 이번 리뷰를 알아보지 못한다. */
  'bot_login_mismatch',
  /** (게시 단계) 끝나지 않은 이전 must(버그) 지적이 판정을 막고 있다. */
  'previous_must_open',
  /** (게시 단계) 막는 버그 지적이 남아 있어 이 봇의 예전 수정 요청을 철회하지 않았다. */
  'changes_requested_kept',
] as const;
export const NoteSchema = z.object({
  kind: z.enum(NOTE_KINDS),
  /** 사람이 읽는 한국어 문장. */
  message: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

/** 리뷰어 하나를 어떻게 골랐는지. */
export const ReviewerSelectionSchema = z.object({
  name: NameSchema,
  /** always = 항상 실행. paths, labels = 규칙에 맞음. orchestrator = 오케스트레이터가 고름. fallback = 오케스트레이터가 고르지 못해 후보를 모두 실행. */
  by: z.enum(['always', 'paths', 'labels', 'orchestrator', 'fallback']),
  /** 고른 이유. orchestrator 면 모델이 쓴 글, paths 면 맞은 glob, labels 면 맞은 라벨. 그 밖에는 빈 문자열. */
  reason: z.string(),
});
export type ReviewerSelection = z.infer<typeof ReviewerSelectionSchema>;

export const ResultBundleSchema = z.object({
  schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
  /** 이 리뷰 실행의 ID. 리뷰 마커에 들어가고, 같은 결과를 두 번 게시하지 않는 데 쓴다. */
  runId: RunIdSchema,
  createdAt: z.string(),
  repo: RepoRefSchema,
  pr: z.object({
    number: z.int().positive(),
    nodeId: z.string().min(1),
    url: z.string(),
    /** 리뷰한 커밋. */
    headSha: ShaSchema,
  }),
  mode: ReviewModeSchema,
  depth: ReviewDepthSchema,
  round: z.int().positive(),
  /**
   * complete = 봐야 할 것을 다 봤다. partial = 못 본 것이 있다. partial 이면 승인하지 않는다.
   * 기준은 src/core/summary.ts 의 decideStatus 에 있다.
   */
  status: z.enum(['complete', 'partial']),
  /** 게시할 판정. proposedVerdict 를 코드가 한계에 맞춰 내린 것이다 (summary.ts 의 settleVerdict). */
  verdict: VerdictSchema,
  /** 오케스트레이터의 판정. 마무리에 실패했으면 null. 게시되는 판정(verdict)은 이 값을 넘지 않는다. */
  proposedVerdict: VerdictSchema.nullable(),
  /** 리뷰 단계의 settleVerdict 가 판정을 낮춘 이유. 낮추지 않았으면 null. 보고서에 쓴다. 게시 단계는 다시 계산한다. */
  verdictCap: VerdictCapSchema.nullable(),
  /** 오케스트레이터가 쓴 판정 근거. 모델의 글이다. 없으면 빈 문자열. */
  verdictReason: z.string(),
  /** 전체 리뷰에서 리뷰어를 어떻게 골랐는지. 재리뷰면 둘 다 빈 배열. */
  selection: z.object({
    selected: z.array(ReviewerSelectionSchema),
    /** 실행하지 않은 리뷰어. reason 은 plan.ts 의 REVIEWER_SKIP_REASONS 또는 not_selected (오케스트레이터가 고르지 않음). */
    skipped: z.array(z.object({ name: NameSchema, reason: z.string() })),
  }),
  /**
   * 오케스트레이터가 정한 위험도 (단계, 근거가 된 영역, 틀렸을 때 일어나는 일). 영역 이름과 글은 모델이 쓴 것이다.
   * 마무리가 실패했으면 null. 이 값이 없는 예전 결과도 null 로 읽는다.
   */
  risk: RawRiskSchema.nullable().default(null),
  /** 변경 요약. 모델이 쓴 글이다. */
  overview: z.string(),
  notes: z.array(NoteSchema),
  /** 사람 리뷰를 권하는 이유. 비어 있으면 권하지 않는다. */
  humanReview: z.array(z.string()),
  /** 모든 지적. 버린 것도 disposition 과 함께 들어 있다. ID 는 서로 다르다. */
  findings: z.array(FinalFindingSchema),
  /** 지적으로 만들지 못하고 버린 모델 출력 (제목이나 본문이 빔, 완전히 같은 지적의 반복). 보고서에만 나온다. */
  discarded: z.array(
    z.object({
      reviewer: NameSchema,
      title: z.string(),
      reason: z.string(),
    }),
  ),
  /** 재리뷰일 때 이전 지적별 판정. */
  previous: z.array(PreviousOutcomeSchema),
  /** 메타 리뷰어의 제안. 돌지 않았거나 할 말이 없으면 null. */
  metaAdvice: z.string().nullable(),
  agents: z.array(AgentRunRecordSchema),
  durationMs: z.int().min(0),
  /** prepare 가 이 봇의 계정으로 본 로그인들. 게시 계정이 여기 없으면 publish 가 경고한다. */
  botLogins: z.array(z.string()),
});
export type DiscardedFinding = ResultBundle['discarded'][number];
export type ResultBundle = z.infer<typeof ResultBundleSchema>;
