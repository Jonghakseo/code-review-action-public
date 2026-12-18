import { z } from 'zod';
import { FindingMarkerSchema, ReviewMarkerSchema } from '../marker.ts';
import { RepoRefSchema } from './bundle.ts';
import { PreviousStatusSchema } from './common.ts';

/**
 * 피드백 수집기(`feedback collect`)가 PR 하나마다 쓰는 파일의 스키마.
 *
 * 파일은 PR 의 현재 상태를 통째로 다시 쓴 스냅샷이다. 같은 PR 을 다시 수집하면 덮어쓴다.
 * 그래서 수집은 몇 번을 돌려도 결과가 같다.
 */
export const FEEDBACK_SCHEMA_VERSION = 1;

/**
 * 지적 하나의 결과.
 * - addressed: 지적대로 코드가 바뀌었다.
 * - dismissed: 코드를 바꾸지 않고 닫았다 (설명이 받아들여졌거나, 다른 곳에서 고쳤거나, 안 고치기로 했다).
 * - rejected: 사람이 틀린 지적이라고 표시했다 (👎).
 * - ignored: PR 이 닫힐 때까지 아무 반응이 없었다.
 * - pending: PR 이 아직 열려 있고 결과가 정해지지 않았다.
 */
export const FINDING_OUTCOMES = [
  'addressed',
  'dismissed',
  'rejected',
  'ignored',
  'pending',
] as const;
export const FindingOutcomeSchema = z.enum(FINDING_OUTCOMES);
export type FindingOutcome = z.infer<typeof FindingOutcomeSchema>;

/**
 * 결과를 그렇게 판정한 근거. 근거가 약한 것을 지표에서 가려낼 수 있게 남긴다.
 * - rereview: 재리뷰 에이전트의 판정 (resolved → addressed, accepted → dismissed).
 * - resolved_outdated: 스레드가 닫혔고 그 줄이 바뀌었다 → addressed.
 * - outdated: 스레드는 열려 있지만 그 줄이 바뀌었다 → addressed (약한 근거).
 * - resolved: 스레드가 닫혔지만 그 줄은 그대로다 → dismissed. 다른 파일에서 고친 경우도 여기 들어간다.
 * - replied: 사람이 답글만 달고 PR 이 닫혔다 → dismissed.
 * - thumbs_down: 사람의 👎 가 👍 보다 많다 → rejected.
 * - none: 아무 신호가 없다 → ignored 또는 pending.
 */
export const OUTCOME_BASES = [
  'rereview',
  'resolved_outdated',
  'outdated',
  'resolved',
  'replied',
  'thumbs_down',
  'none',
] as const;
export const OutcomeBasisSchema = z.enum(OUTCOME_BASES);
export type OutcomeBasis = z.infer<typeof OutcomeBasisSchema>;

export const FindingRecordSchema = z.object({
  marker: FindingMarkerSchema,
  /** 이 지적이 게시된 리뷰의 회차. 리뷰를 찾지 못하면 null. */
  round: z.int().positive().nullable(),
  path: z.string(),
  commentUrl: z.string(),
  createdAt: z.string(),
  signals: z.object({
    isResolved: z.boolean(),
    isOutdated: z.boolean(),
    /** 스레드를 닫은 계정. 안 닫혔으면 null. */
    resolvedBy: z.string().nullable(),
    /** 이 봇이 닫았는지. */
    resolvedByBot: z.boolean(),
    /** 사람이 누른 👍 와 👎 수. 봇의 반응은 세지 않는다. */
    thumbsUp: z.int().min(0),
    thumbsDown: z.int().min(0),
    /** 사람이 단 답글 수. */
    humanReplies: z.int().min(0),
    /** 재리뷰가 내린 마지막 판정. 없으면 null. */
    rereviewStatus: PreviousStatusSchema.nullable(),
  }),
  outcome: FindingOutcomeSchema,
  basis: OutcomeBasisSchema,
});
export type FindingRecord = z.infer<typeof FindingRecordSchema>;

export const PullFeedbackSchema = z.object({
  schemaVersion: z.literal(FEEDBACK_SCHEMA_VERSION),
  collectedAt: z.string(),
  repo: RepoRefSchema,
  pr: z.object({
    number: z.int().positive(),
    url: z.string(),
    author: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    createdAt: z.string(),
    closedAt: z.string().nullable(),
  }),
  reviews: z.array(
    z.object({
      marker: ReviewMarkerSchema,
      state: z.string(),
      submittedAt: z.string(),
      url: z.string(),
    }),
  ),
  findings: z.array(FindingRecordSchema),
});
export type PullFeedback = z.infer<typeof PullFeedbackSchema>;

// ── 지표 ──────────────────────────────────────────────────────────────────

/**
 * 묶음(리뷰어, 분류, 심각도)의 건강 상태. 임계값은 src/feedback/metrics.ts 에 있다.
 * - low_data: 표본이 모자라 판단하지 않는다.
 * - noisy: 👎 가 많다.
 * - ignored: 반영률이 낮다.
 * - healthy: 그 밖.
 */
export const HEALTH_STATES = ['low_data', 'noisy', 'ignored', 'healthy'] as const;
export const HealthStateSchema = z.enum(HEALTH_STATES);
export type HealthState = z.infer<typeof HealthStateSchema>;

export const MetricRowSchema = z.object({
  /** 묶음의 이름 (리뷰어 이름, 분류, 심각도). */
  key: z.string(),
  total: z.int().min(0),
  addressed: z.int().min(0),
  dismissed: z.int().min(0),
  rejected: z.int().min(0),
  ignored: z.int().min(0),
  pending: z.int().min(0),
  thumbsUp: z.int().min(0),
  thumbsDown: z.int().min(0),
  /** addressed / (addressed + dismissed + rejected + ignored). 분모가 0이면 null. */
  adoptionRate: z.number().min(0).max(1).nullable(),
  health: HealthStateSchema,
});
export type MetricRow = z.infer<typeof MetricRowSchema>;

export const MetricsReportSchema = z.object({
  schemaVersion: z.literal(FEEDBACK_SCHEMA_VERSION),
  generatedAt: z.string(),
  /** 집계한 PR 수와 기간. */
  pulls: z.int().min(0),
  since: z.string().nullable(),
  overall: MetricRowSchema,
  byReviewer: z.array(MetricRowSchema),
  byCategory: z.array(MetricRowSchema),
  bySeverity: z.array(MetricRowSchema),
});
export type MetricsReport = z.infer<typeof MetricsReportSchema>;
