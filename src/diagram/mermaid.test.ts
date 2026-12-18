import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renameReservedParticipants, SEQUENCE_RESERVED } from '../core/diagram.ts';
import { mermaidViolation } from '../core/sanitize.ts';
import { createMermaidChecker, installedMermaidVersion } from './mermaid.ts';

const check = createMermaidChecker();
const lines = (...parts: string[]) => parts.join('\n');

test('프롬프트가 쓰라고 하는 네 종류의 다이어그램을 그릴 수 있다고 답한다', async () => {
  // flowchart, stateDiagram, classDiagram 의 파서는 DOMPurify 를 부른다. 대역이 빠지면 여기서 실패한다.
  for (const code of [
    lines('sequenceDiagram', '  participant A as 데몬', '  A->>B: 요청', '  Note over A,B: 메모'),
    lines('flowchart LR', '  A[주문 조회] --> B{유효?}', '  B -->|예| C["할인 (20%)"]'),
    lines('graph TD', '  A --> B'),
    lines('stateDiagram-v2', '  [*] --> 대기', '  대기 --> 실행: 시작', '  실행 --> [*]'),
    lines('classDiagram', '  class Store {', '    +save()', '  }', '  Store <|-- FileStore'),
  ]) {
    assert.deepEqual(await check(code), { status: 'ok' }, code);
  }
});

test('GitHub 가 그리지 못한 다이어그램을 같은 오류로 가려낸다', async () => {
  // picky PR #103 의 줄 코멘트에 게시된 다이어그램이다 (2026-12-16).
  // GitHub 의 오류 상자: "Parse error on line 9: … Expecting 'link', '+', '-', '()', 'ACTOR', got 'loop'".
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
  const result = await check(code);
  assert.equal(result.status, 'invalid');
  assert.match(result.status === 'invalid' ? result.message : '', /^Parse error on line 9:/);
  assert.match(result.status === 'invalid' ? result.message : '', /got 'loop'$/);
  // 참여자 이름을 바꾸면 같은 다이어그램이 그려진다.
  assert.deepEqual(await check(renameReservedParticipants(code) ?? ''), { status: 'ok' });
});

test('흔한 문법 오류를 가려낸다', async () => {
  for (const code of [
    'flowchart LR\n  A --> end',
    'flowchart LR\n  A[주문 (조회)] --> B',
    'flowchart LR\n  A -->|실패 (3회)| B',
    'sequenceDiagram\n  A->>B: 하나; 둘',
    'sequenceDiagram\n  A->>',
    '그림이 아닌 글',
  ]) {
    assert.equal((await check(code)).status, 'invalid', code);
  }
});

test('문법 오류가 아닌 예외는 틀렸다고 하지 않고 확인하지 못했다고 답한다', async () => {
  // sequenceDiagram 의 box 는 색 이름을 window.CSS 로 확인한다. DOM 이 없어 예외가 나지만 GitHub 에서는 그려진다.
  const box = await check(
    lines('sequenceDiagram', '  box Aqua 묶음', '  participant A', '  end', '  A->>A: x'),
  );
  assert.deepEqual(box, { status: 'unknown', message: 'window is not defined' });
  // 파서가 뜻을 따지다 낸 오류는 문법 오류다. GitHub 도 오류 상자를 보여 준다.
  const semantic = await check(lines('sequenceDiagram', '  participant A', '  deactivate A'));
  assert.equal(semantic.status, 'invalid');
});

test('설치된 버전은 GitHub 가 쓰는 버전으로 고정돼 있다', () => {
  // 버전을 올릴 때는 GitHub 의 버전을 먼저 확인한다 (docs/guide/operations.md 의 "mermaid 버전").
  assert.equal(installedMermaidVersion(), '12.3.0');
});

test('오류 글은 600자를 넘지 않는다', async () => {
  const result = await check(`flowchart LR\n  A[${'('.repeat(2_000)}`);
  assert.equal(result.status, 'invalid');
  assert.ok(result.status === 'invalid' && result.message.length <= 600);
});

test('예약어 목록의 낱말은 참여자 이름으로 쓰면 그릴 수 없고, 이름을 바꾸면 그릴 수 있다', async () => {
  for (const word of SEQUENCE_RESERVED) {
    for (const id of [word, word[0]?.toUpperCase() + word.slice(1)]) {
      for (const code of [
        lines(
          'sequenceDiagram',
          `  participant ${id} as 이름`,
          '  participant B',
          `  ${id}->>B: x`,
          `  B-->>${id}: y`,
        ),
        lines('sequenceDiagram', '  participant B', `  B->>${id}: x`, `  ${id}-->>B: y`),
      ]) {
        const drawable = async (text: string) =>
          mermaidViolation(text.split('\n')) === null && (await check(text)).status === 'ok';
        assert.equal(await drawable(code), false, code);
        const renamed = renameReservedParticipants(code);
        assert.notEqual(renamed, null, code);
        assert.equal(await drawable(renamed ?? ''), true, renamed ?? '');
      }
    }
  }
});

test('예약어로 시작할 뿐인 이름은 그대로 그릴 수 있다', async () => {
  const code = lines('sequenceDiagram', '  Looper->>EndUser: 요청', '  EndUser-->>Notes: 기록');
  assert.deepEqual(await check(code), { status: 'ok' });
  assert.equal(renameReservedParticipants(code), null);
});
