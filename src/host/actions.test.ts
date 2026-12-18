import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitSummary, neutralizeWorkflowCommands } from './actions.ts';

test('한도 안이면 잡 요약을 그대로 쓴다', () => {
  assert.equal(fitSummary('짧은 요약', 0, 1000), '짧은 요약');
});

test('한도를 넘으면 잘라서 잘랐다고 덧붙인다', () => {
  const text = fitSummary('가'.repeat(1000), 0, 400);
  assert.ok(text !== null);
  assert.ok(Buffer.byteLength(text) <= 400);
  assert.match(text, /^가+\n\n> 잡 요약 크기 제한\(1MiB\)을 넘어 뒷부분을 잘랐다\.\n$/);
});

test('이미 쓴 양까지 셈해서 자른다', () => {
  const text = fitSummary('a'.repeat(500), 300, 400);
  assert.ok(text !== null);
  assert.ok(Buffer.byteLength(text) <= 100);
});

test('남은 자리가 안내문보다 작으면 쓰지 않는다', () => {
  assert.equal(fitSummary('a'.repeat(500), 390, 400), null);
});

test('줄 앞의 :: 와 ##[ 사이에 폭 없는 공백을 넣어 워크플로 명령으로 읽히지 않게 한다', () => {
  assert.equal(neutralizeWorkflowCommands('::error::x'), ':\u200b:error::x');
  assert.equal(neutralizeWorkflowCommands('  ::add-mask::y'), '  :\u200b:add-mask::y');
  assert.equal(neutralizeWorkflowCommands('##[error]z'), '#\u200b#[error]z');
  assert.equal(
    neutralizeWorkflowCommands('첫 줄\n\t::stop-commands::tok\r\n끝'),
    '첫 줄\n\t:\u200b:stop-commands::tok\r\n끝',
  );
});

test('줄 가운데의 :: 나 ## 은 그대로 둔다', () => {
  assert.equal(neutralizeWorkflowCommands('a::b ## c ##[d]'), 'a::b ## c ##[d]');
  assert.equal(neutralizeWorkflowCommands('## 제목'), '## 제목');
});
