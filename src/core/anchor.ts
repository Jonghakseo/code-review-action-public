import { commentableRange, type LineRange, parsePatch } from './diff.ts';
import type { Anchor, ChangedFile } from './schema/bundle.ts';

/**
 * 줄 대조. 모델이 말한 위치를 GitHub 에 달 수 있는 위치로 바꾼다.
 *
 * 원칙: 모델이 낸 줄 번호는 믿지 않는다. 인용문(quote)이 파일 내용과 맞아야 줄에 단다.
 * 과거에 인라인 코멘트가 몇 줄씩 어긋났던 사고의 대책이다.
 */

/** 모델이 말한 위치. NormalizedFinding 의 위치 필드와 같다. */
export type AnchorClaim = {
  path: string;
  /** new = 바뀐 뒤 파일 기준, old = 바뀌기 전 파일 기준. */
  side: 'new' | 'old';
  startLine: number;
  endLine: number;
  quote: string;
};

/** 인용문이 유일하지 않을 때, 모델이 말한 줄에서 이만큼보다 먼 후보는 받아들이지 않는다. */
export const MAX_RELOCATE_DISTANCE = 30;

/**
 * 후보가 여럿일 때 exact 가 아닌 대조(anchored, relocated)를 하려면 인용문의 공백 아닌 글자가 이만큼은 있어야 한다.
 * `}` 처럼 내용이 거의 없는 인용문은 어느 후보가 모델이 말한 곳인지 가리지 못한다.
 * 거리나 범위만으로 고르면 무관한 줄에 단다. 넓은 범위에는 어느 `}` 나 든다.
 */
export const MIN_AMBIGUOUS_QUOTE_CHARS = 8;

/**
 * 긴 인용문이 통째로 맞지 않을 때 다시 찾아보는 앞부분의 줄 수. 이보다 긴 인용문만 다시 찾는다.
 * 프롬프트가 긴 범위에 옮기라고 하는 줄 수와 같다 ("startLine 부터 3줄만 옮긴다").
 *
 * 제안(suggestion)을 내는 지적은 범위 전체(FINDING_LIMITS.suggestionLines 줄까지)를 인용한다.
 * 그중 한 줄만 틀리게 옮겨도 인용문 전체가 파일에 없는 것이 되어 지적이 줄에서 파일 단위로 내려간다.
 * 앞의 몇 줄이 맞으면 위치는 알 수 있으므로 줄에는 단다. 다만 범위가 내용으로 확인된 것이 아니라 exact 는 아니다.
 */
export const QUOTE_PREFIX_LINES = 3;

/**
 * 변경 파일 목록에서 모델이 말한 경로의 파일을 찾는다.
 *
 * - 경로가 그대로 맞는 파일을 먼저 찾는다.
 * - 없으면 맨 앞의 `a/` 또는 `b/` 를 뗀 경로로 한 번 더 찾는다. (diff 표기를 그대로 옮긴 경우)
 * - side 가 old 면 previousPath 가 맞는 파일도 찾는다. (이름이 바뀐 파일의 옛 경로)
 * - 리뷰 대상이 아닌 파일(excludedBy 가 있음)도 찾는다. PR 에 있는 파일이면 코멘트를 달 수 있다.
 */
export function findChangedFile(
  files: readonly ChangedFile[],
  path: string,
  side: 'new' | 'old',
): ChangedFile | null {
  const stripped = path.replace(/^[ab]\//, '');
  for (const candidate of stripped === path ? [path] : [path, stripped]) {
    const found =
      files.find((file) => file.path === candidate) ??
      (side === 'old' ? files.find((file) => file.previousPath === candidate) : undefined);
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * 위치 하나를 대조한다.
 *
 * @param claim 모델이 말한 위치
 * @param file findChangedFile 의 결과. null 이면 PR 에 없는 파일이다.
 * @param content 그 쪽 파일의 전체 내용. new 면 head 커밋의 내용, old 면 merge base 의 내용
 *   (이름이 바뀐 파일이면 옛 경로의 내용). 읽을 수 없으면 null.
 *
 * 절차:
 * 1. file 이 null 이면 `none / file_not_in_diff`.
 * 2. content 가 null 이거나 인용문이 비어 있으면 `file / quote_not_found`.
 * 3. 인용문을 파일에서 찾는다. 줄 단위로 비교하고, 줄 앞뒤 공백 차이는 무시한다.
 *    인용문의 빈 줄은 건너뛰지 않는다 (파일의 연속된 줄과 맞아야 한다).
 *    하나도 못 찾으면 인용문 각 줄 맨 앞의 `+` 또는 `-` 하나를 떼고 한 번 더 찾는다.
 *    그래도 없고 인용문이 QUOTE_PREFIX_LINES 줄보다 길면, 앞의 QUOTE_PREFIX_LINES 줄만으로 같은 두 번을 다시 찾는다.
 *    이렇게 찾은 후보는 아래 4에서 exact 가 될 수 없다 (인용문의 뒷줄이 파일과 달라 범위가 확인되지 않았다).
 *    그래도 없으면 `file / quote_not_found`.
 * 4. 후보 고르기 (후보 = 인용문이 맞은 줄 블록):
 *    - 블록이 startLine 에서 시작하고 정확히 [startLine, endLine] 을 덮으면 (인용문의 줄 수가 범위의 줄 수와 같다)
 *      그 범위를 쓴다 (exact). 범위 전체가 내용으로 확인된 유일한 경우다. 인용문 전체가 맞았을 때만이다.
 *      exact 는 인용문이 짧아도 받는다. 모델이 말한 줄 번호와 내용이 따로 맞았기 때문이다.
 *      범위의 양 끝이 빈 줄이면 exact 가 아니다 (모델 출력 정규화가 인용문 앞뒤의 빈 줄을 잘라 줄 수가 모자란다).
 *      일부러 그렇게 둔다. 모델이 줄을 하나 더 세어 빈 줄이 범위에 든 것인지, 그 빈 줄까지 바꾸려 한 것인지
 *      가릴 수 없다. exact 로 받으면 "바로 적용" 블록이 빈 줄을 지우고, 마크다운이나 YAML 에서는 그것이 뜻을 바꾼다.
 *    - 아니고, 후보가 여럿인데 인용문의 공백 아닌 글자가 MIN_AMBIGUOUS_QUOTE_CHARS 보다 적으면
 *      `file / quote_not_found`. 후보가 하나뿐이면 짧아도 아래로 간다 (유일하면 위치를 가린다).
 *    - 아니고, 블록의 첫 줄이 [startLine, endLine] 안에 있는 후보가 있으면 모델이 말한 범위를 쓴다 (anchored).
 *      그런 후보가 여럿이면 startLine 에 가장 가까운 것, 같으면 앞쪽이다.
 *      끝 줄이 파일 길이를 넘으면 파일 끝으로 자른다.
 *    - 없으면 블록의 첫 줄이 startLine 에 가장 가까운 후보를 고른다. 거리가 같으면 앞쪽 줄이다.
 *      후보가 여러 개인데 가장 가까운 것도 MAX_RELOCATE_DISTANCE 보다 멀면 `file / quote_not_found`.
 *      후보가 하나뿐이면 거리에 상관없이 받아들인다.
 *      범위는 인용문이 맞은 블록으로 바꾼다 (relocated).
 * 5. file.patch 가 null 이면 `file / no_patch`.
 * 6. hunk 를 고르는 근거는 범위에서 인용문이 실제로 맞은 줄뿐이다 (근거 블록).
 *    exact 와 relocated 는 범위 전체, anchored 는 고른 후보 블록 중 범위 안의 줄이다.
 *    근거 블록과 겹치는 hunk 만 본다 (side 가 new 면 RIGHT, old 면 LEFT 의 commentableRange 기준).
 *    근거 블록의 첫 줄을 포함하는 hunk 가 있으면 그것을, 없으면 가장 많이 겹치는 hunk 를 (같으면 앞의 것) 고른다.
 *    겹치는 hunk 가 없으면 `file / outside_hunks`. 모델의 범위가 다른 hunk 에 걸쳐도 그렇다.
 * 7. 범위가 hunk 를 벗어나면 hunk 안으로 자른다 (clamped). 잘랐으면 앞의 결과가 무엇이었든 clamped 다.
 *    근거 블록은 범위 안에 있고 hunk 와 겹치므로, 자른 범위는 언제나 인용문이 맞은 줄을 한 줄 이상 포함한다.
 * 8. `line` 앵커를 돌려준다. side 는 new → RIGHT, old → LEFT. path 는 file.path 다.
 */
export function resolveAnchor(
  claim: AnchorClaim,
  file: ChangedFile | null,
  content: string | null,
): Anchor {
  if (file === null) return { kind: 'none', reason: 'file_not_in_diff' };
  const notFound: Anchor = { kind: 'file', path: file.path, reason: 'quote_not_found' };
  if (content === null || claim.quote.trim() === '') return notFound;

  const located = locateQuote(claim, splitLines(content));
  if (located === null) return notFound;
  if (file.patch === null) return { kind: 'file', path: file.path, reason: 'no_patch' };

  const side = claim.side === 'new' ? 'RIGHT' : 'LEFT';
  const { range } = located;
  const hunk = pickHunk(file.patch, side, located.evidence);
  if (hunk === null) return { kind: 'file', path: file.path, reason: 'outside_hunks' };

  const startLine = Math.max(range.start, hunk.start);
  const line = Math.min(range.end, hunk.end);
  const clamped = startLine !== range.start || line !== range.end;
  return {
    kind: 'line',
    path: file.path,
    side,
    startLine,
    line,
    match: clamped ? 'clamped' : located.match,
  };
}

/** 끝의 줄바꿈이 만드는 빈 줄은 줄로 세지 않는다. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

type Located = {
  range: LineRange;
  /** range 안에서 인용문이 실제로 맞은 줄. 위치의 유일한 근거다. */
  evidence: LineRange;
  match: 'exact' | 'anchored' | 'relocated';
};

/** 절차 3, 4. 인용문을 찾아 범위를 정한다. 못 찾으면 null. */
function locateQuote(claim: AnchorClaim, fileLines: readonly string[]): Located | null {
  const allLines = splitLines(claim.quote);
  let found = findQuote(fileLines, allLines);
  // 인용문 전체가 맞았는가. 앞의 몇 줄만 맞은 후보는 범위를 확인해 주지 못한다.
  const whole = found !== null;
  if (found === null && allLines.length > QUOTE_PREFIX_LINES) {
    found = findQuote(fileLines, allLines.slice(0, QUOTE_PREFIX_LINES));
  }
  if (found === null) return null;
  const { quoteLines, starts } = found;

  const { startLine, endLine } = claim;
  const length = quoteLines.length;
  if (whole && starts.includes(startLine) && length === endLine - startLine + 1) {
    const range = { start: startLine, end: endLine };
    return { range, evidence: range, match: 'exact' };
  }
  if (
    starts.length > 1 &&
    quoteLines.join('').replace(/\s/g, '').length < MIN_AMBIGUOUS_QUOTE_CHARS
  ) {
    return null;
  }
  // starts 는 오름차순이라 범위 안의 첫 후보가 startLine 에 가장 가깝다.
  const inRange = starts.find((start) => start >= startLine && start <= endLine);
  if (inRange !== undefined) {
    const end = Math.min(endLine, fileLines.length);
    return {
      range: { start: startLine, end },
      evidence: { start: inRange, end: Math.min(inRange + length - 1, end) },
      match: 'anchored',
    };
  }
  let best = starts[0] ?? 0;
  for (const start of starts) {
    // 거리가 같으면 앞쪽을 남긴다.
    if (Math.abs(start - startLine) < Math.abs(best - startLine)) best = start;
  }
  if (starts.length > 1 && Math.abs(best - startLine) > MAX_RELOCATE_DISTANCE) return null;
  const range = { start: best, end: best + length - 1 };
  return { range, evidence: range, match: 'relocated' };
}

/**
 * 인용문의 줄들이 맞는 블록을 찾는다. 그대로 찾고, 없으면 줄 맨 앞의 `+` 나 `-` 하나를 떼고 찾는다.
 * 맞은 쪽의 줄들(앞뒤 공백을 뗀 것)과 블록의 첫 줄 번호들을 돌려준다. 둘 다 없으면 null.
 */
function findQuote(
  fileLines: readonly string[],
  lines: readonly string[],
): { quoteLines: string[]; starts: number[] } | null {
  const trimmed = lines.map((line) => line.trim());
  const asIs = findBlocks(fileLines, trimmed);
  if (asIs.length > 0) return { quoteLines: trimmed, starts: asIs };
  const unmarked = trimmed.map((line) => line.replace(/^[+-]/, '').trim());
  const starts = findBlocks(fileLines, unmarked);
  return starts.length > 0 ? { quoteLines: unmarked, starts } : null;
}

/** 인용문이 맞는 블록의 첫 줄 번호들 (1부터, 오름차순). quoteLines 는 앞뒤 공백을 뗀 것이다. */
function findBlocks(fileLines: readonly string[], quoteLines: readonly string[]): number[] {
  const starts: number[] = [];
  for (let i = 0; i + quoteLines.length <= fileLines.length; i++) {
    if (quoteLines.every((quoteLine, j) => fileLines[i + j]?.trim() === quoteLine)) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * 절차 6. 근거 블록을 담을 hunk 의 commentableRange. 겹치는 hunk 가 없으면 null.
 * hunk 사이에는 diff 에 없는 줄이 항상 있어 블록이 두 hunk 를 통째로 덮을 수는 없다.
 * 그 틈을 건너 두 hunk 와 겹칠 수는 있어 하나를 고른다.
 */
function pickHunk(patch: string, side: 'LEFT' | 'RIGHT', block: LineRange): LineRange | null {
  let best: LineRange | null = null;
  let bestOverlap = 0;
  for (const hunk of parsePatch(patch)) {
    const commentable = commentableRange(hunk, side);
    if (commentable === null) continue;
    if (commentable.start <= block.start && block.start <= commentable.end) return commentable;
    const overlap =
      Math.min(block.end, commentable.end) - Math.max(block.start, commentable.start) + 1;
    if (overlap > bestOverlap) {
      best = commentable;
      bestOverlap = overlap;
    }
  }
  return best;
}

/**
 * suggestion 을 GitHub 의 "바로 적용" 블록으로 게시해도 되는지.
 *
 * 블록은 코멘트가 달린 줄 범위를 통째로 바꾼다. 범위가 모델의 의도와 한 줄이라도 다르면 코드를 망가뜨린다.
 * 그래서 다음을 모두 만족할 때만 true 다.
 * - anchor 가 line 이고 match 가 exact 다 (인용문이 범위 전체를 덮어 범위가 내용으로 확인됐다).
 *   anchored 는 범위의 끝이 모델의 말뿐이라 안 된다. 범위 양 끝에 빈 줄이 든 경우도 anchored 다.
 * - anchor.side 가 RIGHT 다.
 * - suggestion 이 null 이 아니고 백틱 세 개(```)가 없다. (블록을 깨뜨린다)
 */
export function isSuggestionCommittable(anchor: Anchor, suggestion: string | null): boolean {
  return (
    anchor.kind === 'line' &&
    anchor.match === 'exact' &&
    anchor.side === 'RIGHT' &&
    suggestion !== null &&
    !suggestion.includes('```')
  );
}
