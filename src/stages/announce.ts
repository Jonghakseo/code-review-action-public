import { UserError } from '../core/errors.ts';
import { formatSkipMarker, parseSkipMarker } from '../core/marker.ts';
import { SKIP_ANNOUNCE_TITLE, SKIP_REASON_TEXT } from '../core/messages.ts';
import type { SkipReason } from '../core/plan.ts';
import type { RepoRef } from '../core/schema/bundle.ts';
import { normalizeLogin } from '../core/schema/common.ts';
import { type GitHubReader, GitHubRejectedError, type GitHubWriter } from '../github/types.ts';
import type { Host } from '../host/types.ts';

/**
 * 리뷰를 건너뛰었다고 PR 에 알린다. 게시 잡에서 돈다 (쓰기 토큰이 있는 곳).
 *
 * 조용히 건너뛰면 작성자는 리뷰가 진행 중인지 건너뛰었는지 알 수 없다.
 * 언제 알릴지는 prepare 가 정한다 (src/core/plan.ts 의 shouldAnnounceSkip).
 * 잡 사이로 넘어오는 것은 사유의 이름뿐이다. 글은 여기서 만든다 (자유 문자열을 받지 않는다).
 */

export type AnnounceSkipOptions = {
  repo: RepoRef;
  prNumber: number;
  reason: SkipReason;
  /** 워크플로 실행 주소. 코멘트에 링크로 넣는다. 모르면 null. */
  runUrl: string | null;
  /** true 면 GitHub 에 쓰지 않고 쓸 내용을 로그로 보여 준다. */
  dryRun: boolean;
};

export type AnnounceSkipDeps = {
  host: Host;
  reader: GitHubReader;
  writer: GitHubWriter;
};

export type AnnounceSkipResult = {
  /** announced = 코멘트를 달았다. already_announced = 같은 커밋에 같은 사유로 이미 알렸다. dry_run = 쓰지 않았다. */
  status: 'announced' | 'already_announced' | 'dry_run';
  commentUrl: string | null;
};

/**
 * 순서:
 * 1. PR 을 조회한다 (head 커밋을 알기 위해서다).
 * 2. 이 계정(viewerLogin)이 단 대화 탭 코멘트 중 건너뜀 마커(parseSkipMarker)가 있고
 *    사유와 head 가 이번과 같은 것이 있으면 already_announced 로 끝낸다. `/review` 를 여러 번 달아도
 *    같은 알림이 쌓이지 않는다.
 * 3. 코멘트를 단다. 본문: 건너뛰었다는 한 줄, 사유의 설명과 할 수 있는 일 (사유마다 정해진 문구),
 *    실행 링크, 끝에 건너뜀 마커. 문구는 src/core/messages.ts 에 둔다.
 */
export async function runAnnounceSkip(
  deps: AnnounceSkipDeps,
  options: AnnounceSkipOptions,
): Promise<AnnounceSkipResult> {
  const { host, reader, writer } = deps;
  const ref = { ...options.repo, number: options.prNumber };
  // 1
  const [pr, comments, viewer] = await Promise.all([
    reader.getPullRequest(ref),
    reader.listIssueComments(ref),
    reader.viewerLogin(),
  ]);

  // 2
  const me = normalizeLogin(viewer);
  const earlier = comments.find((comment) => {
    if (normalizeLogin(comment.author) !== me) return false;
    const marker = parseSkipMarker(comment.body);
    return marker !== null && marker.reason === options.reason && marker.head === pr.headSha;
  });
  if (earlier !== undefined) {
    host.info(`이 커밋에 같은 사유(${options.reason})로 이미 알렸습니다: ${earlier.url}`);
    return { status: 'already_announced', commentUrl: earlier.url };
  }

  // 3
  const body = [
    SKIP_ANNOUNCE_TITLE,
    '',
    SKIP_REASON_TEXT[options.reason],
    ...(options.runUrl === null ? [] : ['', `[실행 로그](${options.runUrl})`]),
    '',
    formatSkipMarker({ reason: options.reason, head: pr.headSha }),
  ].join('\n');
  if (options.dryRun) {
    host.info(`[dry-run] 건너뜀 알림 코멘트\n${body}`);
    return { status: 'dry_run', commentUrl: null };
  }
  try {
    const { url } = await writer.addIssueComment({ ref, body });
    host.info(`리뷰를 건너뛰었다고 PR 에 알렸습니다: ${url}`);
    return { status: 'announced', commentUrl: url };
  } catch (error) {
    if (!(error instanceof GitHubRejectedError)) throw error;
    throw new UserError(
      'E_PERMISSION',
      `PR #${options.prNumber} 에 코멘트를 달지 못했습니다 (${error.message}). ` +
        '이 잡에 pull-requests: write 권한을 주세요.',
      { cause: error },
    );
  }
}
