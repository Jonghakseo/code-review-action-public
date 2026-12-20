import { parsePatch } from './diff.ts';
import type { EvidenceLocation } from './schema/bundle.ts';

/**
 * 지적의 근거 위치가 그 뒤에 바뀌었는지 정하는 규칙. 모두 순수 함수다.
 *
 * must 지적을 엄격하게 볼 때, 지적한 줄이 바뀌지 않아도(outdated 가 아니어도) 근거 위치가 바뀌었으면
 * 재리뷰의 해결 판정으로 끝낼 수 있다 (previous.ts 의 isSettled, decisions.md D61).
 * 원인 파일이 PR 의 diff 에 없으면 지적은 diff 의 다른 줄에 달린다. GitHub 는 diff 의 줄에만 코멘트를 받기 때문이다.
 * 그때 고치는 곳은 지적한 줄이 아니라 근거로 든 위치다.
 *
 * 근거 위치는 지적을 단 회차의 리뷰어가 낸 근거 목록(`evidence`)에서 읽는다. 작성자의 답글보다 먼저 정해진 것이고,
 * 게시된 지적 코멘트에 남아 있어 게시 단계가 GitHub 에서 다시 읽을 수 있다.
 */

/**
 * 근거 위치 하나가 덮을 수 있는 가장 많은 줄 수. 이보다 넓은 범위는 위치로 읽지 않는다.
 * 넓은 범위를 받으면 그 안의 무관한 한 줄만 바꿔도 막는 지적이 풀린다.
 * 실제 근거는 대개 한 줄에서 열몇 줄이다 (picky PR #131 의 근거 여섯 개는 1~12줄이었다).
 */
export const EVIDENCE_MAX_LINES = 30;

/**
 * 근거 항목 하나를 위치로 읽는다. `경로:줄` 이나 `경로:시작-끝` 이 항목 전체일 때만 위치다.
 * 설명이 붙었거나(`a.ts:3 에서 호출`), 줄이 없거나, 무력화가 바꾼 글(`<code>…`)이면 null 이다.
 * 경로가 실제로 있는지는 보지 않는다. 바뀐 파일과 경로가 같아야 쓰이므로, 없는 경로는 아무것도 풀지 못한다.
 */
export function parseEvidenceLocation(item: string): EvidenceLocation | null {
  const match = /^([^\s:<>&`]+):(\d+)(?:-(\d+))?$/.exec(item.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  const startLine = Number(match[2]);
  const endLine = match[3] === undefined ? startLine : Number(match[3]);
  if (startLine < 1 || endLine < startLine || endLine - startLine + 1 > EVIDENCE_MAX_LINES) {
    return null;
  }
  return { path: match[1], startLine, endLine };
}

/**
 * 바뀐 파일 중 근거 위치에 닿은 것이 있는지. files 는 지적을 단 커밋에서 지금 커밋까지의 변경이다
 * (patch 의 옛 쪽 줄 번호가 지적을 단 커밋의 줄 번호여야 한다).
 *
 * - 지운 줄(바꾼 줄 포함)이 근거 범위 안에 있으면 닿았다.
 * - 새로 넣기만 한 줄은 넣은 자리로 본다. 근거 범위 안이나 바로 앞뒤에 넣었으면 닿았다 (가드를 더하는 수정).
 *   줄을 지운 바로 뒤에 넣은 줄은 바꾼 줄의 일부라 지운 줄로 이미 셌다.
 * - 문맥 줄은 세지 않는다. hunk 가 근거 근처에 있을 뿐이다.
 * - 파일은 바뀌기 전 경로(previousPath, 없으면 path)로 맞춘다. 근거의 경로는 지적을 단 커밋의 것이다.
 * - patch 가 없으면(바이너리, 너무 큼) 그 파일은 닿지 않은 것으로 본다. 모르면 풀지 않는다.
 */
export function touchesEvidence(
  evidence: readonly EvidenceLocation[],
  files: ReadonlyArray<{ path: string; previousPath: string | null; patch: string | null }>,
): boolean {
  return evidence.some((location) =>
    files.some(
      (file) =>
        (file.previousPath ?? file.path) === location.path &&
        file.patch !== null &&
        touchedOldLines(file.patch).some(
          ({ start, end }) => start <= location.endLine && location.startLine <= end,
        ),
    ),
  );
}

/**
 * patch 가 옛 파일에서 건드린 곳. 지운 줄은 그 줄 하나, 넣기만 한 줄은 넣은 자리의 앞뒤 줄이다.
 * 결과의 범위는 옛 파일의 줄 번호다.
 */
function touchedOldLines(patch: string): Array<{ start: number; end: number }> {
  const touched: Array<{ start: number; end: number }> = [];
  for (const hunk of parsePatch(patch)) {
    // 새 파일이다. 옛 쪽에 줄이 없어 근거가 가리킬 수 있는 곳이 없다.
    if (hunk.oldStart === 0 && hunk.oldLines === 0) continue;
    // 줄을 넣기만 한 hunk(`-5,0`)의 시작은 그 뒤에 넣은 줄이다. 다음 옛 줄은 그다음이다.
    let nextOld = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    let replacing = false;
    for (const line of hunk.lines) {
      if (line.kind === 'del') {
        touched.push({ start: line.oldLine, end: line.oldLine });
        nextOld = line.oldLine + 1;
        replacing = true;
      } else if (line.kind === 'context') {
        nextOld = line.oldLine + 1;
        replacing = false;
      } else if (!replacing) {
        // nextOld - 1 줄과 nextOld 줄 사이에 넣었다.
        touched.push({ start: nextOld - 1, end: nextOld });
      }
    }
  }
  return touched;
}
