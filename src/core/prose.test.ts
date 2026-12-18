import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedStrings, restoreDoubleEncoded } from './prose.ts';

/** 모델이 문자열을 JSON 으로 한 번 더 인코딩해서 낸 값 (JSON 문자열의 따옴표 안쪽). */
function encoded(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

test('한 번 더 인코딩된 글을 되돌린다: 문단, 따옴표, mermaid 블록', () => {
  // 실제 리뷰(2026-12-10)의 변경 요약이 이 꼴로 왔다. 700자에 진짜 줄바꿈이 없고, 줄바꿈은 글자 `\n` 14개,
  // 따옴표는 모두 `\"` 였다. 본문에 `\n\n` 이 그대로 보였고 그림은 한 줄짜리 코드 글자로 게시됐다.
  const original = [
    '릴리즈 빌드에 "종료해도 계속 실행" 스위치를 더했어요. 켜면 `picky-host` 를 등록해요.',
    '',
    '```mermaid',
    'sequenceDiagram',
    '  participant App as 앱 런처',
    '  participant Host as Host',
    '  App->>Host: 깨우기 요청',
    '  Note over App: 못 띄우면 자식 Host 로 전환',
    '```',
  ].join('\n');
  const raw = encoded(original);
  assert.ok(!raw.includes('\n') && raw.includes('\\n\\n```mermaid\\nsequenceDiagram'));
  assert.ok(raw.includes('\\"종료해도 계속 실행\\"'));

  assert.equal(restoreDoubleEncoded(raw), original);
});

test('한 번 더 인코딩된 목록과, 코드 블록으로 시작하는 글도 되돌린다', () => {
  const list = '- 밖의 도구가 본문을 읽는지 확인해요.\n- 재리뷰의 차이를 문서에 적어요.';
  assert.equal(restoreDoubleEncoded(encoded(list)), list);

  const numbered = '확인할 것:\n1. 하나.\n2. 둘.';
  assert.equal(restoreDoubleEncoded(encoded(numbered)), numbered);

  const fenceOnly = '```mermaid\nflowchart TD\n  A --> B\n```';
  assert.equal(restoreDoubleEncoded(encoded(fenceOnly)), fenceOnly);

  const heading = '요약이에요.\n## 바뀐 것\n| 파일 | 변경 |';
  assert.equal(restoreDoubleEncoded(encoded(heading)), heading);
});

test('인코딩된 글 안의 코드에 든 역슬래시는 한 단계만 푼다', () => {
  // 코드의 `\n` 은 한 번 더 인코딩되면 `\\n` 이 된다. 풀면 다시 글자 `\n` 이다. 줄바꿈이 되지 않는다.
  const original = "`split('\\n')` 으로 나눠요.\n\n경로는 `C:\\new` 예요.";
  assert.equal(restoreDoubleEncoded(encoded(original)), original);
  assert.equal(restoreDoubleEncoded(encoded(original)).split('\n').length, 3);
});

test('진짜 줄바꿈이 있는 글은 건드리지 않는다', () => {
  // 줄바꿈이 제대로 온 글의 `\n` 은 글쓴이가 쓴 글자다.
  for (const text of [
    '첫 문단이에요.\n\n`a\\n\\nb` 를 그대로 이어 붙여요.',
    '응답 끝의 \\n\\n 을 지우지 않아요.\n그래서 빈 줄이 남아요.',
    '- 하나\\n- 둘\n- 셋',
  ]) {
    assert.equal(restoreDoubleEncoded(text), text);
  }
});

test('한 줄짜리 글의 코드 안에 든 `\\n` 은 코드다', () => {
  // 실제 리뷰에서 인용한 코드 줄에 `\n\n` 이 들어 있었다 (두 안내를 잇는 문자열). 그런 코드를 말하는 한 줄짜리 본문이다.
  for (const text of [
    "`[paired, help].join('\\n\\n')` 로 두 안내를 이어 붙여요.",
    "`split('\\n')` 으로 나누는 곳이에요.",
    '``a\\n- b`` 를 그대로 출력해요.',
  ]) {
    assert.equal(restoreDoubleEncoded(text), text);
  }
});

test('줄을 나누는 자리로 보이지 않으면 건드리지 않는다', () => {
  for (const text of [
    '줄 끝의 \\n 을 지워요.',
    '경로 C:\\new\\name 을 읽어요.',
    '글자 \\n 이 없는 글이에요.',
    '',
    '역슬래시가 없는 한 줄.',
  ]) {
    assert.equal(restoreDoubleEncoded(text), text);
  }
});

test('JSON 문자열이 아니면 줄바꿈만 되돌리고 한 줄 코드는 그대로 둔다', () => {
  // 따옴표는 그대로 쓰고 줄바꿈만 글자로 낸 글. JSON 으로는 풀리지 않는다.
  const raw = '"안녕" 이라고 답해요.\\n\\n- `a\\nb` 를 출력해요.\\n- 정규식 \\d+ 를 써요.';
  assert.equal(
    restoreDoubleEncoded(raw),
    '"안녕" 이라고 답해요.\n\n- `a\\nb` 를 출력해요.\n- 정규식 \\d+ 를 써요.',
  );

  // 닫히지 않은 코드 블록 안의 줄바꿈도 되돌린다. 닫는 울타리는 무력화 단계가 붙인다.
  const unclosed = '"설명" 이에요.\\n\\n```ts\\nconst a = 1;';
  assert.equal(restoreDoubleEncoded(unclosed), '"설명" 이에요.\n\n```ts\nconst a = 1;');

  // 이미 이스케이프된 역슬래시 뒤의 n 은 줄바꿈이 아니다.
  const escaped = '"경로" 는 C:\\\\new 예요.\\n\\n둘째 문단.';
  assert.equal(restoreDoubleEncoded(escaped), '"경로" 는 C:\\\\new 예요.\n\n둘째 문단.');

  // 역슬래시로 끝나는 줄(셸의 줄 잇기)은 이스케이프된 역슬래시 뒤에 줄바꿈이 온다: 역슬래시 셋과 n.
  // 앞의 역슬래시가 짝수 개면 그 뒤의 `\n` 은 줄바꿈이다.
  const continued = '"실행" 은 이렇게 해요.\\n\\n```sh\\ndocker run \\\\\\n  -it image\\n```';
  assert.ok(continued.includes('run \\\\\\n  -it'));
  assert.equal(
    restoreDoubleEncoded(continued),
    '"실행" 은 이렇게 해요.\n\n```sh\ndocker run \\\\\n  -it image\n```',
  );
  // 줄을 나누는 자리를 찾을 때도 같다. 역슬래시로 끝나는 줄 뒤의 빈 줄.
  const afterBackslash = '"경로" 는 C:\\\\\\n\\n둘째 문단이에요.';
  assert.equal(restoreDoubleEncoded(afterBackslash), '"경로" 는 C:\\\\\n\n둘째 문단이에요.');
});

test('역슬래시로 끝나는 줄이 든 코드 블록도 JSON 으로 풀리면 글자 그대로 돌아온다', () => {
  const original = '이렇게 실행해요.\n\n```sh\ndocker run \\\n  -it image\n```';
  assert.ok(original.includes('run \\\n  -it'));
  assert.equal(restoreDoubleEncoded(encoded(original)), original);
});

test('두 번 적용해도 한 번 적용한 것과 같다', () => {
  for (const text of [
    encoded('첫 문단 "인용".\n\n- 하나\n- 둘'),
    encoded('```mermaid\nflowchart TD\n  A --> B\n```'),
    '"안녕".\\n\\n- 하나\\n- 둘',
    '첫 문단.\n\n둘째 문단 `a\\nb`.',
    "`split('\\n')` 으로 나눠요.",
  ]) {
    const once = restoreDoubleEncoded(text);
    assert.equal(restoreDoubleEncoded(once), once);
  }
});

test('changedStrings: 파싱 뒤 값에서 글자가 달라진 문자열의 자리만 낸다', () => {
  const before = {
    summary: 'a\\nb',
    verdict: 'comment',
    findings: [{ body: '그대로' }, { body: '- 하나\\n- 둘', line: 3 }],
    extra: '스키마가 버린 키',
  };
  const after = {
    summary: 'a\nb',
    verdict: 'comment',
    findings: [{ body: '그대로' }, { body: '- 하나\n- 둘', line: 3 }],
    filled: '기본값으로 채운 키',
  };
  assert.deepEqual(changedStrings(before, after), ['summary', 'findings[1].body']);
  assert.deepEqual(changedStrings(after, after), []);
});
