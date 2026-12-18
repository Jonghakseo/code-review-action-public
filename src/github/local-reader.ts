import { UserError } from '../core/errors.ts';
import type { GitRepo } from '../git/types.ts';
import type { GitHubReader } from './types.ts';

/** 로컬 읽기 창구의 PR 번호. 로컬 실행에는 PR 이 없으므로 고정 값이다. */
export const LOCAL_PR_NUMBER = 1;

/**
 * PR 없이 현재 브랜치(HEAD)를 baseRef 와 비교해 리뷰할 때 쓰는 GitHubReader. GitHub 를 부르지 않는다.
 * HEAD 커밋의 메시지가 PR 의 제목과 본문이 되고, merge base 와 HEAD 의 diff 가 변경 파일이 된다.
 * 이전 리뷰는 없다.
 */
export function createLocalReader(git: GitRepo, options: { baseRef: string }): GitHubReader {
  const { baseRef } = options;

  async function baseSha(): Promise<string> {
    const sha = await git.resolveRef(baseRef);
    if (sha === null) {
      throw new UserError(
        'E_INPUT_INVALID',
        `base ref '${baseRef}' 를 찾을 수 없다. 로컬에 있는 브랜치나 커밋을 준다 (예: --base main, --base origin/main).`,
      );
    }
    return sha;
  }

  return {
    async viewerLogin() {
      return 'local';
    },

    async getPullRequest() {
      const [base, head] = await Promise.all([baseSha(), git.headSha()]);
      const message = await git.commitMessage(head);
      return {
        number: LOCAL_PR_NUMBER,
        nodeId: 'local',
        url: '',
        title: message.subject,
        body: message.body,
        author: 'local',
        labels: [],
        draft: false,
        state: 'open',
        baseRef,
        baseSha: base,
        headRef: 'HEAD',
        headSha: head,
        isFork: false,
        // 로컬 브랜치에는 PR 생성 시각이 없다. 피드백 수집만 쓰는 값이다.
        createdAt: '',
        closedAt: null,
        // 로컬 실행은 비교할 ref 를 직접 고른다. 그 ref 가 기준이다.
        defaultBranch: baseRef,
      };
    },

    async listFiles() {
      const [base, head] = await Promise.all([baseSha(), git.headSha()]);
      const mergeBase = await git.mergeBase(base, head);
      if (mergeBase === null) {
        throw new UserError(
          'E_CHECKOUT_INVALID',
          `HEAD 와 '${baseRef}' 의 공통 조상을 찾을 수 없다. 이력이 얕다면 git fetch --unshallow 로 채운다.`,
        );
      }
      return git.diff(mergeBase, head);
    },

    async listReviews() {
      return [];
    },

    async listThreads() {
      return [];
    },

    async compare() {
      return null;
    },

    async listPullsUpdatedSince() {
      return [];
    },

    async listIssueComments() {
      return [];
    },

    async readFile(_repo, sha, path) {
      return git.readFileAt(sha, path);
    },
  };
}
