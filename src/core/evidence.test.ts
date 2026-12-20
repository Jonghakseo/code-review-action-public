import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EVIDENCE_MAX_LINES, parseEvidenceLocation, touchesEvidence } from './evidence.ts';

describe('parseEvidenceLocation', () => {
  test('`경로:줄` 과 `경로:시작-끝` 을 위치로 읽는다', () => {
    assert.deepEqual(parseEvidenceLocation('agentd/web/src/room/RoomView.tsx:522-531'), {
      path: 'agentd/web/src/room/RoomView.tsx',
      startLine: 522,
      endLine: 531,
    });
    assert.deepEqual(parseEvidenceLocation('src/gateway/command-router.ts:78'), {
      path: 'src/gateway/command-router.ts',
      startLine: 78,
      endLine: 78,
    });
  });

  test('앞뒤 공백은 무시한다', () => {
    assert.deepEqual(parseEvidenceLocation('  src/a.ts:3  '), {
      path: 'src/a.ts',
      startLine: 3,
      endLine: 3,
    });
  });

  test('위치가 아닌 근거(문서, 줄 없는 경로, 설명이 붙은 위치)는 읽지 않는다', () => {
    for (const item of [
      '장애회고 2025-03 결제 지연',
      'src/a.ts',
      'src/a.ts:12 에서 호출',
      'src/a.ts:L12',
      '<code>src&#47;a&#46;ts&#58;3</code>',
      'https://example.com/a.ts:3',
    ]) {
      assert.equal(parseEvidenceLocation(item), null, item);
    }
  });

  test('줄 번호가 0 이거나 거꾸로 된 범위는 읽지 않는다', () => {
    assert.equal(parseEvidenceLocation('src/a.ts:0'), null);
    assert.equal(parseEvidenceLocation('src/a.ts:20-10'), null);
  });

  test(`${EVIDENCE_MAX_LINES}줄보다 넓은 범위는 읽지 않는다 (파일의 아무 곳이나 바꿔 풀 수 있게 된다)`, () => {
    assert.notEqual(parseEvidenceLocation(`src/a.ts:1-${EVIDENCE_MAX_LINES}`), null);
    assert.equal(parseEvidenceLocation(`src/a.ts:1-${EVIDENCE_MAX_LINES + 1}`), null);
  });
});

describe('touchesEvidence', () => {
  const file = (path: string, patch: string | null, previousPath: string | null = null) => ({
    path,
    previousPath,
    patch,
  });
  const at = (path: string, startLine: number, endLine = startLine) => ({
    path,
    startLine,
    endLine,
  });

  // 옛 파일의 10~12줄을 지우고 두 줄을 넣는다.
  const replaced = [
    '@@ -8,7 +8,7 @@ function stop() {',
    ' a',
    ' b',
    '-c',
    '-d',
    '-e',
    '+x',
    '+y',
    ' f',
    ' g',
  ].join('\n');

  test('근거 범위 안의 줄을 지우거나 바꾸면 닿은 것이다', () => {
    assert.equal(touchesEvidence([at('src/web.ts', 11)], [file('src/web.ts', replaced)]), true);
    assert.equal(touchesEvidence([at('src/web.ts', 12, 20)], [file('src/web.ts', replaced)]), true);
  });

  test('문맥 줄만 겹치면 닿지 않은 것이다 (hunk 가 근거 근처에 있을 뿐이다)', () => {
    assert.equal(touchesEvidence([at('src/web.ts', 8, 9)], [file('src/web.ts', replaced)]), false);
    assert.equal(
      touchesEvidence([at('src/web.ts', 13, 14)], [file('src/web.ts', replaced)]),
      false,
    );
  });

  test('같은 파일이라도 근거 범위 밖의 줄만 바뀌었으면 닿지 않은 것이다', () => {
    assert.equal(
      touchesEvidence([at('src/web.ts', 100, 110)], [file('src/web.ts', replaced)]),
      false,
    );
  });

  test('다른 파일만 바뀌었으면 닿지 않은 것이다', () => {
    assert.equal(touchesEvidence([at('src/web.ts', 11)], [file('README.md', replaced)]), false);
  });

  // 옛 파일의 5줄 뒤에 두 줄을 넣는다.
  const inserted = ['@@ -4,2 +4,4 @@', ' d', ' e', '+guard', '+guard2'].join('\n');

  test('근거 범위 안이나 바로 앞뒤에 줄을 넣으면 닿은 것이다', () => {
    // 5줄과 6줄 사이에 넣었다.
    assert.equal(touchesEvidence([at('src/a.ts', 5)], [file('src/a.ts', inserted)]), true);
    assert.equal(touchesEvidence([at('src/a.ts', 6, 8)], [file('src/a.ts', inserted)]), true);
    assert.equal(touchesEvidence([at('src/a.ts', 4, 9)], [file('src/a.ts', inserted)]), true);
    assert.equal(touchesEvidence([at('src/a.ts', 3, 4)], [file('src/a.ts', inserted)]), false);
    assert.equal(touchesEvidence([at('src/a.ts', 7, 9)], [file('src/a.ts', inserted)]), false);
  });

  test('문맥 없이 줄만 넣은 hunk (`-5,0`) 는 그 줄 뒤에 넣은 것이다', () => {
    const bare = ['@@ -5,0 +6,1 @@', '+guard'].join('\n');
    assert.equal(touchesEvidence([at('src/a.ts', 5)], [file('src/a.ts', bare)]), true);
    assert.equal(touchesEvidence([at('src/a.ts', 6)], [file('src/a.ts', bare)]), true);
    assert.equal(touchesEvidence([at('src/a.ts', 7)], [file('src/a.ts', bare)]), false);
  });

  test('이름이 바뀐 파일은 이전 경로로 맞춘다', () => {
    assert.equal(
      touchesEvidence([at('src/old.ts', 11)], [file('src/new.ts', replaced, 'src/old.ts')]),
      true,
    );
    assert.equal(
      touchesEvidence([at('src/new.ts', 11)], [file('src/new.ts', replaced, 'src/old.ts')]),
      false,
    );
  });

  test('patch 가 없으면 (바이너리, 너무 큼) 닿았는지 모르므로 닿지 않은 것으로 본다', () => {
    assert.equal(touchesEvidence([at('src/web.ts', 11)], [file('src/web.ts', null)]), false);
  });

  test('근거가 없으면 닿지 않은 것이다', () => {
    assert.equal(touchesEvidence([], [file('src/web.ts', replaced)]), false);
  });
});
