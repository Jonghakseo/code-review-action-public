import { z } from 'zod';
import {
  CategorySchema,
  NameSchema,
  PreviousStatusSchema,
  ReviewModeSchema,
  RiskLevelSchema,
  readLegacySeverity,
  SeveritySchema,
  ShaSchema,
} from './schema/common.ts';

/**
 * 게시한 리뷰와 코멘트에 심는 HTML 주석 마커.
 *
 * 마커는 재리뷰(이전 지적 찾기), 멱등 게시(이미 게시했는지), 피드백 수집(지적과 결과 잇기)의 열쇠다.
 * 이미 게시된 코멘트에 남아 있으므로 형식을 바꿀 때는 예전 형식도 계속 읽어야 한다.
 *
 * 형식: `<!-- cra:<종류> v=1 키=값 키=값 -->`
 * - 값에는 공백과 `--` 가 올 수 없다. 이름과 SHA, 열거값만 넣는다.
 *
 * 위치 규칙 (위조를 막는 장치다):
 * - 마커는 게시 단계의 코드만 붙인다. 본문의 **맨 끝에**, 마커마다 한 줄씩 둔다.
 * - 읽을 때는 본문 끝에 연달아 있는 마커 줄만 본다. 본문 중간의 마커는 읽지 않는다.
 *   모델이 쓴 글에 마커 모양의 문자열이 있어도 (코드 블록 안이라 지워지지 않았어도) 끝에 올 수 없으므로 읽히지 않는다.
 * - 같은 종류의 마커가 끝에 여러 줄 있으면 마지막 것을 쓴다.
 */

const MARKER_VERSION = '1';

/** uncertain 은 지금 만들지 않는다. 예전 코멘트의 마커에 남아 있어 읽기 위해 둔다. */
export const VERIFICATION_STATUSES = [
  'confirmed',
  'uncertain',
  'refuted',
  'skipped',
  'not_required',
] as const;
export const VerificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const FINDING_ID_PATTERN = /^f_[0-9a-f]{12}$/;
export const FindingIdSchema = z.string().regex(FINDING_ID_PATTERN);

/** 리뷰 실행 ID. 마커에 그대로 들어가므로 마커에 쓸 수 있는 문자만 받고 `--` 를 받지 않는다. */
export const RunIdSchema = z.string().regex(/^(?!.*--)[A-Za-z0-9_.-]+$/);

/** 리뷰 본문에 붙는다. 이 봇의 리뷰임을 표시하고, 무엇을 봤는지 적는다. */
export const ReviewMarkerSchema = z.object({
  /** 리뷰 실행 ID. 같은 실행 결과를 두 번 게시하지 않는 데 쓴다. */
  run: RunIdSchema,
  /** 리뷰한 head 커밋. */
  head: ShaSchema,
  mode: ReviewModeSchema,
  /** 이 PR에서 몇 번째 리뷰인지. 1부터. */
  round: z.int().positive(),
  /** 그 리뷰가 정한 위험도. 정하지 못했거나 이 값이 없던 때의 리뷰면 null. 다음 재리뷰의 마무리에 출발점으로 주고 (D53), 지표를 낼 때 승인을 위험도별로 세는 데 쓴다. */
  risk: RiskLevelSchema.nullable().default(null),
});
export type ReviewMarker = z.infer<typeof ReviewMarkerSchema>;

/** 지적 코멘트(스레드의 첫 코멘트)에 붙는다. */
export const FindingMarkerSchema = z.object({
  id: FindingIdSchema,
  /** 대표 리뷰어. */
  reviewer: NameSchema,
  /** 같은 지적을 낸 리뷰어 전부. 대표 리뷰어를 포함한다. */
  sources: z.array(NameSchema).min(1),
  severity: SeveritySchema,
  category: CategorySchema,
  verification: VerificationStatusSchema,
});
export type FindingMarker = z.infer<typeof FindingMarkerSchema>;

/**
 * 리뷰를 건너뛰었다고 알리는 PR 코멘트에 붙는다.
 * 같은 커밋에 같은 사유로 이미 알렸는지 확인하는 데 쓴다.
 */
export const SkipMarkerSchema = z.object({
  /** 건너뛴 사유 (src/core/plan.ts 의 SKIP_REASONS). */
  reason: z.string().regex(/^[a-z_]+$/),
  /** 그때의 head 커밋. */
  head: ShaSchema,
});
export type SkipMarker = z.infer<typeof SkipMarkerSchema>;

/**
 * 리뷰 본문에 붙는다. 줄에 달지 않고 본문 목록으로만 알린 지적과 그 심각도다.
 * 이 지적에는 스레드가 없어 재리뷰가 다시 보지 않는다. 재리뷰가 그 수를 알리는 데 쓴다.
 * 이 마커가 없는 예전 리뷰는 목록이 빈 것으로 읽는다.
 */
export const ListedMarkerSchema = z.record(FindingIdSchema, SeveritySchema);
export type ListedMarker = z.infer<typeof ListedMarkerSchema>;

/** 재리뷰의 리뷰 본문에 붙는다. 이전 지적별 판정이다. 피드백 수집기가 읽는다. */
export const OutcomesMarkerSchema = z.record(FindingIdSchema, PreviousStatusSchema);
export type OutcomesMarker = z.infer<typeof OutcomesMarkerSchema>;

// ── 쓰기 ──────────────────────────────────────────────────────────────────

export function formatReviewMarker(
  marker: Omit<ReviewMarker, 'risk'> & { risk?: ReviewMarker['risk'] },
): string {
  return format('review', [
    ['run', marker.run],
    ['head', marker.head],
    ['mode', marker.mode],
    ['round', String(marker.round)],
    ...(marker.risk == null ? [] : [['risk', marker.risk] as const]),
  ]);
}

export function formatFindingMarker(marker: FindingMarker): string {
  return format('finding', [
    ['id', marker.id],
    ['reviewer', marker.reviewer],
    ['sources', marker.sources.join(',')],
    ['severity', marker.severity],
    ['category', marker.category],
    ['verification', marker.verification],
  ]);
}

export function formatSkipMarker(marker: SkipMarker): string {
  return format('skip', [
    ['reason', marker.reason],
    ['head', marker.head],
  ]);
}

/** 판정이 하나도 없으면 빈 문자열을 돌려준다. */
export function formatOutcomesMarker(outcomes: OutcomesMarker): string {
  const entries = Object.entries(outcomes);
  return entries.length === 0 ? '' : format('outcomes', entries);
}

/** 목록이 비었으면 빈 문자열을 돌려준다. */
export function formatListedMarker(listed: ListedMarker): string {
  const entries = Object.entries(listed);
  return entries.length === 0 ? '' : format('listed', entries);
}

function format(kind: string, entries: ReadonlyArray<readonly [string, string]>): string {
  const attributes = [['v', MARKER_VERSION] as const, ...entries]
    .map(([key, value]) => {
      if (
        !/^[A-Za-z0-9_]+$/.test(key) ||
        !/^[A-Za-z0-9_.,:-]+$/.test(value) ||
        value.includes('--')
      ) {
        throw new Error(`마커에 넣을 수 없는 값입니다: ${key}=${value}`);
      }
      return `${key}=${value}`;
    })
    .join(' ');
  return `<!-- cra:${kind} ${attributes} -->`;
}

// ── 읽기 ──────────────────────────────────────────────────────────────────

/** 본문에서 리뷰 마커를 찾는다. 없거나 형식이 맞지 않으면 null. */
export function parseReviewMarker(body: string): ReviewMarker | null {
  const attributes = findAttributes(body, 'review');
  if (attributes === null) return null;
  const parsed = ReviewMarkerSchema.safeParse({
    run: attributes.get('run'),
    head: attributes.get('head'),
    mode: attributes.get('mode'),
    round: Number(attributes.get('round')),
    // 모르는 값(뒤에 생긴 단계)이면 리뷰 마커 전체를 버리지 않고 위험도만 모르는 것으로 읽는다.
    risk: RiskLevelSchema.safeParse(attributes.get('risk')).data ?? null,
  });
  return parsed.success ? parsed.data : null;
}

/** 본문에서 지적 마커를 찾는다. 없거나 형식이 맞지 않으면 null. */
export function parseFindingMarker(body: string): FindingMarker | null {
  const attributes = findAttributes(body, 'finding');
  if (attributes === null) return null;
  const parsed = FindingMarkerSchema.safeParse({
    id: attributes.get('id'),
    reviewer: attributes.get('reviewer'),
    sources: attributes.get('sources')?.split(','),
    // 예전 코멘트의 severity=question 은 nit 로 읽는다.
    severity: readLegacySeverity(attributes.get('severity')),
    category: attributes.get('category'),
    verification: attributes.get('verification'),
  });
  return parsed.success ? parsed.data : null;
}

/** 본문에서 건너뜀 마커를 찾는다. 없거나 형식이 맞지 않으면 null. */
export function parseSkipMarker(body: string): SkipMarker | null {
  const attributes = findAttributes(body, 'skip');
  if (attributes === null) return null;
  const parsed = SkipMarkerSchema.safeParse({
    reason: attributes.get('reason'),
    head: attributes.get('head'),
  });
  return parsed.success ? parsed.data : null;
}

/** 본문에서 판정 마커를 찾는다. 없으면 빈 객체. 형식이 맞지 않는 항목은 버린다. */
export function parseOutcomesMarker(body: string): OutcomesMarker {
  const attributes = findAttributes(body, 'outcomes');
  const outcomes: OutcomesMarker = {};
  if (attributes === null) return outcomes;
  for (const [key, value] of attributes) {
    const id = FindingIdSchema.safeParse(key);
    const status = PreviousStatusSchema.safeParse(value);
    if (id.success && status.success) outcomes[id.data] = status.data;
  }
  return outcomes;
}

/** 본문에서 목록 마커를 찾는다. 없으면 빈 객체. 형식이 맞지 않는 항목은 버린다. */
export function parseListedMarker(body: string): ListedMarker {
  const attributes = findAttributes(body, 'listed');
  const listed: ListedMarker = {};
  if (attributes === null) return listed;
  for (const [key, value] of attributes) {
    const id = FindingIdSchema.safeParse(key);
    const severity = SeveritySchema.safeParse(value);
    if (id.success && severity.success) listed[id.data] = severity.data;
  }
  return listed;
}

/** 본문 끝의 마커 줄을 떼어 낸다. 사람에게 보여 줄 글을 뽑을 때 쓴다. */
export function removeMarkers(body: string): string {
  const lines = toLines(body);
  return lines
    .slice(0, lines.length - trailingMarkers(lines).length)
    .join('\n')
    .trimEnd();
}

const MARKER_LINE = /^<!--\s*cra:([a-z]+)\s+([^>]*?)\s*-->$/;

function toLines(body: string): string[] {
  return body.replace(/\r\n?/g, '\n').trimEnd().split('\n');
}

/** 본문 끝에 연달아 있는 마커 줄들. 본문에 나온 순서대로다. */
function trailingMarkers(lines: readonly string[]): Array<{ kind: string; attributes: string }> {
  const markers: Array<{ kind: string; attributes: string }> = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = MARKER_LINE.exec(lines[index]?.trim() ?? '');
    if (match === null || match[1] === undefined || match[2] === undefined) break;
    markers.unshift({ kind: match[1], attributes: match[2] });
  }
  return markers;
}

function findAttributes(body: string, kind: string): Map<string, string> | null {
  const marker = trailingMarkers(toLines(body)).findLast((candidate) => candidate.kind === kind);
  if (marker === undefined) return null;

  const attributes = new Map<string, string>();
  for (const token of marker.attributes.split(/\s+/)) {
    const separator = token.indexOf('=');
    if (separator <= 0) continue;
    attributes.set(token.slice(0, separator), token.slice(separator + 1));
  }
  if (attributes.get('v') !== MARKER_VERSION) return null;
  attributes.delete('v');
  return attributes;
}
