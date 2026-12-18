import { z } from 'zod';

/**
 * 여러 스키마가 함께 쓰는 기본 값들.
 *
 * 이름 규칙: zod 스키마는 `...Schema`, 거기서 얻은 타입은 접미사 없는 이름이다.
 */

// ── 심각도 ────────────────────────────────────────────────────────────────

/**
 * - must: 버그. 코드가 틀리게 동작한다 (틀린 결과, 크래시, 데이터 손실, 보안 구멍, 경쟁 상태). 일어나는 경로를 댈 수 있다.
 * - should: 고쳐야 함. 지금 틀린 동작은 아니지만 고치지 않으면 문제가 된다.
 * - nit: 하면 좋음. 안 고쳐도 되는 제안.
 */
export const SEVERITIES = ['must', 'should', 'nit'] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

/** 심각도 순위. 작을수록 무겁다. 정렬과 "더 낮추기만 한다" 비교에 쓴다. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  must: 0,
  should: 1,
  nit: 2,
};

/**
 * 예전 리뷰가 남긴 값을 지금의 심각도로 읽는다. `question` 은 없어졌고 `nit` 로 읽는다.
 * 이미 게시된 코멘트의 마커에 `severity=question` 이 남아 있다.
 */
export function readLegacySeverity(value: string | undefined): string | undefined {
  return value === 'question' ? 'nit' : value;
}

// ── 분류 ──────────────────────────────────────────────────────────────────

/** 지적의 분류. 닫힌 목록이다. 통계와 표시에만 쓴다. */
export const CATEGORIES = [
  'correctness',
  'security',
  'performance',
  'reliability',
  'data',
  'design',
  'maintainability',
  'testing',
  'docs',
  'convention',
] as const;
export const CategorySchema = z.enum(CATEGORIES);
export type Category = z.infer<typeof CategorySchema>;

// ── 이름 ──────────────────────────────────────────────────────────────────

/**
 * 에이전트, 백엔드 프로필, 체인, 지식 소스의 이름.
 * 소문자·숫자·하이픈만 쓴다. 하이픈이 연달아 오면 안 된다.
 * HTML 주석 마커(`<!-- cra:... -->`)와 MCP 도구 이름에 그대로 들어가기 때문이다.
 */
export const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const NameSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(NAME_PATTERN, '소문자, 숫자, 하이픈만 쓸 수 있고 소문자로 시작해야 합니다');

/** 환경변수 이름. */
export const EnvNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, '환경변수 이름은 대문자, 숫자, 밑줄만 쓸 수 있습니다');

/**
 * 시스템 역할을 맡는 에이전트의 예약된 이름.
 * 이 이름이 아닌 에이전트는 모두 리뷰어다.
 * 쓰는 쪽 저장소가 같은 이름의 정의 파일을 두면 내장 정의를 대신한다.
 */
export const SYSTEM_AGENT_NAMES = ['orchestrator', 'rereview', 'meta-review'] as const;
export type SystemAgentName = (typeof SYSTEM_AGENT_NAMES)[number];
export const AgentRoleSchema = z.enum(['reviewer', ...SYSTEM_AGENT_NAMES]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

// ── Git ───────────────────────────────────────────────────────────────────

/** 커밋 SHA 전체. SHA-1(40자)과 SHA-256(64자) 저장소를 모두 받는다. */
export const ShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** diff 의 어느 쪽인지. GitHub API 가 쓰는 값 그대로다. LEFT = 바뀌기 전, RIGHT = 바뀐 뒤. */
export const DiffSideSchema = z.enum(['LEFT', 'RIGHT']);
export type DiffSide = z.infer<typeof DiffSideSchema>;

// ── 리뷰 ──────────────────────────────────────────────────────────────────

/** full = PR 전체를 여러 리뷰어가 본다. rereview = 이전 지적과 그 뒤 변경을 한 에이전트가 본다. */
export const ReviewModeSchema = z.enum(['full', 'rereview']);
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

/** light = 상시 리뷰어만 돌린다 (오케스트레이터의 선별을 건너뛴다). standard = 선별을 한다. */
export const ReviewDepthSchema = z.enum(['light', 'standard']);
export type ReviewDepth = z.infer<typeof ReviewDepthSchema>;

/**
 * 변경의 위험도. "이 변경이 틀렸을 때 얼마나 넓게, 얼마나 되돌리기 어렵게 깨지는가"다. 지적의 유무와는 다른 축이다.
 * 오케스트레이터가 마무리에서 정한다 (agents/orchestrator.md 의 "위험도 정하는 법").
 * - low: 동작이 바뀌지 않거나, 틀려도 보이는 글과 모양만 어긋난다.
 * - medium: 한 기능 안의 동작이 바뀐다.
 * - high: 여러 기능이 함께 쓰는 코드, 프로세스의 수명과 동시성, 저장 형식, 의존성의 주 버전을 바꾼다.
 * - very_high: 인증과 권한, 비밀값, 바깥에서 닿는 입구, 데이터를 지우는 길, 결제를 바꾼다.
 */
export const RISK_LEVELS = ['low', 'medium', 'high', 'very_high'] as const;
export const RiskLevelSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

/** 위험도 순위. 클수록 위험하다. "이 단계까지만 승인" 비교에 쓴다. */
export const RISK_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  very_high: 3,
};

/** GitHub 리뷰에 붙는 판정. */
export const VerdictSchema = z.enum(['approve', 'request_changes', 'comment']);
export type Verdict = z.infer<typeof VerdictSchema>;

/**
 * 코드가 오케스트레이터의 판정을 낮춘 이유 (summary.ts 의 settleVerdict).
 * - no_decision: 오케스트레이터가 판정하지 못했다 (마무리 실패). 코드가 대신 정했다.
 * - no_reviewer: 성공한 리뷰어가 없다.
 * - partial: 일부만 리뷰했다.
 * - must_open: 막는 지적(버그)이 남아 있다.
 * - must_overruled: 리뷰어가 버그로 낸 지적을 오케스트레이터가 버리거나 낮췄다.
 * - not_allowed: 이 저장소의 설정이 그 판정의 게시를 켜지 않았다.
 * - risk: 위험도가 설정(`verdict.approveMaxRisk`)이 승인에 맡기는 단계를 넘는다.
 * - risk_unknown: 설정이 위험도의 한계를 정했는데 위험도를 모른다 (위험도가 없던 때의 결과).
 */
export const VERDICT_CAPS = [
  'no_decision',
  'no_reviewer',
  'partial',
  'must_open',
  'must_overruled',
  'not_allowed',
  'risk',
  'risk_unknown',
] as const;
export const VerdictCapSchema = z.enum(VERDICT_CAPS);
export type VerdictCap = z.infer<typeof VerdictCapSchema>;

/**
 * 재리뷰가 이전 지적 하나에 내리는 판정.
 * - resolved: 코드가 고쳐졌다.
 * - accepted: 코드는 그대로지만 작성자의 설명이 타당하다.
 * - unresolved: 아직 해결되지 않았다.
 */
export const PREVIOUS_STATUSES = ['resolved', 'accepted', 'unresolved'] as const;
export const PreviousStatusSchema = z.enum(PREVIOUS_STATUSES);
export type PreviousStatus = z.infer<typeof PreviousStatusSchema>;

/**
 * 백엔드 계열 이름 (`claude`, `codex`, 사용자 정의 어댑터가 정한 값).
 * 로그와 리뷰 꼬리말에 그대로 나가므로 이름과 같은 문자만 받는다.
 */
export const FamilySchema = NameSchema;

/** GitHub 로그인을 비교용으로 정규화한다. REST 는 `name[bot]`, GraphQL 은 `name` 으로 준다. */
export function normalizeLogin(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, '');
}
