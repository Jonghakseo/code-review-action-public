import { z } from 'zod';
import { restoreDoubleEncoded } from '../prose.ts';
import {
  CategorySchema,
  PreviousStatusSchema,
  RISK_RANK,
  RiskLevelSchema,
  SeveritySchema,
  VerdictSchema,
} from './common.ts';

/**
 * 모델이 내는 구조화 출력의 스키마 ("전선 형식").
 *
 * 규칙:
 * - 모든 필드는 필수다. 값이 없을 수 있으면 `.nullable()` 로 쓴다. `.optional()` 은 쓰지 않는다.
 *   OpenAI 의 strict 구조화 출력은 모든 프로퍼티가 required 여야 한다.
 * - 길이, 범위 같은 제약은 여기 두지 않는다. 백엔드마다 지원하는 JSON Schema 키워드가 다르다.
 *   제약은 파싱한 뒤 `normalize...` 함수가 잘라 내거나 보정한다.
 * - `.describe()` 는 모델이 읽는 필드 설명이다. 프롬프트와 어긋나지 않게 한다.
 * - 모델이 여러 줄로 쓰는 글(요약, 본문, 사람 리뷰 사유, 설계 제안)은 `prose()` 로 쓴다.
 */

/**
 * 모델이 사람에게 읽히려고 쓰는 여러 줄짜리 글. 파싱하면서 한 번 더 인코딩된 것을 되돌린다
 * (prose.ts 의 restoreDoubleEncoded. 줄바꿈이 글자 `\n` 으로 온 글이다).
 * 모델 출력이 들어오는 곳에서 한 번 고치면, 프롬프트에 다시 넣는 글과 게시하는 글이 모두 바른 글이다.
 *
 * `.overwrite()` 는 값만 고쳐 쓴다. 타입은 문자열 그대로고 모델용 JSON Schema 도 달라지지 않는다.
 * 쓰지 않는 곳:
 * - 코드와 식별자 (quote, suggestion, path, evidence, rule, ids). 그 안의 `\n` 은 코드일 수 있다.
 * - 한 줄짜리 글 (title, note, verdictReason, reason). 줄바꿈이 없어 고칠 것이 없고,
 *   한 줄 안에서 글자 `\n` 을 말하는 문장을 잘못 고칠 일만 생긴다.
 */
function prose() {
  return z.string().overwrite(restoreDoubleEncoded);
}

// ── 지적 ──────────────────────────────────────────────────────────────────

export const RawFindingSchema = z.object({
  title: z.string().describe('지적을 한 줄로 요약한 제목. 80자 이내. 한국어로 쓴다.'),
  severity: SeveritySchema.describe(
    'must = 버그 (코드가 틀리게 동작한다. 일어나는 경로를 댈 수 있다), ' +
      'should = 고쳐야 함 (지금 틀린 동작은 아니지만 고치지 않으면 문제가 된다), ' +
      'nit = 하면 좋음 (안 고쳐도 되는 제안).',
  ),
  category: CategorySchema.describe('지적의 분류. 문제의 출처가 아니라 문제가 낳는 결과로 고른다.'),
  path: z.string().describe('저장소 루트 기준 파일 경로. diff 에 나온 경로 그대로.'),
  side: z
    .enum(['new', 'old'])
    .describe('new = 바뀐 뒤 파일의 줄 (추가된 줄, 그대로인 줄). old = 삭제된 줄.'),
  startLine: z
    .number()
    .describe('지적 대상의 첫 줄 번호. side 가 new 면 새 파일 기준, old 면 옛 파일 기준.'),
  endLine: z
    .number()
    .describe(
      '지적 대상의 마지막 줄 번호. 한 줄이면 startLine 과 같다. 범위는 빈 줄로 시작하거나 끝나지 않게 잡는다.',
    ),
  quote: z
    .string()
    .describe(
      'startLine~endLine 의 코드를 글자 그대로 모두 옮긴다. 범위가 6줄보다 길면 startLine 부터 3줄만 옮긴다 ' +
        '(suggestion 을 쓸 때는 범위 전체를 옮긴다). ' +
        '범위 밖의 줄은 넣지 않는다. diff 의 줄 번호와 +/- 표시는 빼고 코드만 쓴다. 위치 검증에 쓰인다.',
    ),
  body: prose().describe(
    '무엇이 문제이고, 왜 문제이며, 어떻게 고치면 되는지. 마크다운. 제목을 반복하지 않는다. ' +
      'suggestion 에 쓴 코드를 다시 쓰지 않는다. 한국어로 쓴다.',
  ),
  suggestion: z
    .string()
    .nullable()
    .describe(
      'startLine~endLine 을 통째로 대체할 코드. GitHub 의 제안(Suggested change)으로 게시되어 작성자가 버튼으로 적용한다. ' +
        '고치는 방법이 이 범위의 줄을 바꾸는 것 하나로 끝나고, 그것만 적용해도 코드가 돌아갈 때 쓴다. ' +
        '이때 범위는 바꿀 줄만 잡고(20줄 이하) quote 는 범위 전체여야 한다. 없으면 null.',
    ),
  evidence: z
    .array(z.string())
    .describe('근거가 된 위치나 문서. 예: "src/db/pool.ts:42", "장애회고 2025-03 결제 지연".'),
  rule: z
    .string()
    .nullable()
    .describe(
      '이 지적의 근거가 된 규칙이나 문서의 식별자. 지식 소스에서 온 지적일 때 쓴다. 없으면 null.',
    ),
});
export type RawFinding = z.infer<typeof RawFindingSchema>;

// ── 역할별 출력 ───────────────────────────────────────────────────────────

export const ReviewerOutputSchema = z.object({
  summary: prose().describe(
    '이 리뷰어의 관점에서 본 변경 요약. 2~4문장. 지적이 없으면 무엇을 확인했는지 쓴다. 한국어로 쓴다.',
  ),
  findings: z.array(RawFindingSchema).describe('지적 목록. 없으면 빈 배열.'),
  humanReview: prose()
    .nullable()
    .describe(
      '사람의 판단이 꼭 필요한 이유. 제품 결정, 운영 위험처럼 코드만으로 판단할 수 없을 때만. ' +
        '코드만으로 의도를 알 수 없어 작성자에게 물어야 하는 것도 여기에 쓴다 (지적으로 내지 않는다). ' +
        '없으면 null. 한국어로 쓴다.',
    ),
});
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;

/** 오케스트레이터의 선별 실행 출력. 후보 리뷰어 중 실행할 것을 고른다. */
export const SelectionOutputSchema = z.object({
  selected: z
    .array(
      z.object({
        name: z.string().describe('실행할 리뷰어의 이름. 후보 목록에 있는 이름만.'),
        reason: z.string().describe('이 리뷰어가 필요한 이유. 한 문장. 한국어로 쓴다.'),
      }),
    )
    .describe('실행할 리뷰어. 필요 없으면 빈 배열.'),
});
export type SelectionOutput = z.infer<typeof SelectionOutputSchema>;

export const RereviewOutputSchema = z.object({
  summary: prose().describe('지난 리뷰 이후 무엇이 바뀌었는지 요약. 2~4문장. 한국어로 쓴다.'),
  previous: z
    .array(
      z.object({
        findingId: z.string().describe('이전 지적의 ID. 입력에 있는 값 그대로.'),
        status: PreviousStatusSchema.describe(
          'resolved = 코드가 고쳐졌다. ' +
            'accepted = 코드는 그대로지만 작성자의 설명이 타당하다. ' +
            'unresolved = 아직 해결되지 않았다.',
        ),
        note: z
          .string()
          .describe('판단 근거 한두 문장. unresolved 면 무엇이 남았는지. 한국어로 쓴다.'),
      }),
    )
    .describe('이전 지적별 판정. 입력에 있는 모든 미해결 지적을 다룬다.'),
  findings: z
    .array(RawFindingSchema)
    .describe('지난 리뷰 이후의 변경에서 새로 찾은 지적. 없으면 빈 배열.'),
  humanReview: prose()
    .nullable()
    .describe(
      '사람의 판단이 꼭 필요한 이유. ' +
        '코드만으로 의도를 알 수 없어 작성자에게 물어야 하는 것도 여기에 쓴다 (지적으로 내지 않는다). ' +
        '없으면 null. 한국어로 쓴다.',
    ),
});
export type RereviewOutput = z.infer<typeof RereviewOutputSchema>;

export const MetaReviewOutputSchema = z.object({
  advice: prose().describe(
    '리뷰가 반복되는 원인과 설계 수준의 제안. 마크다운. 할 말이 없으면 빈 문자열. 한국어로 쓴다.',
  ),
});
export type MetaReviewOutput = z.infer<typeof MetaReviewOutputSchema>;

/**
 * 다이어그램을 고치는 실행의 출력 (pipeline/diagrams.ts).
 * code 는 글이 아니라 코드라서 prose() 를 쓰지 않는다. 돌아온 코드는 안전 검사와 파서를 다시 지나야 쓰인다.
 * 다이어그램을 가리키는 필드의 이름은 `name` 이다. `id` 라고 했을 때 모델이 프롬프트의 자료 블록에 붙은 id 를 적어 냈다
 * (Opus 3번 중 2번. 그 답은 어느 다이어그램의 것인지 알 수 없어 모두 버려졌다).
 */
export const DiagramFixOutputSchema = z.object({
  diagrams: z
    .array(
      z.object({
        name: z
          .string()
          .describe('고친 다이어그램의 이름. 프롬프트의 절 제목에 적힌 것이다 (d1, d2, …).'),
        code: z
          .string()
          .describe(
            '고친 mermaid 코드 전체. 코드 블록 울타리(```)는 넣지 않는다. 고칠 수 없으면 받은 코드를 그대로 낸다.',
          ),
      }),
    )
    .describe('받은 다이어그램마다 하나.'),
});
export type DiagramFixOutput = z.infer<typeof DiagramFixOutputSchema>;

// ── 오케스트레이터의 마무리 ───────────────────────────────────────────────

/**
 * 오케스트레이터가 지적마다 답하는 체크리스트. 참이면 지적이 선다.
 * 점수 하나로 "얼마나 확실한가"를 묻지 않고, 코드를 읽어 답할 수 있는 예/아니오 질문으로 나눈다.
 * 어느 항목이 거짓일 때 지적을 어떻게 할지는 코드가 정한다 (synth.ts 의 applyFinalize).
 */
export const FINDING_CHECKS = [
  'codeMatches',
  'causedByChange',
  'pathTraced',
  'unguarded',
  'unintended',
] as const;
export type FindingCheck = (typeof FINDING_CHECKS)[number];

export const FindingChecksSchema = z.object({
  codeMatches: z
    .boolean()
    .describe(
      '지적이 설명한 대로다. 가리킨 코드가 실제로 그렇게 있다 (지운 줄을 가리키면 지우기 전의 파일에 그렇게 있었고, 빠졌다고 한 코드는 실제로 없다). 직접 읽어 확인했다.',
    ),
  causedByChange: z
    .boolean()
    .describe(
      '이 PR 의 변경이 만들었거나 드러낸 문제다. 바뀌지 않은 코드에 원래 있던 문제가 아니다.',
    ),
  pathTraced: z
    .boolean()
    .describe(
      '문제가 실제로 일어나는 경로(입력, 호출 순서, 상태)를 코드에서 끝까지 따라가 확인했다.',
    ),
  unguarded: z
    .boolean()
    .describe(
      '호출하는 쪽의 검사, 타입, 상위 가드, 프레임워크 어디에서도 이 문제를 막지 않는다. 찾아봤다.',
    ),
  unintended: z
    .boolean()
    .describe(
      '작성자가 PR 본문, 주석, 답글에서 의도라고 밝힌 동작이 아니다. 밝혔더라도 그 이유가 코드와 맞지 않으면 true. ' +
        '버그(틀린 결과, 크래시, 데이터 손실, 보안 구멍)는 작성자가 의도라고 적었어도 true 다. 의도는 설계 선택(방식, 범위, 미룬 일)에만 해당한다.',
    ),
});
export type FindingChecks = z.infer<typeof FindingChecksSchema>;

/** 이 항목이 거짓이면 지적을 버린다. pathTraced 는 필수가 아니다: 거짓이면 must 를 should 로 낮춘다. */
export const REQUIRED_CHECKS = [
  'codeMatches',
  'causedByChange',
  'unguarded',
  'unintended',
] as const satisfies readonly FindingCheck[];

/** 오케스트레이터가 정한 위험도 (전선 형식). 단계와 그 근거다. */
export const RawRiskSchema = z.object({
  level: RiskLevelSchema.describe(
    '이 PR 전체의 위험도. 틀렸을 때 얼마나 넓게, 얼마나 되돌리기 어렵게 깨지는가. ' +
      'low, medium, high, very_high 중 맞는 가장 높은 것. 역할 지침의 "위험도 정하는 법"을 따른다.',
  ),
  factors: z
    .array(
      z.object({
        area: z.string().describe('영향을 받는 영역의 이름. 두세 낱말. 한국어로 쓴다.'),
        level: RiskLevelSchema.describe('이 영역만 보았을 때의 단계.'),
        why: z.string().describe('이 변경이 그 영역의 무엇을 바꾸는지 한 문장. 한국어로 쓴다.'),
      }),
    )
    .describe('단계를 정한 영역. 높은 것부터 세 개까지.'),
  worstCase: z
    .string()
    .describe('이 변경이 틀렸을 때 사용자에게 일어나는 가장 나쁜 일. 한두 문장. 한국어로 쓴다.'),
});
export type RawRisk = z.infer<typeof RawRiskSchema>;

/** 오케스트레이터의 마무리 실행 출력. 지적을 묶고, 체크리스트에 답하고, 분류하고, 판정한다. */
export const FinalizeOutputSchema = z.object({
  summary: prose().describe(
    '리뷰 본문 맨 위의 변경 요약. 이 PR 이 무엇을 왜 바꿨는지. 마크다운. 한국어로 쓴다.',
  ),
  findings: z
    .array(
      z.object({
        ids: z
          .array(z.string())
          .describe(
            '이 항목이 다루는 입력 지적의 ID. 같은 문제를 가리키는 지적은 한 항목에 모은다. ' +
              '첫 ID 가 대표다: 그 지적의 위치와 수정 제안이 쓰인다.',
          ),
        duplicateOf: z
          .string()
          .nullable()
          .describe('이미 달린 스레드와 같은 문제면 그 스레드의 지적 ID. 아니면 null.'),
        checks: FindingChecksSchema,
        severity: SeveritySchema.describe(
          '최종 분류. must = 버그, should = 고쳐야 함, nit = 하면 좋음. 리뷰어의 분류와 달라도 된다.',
        ),
        title: z.string().nullable().describe('고쳐 쓴 제목. 대표 지적의 제목을 그대로 쓰면 null.'),
        body: prose()
          .nullable()
          .describe(
            '고쳐 쓴 본문. 대표 지적의 본문을 그대로 쓰면 null. ' +
              '여러 지적을 묶어 내용이 달라졌거나 사실과 다른 곳을 고쳐야 할 때만 쓴다.',
          ),
        suggestionOk: z
          .boolean()
          .describe(
            '대표 지적의 suggestion 을 그대로 적용해도 되는지. 틀렸거나 적용하면 깨지면 false. suggestion 이 없으면 true.',
          ),
        note: z
          .string()
          .describe(
            '무엇을 읽어 확인했고 결과가 어땠는지 한두 문장. 거짓으로 답한 항목이 있으면 왜인지. 한국어로 쓴다.',
          ),
      }),
    )
    .describe('입력의 모든 지적을 다룬다. 지적마다 어느 한 항목의 ids 에 들어가야 한다.'),
  verdict: VerdictSchema.describe(
    'approve = 승인, comment = 코멘트, request_changes = 수정 요청. 역할 지침의 판정 규칙을 따른다.',
  ),
  verdictReason: z
    .string()
    .describe('판정의 근거 한두 문장. 목록과 줄바꿈 없이 한 줄로 쓴다. 한국어로 쓴다.'),
  risk: RawRiskSchema.describe(
    '이 PR 의 위험도. 지적이 있는지와 상관없이 정한다. 판정과는 따로다.',
  ),
  humanReview: prose()
    .nullable()
    .describe(
      '사람이 확인하거나 작성자에게 물어야 할 것. 리뷰어들이 적은 것을 모아 겹치는 것을 합친다. 항목마다 한 문장인 목록으로, 다섯 항목 이내. 없으면 null. 한국어로 쓴다.',
    ),
});
export type FinalizeOutput = z.infer<typeof FinalizeOutputSchema>;

// ── 정규화 ────────────────────────────────────────────────────────────────

/** 정규화를 거친 지적. 필드 모양은 RawFinding 과 같고, 값이 범위 안에 있음이 보장된다. */
export type NormalizedFinding = RawFinding;

export const FINDING_LIMITS = {
  titleChars: 120,
  bodyChars: 6000,
  suggestionChars: 4000,
  /** 이 줄 수까지의 범위는 quote 에 통째로 옮기게 한다. 더 긴 범위는 앞의 3줄만 옮기게 한다 (프롬프트의 규칙). */
  quoteLines: 6,
  /**
   * suggestion 을 낼 수 있는 범위의 줄 수 상한. 이때 quote 는 범위 전체다. 정규화는 quote 를 이 줄 수까지 남긴다.
   *
   * GitHub 는 제안을 범위 전체를 지운 줄로, 제안 전체를 더한 줄로 그린다. 그대로인 줄도 지운 줄과 더한 줄로
   * 두 번 나온다 (2026-12-10 에 실제 줄 코멘트로 확인). 범위가 길수록 무엇이 바뀌는지 눈으로 가리기 어렵다.
   * 예전에는 quoteLines(6줄)가 상한을 겸해, 7줄 이상의 범위를 바꾸는 수정(블록 하나를 try 로 감싸는 것 같은)은
   * 제안이 될 수 없었다. 그런 제안이 실제 리뷰에서 막힌 것을 본 적은 없다.
   * 20줄은 재서 정한 값이 아니다. 코멘트 한 화면에 들어오는 크기로 잡았다.
   */
  suggestionLines: 20,
  evidenceItems: 10,
  evidenceChars: 300,
  ruleChars: 200,
} as const;

export const RISK_LIMITS = {
  factors: 3,
  areaChars: 40,
  whyChars: 240,
  worstCaseChars: 400,
} as const;

/**
 * 모델이 낸 위험도를 쓸 수 있는 범위로 다듬는다. 한 줄로 만들고, 길이와 개수를 자른다.
 * 전체 단계는 영역의 단계보다 낮을 수 없다: 영역 중 가장 높은 단계와 전체 단계 가운데 높은 쪽을 쓴다.
 * 이름이 빈 영역은 버리지만 그 단계는 전체 단계에 센다. 모델이 높다고 본 근거가 이름이 비었다고 사라지면 안 된다.
 * 모델이 한 번 더 인코딩해서 낸 글의 `\"` 는 따옴표로, 글자 `\n` 은 공백으로 바꾼다 (실험에서 `\"` 를 봤다).
 * 한 줄짜리 글이라 prose.ts 의 restoreDoubleEncoded 가 보는 줄 구조가 없다. 그래서 조건 없이 바꾼다.
 */
export function normalizeRisk(raw: RawRisk): RawRisk {
  const oneLine = (text: string, max: number) =>
    truncate(text.replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim(), max);
  const level = raw.factors.reduce(
    (highest, factor) => (RISK_RANK[factor.level] > RISK_RANK[highest] ? factor.level : highest),
    raw.level,
  );
  const factors = raw.factors
    .map((factor) => ({
      area: oneLine(factor.area, RISK_LIMITS.areaChars),
      level: factor.level,
      why: oneLine(factor.why, RISK_LIMITS.whyChars),
    }))
    .filter((factor) => factor.area !== '')
    .sort((a, b) => RISK_RANK[b.level] - RISK_RANK[a.level])
    .slice(0, RISK_LIMITS.factors);
  return { level, factors, worstCase: oneLine(raw.worstCase, RISK_LIMITS.worstCaseChars) };
}

export type NormalizeResult =
  | { ok: true; finding: NormalizedFinding }
  | { ok: false; reason: string };

/**
 * 모델이 낸 지적 하나를 쓸 수 있는 범위로 다듬는다.
 * 고칠 수 있는 것은 고치고(범위 자르기, 줄 번호 뒤집힘), 고칠 수 없는 것은 버린다(제목이나 본문이 빔).
 */
export function normalizeRawFinding(raw: RawFinding): NormalizeResult {
  const title = cleanFindingTitle(raw.title);
  if (title === '') return { ok: false, reason: '제목이 비어 있음' };

  const body = cleanFindingBody(raw.body);
  if (body === '') return { ok: false, reason: '본문이 비어 있음' };

  const path = raw.path.trim().replace(/^\.\//, '');
  if (path === '') return { ok: false, reason: '경로가 비어 있음' };

  const a = toLineNumber(raw.startLine);
  const b = toLineNumber(raw.endLine);
  const startLine = Math.min(a, b);
  const endLine = Math.max(a, b);

  const quoteLines = trimBlankEdges(raw.quote.replace(/\r\n?/g, '\n').split('\n'));
  const quote = quoteLines.slice(0, FINDING_LIMITS.suggestionLines).join('\n');

  const suggestionText = raw.suggestion?.replace(/\r\n?/g, '\n').replace(/\n$/, '') ?? '';
  const suggestion =
    suggestionText.trim() === '' || suggestionText.length > FINDING_LIMITS.suggestionChars
      ? null
      : suggestionText;

  const evidence = raw.evidence
    .map((item) => truncate(item.trim(), FINDING_LIMITS.evidenceChars))
    .filter((item) => item !== '')
    .slice(0, FINDING_LIMITS.evidenceItems);

  const ruleText = raw.rule?.trim() ?? '';
  const rule = ruleText === '' ? null : truncate(ruleText, FINDING_LIMITS.ruleChars);

  return {
    ok: true,
    finding: {
      title,
      severity: raw.severity,
      category: raw.category,
      path,
      side: raw.side,
      startLine,
      endLine,
      quote,
      body,
      suggestion,
      evidence,
      rule,
    },
  };
}

/** 지적 제목을 한 줄로 다듬고 길이를 자른다. 비면 빈 문자열이다. */
export function cleanFindingTitle(text: string): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), FINDING_LIMITS.titleChars);
}

/** 지적 본문의 앞뒤 공백을 떼고 길이를 자른다. 비면 빈 문자열이다. */
export function cleanFindingBody(text: string): string {
  return truncate(text.trim(), FINDING_LIMITS.bodyChars);
}

function toLineNumber(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.round(value));
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]?.trim() === '') start += 1;
  while (end > start && lines[end - 1]?.trim() === '') end -= 1;
  return lines.slice(start, end);
}

// ── 모델용 JSON Schema ────────────────────────────────────────────────────

/** 백엔드마다 지원이 달라서 모델용 스키마에서 빼는 키워드. 제약은 normalize 함수가 맡는다. */
const UNPORTABLE_KEYWORDS = new Set([
  '$schema',
  'default',
  'examples',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

/**
 * 전선 형식 zod 스키마를 어느 백엔드에나 넘길 수 있는 JSON Schema 로 바꾼다.
 *
 * 보장하는 것:
 * - 모든 객체에 `additionalProperties: false`
 * - 모든 프로퍼티가 `required` 에 있음 (아니면 예외: 스키마를 잘못 쓴 것이다)
 * - 백엔드마다 지원이 다른 키워드 없음
 */
export function toPortableJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { reused: 'inline' });
  const result = makePortable(generated, '$');
  if (!isPlainObject(result) || result.type !== 'object') {
    throw new Error('모델 출력 스키마의 최상위는 객체여야 합니다');
  }
  return result;
}

function makePortable(node: unknown, path: string): unknown {
  if (Array.isArray(node)) {
    return node.map((item, index) => makePortable(item, `${path}[${index}]`));
  }
  if (!isPlainObject(node)) return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNPORTABLE_KEYWORDS.has(key)) continue;
    if (key === 'properties' && isPlainObject(value)) {
      // 프로퍼티 이름은 스키마 키워드가 아니므로 이름으로 걸러 내지 않는다.
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, makePortable(sub, `${path}.${name}`)]),
      );
      continue;
    }
    out[key] = makePortable(value, `${path}.${key}`);
  }

  if (out.type === 'object' && isPlainObject(out.properties)) {
    const names = Object.keys(out.properties);
    const required = Array.isArray(out.required) ? out.required : [];
    const missing = names.filter((name) => !required.includes(name));
    if (missing.length > 0) {
      throw new Error(
        `모델 출력 스키마 ${path} 에 선택 필드가 있습니다: ${missing.join(', ')}. ` +
          '.optional() 대신 .nullable() 을 쓰세요',
      );
    }
    out.required = names;
    out.additionalProperties = false;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
