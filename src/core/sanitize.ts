/**
 * 모델이 쓴 글을 GitHub 에 올리기 전에 무력화한다. 게시 단계에서 부른다.
 *
 * 모델은 PR 내용(신뢰할 수 없는 입력)을 읽고 글을 쓴다. 그 글이 다음을 할 수 없게 한다.
 * - 이 봇의 마커를 흉내 내기 (재리뷰와 피드백 수집을 속인다)
 * - 사람이나 팀을 멘션해 알림 보내기
 * - 이미지 주소에 데이터를 실어 밖으로 내보내기 (GitHub 가 이미지를 대신 가져온다)
 * - 보이지 않는 HTML 넣기
 *
 * 불변 조건: 무력화한 결과에는 울타리 코드 블록 밖 어디에도 모델이 쓴 원시 HTML 이 없다.
 * 남는 `<` 는 이 모듈이 만든 `<code>…</code>` 뿐이다. 그 안의 글은 문자 참조로 써서 마크다운 문법이 없다.
 * 마크다운 렌더러가 주변 문법(링크, 표, 백틱 짝)을 어떻게 읽든 원시 HTML 이 살아나지 않게 하기 위해서다.
 * 울타리 코드 블록은 렌더러도 코드로 그려야 한다. 그래서 다음을 지킨다.
 * - 울타리 코드 블록은 들여쓰기 0~3칸에서 연 것만 인정한다. 닫는 울타리는 연 울타리와 같은 들여쓰기로 다시 쓴다.
 *   목록 안의 코드 블록이어도 GitHub 가 같은 곳에서 닫는다.
 * - 코드 블록 안에 연 울타리보다 덜 들여 쓴 줄이 나오면 그 앞에서 닫는다. 목록이 끝나 GitHub 가 코드 블록을
 *   닫았을 수 있기 때문이다.
 * - 코드 밖의 울타리 모양(짝이 없는 백틱, 물결 세 개 이상)은 문자 참조로 바꿔 GitHub 가 울타리로 읽지 못하게 한다.
 *   인라인 코드도 `<code>` 로 바꾸므로 코드 밖에는 백틱이 남지 않는다.
 * - 백슬래시 이스케이프(`\x`)는 같은 문자의 문자 참조로 바꾼다. 무력화 중에 글자가 지워져
 *   남은 백슬래시가 엉뚱한 글자를 이스케이프하는 일을 막는다.
 */

type Fence = { indent: number; char: '`' | '~'; length: number; info: string };

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/** GitHub 는 목록 안의 코드 블록을 항목 들여쓰기(최대 3칸) + 3칸까지 들여 쓴 울타리로도 닫는다. */
const MAX_CLOSING_INDENT = 6;
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
/** 정보 문자열(언어 이름)에 남기는 꼴. */
const FENCE_INFO = /^[A-Za-z0-9+#.-]+$/;
/** GitHub 가 그림이나 수식으로 그리는 언어. 그 렌더러가 바깥 주소를 불러오는지 확인하지 못했다. mermaid 는 따로 본다. */
const RENDERED_LANGUAGES = new Set(['geojson', 'topojson', 'stl', 'math']);

/**
 * mermaid 블록으로 남길 수 있는 조건. 블록의 내용을 다 본 뒤에 정한다 (mermaidViolation).
 *
 * mermaid 는 그림 안에서 바깥 주소를 불러올 수 있다 (라벨의 `<img>`, 이미지 모양 `@{ img: … }`, `click … href`,
 * 스타일의 `url()`). `securityLevel: strict` 도 이것을 다 막지 못한다 (mermaid-js/mermaid#7645, CVE-2025-54132).
 * 그래서 주소와 태그를 쓸 수 없는 글자만 남은 다이어그램만 통과시킨다.
 */
const MERMAID_MAX_LINES = 60;
const MERMAID_MAX_CHARS = 4_000;
/** 다이어그램 하나의 상한. 넘으면 그림으로 게시하지 않는다. */
export const MERMAID_LIMITS = { lines: MERMAID_MAX_LINES, chars: MERMAID_MAX_CHARS } as const;
/** 빈 줄과 `%%` 주석 줄을 뺀 첫 줄이 이것으로 시작해야 한다. */
const MERMAID_HEADER =
  /^\s*(?:flowchart|graph|sequenceDiagram|stateDiagram-v2|stateDiagram|classDiagram)(?:\s|$)/;
/**
 * 어디에도 없어야 하는 것 (대소문자 무시):
 * - 주소: `//`, 주소의 스킴 (`//` 없이도 주소가 된다: `http:evil.example`). javascript, data 는 단어 중간이어도 막는다.
 * - HTML 태그: `<` 뒤에 영문자, `/`, `!`, `?`. `<--`, `<<` 같은 화살표는 된다.
 * - `&`, 역슬래시, 문자 참조 (`#quot;`, `#35;`). 글자를 숨겨 위의 검사를 지나는 길이다.
 * - 모양 지정 `@{` (이미지 모양이 여기 있다), 지시문 `%%{`, `url(`.
 * - 주소를 문자열로 받는 CSS 자원 함수와 규칙: `image-set(` (`-webkit-image-set(` 도), `cross-fade(`, `@import`,
 *   `@font-face`. stateDiagram 의 `classDef` 는 줄의 나머지를 CSS 로 그대로 넣는다. `url(` 없이도
 *   `image-set("주소" 1x)` 가 주소를 불러온다. `image(`, `paint(` 처럼 코드의 함수 이름과 겹치는 것은 넣지 않는다.
 *   그것으로 바깥 주소를 만들려면 `//` 나 스킴이 있어야 하고, 그것은 위의 검사와 MERMAID_CONTROL 이 막는다.
 * - 단어 `click`, `href` (어디에 있든).
 */
const MERMAID_FORBIDDEN =
  /\/\/|\b(?:https?|ftps?|wss?|file|mailto|vbscript|blob):|javascript:|data:|<[a-z/!?]|&|\\|#[a-z0-9]+;|@\{|%%\{|url\(|image-set\(|cross-fade\(|@import|@font-face|\b(?:click|href)\b/i;
/**
 * 문장의 처음(앞 공백 뒤)이 이 낱말이면 안 된다. 링크와 콜백을 거는 문법이다.
 * mermaid 는 `;` 도 문장 구분자로 받는다 (`flowchart LR; A-->B; link A …`). 그래서 줄을 `;` 로 나눈 조각마다 본다.
 * 낱말 경계를 본다. `linkStyle`, `callbackQueue` 같은 평범한 문장까지 막지 않는다.
 */
const MERMAID_FORBIDDEN_STATEMENT = /^\s*(?:links?|callback)\b/i;
/**
 * 줄 처음의 들여쓰기(공백과 탭) 뒤에 있으면 안 되는 제어 문자 (U+0000~U+001F, U+007F).
 * 브라우저의 URL 파서는 주소 안의 탭과 줄바꿈을 지운다. `https<탭>:/<탭>/evil` 이 `https://evil` 이 되어
 * 글자 그대로 찾는 위의 검사를 지난다. 다른 제어 문자도 파서나 렌더러가 지우거나 바꿀 수 있어 함께 막는다.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 제어 문자를 찾는 것이 목적이다.
const MERMAID_CONTROL = /[\x00-\x1f\x7f]/;

/** 목록 항목이나 인용을 여는 줄. 그 안의 들여 쓴 줄은 코드 블록이 아닐 수 있다. */
const CONTAINER_START = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|^ {0,3}>/;
/** 인라인 코드를 다시 쓴 꼴. 다시 무력화할 때 그대로 통과시킨다. 모델이 이 꼴을 직접 써도 안전하다. */
const SAFE_CODE = /<code>(?:[\p{L}\p{N} ]|&#\d+;)*<\/code>/uy;
const SAFE_CODE_CHAR = /[\p{L}\p{N} ]/u;
/**
 * 멘션이 될 수 있는 `@`. 이메일 주소처럼 `@` 앞에 영문자나 숫자가 붙은 것은 멘션이 아니다.
 * 밑줄 뒤는 끊는다. `_a_@b` 는 강조가 끝난 뒤의 `@b` 로 그려진다.
 * 이름의 첫 글자를 숫자 문자 참조(`&#98;`, `&#x62;`)로 써도 렌더되면 멘션이다. 그 참조를 잡아 두고 breakMention 이
 * 영문자나 숫자로 풀리는지 본다. 이름 있는 참조 중에는 ASCII 영문자나 숫자로 풀리는 것이 없다.
 */
const MENTION_AT = /(?<![A-Za-z0-9])@(?=[A-Za-z0-9]|&#([xX][0-9A-Fa-f]+|[0-9]+);)/g;
/** 멘션을 끊는 글자 (WORD JOINER). 보이지 않는다. */
const MENTION_BREAK = '\u2060';

/**
 * 마크다운 글을 무력화한다. 울타리 코드 블록(``` 또는 ~~~ 로 감싼 것) 안은 건드리지 않는다.
 *
 * 울타리 코드 블록:
 * - 정보 문자열은 `[A-Za-z0-9+#.-]` 로만 된 첫 단어만 남긴다. GitHub 가 그림이나 수식으로 그리는 언어는 `text` 로 바꾼다.
 *   mermaid 는 블록의 내용이 mermaidViolation 을 지나면 `mermaid` 로 남기고, 아니면 `text` 로 바꾼다.
 * - 닫히지 않은 코드 블록이 있으면 끝에 닫는 울타리를 붙인다. 뒤에 이어 붙는 마커와 서명이 코드 블록에 갇히지 않게 한다.
 *   글의 끝까지 닫히지 않은 mermaid 는 `text` 로 바꾼다. 길이 상한으로 잘린 글의 다이어그램은 가운데서 끊겨 있어
 *   GitHub 가 그리지 못하고 오류 상자를 보여 준다.
 * - 4칸 들여 쓴 코드 블록은 울타리 코드 블록으로 바꿔 쓴다. 목록이나 인용 안일 수 있으면 글로 본다
 *   (그 안의 들여 쓴 줄은 코드 블록이 아닐 수 있다).
 *
 * 코드 밖에서:
 * - 인라인 코드(백틱으로 감싼 것)는 `<code>` 로 다시 쓴다. 안의 글자 중 문자·숫자·공백이 아닌 것은 숫자 문자 참조가 된다.
 * - HTML 주석(`<!-- ... -->`)을 지운다. 닫히지 않은 `<!--` 는 `&lt;!--` 로 바꾼다.
 * - HTML 태그처럼 보이는 `<` (뒤에 영문자, `/`, `!`, `?` 가 오는 것)를 `&lt;` 로 바꾼다.
 * - 이미지 문법의 `![` 에서 `!` 를 뗀다. 인라인(`![글](주소)`)과 참조식(`![글][참조]`, `![글]`) 모두 링크가 된다.
 *   GitHub 가 이미지 주소를 서버에서 대신 가져오므로, 주소에 데이터를 실어 내보낼 수 없게 한다.
 * - 멘션 `@이름`, `@조직/팀` 은 `@` 바로 뒤에 U+2060 을 넣어 끊는다. 이미 끊긴 것은 그대로 둔다.
 *   `@` 나 이름의 첫 글자를 문자 참조로 쓴 것도 끊는다. 이름 글자의 참조는 풀지 않고 그대로 둔다.
 * - 줄 끝 공백을 지우고, 빈 줄이 셋 이상 이어지면 둘로 줄인다.
 *
 * 두 번 적용해도 한 번 적용한 것과 같다.
 */
export function sanitizeModelText(text: string): string {
  const output: string[] = [];
  const state: BlockState = { inContainer: false, atBlockStart: true, previousBlank: true };
  for (const block of splitFences(text.replace(/\r\n?/g, '\n').split('\n'))) {
    if (block.kind === 'fence') {
      output.push(...block.lines);
      state.atBlockStart = true;
      state.previousBlank = false;
    } else {
      // 주석을 먼저 지운다. 줄의 들여쓰기와 빈 줄이 바뀐 뒤에 들여 쓴 코드 블록을 가려야
      // 다시 무력화할 때 같은 판단이 나온다.
      const lines = removeComments(block.lines.join('\n')).split('\n');
      output.push(...sanitizeProseLines(lines, state));
    }
  }

  return output
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
}

/** 한 줄짜리 글(제목 등)을 무력화한다. 줄바꿈을 공백으로 바꾼 뒤 sanitizeModelText 와 같은 규칙을 적용한다. */
export function sanitizeModelLine(text: string): string {
  // 한 줄에는 코드 블록이 없다. 울타리 모양도 코드 밖의 글로 다룬다.
  return sanitizeProse(removeComments(text.replace(/\r\n|[\r\n]/g, ' '))).trim();
}

/**
 * 코드를 감쌀 울타리를 고른다. 코드 안에 있는 가장 긴 백틱 연속보다 하나 더 긴 백틱이다. 최소 세 개.
 */
export function fenceFor(code: string): string {
  const longest = Math.max(0, ...Array.from(code.matchAll(/`+/g), (match) => match[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

type Block = { kind: 'fence' | 'prose'; lines: string[] };

/**
 * 글을 울타리 코드 블록과 그 밖의 줄로 나눈 조각.
 * 코드 블록이 끝나는 길은 셋이다: 닫는 울타리(closed), 울타리보다 덜 들여 쓴 줄(dedent, 목록 항목이 끝났다), 글의 끝(eof).
 */
type Span =
  | { kind: 'prose'; lines: string[] }
  | {
      kind: 'fence';
      open: Fence;
      /** 여는 울타리 줄의 번호 (0부터). */
      start: number;
      /** 울타리 사이의 줄. 받은 그대로다. */
      content: string[];
      end: 'closed' | 'dedent' | 'eof';
    };

function scanFences(lines: readonly string[]): Span[] {
  const spans: Span[] = [];
  let fence: Extract<Span, { kind: 'fence' }> | null = null;
  const prose = (line: string) => {
    const last = spans.at(-1);
    if (last?.kind === 'prose') last.lines.push(line);
    else spans.push({ kind: 'prose', lines: [line] });
  };
  for (const [index, line] of lines.entries()) {
    if (fence !== null) {
      if (closesFence(line, fence.open)) {
        fence.end = 'closed';
        fence = null;
        continue;
      }
      if (line.trim() === '' || indentWidth(line) >= fence.open.indent) {
        fence.content.push(line);
        continue;
      }
      fence.end = 'dedent';
      fence = null;
    }
    const opened = openFence(line);
    if (opened === null) {
      prose(line);
    } else {
      fence = { kind: 'fence', open: opened, start: index, content: [], end: 'eof' };
      spans.push(fence);
    }
  }
  return spans;
}

/**
 * 울타리 코드 블록과 글을 나눈다. 코드 블록의 울타리는 다시 쓴다 (정보 문자열, 닫는 울타리의 들여쓰기).
 * 닫히지 않은 코드 블록은 닫는다.
 * 여는 울타리의 정보 문자열은 블록이 닫힌 뒤에 정한다. mermaid 로 남길지는 내용을 다 봐야 알 수 있다.
 */
function splitFences(lines: readonly string[]): Block[] {
  return scanFences(lines).map((span) => {
    if (span.kind === 'prose') return span;
    const fence = closingFence(span.open);
    return {
      kind: 'fence',
      lines: [fence + resolveInfo(span.open.info, span.content, span.end), ...span.content, fence],
    };
  });
}

/** 글 안의 mermaid 코드 블록 하나. sanitizeModelText 와 같은 규칙으로 찾는다. */
export type MermaidBlock = {
  /** 여는 울타리 줄의 번호 (0부터). 줄은 `\r\n` 과 `\r` 을 `\n` 으로 바꾼 뒤에 센다. */
  start: number;
  /** 울타리 사이의 줄 수. */
  lines: number;
  /** 울타리의 들여쓰기 (칸). 내용의 줄에서 이만큼 뗀 것이 code 다. */
  indent: number;
  /** 닫는 울타리 줄에 쓸 글 (들여쓰기 포함). */
  fence: string;
  /**
   * 블록이 끝난 길. closed = 닫는 울타리, dedent = 울타리보다 덜 들여 쓴 줄, eof = 글의 끝.
   * eof 로 끝난 블록은 내용이 어떻든 sanitizeModelText 가 `text` 로 바꾼다.
   */
  end: 'closed' | 'dedent' | 'eof';
  /** GitHub 가 mermaid 에 넘기는 글. */
  code: string;
};

/** 글에서 mermaid 코드 블록을 찾는다. 게시 전에 문법을 확인하고 고치는 데 쓴다 (core/diagram.ts). */
export function findMermaidBlocks(text: string): MermaidBlock[] {
  const blocks: MermaidBlock[] = [];
  for (const span of scanFences(text.replace(/\r\n?/g, '\n').split('\n'))) {
    if (span.kind !== 'fence' || span.open.info !== 'mermaid') continue;
    blocks.push({
      start: span.start,
      lines: span.content.length,
      indent: span.open.indent,
      fence: closingFence(span.open),
      end: span.end,
      code: span.content.map((line) => stripIndent(line, span.open.indent)).join('\n'),
    });
  }
  return blocks;
}

type BlockState = {
  /** 목록이나 인용 안일 수 있다. 확실히 끝났다고 볼 때(빈 줄 뒤의 들여 쓰지 않은 줄)만 끈다. */
  inContainer: boolean;
  /** 열린 문단이 없다. 들여 쓴 코드 블록은 문단을 끊지 못한다. */
  atBlockStart: boolean;
  previousBlank: boolean;
};

/** 울타리 밖의 줄들. 들여 쓴 코드 블록은 울타리 코드 블록으로 바꾸고 나머지는 글로 무력화한다. */
function sanitizeProseLines(lines: readonly string[], state: BlockState): string[] {
  const output: string[] = [];
  let prose: string[] = [];
  const flushProse = () => {
    if (prose.length > 0) output.push(sanitizeProse(prose.join('\n')));
    prose = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const blank = line.trim() === '';
    if (!state.inContainer && state.atBlockStart && !blank && indentWidth(line) >= 4) {
      let end = index;
      while (end < lines.length && isIndentedCodeLine(lines[end] ?? '')) end += 1;
      while ((lines[end - 1] ?? '').trim() === '') end -= 1;
      const code = lines.slice(index, end).map((codeLine) => stripIndent(codeLine, 4));
      const codeFence = fenceFor(code.join('\n'));
      flushProse();
      output.push(codeFence, ...code, codeFence);
      index = end - 1;
      state.previousBlank = false;
      continue;
    }
    prose.push(line);
    if (!blank) {
      if (CONTAINER_START.test(line)) state.inContainer = true;
      else if (state.previousBlank && indentWidth(line) === 0) state.inContainer = false;
    }
    state.atBlockStart = blank;
    state.previousBlank = blank;
  }
  flushProse();
  return output;
}

function openFence(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  const char = match[2][0] === '`' ? '`' : '~';
  const rest = match[3] ?? '';
  // 백틱 울타리의 정보 문자열에는 백틱이 올 수 없다 (CommonMark). 오면 울타리가 아니라 인라인 코드다.
  if (char === '`' && rest.includes('`')) return null;
  return { indent: match[1].length, char, length: match[2].length, info: fenceInfo(rest) };
}

/** 여는 울타리의 정보 문자열에서 남길 언어 이름. mermaid 는 소문자로 두고 resolveInfo 가 정한다. */
function fenceInfo(rest: string): string {
  const word = rest.trim().split(/\s+/)[0] ?? '';
  if (!FENCE_INFO.test(word)) return '';
  const language = word.toLowerCase();
  if (language === 'mermaid') return language;
  return RENDERED_LANGUAGES.has(language) ? 'text' : word;
}

/** 코드 블록의 정보 문자열. mermaid 는 닫혔고 내용이 안전할 때만 남긴다. */
function resolveInfo(
  info: string,
  content: readonly string[],
  end: 'closed' | 'dedent' | 'eof',
): string {
  if (info !== 'mermaid') return info;
  return end !== 'eof' && mermaidViolation(content) === null ? 'mermaid' : 'text';
}

/**
 * MERMAID_* 의 조건 중 어긴 것. 모두 지키면 null 이다.
 * 사유는 로그와, 다이어그램을 고쳐 달라고 모델에게 줄 때 쓴다 (pipeline/diagrams.ts). 줄 번호는 내용의 첫 줄이 1이다.
 * 걸린 글자는 정규식이 잡은 것만 20자까지 적는다.
 */
export function mermaidViolation(content: readonly string[]): string | null {
  if (content.length > MERMAID_MAX_LINES || content.join('\n').length > MERMAID_MAX_CHARS) {
    return `${MERMAID_MAX_LINES}줄이나 ${MERMAID_MAX_CHARS.toLocaleString('en-US')}자를 넘음`;
  }
  const first = content.find((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
  if (first === undefined || !MERMAID_HEADER.test(first)) {
    return '첫 줄이 flowchart, sequenceDiagram, stateDiagram-v2, classDiagram 중 하나가 아님';
  }
  for (const [index, line] of content.entries()) {
    const at = `${index + 1}번째 줄`;
    if (MERMAID_CONTROL.test(line.replace(/^[ \t]+/, ''))) {
      return `${at}에 탭이나 제어 문자가 있음`;
    }
    const forbidden = MERMAID_FORBIDDEN.exec(line);
    if (forbidden !== null)
      return `${at}에 쓸 수 없는 글자나 낱말이 있음: ${forbidden[0].slice(0, 20)}`;
    for (const statement of line.split(';')) {
      const word = MERMAID_FORBIDDEN_STATEMENT.exec(statement);
      if (word !== null) return `${at}의 문장이 쓸 수 없는 낱말로 시작함: ${word[0].trim()}`;
    }
  }
  return null;
}

function closesFence(line: string, fence: Fence): boolean {
  const content = line.trim();
  return (
    indentWidth(line) <= MAX_CLOSING_INDENT &&
    content.length >= fence.length &&
    content === fence.char.repeat(content.length)
  );
}

function closingFence(fence: Fence): string {
  return ' '.repeat(fence.indent) + fence.char.repeat(fence.length);
}

function isIndentedCodeLine(line: string): boolean {
  return line.trim() === '' || indentWidth(line) >= 4;
}

/** 앞 공백의 너비. 탭은 다음 4의 배수 칸까지 센다. */
function indentWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** 앞 공백을 columns 칸만큼 뗀다. 탭이 걸치면 남는 칸을 공백으로 채운다. */
function stripIndent(line: string, columns: number): string {
  let width = 0;
  let index = 0;
  while (width < columns) {
    const char = line.charAt(index);
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4 - (width % 4);
    else break;
    index += 1;
  }
  return ' '.repeat(Math.max(0, width - columns)) + line.slice(index);
}

/**
 * 인라인 코드 밖의 HTML 주석(`<!-- ... -->`)을 지운다. 닫히지 않은 주석은 두고 sanitizeProse 가 무력화한다.
 * 인라인 코드를 가려내는 규칙은 sanitizeProse 와 같다. 먼저 시작한 것이 이긴다.
 */
function removeComments(prose: string): string {
  let output = '';
  let index = 0;
  while (index < prose.length) {
    const char = prose.charAt(index);
    if (char === '\\' && ASCII_PUNCTUATION.test(prose.charAt(index + 1))) {
      output += prose.slice(index, index + 2);
      index += 2;
    } else if (char === '`') {
      const length = runLength(prose, index, '`');
      const close = findClosingBackticks(prose, index + length, length);
      const end = close === -1 ? index + length : close + length;
      output += prose.slice(index, end);
      index = end;
    } else if (prose.startsWith('<!--', index) && prose.includes('-->', index + 4)) {
      index = prose.indexOf('-->', index + 4) + 3;
    } else {
      output += char;
      index += 1;
    }
  }
  return output;
}

/** 코드 블록 밖의 글. 인라인 코드는 `<code>` 로 다시 쓰고 나머지를 무력화한다. */
function sanitizeProse(prose: string): string {
  let output = '';
  let text = '';
  let index = 0;
  const emitCode = (html: string) => {
    output += cleanText(text) + html;
    text = '';
  };
  while (index < prose.length) {
    const char = prose.charAt(index);
    const next = prose.charAt(index + 1);
    SAFE_CODE.lastIndex = index;
    const safe = char === '<' ? SAFE_CODE.exec(prose) : null;
    if (safe !== null) {
      emitCode(safe[0]);
      index += safe[0].length;
    } else if (char === '\\' && ASCII_PUNCTUATION.test(next)) {
      // `\@` 는 멘션을 막지 못한다. 백슬래시를 떼고 아래 멘션 규칙에 맡긴다.
      text += next === '@' ? '@' : characterReference(next);
      index += 2;
    } else if (char === '`') {
      const length = runLength(prose, index, '`');
      const close = findClosingBackticks(prose, index + length, length);
      if (close === -1) {
        text += characterReference('`').repeat(length);
        index += length;
      } else {
        emitCode(codeHtml(prose.slice(index + length, close)));
        index = close + length;
      }
    } else if (char === '~') {
      const length = runLength(prose, index, '~');
      text += length >= 3 ? characterReference('~').repeat(length) : '~'.repeat(length);
      index += length;
    } else {
      text += char;
      index += 1;
    }
  }
  output += cleanText(text);
  return output.replace(/[ \t]+$/gm, '').replace(/\n{4,}/g, '\n\n\n');
}

/** 인라인 코드의 내용을 `<code>` 로 쓴다. 앞뒤 공백 한 칸씩은 CommonMark 처럼 뗀다. */
function codeHtml(content: string): string {
  const trimmed =
    content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim() !== ''
      ? content.slice(1, -1)
      : content;
  let html = '';
  for (const char of trimmed) {
    html += SAFE_CODE_CHAR.test(char) ? char : characterReference(char);
  }
  return `<code>${html}</code>`;
}

/** 코드가 아닌 글 조각. 백슬래시 이스케이프는 이미 문자 참조로 바뀌어 있다. */
function cleanText(text: string): string {
  return (
    text
      // 문자 참조로 쓴 `@` 도 GitHub 는 멘션으로 읽는다.
      .replace(/&(?:#0*64|#x0*40|commat);/gi, '@')
      .replace(/<(?=[A-Za-z/!?])/g, '&lt;')
      // 주석은 removeComments 가 이미 지웠다. `!<!-- -->[` 가 `![` 로 붙어 있을 수 있다.
      .replace(/!+(?=\[)/g, '')
      .replace(MENTION_AT, breakMention)
  );
}

/** MENTION_AT 이 찾은 `@` 를 끊는다. 뒤가 숫자 문자 참조면 ASCII 영문자나 숫자로 풀릴 때만 끊는다. */
function breakMention(at: string, reference: string | undefined): string {
  if (reference !== undefined) {
    const code =
      reference[0] === 'x' || reference[0] === 'X'
        ? Number.parseInt(reference.slice(1), 16)
        : Number.parseInt(reference, 10);
    const alphanumeric =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a);
    if (!alphanumeric) return at;
  }
  return `@${MENTION_BREAK}`;
}

function characterReference(char: string): string {
  return `&#${char.codePointAt(0)};`;
}

function runLength(text: string, start: number, char: string): number {
  let end = start;
  while (text.charAt(end) === char) end += 1;
  return end - start;
}

/** 같은 줄에서 길이가 꼭 같은 백틱 연속을 찾는다. 없으면 -1. */
function findClosingBackticks(text: string, from: number, length: number): number {
  let index = from;
  while (index < text.length && text.charAt(index) !== '\n') {
    if (text.charAt(index) === '`') {
      const run = runLength(text, index, '`');
      if (run === length) return index;
      index += run;
    } else {
      index += 1;
    }
  }
  return -1;
}
