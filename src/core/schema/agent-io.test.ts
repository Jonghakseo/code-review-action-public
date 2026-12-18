import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { makeFinalizeDecision, makeNormalizedFinding, makeRisk } from '../../testing/builders.ts';
import {
  FINDING_CHECKS,
  FINDING_LIMITS,
  FinalizeOutputSchema,
  FindingChecksSchema,
  MetaReviewOutputSchema,
  normalizeRawFinding,
  normalizeRisk,
  RawFindingSchema,
  REQUIRED_CHECKS,
  RereviewOutputSchema,
  ReviewerOutputSchema,
  SelectionOutputSchema,
  toPortableJsonSchema,
} from './agent-io.ts';

test('정규화는 값의 범위를 맞춘다', () => {
  const result = normalizeRawFinding(
    makeNormalizedFinding({
      title: '  제목이\n두 줄  ',
      startLine: 9,
      endLine: 4,
      path: './src/a.ts',
      quote: '\n\n  const a = 1;\r\n  const b = 2;\n\n',
      suggestion: '   ',
      evidence: ['  src/a.ts:1 ', ''],
      rule: '  ',
    }),
  );
  assert.ok(result.ok);
  assert.equal(result.finding.title, '제목이 두 줄');
  assert.equal(result.finding.startLine, 4);
  assert.equal(result.finding.endLine, 9);
  assert.equal(result.finding.path, 'src/a.ts');
  assert.equal(result.finding.quote, '  const a = 1;\n  const b = 2;');
  assert.equal(result.finding.suggestion, null);
  assert.deepEqual(result.finding.evidence, ['src/a.ts:1']);
  assert.equal(result.finding.rule, null);
});

test('정규화는 인용문을 제안을 낼 수 있는 범위의 줄 수까지 남기고, 그 뒤는 자른다', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `const v${i + 1} = ${i + 1};`);
  // 여섯 줄보다 긴 범위도 통째로 인용하면 남는다. 그래야 그 범위의 제안이 바로 적용할 수 있는 제안이 된다.
  const kept = normalizeRawFinding(makeNormalizedFinding({ quote: lines.slice(0, 12).join('\n') }));
  assert.ok(kept.ok);
  assert.equal(kept.finding.quote, lines.slice(0, 12).join('\n'));
  const cut = normalizeRawFinding(makeNormalizedFinding({ quote: lines.join('\n') }));
  assert.ok(cut.ok);
  assert.equal(FINDING_LIMITS.suggestionLines, 20);
  assert.equal(cut.finding.quote, lines.slice(0, 20).join('\n'));
});

test('정규화는 숫자가 아닌 값을 안전한 값으로 바꾼다', () => {
  const result = normalizeRawFinding(makeNormalizedFinding({ startLine: -3, endLine: Number.NaN }));
  assert.ok(result.ok);
  assert.equal(result.finding.startLine, 1);
  assert.equal(result.finding.endLine, 1);
});

test('제목이나 본문이 비면 버린다', () => {
  assert.equal(normalizeRawFinding(makeNormalizedFinding({ title: '  ' })).ok, false);
  assert.equal(normalizeRawFinding(makeNormalizedFinding({ body: '\n' })).ok, false);
  assert.equal(normalizeRawFinding(makeNormalizedFinding({ path: ' ' })).ok, false);
});

test('모델용 스키마는 모든 객체가 닫혀 있고 모든 필드가 필수다', () => {
  for (const schema of [
    ReviewerOutputSchema,
    SelectionOutputSchema,
    FinalizeOutputSchema,
    RereviewOutputSchema,
    MetaReviewOutputSchema,
  ]) {
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (typeof node !== 'object' || node === null) return;
      const record = node as Record<string, unknown>;
      for (const banned of ['$schema', 'minimum', 'maximum', 'minLength', 'pattern', 'default']) {
        assert.equal(
          banned in record && record.type !== undefined,
          false,
          `${banned} 가 남아 있음`,
        );
      }
      if (record.type === 'object') {
        assert.equal(record.additionalProperties, false);
        assert.deepEqual(record.required, Object.keys(record.properties as object));
      }
      Object.values(record).forEach(visit);
    };
    const jsonSchema = toPortableJsonSchema(schema);
    assert.equal(jsonSchema.type, 'object');
    visit(jsonSchema);
  }
});

test('모델용 스키마에 선택 필드가 있으면 거부한다', () => {
  assert.throws(() => toPortableJsonSchema(z.object({ a: z.string().optional() })), /nullable/);
  assert.throws(() => toPortableJsonSchema(z.array(z.string())), /객체/);
});

test('프로퍼티 이름이 스키마 키워드와 같아도 지우지 않는다', () => {
  const jsonSchema = toPortableJsonSchema(z.object({ pattern: z.string(), default: z.number() }));
  assert.deepEqual(Object.keys(jsonSchema.properties as object), ['pattern', 'default']);
});

test('지적에는 확신 점수가 없다', () => {
  const jsonSchema = toPortableJsonSchema(ReviewerOutputSchema);
  const finding = toPortableJsonSchema(RawFindingSchema);
  assert.equal('confidence' in (finding.properties as object), false);
  assert.equal(JSON.stringify(jsonSchema).includes('confidence'), false);
  // 예전 모델 출력처럼 confidence 가 더 있어도 정규화 결과에는 남지 않는다.
  const result = normalizeRawFinding(
    RawFindingSchema.parse({ ...makeNormalizedFinding(), confidence: 75 }),
  );
  assert.ok(result.ok);
  assert.equal('confidence' in result.finding, false);
});

test('마무리 출력의 체크리스트는 다섯 항목이 모두 필수인 불리언이고, 필수 체크는 그 부분집합이다', () => {
  type Node = {
    type?: string;
    required?: string[];
    properties?: Record<string, Node>;
    items?: Node;
  };
  const root = toPortableJsonSchema(FinalizeOutputSchema) as Node;
  const checks = root.properties?.findings?.items?.properties?.checks;
  assert.ok(checks);
  assert.deepEqual(checks.required, [...FINDING_CHECKS]);
  for (const name of FINDING_CHECKS) assert.equal(checks.properties?.[name]?.type, 'boolean');
  assert.deepEqual(Object.keys(FindingChecksSchema.shape), [...FINDING_CHECKS]);
  for (const name of REQUIRED_CHECKS) assert.ok(FINDING_CHECKS.includes(name));
  assert.equal((REQUIRED_CHECKS as readonly string[]).includes('pathTraced'), false);
});

test('마무리 출력은 nullable 필드에 null 을 받는다', () => {
  const parsed = FinalizeOutputSchema.parse({
    summary: '요약',
    findings: [
      {
        ids: ['f_000000000001'],
        duplicateOf: null,
        checks: {
          codeMatches: true,
          causedByChange: true,
          pathTraced: false,
          unguarded: true,
          unintended: true,
        },
        severity: 'should',
        title: null,
        body: null,
        suggestionOk: true,
        note: '확인함',
      },
    ],
    verdict: 'comment',
    verdictReason: '근거',
    risk: makeRisk(),
    humanReview: null,
  });
  assert.equal(parsed.findings[0]?.checks.pathTraced, false);
  assert.equal(
    FinalizeOutputSchema.safeParse({ ...parsed, verdict: 'merge' }).success,
    false,
    '판정은 셋 중 하나다',
  );
  assert.equal(
    FinalizeOutputSchema.safeParse({
      ...parsed,
      findings: [{ ...parsed.findings[0], severity: 'question' }],
    }).success,
    false,
    'question 은 없어졌다',
  );
});

/** 모델이 문자열을 JSON 으로 한 번 더 인코딩해서 낸 값 (JSON 문자열의 따옴표 안쪽). */
function encoded(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

const PROSE = {
  summary: '결제 재시도를 더했어요.\n\n```mermaid\nflowchart TD\n  A[요청] --> B[재시도]\n```',
  body: '재시도에 "상한" 이 없어요.\n\n- 서버 오류가 이어지면 끝나지 않아요.\n- 같은 결제가 여러 번 나가요.',
  humanReview: '- 한도를 확인해 주세요.\n- 배포 순서를 정해 주세요.',
};
/** 줄을 나누는 자리처럼 보이는 `\n` 이 든 한 줄. 글 필드가 아니면 그대로여야 한다. */
const VERBATIM = '앞 \\n\\n- 뒤';

test('글 필드는 파싱하면서 한 번 더 인코딩된 것을 되돌린다', () => {
  // 실제 리뷰에서 오케스트레이터의 summary 와 humanReview 가 이 꼴로 왔다. 본문에 `\n` 이 그대로 게시됐다.
  const reviewer = ReviewerOutputSchema.parse({
    summary: encoded(PROSE.summary),
    findings: [makeNormalizedFinding({ body: encoded(PROSE.body) })],
    humanReview: encoded(PROSE.humanReview),
  });
  assert.equal(reviewer.summary, PROSE.summary);
  assert.equal(reviewer.findings[0]?.body, PROSE.body);
  assert.equal(reviewer.humanReview, PROSE.humanReview);

  const rereview = RereviewOutputSchema.parse({
    summary: encoded(PROSE.summary),
    previous: [],
    findings: [makeNormalizedFinding({ body: encoded(PROSE.body) })],
    humanReview: encoded(PROSE.humanReview),
  });
  assert.equal(rereview.summary, PROSE.summary);
  assert.equal(rereview.findings[0]?.body, PROSE.body);
  assert.equal(rereview.humanReview, PROSE.humanReview);

  const finalized = FinalizeOutputSchema.parse({
    summary: encoded(PROSE.summary),
    findings: [{ ...makeFinalizeDecision(), body: encoded(PROSE.body) }],
    verdict: 'comment',
    verdictReason: '근거',
    risk: makeRisk(),
    humanReview: encoded(PROSE.humanReview),
  });
  assert.equal(finalized.summary, PROSE.summary);
  assert.equal(finalized.findings[0]?.body, PROSE.body);
  assert.equal(finalized.humanReview, PROSE.humanReview);

  assert.equal(MetaReviewOutputSchema.parse({ advice: encoded(PROSE.body) }).advice, PROSE.body);

  // 제대로 온 글과 null 은 그대로다.
  const plain = FinalizeOutputSchema.parse({
    summary: PROSE.summary,
    findings: [{ ...makeFinalizeDecision(), body: null }],
    verdict: 'comment',
    verdictReason: '근거',
    risk: makeRisk(),
    humanReview: null,
  });
  assert.equal(plain.summary, PROSE.summary);
  assert.equal(plain.findings[0]?.body, null);
  assert.equal(plain.humanReview, null);
});

test('코드와 식별자, 한 줄짜리 필드는 파싱해도 글자 그대로다', () => {
  // 인용한 코드와 제안 코드의 `\n` 은 코드다. 실제 리뷰의 인용문에 두 안내를 잇는 문자열의 `\n\n` 이 들어 있었고,
  // 글자 그대로여서 그 줄에 달렸다.
  const quote = "    void this.say(chatId, [paired, help].join('\\n\\n'));";
  const suggestion = "    void this.say(chatId, [paired, help].join('\\n\\n- '));";
  const raw = makeNormalizedFinding({
    title: VERBATIM,
    path: VERBATIM,
    quote,
    suggestion,
    evidence: [VERBATIM],
    rule: VERBATIM,
  });
  assert.deepEqual(RawFindingSchema.parse(raw), raw);

  const finalized = FinalizeOutputSchema.parse({
    summary: '요약',
    findings: [{ ...makeFinalizeDecision(), ids: [VERBATIM], title: VERBATIM, note: VERBATIM }],
    verdict: 'comment',
    verdictReason: VERBATIM,
    risk: makeRisk(),
    humanReview: null,
  });
  assert.deepEqual(finalized.findings[0]?.ids, [VERBATIM]);
  assert.equal(finalized.findings[0]?.title, VERBATIM);
  assert.equal(finalized.findings[0]?.note, VERBATIM);
  assert.equal(finalized.verdictReason, VERBATIM);

  const rereview = RereviewOutputSchema.parse({
    summary: '요약',
    previous: [{ findingId: VERBATIM, status: 'unresolved', note: VERBATIM }],
    findings: [],
    humanReview: null,
  });
  assert.deepEqual(rereview.previous[0], {
    findingId: VERBATIM,
    status: 'unresolved',
    note: VERBATIM,
  });

  const selection = SelectionOutputSchema.parse({
    selected: [{ name: VERBATIM, reason: VERBATIM }],
  });
  assert.deepEqual(selection.selected[0], { name: VERBATIM, reason: VERBATIM });
});

test('글 필드도 모델용 스키마에는 설명이 붙은 문자열로 나간다', () => {
  // 값을 고쳐 쓰는 것은 파싱할 때의 일이다. 모델이 받는 스키마는 그대로여야 한다.
  type Node = {
    type?: string | string[];
    description?: string;
    properties?: Record<string, Node>;
    items?: Node;
  };
  const reviewer = toPortableJsonSchema(ReviewerOutputSchema) as Node;
  assert.equal(reviewer.properties?.summary?.type, 'string');
  assert.ok((reviewer.properties?.summary?.description ?? '').length > 0);
  assert.deepEqual(reviewer.properties?.humanReview?.type, ['string', 'null']);
  assert.ok((reviewer.properties?.humanReview?.description ?? '').length > 0);
  const body = reviewer.properties?.findings?.items?.properties?.body;
  assert.deepEqual(Object.keys(body ?? {}).sort(), ['description', 'type']);
  assert.equal(body?.type, 'string');
  assert.ok((body?.description ?? '').includes('마크다운'));

  const finalized = toPortableJsonSchema(FinalizeOutputSchema) as Node;
  assert.deepEqual(finalized.properties?.findings?.items?.properties?.body?.type, [
    'string',
    'null',
  ]);
  const advice = (toPortableJsonSchema(MetaReviewOutputSchema) as Node).properties?.advice;
  assert.deepEqual(Object.keys(advice ?? {}).sort(), ['description', 'type']);
  assert.equal(advice?.type, 'string');
});

test('체크리스트 설명은 지운 줄과 빠진 코드를 다루고, 의도라고 적힌 버그를 버리지 않게 한다', () => {
  const schema = z.toJSONSchema(FindingChecksSchema) as {
    properties: Record<string, { description?: string }>;
  };
  const describe = (check: string) => schema.properties[check]?.description ?? '';
  assert.match(describe('codeMatches'), /지운 줄/);
  assert.match(describe('codeMatches'), /빠졌다고 한 코드는 실제로 없다/);
  assert.match(describe('unintended'), /의도라고 적었어도 true/);
});

test('normalizeRisk: 한 줄로 만들고, 영역을 높은 것부터 세 개로 자르고, 전체 단계를 영역보다 낮게 두지 않는다', () => {
  const risk = normalizeRisk({
    level: 'medium',
    factors: [
      { area: '문구', level: 'low', why: '안내 문구를 고쳐요.' },
      { area: ' 페어링과\n세션 ', level: 'very_high', why: '코드를 확인하는 조건을 바꿔요.' },
      { area: '', level: 'very_high', why: '이름이 빈 영역은 버린다' },
      { area: '공용 프로토콜', level: 'high', why: 'x'.repeat(500) },
      { area: '설정 읽기', level: 'high', why: '기본값을 바꿔요.' },
    ],
    // 모델이 따옴표를 한 번 더 인코딩해서 낸 글 (실험에서 봤다).
    worstCase: '폰에서 온 요청이 \\"항상 허용\\"을 받아요.\n둘째 줄',
  });
  assert.equal(risk.level, 'very_high');
  assert.deepEqual(
    risk.factors.map((factor) => [factor.area, factor.level]),
    [
      ['페어링과 세션', 'very_high'],
      ['공용 프로토콜', 'high'],
      ['설정 읽기', 'high'],
    ],
  );
  assert.ok((risk.factors[1]?.why.length ?? 0) <= 240);
  assert.equal(risk.worstCase, '폰에서 온 요청이 "항상 허용"을 받아요. 둘째 줄');
  assert.deepEqual(normalizeRisk(risk), risk);

  // 이름이 빈 영역은 버려도 그 단계는 전체 단계에 남는다. 글자 `\\n` 은 공백이 된다.
  const unnamed = normalizeRisk({
    level: 'low',
    factors: [{ area: '  ', level: 'very_high', why: '이름 없는 근거' }],
    worstCase: '첫째\\n둘째',
  });
  assert.deepEqual(unnamed, { level: 'very_high', factors: [], worstCase: '첫째 둘째' });
});
