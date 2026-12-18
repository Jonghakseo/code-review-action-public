import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { makeChangedFile } from '../testing/builders.ts';
import { commentableRange, countChangedLines, parsePatch, renderAnnotatedDiff } from './diff.ts';

/** 첫 hunk. 없으면 테스트가 실패한다. */
function firstHunk(patch: string) {
  const hunk = parsePatch(patch)[0];
  assert.ok(hunk);
  return hunk;
}

describe('parsePatch', () => {
  test('hunk 여러 개를 파싱하면 줄마다 옛·새 줄 번호가 붙는다', () => {
    const patch = [
      '@@ -8,3 +8,4 @@ import (',
      ' a',
      '+b',
      ' c',
      ' d',
      '@@ -34,3 +35,2 @@ func New() {',
      ' x',
      '-y',
      ' z',
    ].join('\n');
    const hunks = parsePatch(patch);
    assert.deepEqual(hunks, [
      {
        oldStart: 8,
        oldLines: 3,
        newStart: 8,
        newLines: 4,
        section: 'import (',
        lines: [
          { kind: 'context', oldLine: 8, newLine: 8, text: 'a' },
          { kind: 'add', newLine: 9, text: 'b' },
          { kind: 'context', oldLine: 9, newLine: 10, text: 'c' },
          { kind: 'context', oldLine: 10, newLine: 11, text: 'd' },
        ],
      },
      {
        oldStart: 34,
        oldLines: 3,
        newStart: 35,
        newLines: 2,
        section: 'func New() {',
        lines: [
          { kind: 'context', oldLine: 34, newLine: 35, text: 'x' },
          { kind: 'del', oldLine: 35, text: 'y' },
          { kind: 'context', oldLine: 36, newLine: 36, text: 'z' },
        ],
      },
    ]);
  });

  test('줄 수가 생략된 헤더는 1 로 읽고 section 이 없으면 빈 문자열이다', () => {
    const hunk = firstHunk('@@ -1 +1 @@\n-a\n+b');
    assert.equal(hunk.oldLines, 1);
    assert.equal(hunk.newLines, 1);
    assert.equal(hunk.section, '');
    assert.deepEqual(hunk.lines, [
      { kind: 'del', oldLine: 1, text: 'a' },
      { kind: 'add', newLine: 1, text: 'b' },
    ]);
  });

  test('새 파일의 hunk 는 추가 줄만 있다', () => {
    const hunk = firstHunk('@@ -0,0 +1,3 @@\n+a\n+b\n+c');
    assert.deepEqual(
      hunk.lines.map((line) => line.kind),
      ['add', 'add', 'add'],
    );
    assert.deepEqual(hunk.lines.at(-1), { kind: 'add', newLine: 3, text: 'c' });
  });

  test('삭제된 파일의 hunk 는 삭제 줄만 있다', () => {
    const hunk = firstHunk('@@ -1,3 +0,0 @@\n-a\n-b\n-c');
    assert.deepEqual(hunk.lines.at(-1), { kind: 'del', oldLine: 3, text: 'c' });
  });

  test('No newline at end of file 줄은 무시한다', () => {
    const hunk = firstHunk(
      '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file',
    );
    assert.equal(hunk.lines.length, 2);
  });

  test('코드가 +, -, @@ 로 시작하는 줄은 표시 문자 하나만 뗀다', () => {
    const hunk = firstHunk('@@ -1,2 +1,2 @@\n---a\n+++a\n @@ x @@\n-@@');
    assert.deepEqual(hunk.lines, [
      { kind: 'del', oldLine: 1, text: '--a' },
      { kind: 'add', newLine: 1, text: '++a' },
      { kind: 'context', oldLine: 2, newLine: 2, text: '@@ x @@' },
      { kind: 'del', oldLine: 3, text: '@@' },
    ]);
  });

  test('CRLF 줄 끝의 \\r 은 text 에 남지 않는다', () => {
    const hunk = firstHunk('@@ -1,2 +1,2 @@ f\r\n a\r\n-b\r\n+c\r\n');
    assert.equal(hunk.section, 'f');
    assert.deepEqual(
      hunk.lines.map((line) => line.text),
      ['a', 'b', 'c'],
    );
  });

  test('hunk 안의 완전히 빈 줄은 빈 문맥 줄이다', () => {
    const hunk = firstHunk('@@ -1,3 +1,3 @@\n a\n\n b');
    assert.deepEqual(hunk.lines[1], { kind: 'context', oldLine: 2, newLine: 2, text: '' });
    assert.deepEqual(hunk.lines[2], { kind: 'context', oldLine: 3, newLine: 3, text: 'b' });
  });

  test('patch 끝의 줄바꿈 유무와 상관없이 같은 결과다', () => {
    const patch = '@@ -1,2 +1,2 @@\n a\n-b\n+c';
    assert.deepEqual(parsePatch(`${patch}\n`), parsePatch(patch));
  });

  test('헤더의 줄 수보다 실제 줄이 많거나 적으면 실제 줄을 따른다', () => {
    const more = firstHunk('@@ -1,1 +1,1 @@\n a\n b\n+c');
    assert.equal(more.lines.length, 3);
    assert.equal(more.newLines, 1);
    const fewer = firstHunk('@@ -1,10 +1,12 @@\n a');
    assert.deepEqual(fewer.lines, [{ kind: 'context', oldLine: 1, newLine: 1, text: 'a' }]);
  });

  test('빈 문자열은 hunk 가 없다', () => {
    assert.deepEqual(parsePatch(''), []);
  });

  test('hunk 헤더로 시작하지 않거나 헤더가 틀리면 예외를 던진다', () => {
    assert.throws(() => parsePatch('diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b'));
    assert.throws(() => parsePatch('@@ -a,1 +1 @@\n a'));
    assert.throws(() => parsePatch('@@ -1 +1 @@\n*a'));
  });
});

describe('commentableRange', () => {
  const hunk = firstHunk('@@ -10,4 +10,5 @@\n a\n-b\n+c\n+d\n e\n-f');

  test('RIGHT 는 추가·문맥 줄의 새 번호 범위다', () => {
    assert.deepEqual(commentableRange(hunk, 'RIGHT'), { start: 10, end: 13 });
  });

  test('LEFT 는 삭제·문맥 줄의 옛 번호 범위다', () => {
    assert.deepEqual(commentableRange(hunk, 'LEFT'), { start: 10, end: 13 });
  });

  test('그 쪽에 줄이 없으면 null 이다', () => {
    assert.equal(commentableRange(firstHunk('@@ -0,0 +1,2 @@\n+a\n+b'), 'LEFT'), null);
    assert.equal(commentableRange(firstHunk('@@ -1,2 +0,0 @@\n-a\n-b'), 'RIGHT'), null);
  });
});

describe('renderAnnotatedDiff', () => {
  test('주석의 예시와 글자 단위로 같다', () => {
    const file = makeChangedFile('src/app.ts', {
      patch:
        '@@ -10,4 +10,5 @@ function load() {\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n return a;',
    });
    assert.equal(
      renderAnnotatedDiff(file),
      [
        '### src/app.ts (modified)',
        '@@ -10,4 +10,5 @@ function load() {',
        '    10     10  const a = 1;',
        '    11        -const b = 2;',
        '           11 +const b = 3;',
        '           12 +const c = 4;',
        '    12     13  return a;',
      ].join('\n'),
    );
  });

  test('이름이 바뀐 파일은 제목에 옛 경로를 쓴다', () => {
    const file = makeChangedFile('src/new.ts', {
      status: 'renamed',
      previousPath: 'src/old.ts',
      patch: '@@ -1 +1 @@\n-a\n+b',
    });
    assert.equal(
      renderAnnotatedDiff(file),
      [
        '### src/new.ts (renamed from src/old.ts)',
        '@@ -1,1 +1,1 @@',
        '     1        -a',
        '            1 +b',
      ].join('\n'),
    );
  });

  test('patch 가 없으면 제목 아래에 한 줄만 쓴다', () => {
    const file = makeChangedFile('logo.png', { status: 'added', patch: null });
    assert.equal(
      renderAnnotatedDiff(file),
      '### logo.png (added)\n(diff 없음: 바이너리이거나 너무 큽니다)',
    );
  });

  test('이름만 바뀌어 patch 가 없으면 내용 변경이 없다고 쓴다', () => {
    const file = makeChangedFile('src/new.ts', {
      status: 'renamed',
      previousPath: 'src/old.ts',
      patch: null,
    });
    assert.equal(
      renderAnnotatedDiff(file),
      '### src/new.ts (renamed from src/old.ts)\n(내용 변경 없음: 이름만 바뀌었습니다)',
    );
  });
});

describe('countChangedLines', () => {
  test('리뷰 대상 파일의 추가·삭제 줄만 더한다', () => {
    const files = [
      makeChangedFile('a.ts', { additions: 3, deletions: 2 }),
      makeChangedFile('b.ts', { additions: 10, deletions: 0 }),
      makeChangedFile('package-lock.json', {
        additions: 500,
        deletions: 400,
        excludedBy: '*.json',
      }),
    ];
    assert.equal(countChangedLines(files), 15);
  });
});
