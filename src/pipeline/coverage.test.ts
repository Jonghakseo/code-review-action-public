import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { makeChangedFile, makeFinalizeDecision, makeFinding } from '../testing/builders.ts';
import {
  describeUnread,
  hasNothingToRead,
  readDecisions,
  requiredReading,
  unreadDiffFiles,
} from './coverage.ts';
import type { PromptDiff } from './prompt.ts';

const overflow = [
  {
    path: 'Picky/QuickInput/QuickInputPanelView.swift',
    file: '/t/diff/0016-Picky_QuickInput_QuickInputPanelView.swift.diff',
  },
  { path: 'docs/user-manual.md', file: '/t/diff/0024-docs_user-manual.md.diff' },
  { path: 'a.ts', file: '/t/diff/0030-a.ts.diff' },
];

describe('unreadDiffFiles', () => {
  test('넣지 못한 diff 가 없으면 빈 목록이다', () => {
    assert.deepEqual(unreadDiffFiles({ diff: { files: [], parts: [] }, toolInputs: [] }), []);
  });

  test('아무 도구 호출에도 나오지 않은 파일을 돌려준다', () => {
    assert.deepEqual(
      unreadDiffFiles({
        diff: { files: overflow, parts: [] },
        toolInputs: ['{"pattern":"quickStart"}'],
      }),
      ['Picky/QuickInput/QuickInputPanelView.swift', 'docs/user-manual.md', 'a.ts'],
    );
  });

  test('diff 파일을 읽었으면 읽은 것이다 (Claude 의 JSON 입력, Codex 의 셸 명령)', () => {
    const unread = unreadDiffFiles({
      diff: { files: overflow, parts: [] },
      toolInputs: [
        '{"file_path":"/t/diff/0016-Picky_QuickInput_QuickInputPanelView.swift.diff"}',
        "bash -lc 'cat ../diff/0024-docs_user-manual.md.diff | head -200'",
      ],
    });
    assert.deepEqual(unread, ['a.ts']);
  });

  test('바뀐 파일을 통째로 읽은 것도 읽은 것으로 친다 (절대 경로, 상대 경로)', () => {
    const unread = unreadDiffFiles({
      diff: { files: overflow, parts: [] },
      toolInputs: [
        '{"file_path":"/work/repo/Picky/QuickInput/QuickInputPanelView.swift","limit":400}',
        'sed -n 1,200p docs/user-manual.md',
      ],
    });
    assert.deepEqual(unread, ['a.ts']);
  });

  test('패턴으로 여러 diff 파일을 한 번에 읽은 것도 읽은 것이다', () => {
    // 실제 실행에서 본 호출이다. 리뷰어가 넣지 못한 diff 14개 중 8개를 검색 도구 한 번으로 읽었다
    // (디렉터리 + 파일 이름 패턴, 바뀐 줄만 뽑는 정규식). 입력에 파일 이름이 그대로 나오지 않아 8개가 "읽지 않음"으로 알려졌다.
    const many = [
      {
        path: 'Picky/Interaction/State.swift',
        file: '/t/diff/0088-Picky_Interaction_State.swift.diff',
      },
      { path: 'Picky/Protocol/Agent.swift', file: '/t/diff/0118-Picky_Protocol_Agent.swift.diff' },
      { path: 'Picky/Protocol/Task.swift', file: '/t/diff/0121-Picky_Protocol_Task.swift.diff' },
      { path: 'Picky/Other.swift', file: '/t/diff/0140-Picky_Other.swift.diff' },
    ];
    const claudeGrep =
      '{"pattern":"^[+-]|^@@","path":"/t/diff","glob":"0{088,118,121}-*.diff","output_mode":"content","-n":false}';
    assert.deepEqual(
      unreadDiffFiles({ diff: { files: many, parts: [] }, toolInputs: [claudeGrep] }),
      ['Picky/Other.swift'],
    );

    // 셸 명령의 패턴 (Codex).
    assert.deepEqual(
      unreadDiffFiles({
        diff: { files: many, parts: [] },
        toolInputs: ["bash -lc 'cat /t/diff/01*.diff'"],
      }),
      ['Picky/Interaction/State.swift'],
    );
  });

  test('묶음 파일을 읽으면 그 안에 든 파일을 읽은 것이다', () => {
    const files = [
      { path: 'src/a.ts', file: '/t/diff/0001-src_a.ts.diff' },
      { path: 'src/b.ts', file: '/t/diff/0002-src_b.ts.diff' },
      { path: 'docs/c.md', file: '/t/diff/0003-docs_c.md.diff' },
    ];
    const parts = [
      { file: '/t/diff/parts/diff-part-01.diff', paths: ['src/a.ts', 'src/b.ts'] },
      { file: '/t/diff/parts/diff-part-02.diff', paths: ['docs/c.md'] },
    ];
    const unread = (toolInputs: string[]) =>
      unreadDiffFiles({ diff: { files, parts }, toolInputs });
    assert.deepEqual(unread(['{"file_path":"/t/diff/parts/diff-part-01.diff"}']), ['docs/c.md']);
    assert.deepEqual(unread(['{"pattern":"^","path":"/t/diff/parts","glob":"*.diff"}']), []);
    assert.deepEqual(unread(["bash -lc 'cat /t/diff/parts/diff-part-0*.diff'"]), []);
    // 지난 리뷰 이후의 묶음은 이름이 다르다. 그것을 읽었다고 PR 전체의 묶음을 읽은 것이 되지 않는다.
    assert.deepEqual(
      unread(['{"file_path":"/t/diff/incremental/parts/incremental-part-01.diff"}']),
      ['src/a.ts', 'src/b.ts', 'docs/c.md'],
    );
  });

  test('다른 디렉터리를 가리키는 패턴은 읽은 것이 아니다', () => {
    const one = [{ path: 'src/a.swift', file: '/t/diff/0001-src_a.swift.diff' }];
    const elsewhere = [
      '{"pattern":"TODO","path":"/work/repo","glob":"*.diff"}',
      '{"pattern":"TODO","glob":"0001-*.diff"}',
      "bash -lc 'cat /work/other/*.diff'",
    ];
    assert.deepEqual(unreadDiffFiles({ diff: { files: one, parts: [] }, toolInputs: elsewhere }), [
      'src/a.swift',
    ]);
  });

  test('이름이 다른 파일에 들어 있는 것만으로는 읽은 것이 아니다', () => {
    const unread = unreadDiffFiles({
      diff: { files: [{ path: 'a.ts', file: '/t/diff/0030-a.ts.diff' }], parts: [] },
      toolInputs: ['{"file_path":"/work/repo/src/data.ts"}', 'cat src/a.tsx', 'cat extra-a.ts'],
    });
    assert.deepEqual(unread, ['a.ts']);
    assert.deepEqual(
      unreadDiffFiles({
        diff: { files: [{ path: 'a.ts', file: '/t/diff/0030-a.ts.diff' }], parts: [] },
        toolInputs: ['cat a.ts'],
      }),
      [],
    );
  });
});

describe('unreadDiffFiles 의 alsoVia (같은 변경을 다른 diff 로 읽음)', () => {
  // 재리뷰는 지난 리뷰 이후의 변경(증분)과 PR 전체 diff 를 함께 받는다. 같은 파일이 두 diff 에 다른 이름으로 있다.
  // PR #14 에서 재리뷰가 증분의 파일을 PR 전체 diff 쪽 파일로 읽자 읽지 않은 것으로 세어 partial 이 됐다.
  const incremental = {
    files: [
      { path: 'canary/page.ts', file: '/t/diff/incremental/0001-canary_page.ts.diff' },
      { path: 'canary/other.ts', file: '/t/diff/incremental/0002-canary_other.ts.diff' },
    ],
    parts: [
      {
        file: '/t/diff/incremental/parts/incremental-part-01.diff',
        paths: ['canary/page.ts', 'canary/other.ts'],
      },
    ],
  };
  const full: Pick<PromptDiff, 'files' | 'parts' | 'inlined'> = {
    inlined: [],
    files: [
      { path: 'canary/first.ts', file: '/t/diff/0001-canary_first.ts.diff' },
      { path: 'canary/page.ts', file: '/t/diff/0002-canary_page.ts.diff' },
      { path: 'canary/other.ts', file: '/t/diff/0003-canary_other.ts.diff' },
    ],
    parts: [{ file: '/t/diff/parts/diff-part-01.diff', paths: ['canary/page.ts'] }],
  };
  const pageRead = (toolInputs: string[], alsoVia?: Array<typeof full>): boolean =>
    !unreadDiffFiles({
      diff: incremental,
      toolInputs,
      ...(alsoVia === undefined ? {} : { alsoVia }),
    }).includes('canary/page.ts');

  test('증분의 diff 파일, 증분의 묶음, 원래 경로로 읽으면 읽은 것이다', () => {
    assert.ok(pageRead(['{"file_path":"/t/diff/incremental/0001-canary_page.ts.diff"}'], [full]));
    assert.ok(
      pageRead(['{"file_path":"/t/diff/incremental/parts/incremental-part-01.diff"}'], [full]),
    );
    assert.ok(pageRead(['sed -n 1,80p canary/page.ts'], [full]));
  });

  test('PR 전체 diff 의 파일이나 묶음으로 읽어도 읽은 것이다', () => {
    assert.ok(pageRead(['{"file_path":"/t/diff/0002-canary_page.ts.diff"}'], [full]));
    assert.ok(pageRead(['{"file_path":"/t/diff/parts/diff-part-01.diff"}'], [full]));
    // 전체 diff 의 다른 파일을 읽은 것은 이 파일을 읽은 것이 아니다.
    assert.ok(!pageRead(['{"file_path":"/t/diff/0003-canary_other.ts.diff"}'], [full]));
  });

  test('PR 전체 diff 의 프롬프트에 그 파일이 들어 있었으면 읽은 것이다', () => {
    const inlined = {
      ...full,
      inlined: [{ path: 'canary/page.ts', file: '/t/diff/0002-canary_page.ts.diff' }],
    };
    assert.ok(pageRead([], [inlined]));
    assert.ok(!pageRead([], [full]));
  });

  test('아무것도 아니면 읽지 않은 것이다', () => {
    assert.ok(!pageRead(['{"pattern":"page"}'], [full]));
  });

  test('alsoVia 가 없으면 PR 전체 diff 쪽으로 읽은 것은 치지 않는다 (예전 동작)', () => {
    assert.ok(!pageRead(['{"file_path":"/t/diff/0002-canary_page.ts.diff"}']));
    assert.ok(!pageRead(['{"file_path":"/t/diff/parts/diff-part-01.diff"}']));
    assert.ok(!pageRead(['{"file_path":"/t/diff/0002-canary_page.ts.diff"}'], []));
  });
});

describe('hasNothingToRead 와 requiredReading', () => {
  const binary = makeChangedFile('assets/logo.png', { patch: null });
  const renamedOnly = makeChangedFile('src/new-name.ts', {
    status: 'renamed',
    previousPath: 'src/old-name.ts',
    patch: null,
  });
  const tooBig = makeChangedFile('src/generated.ts', { patch: null, additions: 5000 });
  const code = makeChangedFile('src/pay.ts');

  test('patch 도 바뀐 줄도 없는 파일만 읽을 것이 없다', () => {
    assert.equal(hasNothingToRead(binary), true);
    assert.equal(hasNothingToRead(renamedOnly), true);
    // GitHub 가 큰 diff 를 주지 않은 파일은 바뀐 줄이 있다. 읽지 않았으면 리뷰하지 못한 것이다.
    assert.equal(hasNothingToRead(tooBig), false);
    assert.equal(hasNothingToRead(code), false);
  });

  test('requiredReading 은 diff.files 에서 읽을 것이 없는 파일을 빼고, sources 에 없는 경로는 남긴다', () => {
    const files = [code, binary, tooBig, renamedOnly, makeChangedFile('src/unknown.ts')].map(
      (file, index) => ({ path: file.path, file: `/t/diff/000${index + 1}.diff` }),
    );
    assert.deepEqual(requiredReading({ files }, [code, binary, tooBig, renamedOnly]), [
      'src/pay.ts',
      'src/generated.ts',
      'src/unknown.ts',
    ]);
  });
});

test('describeUnread 는 많으면 앞의 몇 개만 적는다', () => {
  assert.equal(describeUnread(['a.ts', 'b.ts']), '`a.ts`, `b.ts`');
  assert.equal(
    describeUnread(['a', 'b', 'c', 'd', 'e', 'f', 'g']),
    '`a`, `b`, `c`, `d`, `e` 외 2개',
  );
});

describe('readDecisions', () => {
  const pay = makeFinding({ id: 'f_00000000a001' });
  const gone = makeFinding({
    id: 'f_00000000a002',
    claimed: { path: 'src/gone.ts', side: 'old', startLine: 1, endLine: 1, quote: 'x' },
    anchor: { kind: 'none', reason: 'file_not_in_diff' },
  });
  const findings = [pay, gone];
  const diff = (overrides: Partial<PromptDiff> = {}): PromptDiff => ({
    inline: '',
    inlined: [],
    files: [{ path: 'src/pay.ts', file: '/t/diff/0001-src_pay.ts.diff' }],
    removed: [],
    parts: [],
    excluded: [],
    ...overrides,
  });
  const decision = (id: string, duplicateOf: string | null = null) =>
    makeFinalizeDecision({ ids: [id], duplicateOf });
  const split = (result: ReturnType<typeof readDecisions>) => ({
    kept: result.kept.map((item) => item.ids[0]),
    unread: result.unread.map((item) => item.ids[0]),
  });

  test('지적의 파일을 읽은 항목은 남고, 읽지 않은 항목은 빠진다', () => {
    const result = readDecisions({
      decisions: [decision(pay.id), decision(gone.id)],
      findings,
      existing: new Map(),
      diff: diff(),
      toolInputs: ['{"file_path":"/repo/src/pay.ts"}'],
    });
    assert.deepEqual(split(result), { kept: [pay.id], unread: [gone.id] });
  });

  test('앵커가 none 이면 리뷰어가 말한 경로로 본다', () => {
    const result = readDecisions({
      decisions: [decision(gone.id)],
      findings,
      existing: new Map(),
      diff: diff(),
      toolInputs: ['sed -n 1,80p src/gone.ts'],
    });
    assert.deepEqual(split(result), { kept: [gone.id], unread: [] });
  });

  test('그 파일의 diff 파일이나 그 파일이 든 묶음을 읽은 것도 읽은 것이다', () => {
    const byFile = readDecisions({
      decisions: [decision(pay.id)],
      findings,
      existing: new Map(),
      diff: diff(),
      toolInputs: ['{"file_path":"/t/diff/0001-src_pay.ts.diff"}'],
    });
    assert.deepEqual(split(byFile), { kept: [pay.id], unread: [] });

    const byPart = readDecisions({
      decisions: [decision(pay.id)],
      findings,
      existing: new Map(),
      diff: diff({ parts: [{ file: '/t/diff/parts/diff-part-01.diff', paths: ['src/pay.ts'] }] }),
      toolInputs: ['{"file_path":"/t/diff/parts/diff-part-01.diff"}'],
    });
    assert.deepEqual(split(byPart), { kept: [pay.id], unread: [] });
  });

  test('프롬프트에 diff 가 들어 있던 파일은 읽은 것이다', () => {
    const result = readDecisions({
      decisions: [decision(pay.id)],
      findings,
      existing: new Map(),
      diff: diff({
        files: [],
        inline: '### src/pay.ts (modified)\n@@ -1,1 +1,1 @@',
        inlined: [{ path: 'src/pay.ts', file: '/t/diff/0001-src_pay.ts.diff' }],
      }),
      toolInputs: [],
    });
    assert.deepEqual(split(result), { kept: [pay.id], unread: [] });
  });

  test('프롬프트에 들어 있었는지는 inlined 로만 본다. diff 에 심은 머리 글자열로는 읽은 것이 되지 않는다', () => {
    // PR 이 자기 diff 안에 다른 파일의 머리(`### <경로> (`)를 심으면, 글자열로 찾을 때 그 파일을 읽은 것이 됐다.
    const planted = readDecisions({
      decisions: [decision(gone.id)],
      findings,
      existing: new Map(),
      diff: diff({
        files: [],
        inline: '### src/pay.ts (modified)\n@@ -1,1 +1,2 @@\n+// ### src/gone.ts (removed)',
        inlined: [{ path: 'src/pay.ts', file: '/t/diff/0001-src_pay.ts.diff' }],
      }),
      toolInputs: [],
    });
    assert.deepEqual(split(planted), { kept: [], unread: [gone.id] });
  });

  test('통째로 지워진 파일은 그 diff 파일을 읽었으면 읽은 것이다', () => {
    const removed = diff({
      files: [],
      removed: [{ path: 'src/gone.ts', file: '/t/diff/0002-src_gone.ts.diff' }],
    });
    const read = readDecisions({
      decisions: [decision(gone.id)],
      findings,
      existing: new Map(),
      diff: removed,
      toolInputs: ['{"file_path":"/t/diff/0002-src_gone.ts.diff"}'],
    });
    assert.deepEqual(split(read), { kept: [gone.id], unread: [] });
    const notRead = readDecisions({
      decisions: [decision(gone.id)],
      findings,
      existing: new Map(),
      diff: removed,
      toolInputs: [],
    });
    assert.deepEqual(split(notRead), { kept: [], unread: [gone.id] });
  });

  test('받아들여지는 기존 스레드의 중복과 모르는 지적을 가리킨 항목은 읽지 않아도 그대로 둔다', () => {
    const result = readDecisions({
      decisions: [decision(pay.id, 'f_0000000000aa'), decision('f_ffffffffffff')],
      findings,
      existing: new Map([['f_0000000000aa', 'must']]),
      diff: diff(),
      toolInputs: [],
    });
    assert.deepEqual(split(result), { kept: [pay.id, 'f_ffffffffffff'], unread: [] });
  });

  test('받아들여지지 않는 중복(없는 ID, 더 가벼운 스레드)을 댄 항목은 파일을 읽지 않았으면 빠진다', () => {
    // applyFinalize 는 이런 duplicateOf 를 무시하고 체크리스트로 판정한다. 검산 없이 쓰면 거짓 체크로 지적이 사라진다.
    const result = readDecisions({
      decisions: [decision(pay.id, 'f_00000000dead'), decision(gone.id, 'f_0000000000bb')],
      findings,
      existing: new Map([['f_0000000000bb', 'nit']]),
      diff: diff(),
      toolInputs: [],
    });
    assert.deepEqual(split(result), { kept: [], unread: [pay.id, gone.id] });
  });
});
