import type { ChangedFile } from './schema/bundle.ts';
import type { DiffSide } from './schema/common.ts';

/**
 * unified diff 의 hunk 를 다룬다.
 *
 * 입력은 GitHub API 가 파일마다 주는 `patch` 문자열이다. 파일 헤더(`diff --git`, `---`, `+++`) 없이
 * `@@` 로 시작하는 hunk 들만 있다. 로컬 git diff 도 같은 모양으로 맞춰서 넣는다.
 *
 * 이 hunk 들이 "인라인 코멘트를 달 수 있는 줄"의 기준이다.
 */

export type DiffLine =
  | { kind: 'context'; oldLine: number; newLine: number; text: string }
  | { kind: 'add'; newLine: number; text: string }
  | { kind: 'del'; oldLine: number; text: string };

export type Hunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** `@@ -a,b +c,d @@` 뒤에 붙은 문맥 문자열 (함수 이름 등). 없으면 빈 문자열. */
  section: string;
  lines: DiffLine[];
};

export type LineRange = { start: number; end: number };

/**
 * patch 문자열을 hunk 목록으로 파싱한다.
 *
 * - `@@ -a,b +c,d @@` 에서 `,b` 나 `,d` 가 없으면 1 이다.
 * - `\ No newline at end of file` 줄은 무시한다.
 * - 줄의 text 에는 첫 글자(` `, `+`, `-`)가 없다.
 * - CRLF 의 `\r` 은 text 에 남기지 않는다. 완전히 빈 줄은 앞의 공백이 잘린 문맥 줄로 본다.
 * - 헤더의 줄 수와 실제 줄 수가 달라도 실제 줄을 따른다 (GitHub 가 큰 patch 를 자를 수 있다).
 *   oldLines, newLines 는 헤더에 적힌 값 그대로다.
 * - 빈 문자열은 hunk 가 없는 patch 다 (내용 변경 없는 이름 바꾸기).
 * - hunk 헤더가 아닌 줄로 시작하거나 헤더 형식이 틀리거나 모르는 표시 문자가 있으면 예외를 던진다.
 *   (입력이 patch 가 아니다)
 */
export function parsePatch(patch: string): Hunk[] {
  if (patch === '') return [];
  const rawLines = patch.split('\n');
  // 끝의 줄바꿈 하나는 줄이 아니라 마지막 줄의 끝이다.
  if (patch.endsWith('\n')) rawLines.pop();

  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of rawLines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('@')) {
      current = parseHunkHeader(line);
      hunks.push(current);
      oldLine = current.oldStart;
      newLine = current.newStart;
      continue;
    }
    if (current === null) {
      throw new Error(
        `patch 가 hunk 헤더로 시작하지 않습니다: ${JSON.stringify(line.slice(0, 80))}`,
      );
    }
    const mark = line.charAt(0);
    const text = line.slice(1);
    if (mark === ' ' || mark === '') {
      current.lines.push({ kind: 'context', oldLine, newLine, text });
      oldLine += 1;
      newLine += 1;
    } else if (mark === '+') {
      current.lines.push({ kind: 'add', newLine, text });
      newLine += 1;
    } else if (mark === '-') {
      current.lines.push({ kind: 'del', oldLine, text });
      oldLine += 1;
    } else if (mark !== '\\') {
      throw new Error(`patch 에 모르는 줄이 있습니다: ${JSON.stringify(line.slice(0, 80))}`);
    }
  }
  return hunks;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

function parseHunkHeader(line: string): Hunk {
  const match = HUNK_HEADER.exec(line);
  if (match === null) {
    throw new Error(`hunk 헤더 형식이 틀립니다: ${JSON.stringify(line.slice(0, 80))}`);
  }
  const [, oldStart, oldLines, newStart, newLines, section] = match;
  return {
    oldStart: Number(oldStart),
    oldLines: oldLines === undefined ? 1 : Number(oldLines),
    newStart: Number(newStart),
    newLines: newLines === undefined ? 1 : Number(newLines),
    section: section ?? '',
    lines: [],
  };
}

/**
 * hunk 안에서 그 쪽에 코멘트를 달 수 있는 줄의 범위.
 *
 * RIGHT 는 추가된 줄과 그대로인 줄 (새 파일 기준 번호), LEFT 는 삭제된 줄과 그대로인 줄 (옛 파일 기준 번호)이다.
 * hunk 안에서 이 번호들은 끊기지 않고 이어진다. 그 쪽에 줄이 하나도 없으면 null 이다
 * (예: 새 파일의 hunk 는 LEFT 가 없다).
 */
export function commentableRange(hunk: Hunk, side: DiffSide): LineRange | null {
  const numbers = hunk.lines.flatMap((line) => {
    if (side === 'RIGHT') return line.kind === 'del' ? [] : [line.newLine];
    return line.kind === 'add' ? [] : [line.oldLine];
  });
  const first = numbers[0];
  const last = numbers.at(-1);
  if (first === undefined || last === undefined) return null;
  return { start: first, end: last };
}

/**
 * 모델에게 보여 줄 형식으로 파일 하나의 diff 를 그린다. 줄마다 옛 줄 번호와 새 줄 번호가 붙는다.
 *
 * ```
 * ### src/app.ts (modified)
 * @@ -10,4 +10,5 @@ function load() {
 *     10     10  const a = 1;
 *     11        -const b = 2;
 *            11 +const b = 3;
 *            12 +const c = 4;
 *     12     13  return a;
 * ```
 *
 * - 첫 칸은 옛 줄 번호, 둘째 칸은 새 줄 번호다. 각각 오른쪽 정렬 6자리이고 없으면 공백이다.
 * - 그 뒤에 공백 하나, 표시 문자(` `, `+`, `-`) 하나, 코드가 온다.
 * - 이름이 바뀐 파일은 제목이 `### 새경로 (renamed from 옛경로)` 다.
 * - patch 가 없는 파일은 제목 아래에 한 줄만 쓴다. 이름이 바뀐 파일이면 `(내용 변경 없음: 이름만 바뀌었습니다)`
 *   (GitHub API 는 내용 변경 없는 rename 에 patch 를 주지 않는다), 그 밖에는
 *   `(diff 없음: 바이너리이거나 너무 큽니다)` 다.
 * - hunk 헤더는 파싱한 값으로 다시 쓴다. 줄 수가 생략된 헤더도 `,1` 을 붙여 쓴다.
 * - 끝에 줄바꿈을 붙이지 않는다.
 */
export function renderAnnotatedDiff(file: ChangedFile): string {
  const title =
    file.status === 'renamed' && file.previousPath !== null
      ? `### ${file.path} (renamed from ${file.previousPath})`
      : `### ${file.path} (${file.status})`;
  if (file.patch === null) {
    return file.status === 'renamed'
      ? `${title}\n(내용 변경 없음: 이름만 바뀌었습니다)`
      : `${title}\n(diff 없음: 바이너리이거나 너무 큽니다)`;
  }

  const out = [title];
  for (const hunk of parsePatch(file.patch)) {
    const section = hunk.section === '' ? '' : ` ${hunk.section}`;
    out.push(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${section}`,
    );
    for (const line of hunk.lines) {
      if (line.kind === 'context')
        out.push(`${col(line.oldLine)} ${col(line.newLine)}  ${line.text}`);
      else if (line.kind === 'add') out.push(`${col(null)} ${col(line.newLine)} +${line.text}`);
      else out.push(`${col(line.oldLine)} ${col(null)} -${line.text}`);
    }
  }
  return out.join('\n');
}

function col(line: number | null): string {
  return (line === null ? '' : String(line)).padStart(6);
}

/** 리뷰 대상 파일(excludedBy 가 null)의 추가·삭제 줄 합. */
export function countChangedLines(files: readonly ChangedFile[]): number {
  let total = 0;
  for (const file of files) {
    if (file.excludedBy === null) total += file.additions + file.deletions;
  }
  return total;
}
