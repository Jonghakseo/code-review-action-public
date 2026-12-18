import { basename } from 'node:path';
import picomatch from 'picomatch';
import { z } from 'zod';
import type { ChangedFile, FinalFinding } from '../core/schema/bundle.ts';
import type { Severity } from '../core/schema/common.ts';
import { acceptedDuplicateOf, type FinalizeDecision } from '../core/synth.ts';
import type { PromptDiff } from './prompt.ts';

/**
 * 프롬프트에 없는 diff 를 리뷰어가 실제로 읽었는지 본다.
 *
 * 프롬프트에 넣지 않은 diff 는 에이전트가 도구로 읽어야 한다. 읽으라고 프롬프트에 적지만, 모델이 건너뛸 수 있다.
 * 실제 PR 에서 리뷰어들이 그 diff 를 읽지 않고 "지적 없음"으로 끝낸 일이 있었다. 결과는 "다 봤다"로 나갔다.
 * diff 파일 163개 중 90개만 읽고 요약에 "163개를 모두 읽었다"고 적은 실행도 있었다.
 * 그래서 읽었는지를 코드가 확인한다. 전체를 보는 리뷰어가 읽지 않은 파일은 보충 리뷰가 메운다 (catch-up.ts).
 */

/**
 * 읽을 diff 가 없는 파일인지. GitHub 가 patch 를 주지 않았고 바뀐 줄도 없다: 바이너리이거나 이름만 바뀌었다.
 * 그 파일의 diff 파일에는 "(diff 없음…)" 한 줄뿐이다. 읽었는지 확인하지 않고 보충 리뷰에도 넣지 않는다.
 * patch 가 없는데 바뀐 줄이 있는 파일(GitHub 가 큰 diff 를 주지 않음)은 해당하지 않는다. 읽지 않았으면 리뷰하지 못한 것이다.
 */
export function hasNothingToRead(file: ChangedFile): boolean {
  return file.patch === null && file.additions + file.deletions === 0;
}

/**
 * diff 에서 읽었는지 확인할 파일의 경로. diff.files 에서 읽을 것이 없는 파일을 뺀 것. diff.files 의 순서.
 * sources 는 그 diff 를 만든 변경 파일이다. sources 에 없는 경로는 읽어야 하는 것으로 둔다.
 */
export function requiredReading(
  diff: Pick<PromptDiff, 'files'>,
  sources: readonly ChangedFile[],
): string[] {
  return readable(
    diff.files.map((item) => item.path),
    sources,
  );
}

/**
 * 리뷰해야 하는 경로만 남긴다. 읽을 것이 없는 파일(hasNothingToRead)과 통째로 지워진 파일을 뺀다. paths 의 순서.
 * 지워진 파일은 남은 코드가 그 파일을 쓰는지 볼 때만 읽는다. 읽었는지 확인하지 않고 보충 리뷰에도 넣지 않는다.
 * sources 에 없는 경로는 남긴다.
 */
export function readable(paths: readonly string[], sources: readonly ChangedFile[]): string[] {
  const byPath = new Map(sources.map((file) => [file.path, file]));
  return paths.filter((path) => {
    const file = byPath.get(path);
    return file === undefined || (file.status !== 'removed' && !hasNothingToRead(file));
  });
}

/**
 * 프롬프트에 없는 diff 중 어느 도구 호출에도 나오지 않는 파일의 원래 경로. files 의 순서다.
 *
 * toolInputs 는 리뷰어들이 한 도구 호출의 입력이다 (트랜스크립트의 tool_call.input. 어댑터마다 모양이 다르다:
 * Claude 는 `{"file_path":"..."}` 같은 JSON, Codex 는 셸 명령 줄).
 * 에이전트의 답(answer)은 들어 있지 않다. 답에는 "이 파일은 읽지 못했다"며 경로가 적히기 때문이다.
 * 파일을 읽었다고 보는 경우:
 * - 입력에 그 diff 파일의 이름(`NNNN-<이름>.diff`)이 나온다. 순번이 붙어 있어 다른 파일과 겹치지 않는다.
 * - 입력에 원래 경로가 나온다. 바뀐 파일을 통째로 읽은 것도 본 것으로 친다.
 *   경로 앞뒤가 이름에 쓰이는 글자면 다른 파일이다 (`a.ts` 는 `data.ts` 에 맞지 않는다).
 * - 입력의 패턴이 그 diff 파일의 경로에 맞는다 (globsIn). 리뷰어는 여러 diff 를 패턴 하나로 읽기도 한다.
 *   실제 실행에서 diff 14개 중 8개를 검색 도구 한 번(`path` + `glob: "0{088,118,…}-*.diff"`)으로 읽었고,
 *   이름이 입력에 그대로 나오지 않아 8개가 읽지 않은 것으로 알려졌다.
 * - 그 파일이 든 묶음 파일을 위와 같은 방식으로 읽었다 (이름이 나오거나 패턴이 맞는다).
 *   묶음의 이름은 PR 전체의 것과 지난 리뷰 이후의 것이 다르다 (`diff-part-01.diff`, `incremental-part-01.diff`).
 * - 같은 변경을 담은 다른 diff(alsoVia)에서 같은 경로의 diff 파일이나 그 파일이 든 묶음을 위와 같은 기준으로 읽었다.
 * - alsoVia 의 어느 diff 에서 그 파일의 diff 가 프롬프트에 들어 있었다 (inlined).
 *   재리뷰는 지난 리뷰 이후의 변경과 PR 전체 diff 를 함께 받는다. 같은 변경을 PR 전체 diff 쪽 파일로 읽은 실행이
 *   읽지 않은 것으로 세어져, 그 파일의 버그를 찾아낸 리뷰가 온전하지 않은 것(partial)으로 나간 일이 있었다 (PR #14).
 * 읽었다고 잘못 보는 쪽이, 읽었는데 안 읽었다고 알리는 쪽보다 낫다. 넉넉하게 맞춘다.
 * 그래서 얼마나 읽었는지는 보지 않는다. 앞부분만 읽거나 그 파일에서 검색만 해도 읽은 것으로 친다.
 * 읽을 것이 없는 파일(hasNothingToRead)은 가리지 않는다. 부르는 쪽이 requiredReading 과 겹쳐 쓴다.
 */
export function unreadDiffFiles(input: {
  diff: Pick<PromptDiff, 'files' | 'parts'>;
  toolInputs: readonly string[];
  /**
   * 같은 변경을 담은 다른 diff. 여기서 그 파일을 봤어도 읽은 것으로 친다.
   * 재리뷰가 지난 리뷰 이후의 변경을 PR 전체 diff 쪽 파일로 읽는 경우다.
   */
  alsoVia?: ReadonlyArray<Pick<PromptDiff, 'files' | 'parts' | 'inlined'>>;
}): string[] {
  const { files } = input.diff;
  if (files.length === 0) return [];
  const haystack = input.toolInputs.join('\n');
  const matchers = input.toolInputs.flatMap(globsIn).map((glob) => picomatch(glob, { dot: true }));
  const touched = (file: string): boolean =>
    haystack.includes(basename(file)) || matchers.some((isMatch) => isMatch(file));
  const seen = new Set<string>();
  for (const diff of [input.diff, ...(input.alsoVia ?? [])]) {
    for (const part of diff.parts) {
      if (touched(part.file)) for (const path of part.paths) seen.add(path);
    }
    for (const item of diff.files) if (touched(item.file)) seen.add(item.path);
  }
  for (const diff of input.alsoVia ?? []) for (const item of diff.inlined) seen.add(item.path);
  return files
    .filter((item) => !seen.has(item.path) && !mentionsPath(haystack, item.path))
    .map((item) => item.path);
}

/**
 * 오케스트레이터가 파일을 읽지 않고 답한 마무리 항목을 가른다.
 *
 * 체크리스트는 모델이 스스로 답한 것이다. 코드가 할 수 있는 가장 작은 검산을 한다:
 * 그 지적의 파일을 열어 보지도 않고 답한 항목은 쓰지 않는다 (부르는 쪽이 kept 만 applyFinalize 에 넘긴다).
 *
 * 항목의 대표 지적(ids[0])의 파일을 읽었다고 보는 경우:
 * - 도구 호출 입력 중에 그 지적의 경로(앵커의 path. 앵커가 none 이면 claimed.path)가 들어 있는 것이 있다.
 * - 그 파일의 diff 를 읽었다: 프롬프트에 그 diff 가 들어 있었거나 (diff.inlined), diff 파일이나 그 파일이 든 묶음을 읽었다
 *   (unreadDiffFiles 와 같은 기준). 통째로 지워진 파일은 그 diff 파일의 이름이 입력에 나오면 읽은 것이다.
 * duplicateOf 를 applyFinalize 가 받아들이는 항목(synth.ts 의 acceptedDuplicateOf)은 kept 다
 * (기존 스레드와 글을 견주는 일이라 파일을 읽지 않아도 된다). 받아들이지 않는 duplicateOf(없는 ID, 더 가벼운 스레드)는
 * applyFinalize 가 무시하고 체크리스트로 판정하므로 다른 항목처럼 검산한다. 아니면 파일을 열지 않고
 * 지어낸 ID 와 거짓 체크를 내 지적을 없앨 수 있다.
 * 대표 지적을 findings 에서 찾지 못한 항목도 kept 다 (applyFinalize 가 버린다).
 * 두 목록 모두 decisions 의 순서다.
 */
export function readDecisions(input: {
  decisions: readonly FinalizeDecision[];
  findings: readonly FinalFinding[];
  /** 중복으로 가리킬 수 있는 기존 스레드의 지적 ID → 심각도 (applyFinalize 의 같은 이름 입력). */
  existing: ReadonlyMap<string, Severity>;
  diff: PromptDiff;
  toolInputs: readonly string[];
}): { kept: FinalizeDecision[]; unread: FinalizeDecision[] } {
  const { diff } = input;
  const byId = new Map(input.findings.map((finding) => [finding.id, finding]));
  const haystack = input.toolInputs.join('\n');
  const listed = new Set(diff.files.map((item) => item.path));
  const unreadListed = new Set(unreadDiffFiles({ diff, toolInputs: input.toolInputs }));
  const removed = new Map(diff.removed.map((item) => [item.path, item.file]));
  const inlined = new Set(diff.inlined.map((item) => item.path));
  const wasRead = (path: string): boolean => {
    if (mentionsPath(haystack, path)) return true;
    if (listed.has(path)) return !unreadListed.has(path);
    const removedFile = removed.get(path);
    if (removedFile !== undefined) return haystack.includes(basename(removedFile));
    return inlined.has(path);
  };

  const kept: FinalizeDecision[] = [];
  const unread: FinalizeDecision[] = [];
  for (const decision of input.decisions) {
    const first = decision.ids[0];
    const finding = first === undefined ? undefined : byId.get(first);
    if (finding === undefined || acceptedDuplicateOf(decision, input.existing) !== null) {
      kept.push(decision);
      continue;
    }
    const path = finding.anchor.kind === 'none' ? finding.claimed.path : finding.anchor.path;
    (wasRead(path) ? kept : unread).push(decision);
  }
  return { kept, unread };
}

/** 디렉터리와 파일 이름 패턴을 따로 받는 검색 도구의 입력. 다른 필드는 보지 않는다. */
const SearchInputSchema = z.object({ path: z.string(), glob: z.string() });

/**
 * 도구 호출 입력에 든 파일 패턴. diff 파일의 절대 경로와 견줄 수 있는 것만 돌려준다.
 *
 * - Claude 의 검색 도구는 디렉터리(`path`)와 파일 이름 패턴(`glob`)을 따로 받는다. 둘을 이어 붙인다.
 *   `glob` 은 그 디렉터리 아래 어느 깊이의 파일 이름에도 맞으므로 `**` 를 사이에 둔 꼴도 넣는다.
 *   `path` 가 없으면 저장소에서 찾는 것이다. diff 파일은 저장소 밖에 있으므로 넣지 않는다.
 * - 셸 명령(Codex)은 공백과 따옴표로 나눈 토막 중 절대 경로이고 패턴 문자가 든 것.
 */
function globsIn(toolInput: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolInput);
  } catch {
    // JSON 이 아니면 셸 명령이다.
    return toolInput
      .split(/[\s'"]+/)
      .filter((token) => token.startsWith('/') && /[*?[{]/.test(token));
  }
  const search = SearchInputSchema.safeParse(parsed);
  if (!search.success) return [];
  const dir = search.data.path.replace(/\/+$/, '');
  return [`${dir}/${search.data.glob}`, `${dir}/**/${search.data.glob}`];
}

/**
 * 글에 그 경로가 나오는지. 경로 앞 글자가 이름에 쓰이는 글자가 아니면 맞는다고 본다.
 * 그래서 `src/index.ts` 는 `/…/packages/x/src/index.ts` 에도 맞는다. 도구 입력의 경로 꼴(절대, 상대, 셸 명령 안)이
 * 여러 가지라 느슨하게 맞춘다. "그 파일을 열어 보지도 않았다"를 거르는 가장 작은 확인이라 그것으로 충분하다.
 */
function mentionsPath(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`).test(text);
}

/** 알림에 적을 파일 목록. 많으면 앞의 몇 개만 적고 나머지는 수로 적는다. */
export function describeUnread(paths: readonly string[], limit = 5): string {
  const shown = paths.slice(0, limit).map((path) => `\`${path}\``);
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} 외 ${rest}개` : shown.join(', ');
}
