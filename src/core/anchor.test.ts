import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { makeChangedFile, makeNormalizedFinding } from '../testing/builders.ts';
import {
  type AnchorClaim,
  findChangedFile,
  isSuggestionCommittable,
  MAX_RELOCATE_DISTANCE,
  MIN_AMBIGUOUS_QUOTE_CHARS,
  QUOTE_PREFIX_LINES,
  resolveAnchor,
} from './anchor.ts';
import { commentableRange, parsePatch } from './diff.ts';
import { FINDING_LIMITS, normalizeRawFinding } from './schema/agent-io.ts';
import type { Anchor, ChangedFile } from './schema/bundle.ts';

/** `v1`, `v2`, ... 처럼 줄마다 다른 내용. overrides 로 특정 줄(1부터)을 바꾼다. */
function makeContent(length: number, overrides: Record<number, string> = {}): string[] {
  return Array.from({ length }, (_, i) => overrides[i + 1] ?? `const v${i + 1} = ${i + 1};`);
}

/** 새 파일의 [start, end] 줄을 문맥 줄로 보여 주는 hunk. */
function contextHunk(lines: readonly string[], start: number, end: number): string {
  const body = lines.slice(start - 1, end).map((line) => ` ${line}`);
  return [`@@ -${start},${end - start + 1} +${start},${end - start + 1} @@`, ...body].join('\n');
}

function fileWith(
  lines: readonly string[],
  ranges: readonly [number, number][],
  path = 'src/pay.ts',
): ChangedFile {
  return makeChangedFile(path, {
    patch: ranges.map(([start, end]) => contextHunk(lines, start, end)).join('\n'),
  });
}

function claim(overrides: Partial<AnchorClaim>): AnchorClaim {
  return { path: 'src/pay.ts', side: 'new', startLine: 1, endLine: 1, quote: '', ...overrides };
}

type LineAnchor = Extract<Anchor, { kind: 'line' }>;

function line(
  startLine: number,
  end: number,
  match: LineAnchor['match'],
  side: LineAnchor['side'] = 'RIGHT',
): LineAnchor {
  return { kind: 'line', path: 'src/pay.ts', side, startLine, line: end, match };
}

describe('findChangedFile', () => {
  const files = [
    makeChangedFile('src/a.ts'),
    makeChangedFile('src/new.ts', { status: 'renamed', previousPath: 'src/old.ts' }),
    makeChangedFile('dist/x.js', { excludedBy: 'dist/**' }),
  ];

  test('경로가 그대로 맞는 파일을 찾는다', () => {
    assert.equal(findChangedFile(files, 'src/a.ts', 'new')?.path, 'src/a.ts');
  });

  test('a/ 나 b/ 가 붙은 경로는 떼고 찾는다', () => {
    assert.equal(findChangedFile(files, 'b/src/a.ts', 'new')?.path, 'src/a.ts');
    assert.equal(findChangedFile(files, 'a/src/a.ts', 'old')?.path, 'src/a.ts');
  });

  test('old 쪽은 이름이 바뀐 파일의 옛 경로로도 찾는다', () => {
    assert.equal(findChangedFile(files, 'src/old.ts', 'old')?.path, 'src/new.ts');
    assert.equal(findChangedFile(files, 'src/old.ts', 'new'), null);
  });

  test('리뷰 대상이 아닌 파일도 찾는다', () => {
    assert.equal(findChangedFile(files, 'dist/x.js', 'new')?.path, 'dist/x.js');
  });

  test('PR 에 없는 파일이면 null 이다', () => {
    assert.equal(findChangedFile(files, 'src/zzz.ts', 'new'), null);
  });
});

describe('resolveAnchor', () => {
  const lines = makeContent(60);
  const content = `${lines.join('\n')}\n`;
  const file = fileWith(lines, [[1, 60]]);

  test('1. 파일이 PR 에 없으면 none / file_not_in_diff', () => {
    assert.deepEqual(resolveAnchor(claim({ quote: 'x' }), null, 'x'), {
      kind: 'none',
      reason: 'file_not_in_diff',
    });
  });

  test('2. 내용이 없거나 인용문이 비면 file / quote_not_found', () => {
    const expected = { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' };
    assert.deepEqual(resolveAnchor(claim({ quote: lines[0] }), file, null), expected);
    assert.deepEqual(resolveAnchor(claim({ quote: '  \n ' }), file, content), expected);
  });

  test('3. 인용문이 파일에 없으면 file / quote_not_found', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 5, endLine: 5, quote: 'retry(forever);' }), file, content),
      { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' },
    );
  });

  test('3. 줄 앞뒤 공백 차이는 무시하고 줄 안쪽 공백 차이는 다른 줄이다', () => {
    const tabbed = makeContent(10, { 3: '\tif (a) {  ' });
    const tabbedFile = fileWith(tabbed, [[1, 10]]);
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 3, endLine: 3, quote: '    if (a) {' }),
        tabbedFile,
        tabbed.join('\n'),
      ),
      line(3, 3, 'exact'),
    );
    assert.equal(
      resolveAnchor(
        claim({ startLine: 3, endLine: 3, quote: 'if  (a) {' }),
        tabbedFile,
        tabbed.join('\n'),
      ).kind,
      'file',
    );
  });

  test('3. 인용문의 빈 줄은 파일의 빈 줄과 맞아야 한다', () => {
    const withBlank = makeContent(10, { 5: '' });
    const blankFile = fileWith(withBlank, [[1, 10]]);
    const text = withBlank.join('\n');
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 4, endLine: 6, quote: `${withBlank[3]}\n\n${withBlank[5]}` }),
        blankFile,
        text,
      ),
      line(4, 6, 'exact'),
    );
    assert.equal(
      resolveAnchor(
        claim({ startLine: 4, endLine: 5, quote: `${withBlank[3]}\n${withBlank[5]}` }),
        blankFile,
        text,
      ).kind,
      'file',
    );
  });

  test('3. 인용문에 붙은 diff 표시 + 나 - 는 떼고 찾는다', () => {
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 7, endLine: 8, quote: `+${lines[6]}\n+  ${lines[7]}` }),
        file,
        content,
      ),
      line(7, 8, 'exact'),
    );
  });

  describe('3. 긴 인용문이 통째로 맞지 않으면 앞의 몇 줄로 다시 찾는다', () => {
    const notFound = { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' };

    test('뒤쪽 줄을 틀리게 옮긴 인용문은 앞 줄들이 맞는 곳에서 anchored 다', () => {
      const quoteLines = lines.slice(9, 15);
      quoteLines[3] = 'const wrong = 0;';
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 10, endLine: 15, quote: quoteLines.join('\n') }),
          file,
          content,
        ),
        line(10, 15, 'anchored'),
      );
    });

    test('앞 줄들이 범위와 줄 수까지 같아도 exact 가 아니라서 바로 적용하는 제안이 되지 않는다', () => {
      // 범위는 20~22줄인데 인용문은 다섯 줄이고 넷째 줄부터 파일과 다르다.
      // 모델이 범위를 몇 줄로 보고 제안을 썼는지 알 수 없다.
      assert.equal(QUOTE_PREFIX_LINES, 3);
      const quote = [...lines.slice(19, 22), 'const other = 1;', 'const more = 2;'].join('\n');
      const anchor = resolveAnchor(claim({ startLine: 20, endLine: 22, quote }), file, content);
      assert.deepEqual(anchor, line(20, 22, 'anchored'));
      assert.equal(isSuggestionCommittable(anchor, 'const fixed = 1;'), false);
    });

    test('줄 번호가 어긋났으면 앞 줄들이 맞은 블록으로 옮긴다 (relocated)', () => {
      const quoteLines = lines.slice(32, 38);
      quoteLines[5] = 'const wrong = 0;';
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 20, endLine: 25, quote: quoteLines.join('\n') }),
          file,
          content,
        ),
        line(33, 35, 'relocated'),
      );
    });

    test('diff 표시가 붙은 긴 인용문도 앞 줄들로 다시 찾는다', () => {
      const quoteLines = lines.slice(9, 14).map((text) => `+${text}`);
      quoteLines[4] = '+const wrong = 0;';
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 10, endLine: 14, quote: quoteLines.join('\n') }),
          file,
          content,
        ),
        line(10, 14, 'anchored'),
      );
    });

    test('세 줄 이하의 인용문은 줄여서 다시 찾지 않는다', () => {
      const quote = [lines[9], lines[10], 'const wrong = 0;'].join('\n');
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 10, endLine: 12, quote }), file, content),
        notFound,
      );
    });

    test('앞 줄들도 파일에 없으면 file / quote_not_found', () => {
      const quote = ['const wrong = 0;', ...lines.slice(10, 14)].join('\n');
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 10, endLine: 14, quote }), file, content),
        notFound,
      );
    });
  });

  test('4. 인용문이 한 줄 범위의 한 줄과 맞으면 exact', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 12, endLine: 12, quote: lines[11] }), file, content),
      line(12, 12, 'exact'),
    );
  });

  test('4. 인용문이 세 줄 범위의 세 줄 전체와 맞으면 exact', () => {
    const quote = lines.slice(19, 22).join('\n');
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 20, endLine: 22, quote }), file, content),
      line(20, 22, 'exact'),
    );
  });

  test('4. 인용문이 범위의 앞부분만 덮으면 anchored 이고 모델의 범위를 쓴다', () => {
    const quote = lines.slice(9, 11).join('\n');
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 10, endLine: 19, quote }), file, content),
      line(10, 19, 'anchored'),
    );
  });

  test('4. 인용문이 범위 안의 다른 줄에서 시작하면 anchored', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 10, endLine: 19, quote: lines[14] }), file, content),
      line(10, 19, 'anchored'),
    );
  });

  test('4. anchored 의 끝 줄이 파일 길이를 넘으면 파일 끝으로 자른다', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 58, endLine: 70, quote: lines[57] }), file, content),
      line(58, 60, 'anchored'),
    );
  });

  test('4. 줄 번호가 3줄 어긋나면 인용문이 실제로 있는 줄로 옮긴다 (relocated)', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 30, endLine: 30, quote: lines[32] }), file, content),
      line(33, 33, 'relocated'),
    );
    const quote = lines.slice(32, 35).join('\n');
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 30, endLine: 32, quote }), file, content),
      line(33, 35, 'relocated'),
    );
  });

  test('4. 유일한 인용문은 멀리 있어도 옮긴다', () => {
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 1, endLine: 1, quote: lines[54] }), file, content),
      line(55, 55, 'relocated'),
    );
  });

  describe('4. 같은 줄이 여러 번 있을 때', () => {
    const repeated = makeContent(120, {
      5: 'retry(payment);',
      20: 'retry(payment);',
      26: 'retry(payment);',
      40: '}',
      45: '}',
      100: '  return null;',
      110: 'return null;',
    });
    const repeatedFile = fileWith(repeated, [[1, 120]]);
    const text = repeated.join('\n');

    test('가장 가까운 줄로 옮긴다', () => {
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 18, endLine: 18, quote: 'retry(payment);' }),
          repeatedFile,
          text,
        ),
        line(20, 20, 'relocated'),
      );
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 107, endLine: 107, quote: 'return null;' }),
          repeatedFile,
          text,
        ),
        line(110, 110, 'relocated'),
      );
    });

    test('거리가 같으면 앞쪽 줄이다', () => {
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 23, endLine: 23, quote: 'retry(payment);' }),
          repeatedFile,
          text,
        ),
        line(20, 20, 'relocated'),
      );
    });

    test('내용이 거의 없는 인용문은 후보가 여럿이면 옮기지 않고 file / quote_not_found', () => {
      assert.ok(MIN_AMBIGUOUS_QUOTE_CHARS > 1);
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 42, endLine: 42, quote: '}' }), repeatedFile, text),
        { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' },
      );
    });

    test('짧은 인용문도 모델이 말한 줄과 정확히 맞으면 exact 다', () => {
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 45, endLine: 45, quote: '}' }), repeatedFile, text),
        line(45, 45, 'exact'),
      );
    });

    test('짧은 인용문은 후보가 여럿이면 범위 안에 있어도 anchored 로 받지 않는다', () => {
      const notFound = { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' };
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 44, endLine: 46, quote: '}' }), repeatedFile, text),
        notFound,
      );
      // 범위가 넓으면 아무 `}` 나 범위 안에 든다. 인용문이 아무것도 확인하지 않는다.
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 1, endLine: 120, quote: '}' }), repeatedFile, text),
        notFound,
      );
    });

    test('범위 안에 후보가 있으면 anchored 이고 startLine 에 가장 가까운 후보를 본다', () => {
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 19, endLine: 30, quote: 'retry(payment);' }),
          repeatedFile,
          text,
        ),
        line(19, 30, 'anchored'),
      );
    });

    test('가장 가까운 후보도 너무 멀면 file / quote_not_found', () => {
      const farLine = 26 + MAX_RELOCATE_DISTANCE + 1;
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: farLine, endLine: farLine, quote: 'retry(payment);' }),
          repeatedFile,
          text,
        ),
        { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' },
      );
      assert.equal(
        resolveAnchor(
          claim({ startLine: farLine - 1, endLine: farLine - 1, quote: 'retry(payment);' }),
          repeatedFile,
          text,
        ).kind,
        'line',
      );
    });
  });

  test('내용이 거의 없는 인용문도 후보가 하나뿐이면 범위 안에서 anchored 로 받는다', () => {
    const single = makeContent(20, { 5: '}' });
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 3, endLine: 8, quote: '}' }),
        fileWith(single, [[1, 20]]),
        single.join('\n'),
      ),
      line(3, 8, 'anchored'),
    );
  });

  test('내용이 거의 없는 인용문도 후보가 하나뿐이면 옮긴다', () => {
    const single = makeContent(20, { 5: '}' });
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 7, endLine: 7, quote: '}' }),
        fileWith(single, [[1, 20]]),
        single.join('\n'),
      ),
      line(5, 5, 'relocated'),
    );
  });

  describe('4. 범위 양 끝의 빈 줄', () => {
    const blanky = makeContent(30, { 10: '', 14: '  ', 15: '', 20: '', 21: '', 22: '' });
    const blankyFile = fileWith(blanky, [[1, 30]]);
    const text = blanky.join('\n');
    const resolve = (startLine: number, endLine: number, quote: string) =>
      resolveAnchor(claim({ startLine, endLine, quote }), blankyFile, text);

    test('범위의 양 끝이 빈 줄이면 인용문이 나머지를 다 덮어도 exact 가 아니다', () => {
      // 모델 출력 정규화가 인용문 앞뒤의 빈 줄을 자르므로 인용문은 내용 줄뿐이다.
      assert.deepEqual(resolve(10, 12, blanky.slice(10, 12).join('\n')), line(10, 12, 'anchored'));
      assert.deepEqual(resolve(12, 15, blanky.slice(11, 13).join('\n')), line(12, 15, 'anchored'));
      assert.deepEqual(resolve(10, 15, blanky.slice(10, 13).join('\n')), line(10, 15, 'anchored'));
    });

    test('모델이 줄을 하나 더 세어 빈 줄이 범위에 들어도 수정 제안이 그 빈 줄을 지우지 못한다', () => {
      // 문단 다음의 빈 줄이 지워지면 `---` 가 문단에 붙어 제목 표시가 된다.
      const markdown = ['# Title', 'Some paragraph text', '', '---', '', 'next'];
      const anchor = resolveAnchor(
        claim({ startLine: 2, endLine: 3, quote: 'Some paragraph text' }),
        fileWith(markdown, [[1, 6]]),
        markdown.join('\n'),
      );
      assert.deepEqual(anchor, line(2, 3, 'anchored'));
      assert.equal(isSuggestionCommittable(anchor, 'Some paragraph text, fixed'), false);
    });

    test('가운데의 빈 줄은 건너뛰지 않는다', () => {
      // 19 와 23 사이에 빈 줄 셋이 있다. 인용문이 빈 줄 없이 두 줄을 이으면 파일에 없다.
      assert.equal(resolve(19, 23, `${blanky[18]}\n${blanky[22]}`).kind, 'file');
    });

    test('가운데에 빈 줄이 있어도 양 끝이 내용 줄이면 exact 다', () => {
      assert.deepEqual(resolve(19, 23, blanky.slice(18, 23).join('\n')), line(19, 23, 'exact'));
    });
  });

  test('CRLF 와 끝의 줄바꿈은 줄로 세지 않는다', () => {
    const short = makeContent(3);
    const crlf = `${short.join('\r\n')}\r\n`;
    assert.deepEqual(
      resolveAnchor(
        claim({ startLine: 2, endLine: 9, quote: short[1] }),
        fileWith(short, [[1, 3]]),
        crlf,
      ),
      line(2, 3, 'anchored'),
    );
  });

  test('5. patch 가 없으면 file / no_patch', () => {
    const binary = makeChangedFile('src/pay.ts', { patch: null });
    assert.deepEqual(resolveAnchor(claim({ quote: lines[0] }), binary, content), {
      kind: 'file',
      path: 'src/pay.ts',
      reason: 'no_patch',
    });
  });

  test('6. 위치는 맞지만 diff 밖이면 file / outside_hunks', () => {
    const partial = fileWith(lines, [[1, 10]]);
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 40, endLine: 40, quote: lines[39] }), partial, content),
      { kind: 'file', path: 'src/pay.ts', reason: 'outside_hunks' },
    );
  });

  describe('6, 7. hunk 는 인용문이 맞은 블록으로 고른다', () => {
    const twoHunks = fileWith(lines, [
      [10, 20],
      [45, 60],
    ]);

    test('anchored 범위가 두 hunk 에 걸치면 인용문이 맞은 hunk 안으로 자른다', () => {
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 10, endLine: 50, quote: lines[11] }), twoHunks, content),
        line(10, 20, 'clamped'),
      );
    });

    test('인용문이 hunk 밖에서 맞으면 범위가 다른 hunk 에 걸쳐도 file / outside_hunks', () => {
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 40, endLine: 47, quote: lines[40] }), twoHunks, content),
        { kind: 'file', path: 'src/pay.ts', reason: 'outside_hunks' },
      );
    });

    test('anchored 범위가 hunk 끝을 넘으면 hunk 경계에서 자른다', () => {
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 15, endLine: 30, quote: lines[16] }), twoHunks, content),
        line(15, 20, 'clamped'),
      );
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 40, endLine: 50, quote: lines[46] }), twoHunks, content),
        line(45, 50, 'clamped'),
      );
    });

    test('anchored 는 범위 밖으로 이어진 인용문 줄로 hunk 를 고르지 않는다', () => {
      // 인용문은 44~46 이지만 모델의 범위는 44 뿐이다. 범위와 인용문이 함께 확인한 줄은 44 뿐이고 hunk 밖이다.
      const quote = lines.slice(43, 46).join('\n');
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 44, endLine: 44, quote }), twoHunks, content),
        { kind: 'file', path: 'src/pay.ts', reason: 'outside_hunks' },
      );
    });

    test('블록의 첫 줄이 든 hunk 가 없으면 가장 많이 겹치는 hunk, 같으면 앞의 것이다', () => {
      // hunk 사이에는 항상 diff 에 없는 줄이 있어 블록이 두 hunk 를 통째로 잇지는 못한다.
      // 그러나 인용문은 파일 내용이라 그 틈을 건너 두 hunk 와 겡칠 수는 있다.
      const gapped = fileWith(lines, [
        [9, 10],
        [13, 16],
      ]);
      const quote = lines.slice(6, 16).join('\n');
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 7, endLine: 16, quote }), gapped, content),
        line(13, 16, 'clamped'),
      );
      const tie = fileWith(lines, [
        [9, 10],
        [13, 14],
      ]);
      assert.deepEqual(
        resolveAnchor(claim({ startLine: 7, endLine: 16, quote }), tie, content),
        line(9, 10, 'clamped'),
      );
      assert.deepEqual(
        resolveAnchor(
          claim({ startLine: 8, endLine: 16, quote: lines.slice(7, 16).join('\n') }),
          fileWith(lines, [
            [1, 8],
            [10, 16],
          ]),
          content,
        ),
        line(8, 8, 'clamped'),
      );
    });
  });

  test('7. 범위가 hunk 경계를 넘으면 hunk 안으로 자르고 clamped 다', () => {
    const partial = fileWith(lines, [[10, 20]]);
    const quote = lines.slice(17, 24).join('\n');
    assert.deepEqual(
      resolveAnchor(claim({ startLine: 18, endLine: 24, quote }), partial, content),
      line(18, 20, 'clamped'),
    );
  });

  test('8. 삭제된 줄에 대한 지적은 LEFT 와 옛 파일 줄 번호로 단다', () => {
    const oldContent = 'a\nb\nremoved();\nc\nd\n';
    const changed = makeChangedFile('src/pay.ts', {
      patch: '@@ -2,3 +2,2 @@\n b\n-removed();\n c',
    });
    assert.deepEqual(
      resolveAnchor(
        claim({ side: 'old', startLine: 3, endLine: 3, quote: '-removed();' }),
        changed,
        oldContent,
      ),
      line(3, 3, 'exact', 'LEFT'),
    );
  });

  test('8. 이름이 바뀐 파일의 옛 경로로 말해도 path 는 새 경로다', () => {
    const renamed = makeChangedFile('src/new.ts', {
      status: 'renamed',
      previousPath: 'src/old.ts',
      patch: '@@ -1,2 +1,2 @@\n-x\n+y\n z',
    });
    const target = claim({ path: 'src/old.ts', side: 'old', quote: 'x' });
    const found = findChangedFile([renamed], target.path, target.side);
    assert.deepEqual(resolveAnchor(target, found, 'x\nz\n'), {
      kind: 'line',
      path: 'src/new.ts',
      side: 'LEFT',
      startLine: 1,
      line: 1,
      match: 'exact',
    });
  });

  test('line 앵커는 언제나 startLine <= line 이고 한 hunk 안에 있고 인용문이 맞은 블록과 겹친다', () => {
    const random = mulberry32(20261207);
    const pick = (n: number) => Math.floor(random() * n);
    const words = ['}', 'return null;', 'x++;', '', 'if (a) {', 'call();', '+y', '-z'];
    let lineAnchors = 0;
    let exactAnchors = 0;
    let prefixAnchors = 0;
    for (let round = 0; round < 3000; round++) {
      const length = 1 + pick(80);
      const content = Array.from({ length }, () => words[pick(words.length)] ?? '');
      const patch = randomPatch(content, pick);
      const changed = makeChangedFile('src/pay.ts', { patch });
      const quoteStart = pick(length);
      const quoted = content
        .slice(quoteStart, quoteStart + 1 + pick(7))
        .map((text) => (pick(3) === 0 ? `+${text}` : text));
      // 모델이 인용한 줄을 그대로 범위로 말한 경우. exact 가 되는 길을 지난다.
      const aligned = pick(4) === 0;
      const startLine = aligned ? quoteStart + 1 : 1 + pick(length + 10);
      const endLine = aligned ? quoteStart + quoted.length : startLine + pick(8);
      // 긴 인용문의 뒷줄을 틀리게 옮긴 경우. 앞의 몇 줄로 다시 찾는 길을 지난다.
      if (quoted.length > QUOTE_PREFIX_LINES && pick(3) === 0) {
        quoted[quoted.length - 1] = 'not in file';
      }
      const quote = pick(5) === 0 ? 'not in file' : quoted.join('\n');
      const anchor = resolveAnchor(
        claim({ startLine, endLine, quote }),
        changed,
        content.join('\n'),
      );
      if (anchor.kind !== 'line') continue;
      lineAnchors += 1;
      assert.ok(anchor.startLine <= anchor.line, JSON.stringify({ round, anchor }));
      const inSomeHunk = parsePatch(patch).some((hunk) => {
        const range = commentableRange(hunk, 'RIGHT');
        return range !== null && range.start <= anchor.startLine && anchor.line <= range.end;
      });
      assert.ok(inSomeHunk, JSON.stringify({ round, anchor, patch }));
      const overlapsQuote = quoteBlocks(content, quote).some(
        (block) => block.start <= anchor.line && anchor.startLine <= block.end,
      );
      assert.ok(overlapsQuote, JSON.stringify({ round, anchor, quote }));
      if (anchor.match === 'exact') {
        // exact 는 인용문 전체가 그 범위와 맞았을 때뿐이다. 앞 줄들만 맞은 것은 exact 가 아니다.
        const whole = wholeQuoteBlocks(content, quote).some(
          (block) => block.start === anchor.startLine && block.end === anchor.line,
        );
        assert.ok(whole, JSON.stringify({ round, anchor, quote }));
        exactAnchors += 1;
      } else if (wholeQuoteBlocks(content, quote).length === 0) {
        prefixAnchors += 1;
      }
    }
    assert.ok(lineAnchors > 500, `line 앵커가 너무 적다: ${lineAnchors}`);
    assert.ok(exactAnchors > 100, `exact 앵커가 너무 적다: ${exactAnchors}`);
    assert.ok(prefixAnchors > 100, `앞 줄들로 찾은 앵커가 너무 적다: ${prefixAnchors}`);
  });
});

describe('isSuggestionCommittable', () => {
  const exact = line(3, 4, 'exact');

  test('exact, RIGHT, 백틱 없는 suggestion 이면 true', () => {
    assert.equal(isSuggestionCommittable(exact, 'const b = 4;'), true);
  });

  test('exact 가 아니면 false 다. anchored 도 범위 끝이 확인되지 않아 false 다', () => {
    for (const match of ['anchored', 'relocated', 'clamped'] as const) {
      assert.equal(isSuggestionCommittable(line(3, 4, match), 'x'), false);
    }
    assert.equal(
      isSuggestionCommittable({ kind: 'file', path: 'src/pay.ts', reason: 'outside_hunks' }, 'x'),
      false,
    );
  });

  test('LEFT 면 false', () => {
    assert.equal(isSuggestionCommittable(line(3, 4, 'exact', 'LEFT'), 'x'), false);
  });

  test('suggestion 에 백틱 세 개가 있거나 없으면 false', () => {
    assert.equal(isSuggestionCommittable(exact, 'a\n```\nb'), false);
    assert.equal(isSuggestionCommittable(exact, null), false);
  });

  describe('모델이 낸 지적을 정규화한 뒤', () => {
    const lines = makeContent(60);
    const file = fileWith(lines, [[1, 60]]);
    const resolve = (startLine: number, endLine: number) => {
      const normalized = normalizeRawFinding(
        makeNormalizedFinding({
          path: 'src/pay.ts',
          side: 'new',
          startLine,
          endLine,
          quote: lines.slice(startLine - 1, endLine).join('\n'),
          suggestion: 'retry(payment, { maxAttempts: 3 });',
        }),
      );
      assert.ok(normalized.ok);
      const anchor = resolveAnchor(normalized.finding, file, lines.join('\n'));
      return {
        anchor,
        committable: isSuggestionCommittable(anchor, normalized.finding.suggestion),
      };
    };

    test('여섯 줄보다 긴 범위도 통째로 인용했으면 바로 적용하는 제안이 된다', () => {
      // 예전에는 정규화가 인용문을 여섯 줄로 잘라 범위 전체를 확인할 수 없었다.
      assert.deepEqual(resolve(11, 22), { anchor: line(11, 22, 'exact'), committable: true });
      const longest = 10 + FINDING_LIMITS.suggestionLines;
      assert.deepEqual(resolve(11, longest), {
        anchor: line(11, longest, 'exact'),
        committable: true,
      });
    });

    test('상한보다 긴 범위는 줄에는 달리지만 바로 적용하는 제안이 되지 않는다', () => {
      const tooLong = 11 + FINDING_LIMITS.suggestionLines;
      assert.deepEqual(resolve(11, tooLong), {
        anchor: line(11, tooLong, 'anchored'),
        committable: false,
      });
    });
  });
});

type Block = { start: number; end: number };

/**
 * 인용문이 파일에서 맞는 블록들. resolveAnchor 와 따로 다시 찾는다.
 * 인용문 전체가 맞는 블록이 없고 인용문이 길면 앞의 QUOTE_PREFIX_LINES 줄이 맞는 블록을 돌려준다.
 */
function quoteBlocks(content: readonly string[], quote: string): Block[] {
  const whole = wholeQuoteBlocks(content, quote);
  if (whole.length > 0) return whole;
  const lines = quoteLinesOf(quote);
  if (lines.length <= QUOTE_PREFIX_LINES) return [];
  return blocksOf(content, lines.slice(0, QUOTE_PREFIX_LINES));
}

function quoteLinesOf(quote: string): string[] {
  const raw = quote.split('\n').map((text) => text.trim());
  // 끝의 줄바꿈이 만드는 빈 줄은 줄이 아니다.
  if (raw.at(-1) === '') raw.pop();
  return raw;
}

/** 인용문의 모든 줄이 맞는 블록들. 그대로의 인용문과 `+`/`-` 를 뗀 인용문의 블록을 모두 돌려준다. */
function wholeQuoteBlocks(content: readonly string[], quote: string): Block[] {
  return blocksOf(content, quoteLinesOf(quote));
}

function blocksOf(content: readonly string[], raw: readonly string[]): Block[] {
  const stripped = raw.map((text) => text.replace(/^[+-]/, '').trim());
  const blocks: Block[] = [];
  for (const quoteLines of [raw, stripped]) {
    for (let i = 0; i + quoteLines.length <= content.length; i++) {
      if (quoteLines.every((text, j) => content[i + j]?.trim() === text)) {
        blocks.push({ start: i + 1, end: i + quoteLines.length });
      }
    }
  }
  return blocks;
}

/** 시드가 고정된 의사 난수. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 새 파일 content 에 맞는 무작위 hunk 들. 추가·문맥 줄과 옛 파일에만 있는 삭제 줄을 섞는다. */
function randomPatch(content: readonly string[], pick: (n: number) => number): string {
  const hunks: string[] = [];
  let offset = 0;
  let next = 1;
  while (next <= content.length) {
    const start = next + pick(10);
    if (start > content.length) break;
    const end = Math.min(content.length, start + pick(15));
    const body: string[] = [];
    let oldCount = 0;
    for (let n = start; n <= end; n++) {
      if (pick(4) === 0) {
        body.push('-removed');
        oldCount += 1;
      }
      if (pick(3) === 0) body.push(`+${content[n - 1]}`);
      else {
        body.push(` ${content[n - 1]}`);
        oldCount += 1;
      }
    }
    const newCount = end - start + 1;
    hunks.push(`@@ -${start + offset},${oldCount} +${start},${newCount} @@`, ...body);
    offset += oldCount - newCount;
    next = end + 2;
  }
  return hunks.join('\n');
}
