import { touchesEvidence } from '../core/evidence.ts';
import type { PreviousThread, RepoRef } from '../core/schema/bundle.ts';
import type { GitHubReader } from '../github/types.ts';

/**
 * 지적을 단 뒤에 근거 위치의 줄이 바뀐 스레드의 ID. prepare 와 publish 가 같은 규칙으로 GitHub 에서 계산한다.
 *
 * threads 는 확인할 스레드다 (부르는 쪽이 고른다). 근거 위치와 지적을 단 커밋(postedHead)을 모르는 스레드는 건너뛴다.
 * 지적을 단 커밋에서 headSha 까지를 GitHub 의 비교 API 로 구한다. 같은 커밋에서 단 스레드는 한 번만 비교한다.
 *
 * 비교 결과가 ahead 일 때만 본다. 그때 공통 조상이 지적을 단 커밋이라 patch 의 옛 쪽 줄 번호가 근거의 줄 번호와 맞는다.
 * force-push 로 갈라졌거나(diverged, behind), 커밋을 찾지 못하면(null) 근거 위치가 바뀌었는지 알 수 없다.
 * 그때는 바뀌지 않은 것으로 본다. 모르면 막는 지적을 풀지 않는다. GitHub 가 파일을 300개까지만 주는 것도 같다.
 */
export async function threadsWithChangedEvidence(
  github: GitHubReader,
  repo: RepoRef,
  threads: readonly PreviousThread[],
  headSha: string,
): Promise<Set<string>> {
  const byCommit = new Map<string, PreviousThread[]>();
  for (const thread of threads) {
    if (thread.postedHead === null || thread.evidence.length === 0) continue;
    if (thread.postedHead === headSha) continue;
    byCommit.set(thread.postedHead, [...(byCommit.get(thread.postedHead) ?? []), thread]);
  }
  const changed = new Set<string>();
  for (const [postedHead, group] of byCommit) {
    const compared = await github.compare(repo, postedHead, headSha);
    if (compared === null || compared.status !== 'ahead') continue;
    for (const thread of group) {
      if (touchesEvidence(thread.evidence, compared.files)) changed.add(thread.threadId);
    }
  }
  return changed;
}
