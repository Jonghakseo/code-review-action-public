/**
 * 모델이 쓴 글의 인코딩을 바로잡는다. 순수 함수다.
 *
 * 모델은 구조화 출력의 문자열을 가끔 JSON 으로 한 번 더 인코딩해서 낸다. 파싱하면 줄바꿈이 글자 `\n`(역슬래시와 n)으로,
 * 따옴표가 `\"` 로 남는다. 실제 리뷰에서 두 번 봤다 (2026-12-10. 모델은 Sonnet 과 Opus, 둘 다 오케스트레이터의 마무리 출력):
 * - 사람 리뷰 권장의 목록이 `- - 첫째…\n- 둘째…` 한 줄로 게시됐다.
 * - 변경 요약(700자)에 진짜 줄바꿈이 하나도 없었다. 본문에 `\n\n` 이 그대로 보였고 mermaid 그림이 한 줄짜리 코드 글자로 나왔다.
 * 두 글 모두 JSON 문자열의 안쪽으로 읽으면 뜻한 글이 그대로 나왔다 (날 따옴표 0개, 역슬래시는 `\n` 과 `\"` 뿐).
 */

/** 제어 문자. 날 줄바꿈과 탭이 여기에 든다. JSON 문자열의 안쪽에는 올 수 없다. */
const CONTROL = /\p{Cc}/u;

/** JSON 문자열의 안쪽으로 읽을 수 있는 글: 날 따옴표가 없고, 역슬래시는 JSON 의 이스케이프만 이룬다. */
const JSON_STRING_BODY = /^(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*$/;

/**
 * 글자로 온 줄바꿈: 앞에 역슬래시가 짝수 개(0개 포함) 이어진 `\n`. 앞의 역슬래시는 둘씩 이스케이프된 역슬래시다.
 * 홀수 개면 마지막 역슬래시가 n 앞의 역슬래시를 이스케이프한 것이라 줄바꿈이 아니다 (`\\n` 은 코드의 글자 `\n` 이다).
 * 역슬래시로 끝나는 줄(셸의 줄 잇기) 뒤의 줄바꿈은 역슬래시 셋과 n 으로 온다. 첫째 묶음이 그 앞의 역슬래시들이다.
 */
const ESCAPED_NEWLINE = /(?<!\\)((?:\\\\)*)\\n/g;

/**
 * 줄을 나누는 자리로 보이는 것: 빈 줄(`\n\n`), 또는 줄바꿈 뒤에 오는 블록 표시 (목록, 제목, 인용, 표).
 * 글 안에서 `\n` 이라는 글자를 말하는 문장("줄 끝의 \n 을 지워요")과 가리는 기준이다.
 * 줄바꿈을 세는 기준은 ESCAPED_NEWLINE 과 같다.
 */
const LINE_STRUCTURE = /(?<!\\)(?:\\\\)*\\n(?:\\n| {0,3}(?:[-*+] |\d{1,2}[.)] |#{1,6} |> |\|))/;

/** 코드 블록을 여는 줄: 울타리, 정보 문자열, 줄바꿈. */
const FENCE_LINE = /^`{3,}[A-Za-z0-9+#.-]*\\n/;

type Segment = {
  /** text = 코드 밖의 글, inline = 백틱 하나나 둘로 감싼 한 줄 코드, fence = 백틱 셋 이상으로 감싼 코드 블록. */
  kind: 'text' | 'inline' | 'fence';
  text: string;
};

/**
 * 한 번 더 인코딩된 글을 되돌린다. 그런 글이 아니면 받은 글을 그대로 돌려준다.
 *
 * 되돌리는 조건 (모두 맞아야 한다):
 * - 글에 제어 문자(진짜 줄바꿈, 탭)가 하나도 없다. 줄바꿈이 제대로 온 글의 `\n` 은 글쓴이가 쓴 글자다.
 *   일부만 글자로 온 글은 어느 것이 줄바꿈인지 가릴 수 없어 건드리지 않는다.
 * - 한 줄 코드(백틱 하나나 둘) 밖에 줄을 나누는 자리로 보이는 `\n` 이 있다 (LINE_STRUCTURE),
 *   또는 코드 블록을 여는 줄이 있다 (FENCE_LINE). 한 줄 코드 안의 `\n` 은 코드다.
 *
 * 되돌리는 방법:
 * - 글이 JSON 문자열의 안쪽으로 읽히면 JSON 으로 한 번 푼다. 줄바꿈, 따옴표, 역슬래시가 함께 돌아온다.
 *   코드에 쓴 `\n` 은 한 번 더 인코딩되어 `\\n` 으로 와 있으므로, 풀면 다시 글자 `\n` 이다.
 * - 읽히지 않으면 (날 따옴표, JSON 에 없는 이스케이프) 한 줄 코드 밖의 `\n` 만 줄바꿈으로 바꾼다.
 *
 * 코드를 담는 값(인용한 코드, 제안 코드)에는 쓰지 않는다. 그 안의 `\n` 은 코드일 수 있다.
 * 실제 리뷰의 인용문에 템플릿 문자열의 `\n\n` 이 들어 있었다.
 * 두 번 적용해도 한 번 적용한 것과 같다 (되돌린 글에는 진짜 줄바꿈이 있다).
 */
export function restoreDoubleEncoded(text: string): string {
  if (!text.includes('\\n') || CONTROL.test(text)) return text;
  const segments = splitCode(text);
  const structured = segments.some((segment) =>
    segment.kind === 'text'
      ? LINE_STRUCTURE.test(segment.text)
      : segment.kind === 'fence' && FENCE_LINE.test(segment.text),
  );
  if (!structured) return text;

  if (JSON_STRING_BODY.test(text)) {
    const decoded: unknown = JSON.parse(`"${text}"`);
    if (typeof decoded === 'string') return decoded;
  }
  return segments
    .map((segment) =>
      segment.kind === 'inline' ? segment.text : segment.text.replace(ESCAPED_NEWLINE, '$1\n'),
    )
    .join('');
}

/**
 * 파싱 전 값과 파싱 뒤 값에서 글자가 달라진 문자열의 자리. `summary`, `findings[2].body` 꼴이다.
 * 출력 스키마의 `prose()` 가 되돌린 글을 로그에 남기는 데 쓴다. 되돌렸는지를 로그만으로 세기 위해서다.
 * 파싱 뒤 값을 따라 걷는다. 스키마가 버린 키는 보지 않는다. 문자열이 아닌 값의 차이(기본값 등)는 세지 않는다.
 */
export function changedStrings(before: unknown, after: unknown, path = ''): string[] {
  if (typeof after === 'string') {
    return typeof before === 'string' && before !== after ? [path] : [];
  }
  if (Array.isArray(after)) {
    if (!Array.isArray(before)) return [];
    return after.flatMap((item, index) => changedStrings(before[index], item, `${path}[${index}]`));
  }
  if (after !== null && typeof after === 'object') {
    if (before === null || typeof before !== 'object' || Array.isArray(before)) return [];
    const source = before as Record<string, unknown>;
    return Object.entries(after).flatMap(([key, value]) =>
      changedStrings(source[key], value, path === '' ? key : `${path}.${key}`),
    );
  }
  return [];
}

/**
 * 글을 코드 밖의 글, 한 줄 코드, 코드 블록으로 나눈다. 이어 붙이면 받은 글이다.
 * 백틱 연속은 같은 길이의 다음 백틱 연속에서 닫힌다 (CommonMark 의 코드 스팬). 줄바꿈이 글자로 온 글에서는
 * 코드 블록도 한 줄 안에 있으므로 같은 규칙으로 찾는다. 닫히지 않은 백틱 셋 이상은 끝까지 코드 블록이고,
 * 닫히지 않은 백틱 하나나 둘은 글이다.
 */
function splitCode(text: string): Segment[] {
  const runs = Array.from(text.matchAll(/`+/g), (match) => ({
    at: match.index,
    length: match[0].length,
  }));
  const segments: Segment[] = [];
  const push = (kind: Segment['kind'], value: string) => {
    if (value !== '') segments.push({ kind, text: value });
  };
  let rest = 0;
  let index = 0;
  while (index < runs.length) {
    const open = runs[index];
    if (open === undefined) break;
    const kind = open.length >= 3 ? 'fence' : 'inline';
    const closeIndex = runs.findIndex((run, at) => at > index && run.length === open.length);
    const close = runs[closeIndex];
    if (close === undefined) {
      if (kind === 'inline') {
        index += 1;
        continue;
      }
      push('text', text.slice(rest, open.at));
      push('fence', text.slice(open.at));
      return segments;
    }
    const end = close.at + close.length;
    push('text', text.slice(rest, open.at));
    push(kind, text.slice(open.at, end));
    rest = end;
    index = closeIndex + 1;
  }
  push('text', text.slice(rest));
  return segments;
}
