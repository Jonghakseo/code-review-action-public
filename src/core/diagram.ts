import { findMermaidBlocks } from './sanitize.ts';

/**
 * 리뷰 글 안의 mermaid 다이어그램을 고치는 순수 함수.
 * 문법 확인(실제 파서)과 모델에게 다시 맡기는 일은 pipeline/diagrams.ts 가 한다.
 */

/**
 * sequenceDiagram 에서 참여자 이름으로 쓸 수 없는 낱말. 대소문자를 가리지 않는다.
 *
 * 앞의 묶음은 mermaid 의 문법이 문장으로 읽는 낱말이다 (12.3.0. GitHub 가 쓰는 버전이다).
 * `Loop->>Loop: …` 는 참여자 Loop 의 메시지가 아니라 `loop` 블록의 시작으로 읽힌다. 그 블록이 닫히지 않아 뒤의 줄에서
 * 파싱 오류가 나고 GitHub 는 그림 대신 오류 상자를 보여 준다. `end` 를 만나면 오류 없이 다른 그림이 된다.
 * 이 목록은 실제 파서로 가려냈다 (src/diagram/mermaid.test.ts 가 낱말마다 다시 확인한다).
 *
 * 뒤의 묶음(link, links, callback)은 파서는 받지만 안전 검사(sanitize.ts 의 MERMAID_FORBIDDEN_STATEMENT)가
 * 문장의 처음에서 막는 낱말이다. 참여자 이름이면 메시지 줄이 그 낱말로 시작해 그림이 글자로 게시된다.
 */
export const SEQUENCE_RESERVED: ReadonlySet<string> = new Set([
  'loop',
  'alt',
  'opt',
  'par',
  'par_over',
  'and',
  'else',
  'end',
  'note',
  'rect',
  'critical',
  'option',
  'break',
  'box',
  'activate',
  'deactivate',
  'title',
  'participant',
  'actor',
  'create',
  'destroy',
  'autonumber',
  'over',
  'acctitle',
  'accdescr',
  'link',
  'links',
  'callback',
]);

/** 참여자 이름에 올 수 없는 글자 (mermaid 의 ACTOR 토큰이 받지 않는 것). */
const NOT_ACTOR = /[+<\->:\n,;]/;
/** 메시지의 화살표. 같은 자리에서 긴 것이 먼저 맞게 긴 것부터 적는다. */
const ARROW = /<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->/;
/** `participant`, `actor`, `create participant` 선언의 앞부분. 뒤에 이름과 `as 별칭` 이 온다. */
const DECLARATION = /^(?:create\s+)?(?:participant|actor)\s+/i;
/** `Note over`, `Note left of`, `Note right of`. 뒤에 `이름[,이름]: 글` 이 온다. */
const NOTE = /^note\s+(?:over|left\s+of|right\s+of)\s+/i;
/** `activate`, `deactivate`, `destroy`. 뒤에 이름이 온다. */
const ACTIVATION = /^(?:activate|deactivate|destroy)\s+/i;

/** 한 줄에서 참여자 이름이 놓인 자리. rename 은 그 자리의 이름을 바꾼 줄을 만든다. */
type ActorLine = {
  ids: string[];
  /**
   * 참여자 이름인 것이 분명한 자리의 이름: 선언, 노트의 대상, 활성화, 메시지를 받는 쪽.
   * 메시지를 보내는 쪽은 여기에 없다. `else -> 재시도: 다시` 는 `else` 가 보낸 메시지가 아니라
   * 라벨이 화살표로 시작하는 `else` 문장일 수 있다.
   */
  sure: string[];
  /** 이 줄이 그 이름을 선언하는가 (participant, actor). */
  declares: boolean;
  rename: (rename: (id: string) => string) => string;
};

function isActor(id: string): boolean {
  return id !== '' && !NOT_ACTOR.test(id);
}

/** 앞뒤 공백은 그대로 두고 가운데의 이름만 바꾼다. */
function swap(padded: string, rename: (id: string) => string): string {
  const id = padded.trim();
  const at = padded.indexOf(id);
  return padded.slice(0, at) + rename(id) + padded.slice(at + id.length);
}

/**
 * 줄에서 참여자 이름의 자리를 읽는다. 참여자가 오는 문장이 아니면 null.
 * 줄 전체에 거는 정규식 하나로 읽지 않는다. 공백과 이름이 서로 겹쳐 맞는 꼴은 긴 줄에서 시간이 세제곱으로 든다.
 * 문장의 앞부분만 정규식으로 가리고 나머지는 자리를 찾아 자른다.
 */
function readActors(line: string): ActorLine | null {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  const body = line.slice(indent.length);

  const declaration = DECLARATION.exec(body);
  if (declaration !== null) {
    const rest = body.slice(declaration[0].length);
    const aliasAt = rest.search(/\s+as\s/i);
    const id = (aliasAt < 0 ? rest : rest.slice(0, aliasAt)).trim();
    if (!isActor(id)) return null;
    const alias = aliasAt < 0 ? null : rest.slice(aliasAt).trimEnd();
    return {
      ids: [id],
      sure: [id],
      declares: true,
      rename: (rename) => {
        const renamed = rename(id);
        // 별칭이 없으면 이름이 곧 보이는 글이다. 이름을 바꾸면 원래 이름을 별칭으로 남긴다.
        const shown = alias ?? (renamed === id ? '' : ` as ${id}`);
        return `${indent}${declaration[0]}${renamed}${shown}`;
      },
    };
  }

  const activation = ACTIVATION.exec(body);
  if (activation !== null) {
    const id = body.slice(activation[0].length).trim();
    if (!isActor(id)) return null;
    return {
      ids: [id],
      sure: [id],
      declares: false,
      rename: (rename) => `${indent}${activation[0]}${rename(id)}`,
    };
  }

  const colon = body.indexOf(':');
  if (colon < 0) return null;
  const head = body.slice(0, colon);
  const rest = body.slice(colon);

  const note = NOTE.exec(head);
  if (note !== null) {
    const names = head.slice(note[0].length).split(',');
    if (!names.every((name) => isActor(name.trim()))) return null;
    const ids = names.map((name) => name.trim());
    return {
      ids,
      sure: ids,
      declares: false,
      rename: (rename) =>
        `${indent}${note[0]}${names.map((name) => swap(name, rename)).join(',')}${rest}`,
    };
  }

  const arrow = ARROW.exec(head);
  if (arrow === null) return null;
  const from = head.slice(0, arrow.index);
  const afterArrow = head.slice(arrow.index + arrow[0].length);
  // 화살표 뒤의 `+`, `-` 는 활성화 표시다.
  const activationMark = /^\s*[+-]?/.exec(afterArrow)?.[0] ?? '';
  const to = afterArrow.slice(activationMark.length);
  if (!isActor(from.trim()) || !isActor(to.trim())) return null;
  return {
    ids: [from.trim(), to.trim()],
    sure: [to.trim()],
    declares: false,
    rename: (rename) =>
      `${indent}${swap(from, rename)}${arrow[0]}${activationMark}${swap(to, rename)}${rest}`,
  };
}

/**
 * sequenceDiagram 에서 예약어를 이름으로 쓴 참여자의 이름을 바꾼다 (SEQUENCE_RESERVED). 바꿀 것이 없으면 null.
 *
 * - 이름은 참여자가 오는 자리에서만 바꾼다: 선언, 메시지의 양쪽, 노트의 대상, activate / deactivate / destroy.
 *   `loop 2분마다`, `end` 같은 문장과 메시지의 글은 그 자리가 아니므로 그대로다.
 * - 참여자 이름인 것이 분명한 낱말만 바꾼다: 선언했거나, 노트나 활성화의 대상이거나, 메시지를 받는 쪽으로 한 번이라도 나온 것.
 *   메시지를 보내는 쪽으로만 나온 예약어는 문장일 수 있어 건드리지 않는다 (`else -> 재시도: 다시`).
 * - 새 이름은 원래 이름 뒤에 `_` 를 붙인 것이다. 이미 있는 이름과 겹치면 더 붙인다.
 * - 보이는 글은 그대로다. 별칭이 있으면 별칭이, 없으면 원래 이름이 별칭으로 보인다.
 *   선언 없이 쓴 이름은 처음 쓰인 줄 앞에 선언을 넣는다 (그 자리에 선언해야 참여자의 순서가 그대로다).
 *
 * 이름을 바꾼 다이어그램이 그려지는지는 부르는 쪽이 파서로 확인한다.
 */
export function renameReservedParticipants(code: string): string | null {
  const lines = code.split('\n');
  const header = lines.find((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
  if (header === undefined || !/^\s*sequenceDiagram(?:\s|$)/.test(header)) return null;

  const parsed = lines.map(readActors);
  const used = new Set(parsed.flatMap((line) => line?.ids ?? []));
  const sure = new Set(parsed.flatMap((line) => line?.sure ?? []));
  const reserved = [...sure].filter((id) => SEQUENCE_RESERVED.has(id.toLowerCase()));
  if (reserved.length === 0) return null;

  const taken = new Set([...used].map((id) => id.toLowerCase()));
  const renamed = new Map<string, string>();
  for (const id of reserved) {
    let next = `${id}_`;
    while (taken.has(next.toLowerCase())) next += '_';
    taken.add(next.toLowerCase());
    renamed.set(id, next);
  }
  const rename = (id: string): string => renamed.get(id) ?? id;
  const declared = new Set(parsed.flatMap((line) => (line?.declares ? line.ids : [])));

  const output: string[] = [];
  for (const [index, line] of lines.entries()) {
    const actors = parsed[index];
    if (actors === null || actors === undefined) {
      output.push(line);
      continue;
    }
    for (const id of new Set(actors.ids)) {
      if (!renamed.has(id) || declared.has(id)) continue;
      declared.add(id);
      output.push(`${/^\s*/.exec(line)?.[0] ?? ''}participant ${rename(id)} as ${id}`);
    }
    output.push(actors.rename(rename));
  }
  return output.join('\n');
}

/** mermaid 블록 하나에 할 일. replace = 내용을 바꾼다 (닫히지 않았으면 닫는다). demote = 글자로 게시되게 `text` 로 바꾼다. */
export type DiagramEdit = { kind: 'replace'; code: string } | { kind: 'demote' };

/**
 * 글 안의 mermaid 블록을 고쳐 쓴다. edits 의 키는 findMermaidBlocks 가 돌려준 순서의 번호다.
 * 바꿀 것이 없으면 받은 글을 그대로 돌려준다. 바꾸면 줄 끝은 `\n` 이 된다.
 */
export function rewriteMermaidBlocks(
  text: string,
  edits: ReadonlyMap<number, DiagramEdit>,
): string {
  if (edits.size === 0) return text;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = findMermaidBlocks(text);
  // 뒤의 블록부터 고친다. 앞 블록의 줄 번호가 그대로다.
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    const edit = edits.get(index);
    if (block === undefined || edit === undefined) continue;
    if (edit.kind === 'demote') {
      lines[block.start] = (lines[block.start] ?? '').replace(/mermaid/i, 'text');
      continue;
    }
    const indent = ' '.repeat(block.indent);
    const content = edit.code.split('\n').map((line) => (line === '' ? '' : indent + line));
    if (block.end !== 'closed') content.push(block.fence);
    lines.splice(block.start + 1, block.lines, ...content);
  }
  return lines.join('\n');
}
