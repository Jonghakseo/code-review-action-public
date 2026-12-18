import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renameReservedParticipants, rewriteMermaidBlocks } from './diagram.ts';
import { findMermaidBlocks, sanitizeModelText } from './sanitize.ts';

const lines = (...parts: string[]) => parts.join('\n');

// ── renameReservedParticipants ────────────────────────────────────────────

test('예약어인 참여자 이름을 바꾸고 다른 줄의 그 이름도 함께 바꾼다', () => {
  // picky PR #103 의 줄 코멘트에 게시된 다이어그램이다 (2026-12-16). GitHub 가 9번째 줄에서 파싱 오류를 냈다.
  const code = lines(
    'sequenceDiagram',
    '  participant Pickle as 피클 bash',
    '  participant Loop as 조회 루프',
    '  participant Relay as 릴레이',
    '  Pickle->>Pickle: 병합 후 로컬 main 으로 전환',
    '  Loop->>Loop: 2분 주기 linkPass 가 main 을 읽음',
    '  Loop->>Loop: commandDue 없음, 옛 PR 연결 삭제',
    '  Pickle->>Relay: 도구 succeeded',
    '  Relay->>Loop: projectionSeen',
    '  Loop->>Loop: 연결이 없어 재조회 안 함',
  );
  assert.equal(
    renameReservedParticipants(code),
    lines(
      'sequenceDiagram',
      '  participant Pickle as 피클 bash',
      '  participant Loop_ as 조회 루프',
      '  participant Relay as 릴레이',
      '  Pickle->>Pickle: 병합 후 로컬 main 으로 전환',
      '  Loop_->>Loop_: 2분 주기 linkPass 가 main 을 읽음',
      '  Loop_->>Loop_: commandDue 없음, 옛 PR 연결 삭제',
      '  Pickle->>Relay: 도구 succeeded',
      '  Relay->>Loop_: projectionSeen',
      '  Loop_->>Loop_: 연결이 없어 재조회 안 함',
    ),
  );
});

test('별칭 없이 선언한 예약어 이름은 보이는 글이 그대로이게 별칭을 붙인다', () => {
  assert.equal(
    renameReservedParticipants(
      lines('sequenceDiagram', '  participant End', '  actor Box', '  Box->>End: 요청'),
    ),
    lines(
      'sequenceDiagram',
      '  participant End_ as End',
      '  actor Box_ as Box',
      '  Box_->>End_: 요청',
    ),
  );
});

test('선언 없이 쓴 예약어 이름은 처음 쓰인 줄 앞에 선언을 넣는다', () => {
  // 선언하지 않은 참여자는 처음 나온 순서로 놓인다. 처음 쓰인 줄 앞에 선언하면 순서가 그대로다.
  assert.equal(
    renameReservedParticipants(
      lines('sequenceDiagram', '  A->>B: 요청', '  alt 성공', '    B->>Opt: 전달', '  end'),
    ),
    lines(
      'sequenceDiagram',
      '  A->>B: 요청',
      '  alt 성공',
      '    participant Opt_ as Opt',
      '    B->>Opt_: 전달',
      '  end',
    ),
  );
});

test('노트, 활성화, 화살표의 여러 꼴에서 이름을 바꾼다', () => {
  assert.equal(
    renameReservedParticipants(
      lines(
        'sequenceDiagram',
        '  participant Note as 메모장',
        '  participant B',
        '  B ->>+ Note : 열기',
        '  Note over Note,B: 함께',
        '  note right of Note: 혼자',
        '  activate Note',
        '  Note--)B: 알림',
        '  Note-xB: 닫힘',
        '  deactivate Note',
        '  B<<->>Note: 양쪽',
      ),
    ),
    lines(
      'sequenceDiagram',
      '  participant Note_ as 메모장',
      '  participant B',
      '  B ->>+ Note_ : 열기',
      '  Note over Note_,B: 함께',
      '  note right of Note_: 혼자',
      '  activate Note_',
      '  Note_--)B: 알림',
      '  Note_-xB: 닫힘',
      '  deactivate Note_',
      '  B<<->>Note_: 양쪽',
    ),
  );
});

test('안전 검사가 문장 처음에서 막는 낱말(link, callback)도 참여자 이름이면 바꾼다', () => {
  // picky PR #38 의 다이어그램이 `Link-->>Ch: …` 줄 때문에 글자로 게시됐다 (2026-12-10).
  assert.equal(
    renameReservedParticipants(
      lines('sequenceDiagram', '  participant Link as Host 링크', '  Link-->>Ch: 끊김'),
    ),
    lines('sequenceDiagram', '  participant Link_ as Host 링크', '  Link_-->>Ch: 끊김'),
  );
});

test('새 이름이 이미 있는 이름과 겹치지 않는다', () => {
  assert.equal(
    renameReservedParticipants(
      lines(
        'sequenceDiagram',
        '  participant Loop_',
        '  Loop->>Loop_: 요청',
        '  loop_->>Loop: 응답',
      ),
    ),
    lines(
      'sequenceDiagram',
      '  participant Loop_',
      '  participant Loop__ as Loop',
      '  Loop__->>Loop_: 요청',
      '  loop_->>Loop__: 응답',
    ),
  );
});

test('문장으로 쓴 예약어와 라벨 안의 낱말은 건드리지 않는다', () => {
  const code = lines(
    'sequenceDiagram',
    '  participant A as loop 을 도는 쪽',
    '  loop 2분마다',
    '    A->>B: end 까지 loop',
    '    Note over A,B: note',
    '  end',
    '  alt 성공',
    '    B-->>A: opt',
    '  else 실패',
    '    B-->>A: break',
    '  end',
    '  activate A',
  );
  assert.equal(renameReservedParticipants(code), null);
});

test('메시지를 보내는 쪽으로만 나온 예약어는 문장일 수 있어 바꾸지 않는다', () => {
  // 라벨이 화살표로 시작하는 블록 문장이다. `else`, `opt`, `loop` 가 보낸 메시지가 아니다.
  for (const code of [
    lines(
      'sequenceDiagram',
      '  alt 성공',
      '    A->>B: x',
      '  else -> 재시도: y',
      '    A->>B: z',
      '  end',
    ),
    lines('sequenceDiagram', '  opt -> 캐시 적중: 생략', '    A->>B: x', '  end'),
    lines('sequenceDiagram', '  loop -> 매 2분: 조회', '    A->>B: x', '  end'),
  ]) {
    assert.equal(renameReservedParticipants(code), null, code);
  }
  // 받는 쪽으로 한 번이라도 나오면 참여자다. 보내는 쪽의 자리도 함께 바꾼다.
  assert.equal(
    renameReservedParticipants(lines('sequenceDiagram', '  Loop->>B: x', '  B-->>Loop: y')),
    lines('sequenceDiagram', '  participant Loop_ as Loop', '  Loop_->>B: x', '  B-->>Loop_: y'),
  );
});

test('sequenceDiagram 이 아니거나 예약어 이름이 없으면 null 이다', () => {
  assert.equal(renameReservedParticipants('flowchart LR\n  Loop --> End'), null);
  assert.equal(renameReservedParticipants('sequenceDiagram\n  Looper->>EndUser: 요청'), null);
  assert.equal(renameReservedParticipants(''), null);
  // 주석과 빈 줄 뒤의 첫 줄을 본다.
  assert.equal(
    renameReservedParticipants('%% 주석\n\nsequenceDiagram\n  A->>Loop: x'),
    '%% 주석\n\nsequenceDiagram\n  participant Loop_ as Loop\n  A->>Loop_: x',
  );
});

// ── rewriteMermaidBlocks ──────────────────────────────────────────────────

const TEXT = lines(
  '문단',
  '',
  '```mermaid',
  'sequenceDiagram',
  '  A->>Loop: x',
  '```',
  '',
  '- 항목',
  '  ~~~ Mermaid',
  '  flowchart LR',
  '    A --> end',
  '  ~~~',
  '',
  '끝',
);

test('rewriteMermaidBlocks 는 고른 블록의 내용을 바꾸거나 text 로 내린다', () => {
  const rewritten = rewriteMermaidBlocks(
    TEXT,
    new Map([
      [
        0,
        { kind: 'replace', code: 'sequenceDiagram\n  participant Loop_ as Loop\n  A->>Loop_: x' },
      ],
      [1, { kind: 'demote' }],
    ]),
  );
  assert.equal(
    rewritten,
    lines(
      '문단',
      '',
      '```mermaid',
      'sequenceDiagram',
      '  participant Loop_ as Loop',
      '  A->>Loop_: x',
      '```',
      '',
      '- 항목',
      '  ~~~ text',
      '  flowchart LR',
      '    A --> end',
      '  ~~~',
      '',
      '끝',
    ),
  );
  // 내린 블록은 더는 mermaid 블록이 아니다.
  assert.equal(findMermaidBlocks(rewritten).length, 1);
});

test('rewriteMermaidBlocks 는 들여 쓴 블록의 들여쓰기를 지킨다', () => {
  assert.equal(
    rewriteMermaidBlocks(
      TEXT,
      new Map([[1, { kind: 'replace', code: 'flowchart LR\n  A --> B' }]]),
    ),
    TEXT.replace('    A --> end', '    A --> B'),
  );
});

test('rewriteMermaidBlocks 는 닫히지 않은 블록의 내용을 바꿀 때 닫는 울타리를 넣는다', () => {
  const open = '글\n\n```mermaid\nflowchart LR\n  A --> B';
  const closed = rewriteMermaidBlocks(
    open,
    new Map([[0, { kind: 'replace', code: 'flowchart LR\n  A --> B' }]]),
  );
  assert.equal(closed, '글\n\n```mermaid\nflowchart LR\n  A --> B\n```');
  // 닫지 않으면 무력화가 text 로 내린다. 닫으면 그림으로 남는다.
  assert.match(sanitizeModelText(open), /```text/);
  assert.match(sanitizeModelText(closed), /```mermaid/);
});

test('rewriteMermaidBlocks 는 바꿀 것이 없으면 글을 그대로 돌려준다', () => {
  assert.equal(rewriteMermaidBlocks(TEXT, new Map()), TEXT);
  const crlf = '```mermaid\r\nflowchart LR\r\n```\r\n';
  assert.equal(rewriteMermaidBlocks(crlf, new Map()), crlf);
});
