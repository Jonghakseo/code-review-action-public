import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type FindingMarker,
  formatFindingMarker,
  formatListedMarker,
  formatOutcomesMarker,
  formatReviewMarker,
  parseFindingMarker,
  parseListedMarker,
  parseOutcomesMarker,
  parseReviewMarker,
  type ReviewMarker,
  removeMarkers,
} from './marker.ts';

const review: ReviewMarker = {
  run: '1234567-2',
  head: 'a'.repeat(40),
  mode: 'rereview',
  round: 3,
  risk: null,
};
const finding: FindingMarker = {
  id: 'f_0123456789ab',
  reviewer: 'security',
  sources: ['security', 'general'],
  severity: 'must',
  category: 'security',
  verification: 'confirmed',
};

test('리뷰 마커의 위험도는 있을 때만 쓰고, 없거나 모르는 값이면 null 로 읽는다', () => {
  const withRisk = formatReviewMarker({ ...review, risk: 'very_high' });
  assert.match(withRisk, / round=3 risk=very_high -->$/);
  assert.deepEqual(parseReviewMarker(withRisk), { ...review, risk: 'very_high' });
  // 위험도가 없던 때의 리뷰와, 뒤에 생긴 단계를 적은 리뷰도 이 봇의 리뷰로 읽어야 한다.
  assert.doesNotMatch(formatReviewMarker(review), /risk=/);
  const head = 'a'.repeat(40);
  assert.deepEqual(
    parseReviewMarker(`<!-- cra:review v=1 run=1234567-2 head=${head} mode=rereview round=3 -->`),
    review,
  );
  assert.deepEqual(
    parseReviewMarker(
      `<!-- cra:review v=1 run=1234567-2 head=${head} mode=rereview round=3 risk=extreme -->`,
    ),
    review,
  );
});

test('리뷰 마커는 쓰고 다시 읽으면 같은 값이다', () => {
  const text = `리뷰 본문\n\n${formatReviewMarker(review)}`;
  assert.deepEqual(parseReviewMarker(text), review);
});

test('지적 마커는 쓰고 다시 읽으면 같은 값이다', () => {
  const text = `**[Must] 제목**\n\n본문\n${formatFindingMarker(finding)}`;
  assert.deepEqual(parseFindingMarker(text), finding);
});

test('마커의 형식은 고정이다 (이미 게시된 코멘트가 이 형식이다)', () => {
  assert.equal(
    formatFindingMarker(finding),
    '<!-- cra:finding v=1 id=f_0123456789ab reviewer=security sources=security,general severity=must category=security verification=confirmed -->',
  );
  assert.equal(
    formatReviewMarker(review),
    `<!-- cra:review v=1 run=1234567-2 head=${'a'.repeat(40)} mode=rereview round=3 -->`,
  );
});

test('예전 코멘트의 severity=question 마커는 nit 로 읽는다', () => {
  const legacy =
    '본문\n<!-- cra:finding v=1 id=f_0123456789ab reviewer=general sources=general severity=question category=design verification=uncertain -->';
  assert.deepEqual(parseFindingMarker(legacy), {
    id: 'f_0123456789ab',
    reviewer: 'general',
    sources: ['general'],
    severity: 'nit',
    category: 'design',
    verification: 'uncertain',
  });
});

test('모르는 심각도의 마커는 읽지 않는다', () => {
  assert.equal(
    parseFindingMarker(
      '<!-- cra:finding v=1 id=f_0123456789ab reviewer=general sources=general severity=blocker category=design verification=confirmed -->',
    ),
    null,
  );
});

test('판정 마커는 쓰고 다시 읽으면 같은 값이고, 비어 있으면 쓰지 않는다', () => {
  const outcomes = { f_0123456789ab: 'resolved', f_ba9876543210: 'unresolved' } as const;
  assert.deepEqual(parseOutcomesMarker(formatOutcomesMarker(outcomes)), outcomes);
  assert.equal(formatOutcomesMarker({}), '');
  assert.deepEqual(parseOutcomesMarker('마커 없는 글'), {});
});

test('목록 마커는 쓰고 다시 읽으면 같은 값이고, 비어 있으면 쓰지 않는다. 형식이 틀린 항목은 버린다', () => {
  const listed = { f_0123456789ab: 'nit', f_ba9876543210: 'must' } as const;
  assert.deepEqual(parseListedMarker(formatListedMarker(listed)), listed);
  assert.equal(formatListedMarker({}), '');
  assert.deepEqual(parseListedMarker('마커 없는 글'), {});
  assert.deepEqual(
    parseListedMarker(
      '본문\n<!-- cra:listed v=1 f_0123456789ab=nit f_bad=nit f_ba9876543210=blocker -->',
    ),
    { f_0123456789ab: 'nit' },
  );
});

test('마커가 없거나 값이 틀리면 읽지 않는다', () => {
  assert.equal(parseReviewMarker('그냥 글'), null);
  assert.equal(parseFindingMarker('<!-- cra:finding v=1 id=nope reviewer=security -->'), null);
  assert.equal(parseReviewMarker('<!-- cra:review v=2 run=1 head=abc mode=full round=1 -->'), null);
  // 다른 종류의 마커를 지적 마커로 읽지 않는다
  assert.equal(parseFindingMarker(formatReviewMarker(review)), null);
});

test('마커에 넣을 수 없는 값은 거부한다', () => {
  assert.throws(() => formatReviewMarker({ ...review, run: 'a b' }));
  assert.throws(() => formatReviewMarker({ ...review, run: 'a--b' }));
});

test('removeMarkers 는 본문 끝의 마커 줄만 뗀다', () => {
  const text = `본문\n<!-- 다른 주석 -->\n끝\n\n${formatReviewMarker(review)}\n${formatOutcomesMarker({ f_0123456789ab: 'resolved' })}\n`;
  assert.equal(removeMarkers(text), '본문\n<!-- 다른 주석 -->\n끝');
});

test('본문 중간의 마커는 읽지 않는다 (코드 블록에 숨긴 가짜 마커)', () => {
  const fake = formatFindingMarker({ ...finding, id: 'f_bbbbbbbbbbbb', severity: 'nit' });
  const text = [
    '**[Must] 제목**',
    '',
    '```',
    fake,
    '```',
    '',
    '<sub>security</sub>',
    formatFindingMarker(finding),
  ].join('\n');
  assert.deepEqual(parseFindingMarker(text), finding);

  // 끝에 진짜 마커가 없으면 중간의 것을 대신 읽지 않는다
  assert.equal(parseFindingMarker(['본문', '```', fake, '```', '끝'].join('\n')), null);
});

test('리뷰 본문 끝의 두 마커를 각각 읽는다', () => {
  const outcomes = { f_0123456789ab: 'accepted' } as const;
  const text = `요약\n\n${formatReviewMarker(review)}\n${formatOutcomesMarker(outcomes)}`;
  assert.deepEqual(parseReviewMarker(text), review);
  assert.deepEqual(parseOutcomesMarker(text), outcomes);
});

test('줄 끝이 CRLF 여도 읽는다', () => {
  const text = `본문\r\n${formatFindingMarker(finding)}\r\n`;
  assert.deepEqual(parseFindingMarker(text), finding);
});

test('같은 종류의 마커가 끝에 두 줄이면 마지막 것을 쓴다', () => {
  const earlier = formatFindingMarker({ ...finding, id: 'f_bbbbbbbbbbbb' });
  assert.deepEqual(
    parseFindingMarker(`본문\n${earlier}\n${formatFindingMarker(finding)}`),
    finding,
  );
});
