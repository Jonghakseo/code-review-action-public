import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readConfigFile } from '../config/load.ts';
import { commentableRange, parsePatch } from '../core/diff.ts';
import { UserError } from '../core/errors.ts';
import { DISPOSITION_REASON_LABEL, VERDICT_LABEL } from '../core/messages.ts';
import {
  isPending,
  isSettled,
  isStrictMust,
  shouldReply,
  unresolvedPreviousMust,
} from '../core/previous.ts';
import {
  mergedInto,
  type ReviewBodyInput,
  renderFindingComment,
  renderPreviousMustNote,
  renderReviewBody,
  renderThreadReply,
  type ThreadReplyKind,
} from '../core/render.ts';
import {
  type DispositionReason,
  type FinalFinding,
  type Note,
  type PreviousOutcome,
  type PreviousReview,
  type PreviousThread,
  type RepoRef,
  type ResultBundle,
  ResultBundleSchema,
  WORK_FILES,
} from '../core/schema/bundle.ts';
import { normalizeLogin, type Verdict } from '../core/schema/common.ts';
import { settleVerdict, succeededReviewAgents } from '../core/summary.ts';
import { compareFindings } from '../core/synth.ts';
import { createApiTree } from '../github/api-tree.ts';
import {
  type GitHubReader,
  GitHubRejectedError,
  type GitHubWriter,
  type RemoteFile,
  type ReviewEvent,
  type ThreadTarget,
} from '../github/types.ts';
import type { Host } from '../host/types.ts';
import { botReviewsOf, botThreadsOf } from './bot-history.ts';
import { threadsWithChangedEvidence } from './evidence-changes.ts';

/**
 * publish 단계. `result.json` 을 GitHub 리뷰 한 건으로 게시한다. 모델을 부르지 않는다.
 *
 * 이 단계만 쓰기 토큰을 갖는다. 입력(`result.json`)은 모델이 영향을 준 잡에서 왔으므로 믿지 않는다:
 * - 스키마, 저장소, PR 번호를 검증한다.
 * - 판정은 오케스트레이터의 판정(`result.proposedVerdict`)을 base ref 의 설정과 지금 조회한 스레드로 여기서 다시 내린다.
 *   `result.verdict` 는 쓰지 않는다.
 * - 이전 지적의 판정은 이 봇의 스레드를 가리키는 것만 쓰고, 심각도·끝남 여부·제목·링크는 지금 조회한 스레드에서 얻는다.
 * - 닫거나 답글을 다는 스레드는 이 계정(viewer)의 스레드로 한정한다.
 * - 게시하는 모든 문자열은 render.ts 가 무력화한다.
 */

/**
 * 결과(`result.json`)의 출처.
 * - data: review 잡의 `result-data` 출력을 푼 글. 기본 경로다. 아티팩트 저장소에 기대지 않는다.
 * - dir : 아티팩트를 내려받은 디렉터리의 절대 경로. 결과가 커서 잡 출력에 싣지 못했을 때 쓴다.
 * 어느 쪽이든 모델이 돈 잡에서 온 것이라 믿지 않고 검증한다.
 */
export type ResultSource = { from: 'data'; json: string } | { from: 'dir'; dir: string };

export type PublishOptions = {
  result: ResultSource;
  /** 이 워크플로가 도는 저장소. 결과의 저장소와 다르면 게시하지 않는다. */
  repo: RepoRef;
  /**
   * 이 워크플로를 일으킨 PR 번호. 결과의 PR 과 다르면 게시하지 않는다.
   * 필수다. 없을 때 대조를 건너뛰면 조작된 아티팩트가 같은 저장소의 다른 PR 에 게시할 수 있다.
   */
  prNumber: number;
  /** 저장소 루트 기준 설정 디렉터리. 판정 정책을 base ref 에서 읽는 데 쓴다. */
  configDir: string;
  /** 워크플로 실행 주소. 리뷰 꼬리말에 넣는다. */
  runUrl: string | null;
  /** true 면 GitHub 에 쓰지 않고, 쓸 내용을 로그로 보여 준다. */
  dryRun: boolean;
};

export type PublishDeps = {
  host: Host;
  reader: GitHubReader;
  writer: GitHubWriter;
};

export type PublishResult = {
  /**
   * published = 게시했다.
   * already_published = 같은 실행 ID 의 리뷰가 이미 있어서 리뷰는 다시 게시하지 않았다 (후속 처리는 했다).
   * skipped_closed = PR 이 닫혀 있어서 아무것도 하지 않았다.
   * dry_run = 쓰지 않고 보여 주기만 했다.
   */
  status: 'published' | 'already_published' | 'skipped_closed' | 'dry_run';
  reviewUrl: string | null;
  /** 실제로 게시한 판정. */
  verdict: Verdict;
  /** 줄에 단 코멘트 수. */
  inline: number;
  /** 파일 단위로 단 코멘트 수. */
  file: number;
  /** 본문 목록에 적은 지적 수. */
  listed: number;
  /** 닫은 스레드 수. */
  resolved: number;
  /** 철회한 이전 리뷰 수. */
  dismissed: number;
};

/**
 * 순서:
 *
 * 1. 검증. `result.json` 을 스키마로 검증한다. 저장소가 options.repo 와 다르거나,
 *    결과의 PR 번호가 options.prNumber 와 다르면 UserError(E_BUNDLE_INVALID).
 *
 * 2. 조회. PR, 리뷰, 스레드, 변경 파일, 이 토큰의 계정(viewer)을 조회한다.
 *    PR 이 열려 있지 않으면 skipped_closed 로 끝낸다 (알림만 남긴다).
 *
 * 3. 정책. PR 의 base 커밋에서 설정 파일을 읽는다 (readConfigFile + reader.readFile 로 만든 TrustedTree).
 *    `verdict.*`, `rereview.resolveThreads`, `identity.botLogins` 를 여기서 얻는다.
 *    `result.json` 이나 작업 트리의 설정을 쓰지 않는다.
 *    - "이 봇의 스레드" = 첫 코멘트의 작성자가 viewer 나 `identity.botLogins` 의 계정이고 그 본문에 지적 마커가 있는
 *      스레드. prepare 와 같은 기준이다. 판정을 검증하고 막는 지적을 세는 데 쓴다.
 *    - 쓰기 대상(닫기, 답글, 철회)은 viewer 의 스레드와 리뷰뿐이다. 다른 계정의 것은 이 토큰으로 다루지 않는다.
 *      "이 계정의 리뷰" = 작성자가 viewer 이고 본문에 리뷰 마커가 있는 제출된 리뷰.
 *      (로그인은 normalizeLogin 으로 비교한다.)
 *    - 이전 판정(result.previous)은 이 봇의 스레드를 가리키고 지적 ID 가 맞는 것만 쓴다 (스레드마다 첫 판정).
 *      심각도, 제목, 링크는 그 스레드의 것으로 바꾸고, settled 는 isSettled 로 다시 계산한다
 *      (마커의 심각도, 스레드의 isOutdated, 근거 위치가 바뀌었는지, 판정의 status). 결과 파일의 settled 와 severity 는 쓰지 않는다.
 *      근거 위치가 바뀌었는지는 must 를 엄격하게 볼 때, 해결로 판정된 must 중 outdated 가 아닌 스레드만 구한다.
 *      지적 코멘트의 근거 목록과 지적을 단 커밋에서 지금 PR head 까지의 비교로 구한다 (evidence-changes.ts).
 *      prepare 가 구한 값(result.json 에는 없다)을 쓰지 않는다.
 *      본문 렌더에도 이렇게 거른 판정을 넘긴다.
 *    - viewer 가 result.botLogins 에 없으면 경고하고 본문에 알린다(bot_login_mismatch): prepare 가 이 계정의
 *      이전 리뷰를 보지 못했을 수 있고, 다음 리뷰가 이번 리뷰를 알아보지 못한다.
 *
 *    막는 지적 = 버려지지 않은 must(버그) 지적 + 막는 이전 must 스레드. 막는 이전 must 스레드는 이 봇의 스레드 전부와
 *    다시 계산한 판정, 지금 조회한 PR 의 작성자로 previous.ts 의 unresolvedPreviousMust 를 불러 구한다
 *    (작성자가 스스로 닫은 must 도 여기서 센다). 4번의 철회와 5번의 판정에 쓴다.
 *
 * 4. 이미 게시했는지. 이 계정의 리뷰 중 마커의 run 이 result.runId 와 같은 것이 있으면
 *    리뷰를 다시 게시하지 않는다. 그 리뷰의 상태가 판정이다. 판정이 comment 면 그보다 앞선 이 계정의
 *    승인·수정 요청을 6f 의 규칙대로 철회하고 (실패는 경고), 7번으로 간다.
 *
 * 5. 판정. 판정은 오케스트레이터가 한다. 그 판정 자체는 여기서 다시 계산할 수 없어 결과 파일의 값
 *    (result.proposedVerdict)을 쓴다. 코드는 그 판정을 지금의 사실로 내리기만 한다 (올리지 않는다).
 *    그래서 결과 파일이 바뀌어도 설정이 허용하지 않은 승인·수정 요청, 일부만 리뷰한 승인, 버그 지적이 남은 승인은
 *    나가지 않는다.
 *    - summary.ts 의 settleVerdict 를 부른다. findings 는 result.findings, status 는 result.status,
 *      reviewersSucceeded 는 성공한 실행이 하나라도 있는 리뷰어(reviewer, rereview)의 수 (succeededReviewAgents),
 *      blockingPrevious 는 3번의 막는 이전 must 스레드의 지적 ID, config 는 base ref 의 설정이다.
 *      risk 는 결과 파일의 위험도(result.risk 의 level)다. 판정처럼 여기서 다시 계산할 수 없다.
 *      없으면 null 이고, 설정에 approveMaxRisk 가 있으면 승인하지 않는다.
 *      게시 판정이 result.verdict 와 다르면 로그에 남긴다. 오케스트레이터의 판정과 다르면 낮춘 이유(cap)를 남긴다.
 *    - 막는 이전 must 지적이 있으면 알림(previous_must_open)을 넣는다: 건수, 스레드 링크, 끝내는 방법.
 *      전체 리뷰에는 이전 지적의 판정 목록이 없어서, 이 알림이 없으면 새 지적 없이 판정이 막힌 이유가 보이지 않는다.
 *    - PR 의 head 가 리뷰한 커밋과 다르면 알림(head_moved)을 넣고, 판정이 approve 면 comment 로 낮춘다
 *      (cap 은 head_moved).
 *    - 본문에는 게시 판정과 낮춘 이유를 넘긴다. 이유의 우선순위는 denied(6f) > head_moved > settleVerdict 의 cap 이고,
 *      head_moved 와 denied 는 그 단계에서 판정이 실제로 바뀌었을 때만 쓴다.
 *
 * 6. 게시.
 *    a. 이 계정의 보류(PENDING) 리뷰가 남아 있으면 지운다 (이전 실행이 중간에 죽은 흔적).
 *    b. 줄에 달 지적(disposition 이 inline)을 현재 diff 와 다시 대조한다 (parsePatch, commentableRange).
 *       head 가 그대로일 때만 한다. 범위가 한 hunk 의 범위 안에 없으면 본문 목록으로 내린다(outside_current_diff).
 *       본문을 한 번 만들어 본다. 렌더가 실패하면 보류 리뷰를 만들기 전에 멈춘다.
 *    c. 보류 리뷰를 만든다 (commitSha 는 리뷰한 커밋).
 *    d. disposition 이 inline, file 인 지적을 compareFindings 순으로 하나씩 붙인다.
 *       코멘트에는 그 지적에 묶인 지적(dropped(duplicate) 이고 duplicateOf 가 그 지적인 것)을 함께 적는다.
 *       GitHubRejectedError 면 그 지적을 본문 목록으로 내리고(comment_rejected) 알림(comment_rejected)을 넣는다.
 *    e. 답글을 붙인다. 대상은 판정 중 status 가 unresolved 이고 note 가 비어 있지 않으며,
 *       이 계정의 스레드이고 아직 끝나지 않은 것(isPending: 열려 있거나, 작성자가 스스로 닫은 must) 가운데
 *       새로 할 말이 있는 것이다 (previous.ts 의 shouldReply: 다른 사람이 답글을 달았거나, 지난 리뷰 이후
 *       그 파일이 바뀌었거나, 작성자가 닫은 must 에 아직 답글을 단 적이 없다).
 *       아무 일도 없던 스레드에는 달지 않는다. 같은 답글이 회차마다 쌓이기 때문이다.
 *       작성자가 닫은 스레드에도 답글을 다는 것은, 닫힌 스레드가 왜 아직 막는지 그 자리에서 알리기 위해서다.
 *       끝나지 않은 스레드를 다시 열지는 않는다. 본문은 renderThreadReply(note).
 *    f. 제출한다. COMMENT 를 제출하기 직전에, 이 계정의 리뷰 중 state 가 APPROVED 나 CHANGES_REQUESTED 인 것을
 *       철회한다(dismissReview). COMMENT 리뷰로는 예전 승인·수정 요청이 지워지지 않기 때문이다.
 *       단 막는 지적이 1건 이상이면 CHANGES_REQUESTED 는 거두지 않고 알림(changes_requested_kept)을 넣는다.
 *       버그가 남아 있는 동안 모델의 판정 하나(또는 재리뷰 실패)로 수정 요청 게이트가 풀리지 않게 한다.
 *       제출보다 먼저 하는 것은, 철회가 거부됐을 때 본문에 알리기 위해서다(dismiss_denied).
 *       철회 뒤 제출이 실패하면 예전 판정만 사라진 상태가 되지만, 낡은 판정이 남는 것보다 안전하다.
 *       (이번 판정이 approve 나 request_changes 면 GitHub 가 이 계정의 상태를 새 판정으로 바꾸므로 철회하지 않는다.)
 *       - 제출이 GitHubRejectedError 로 거부됐고 event 가 COMMENT 가 아니었으면, 알림(verdict_denied)을 넣고
 *         낮춘 이유를 denied 로 해 다시 렌더한 본문으로 COMMENT 를 다시 제출한다 (저장소 설정이 Actions 의 승인을 막은 경우 등).
 *       - 그 밖의 오류로 실패하면, 리뷰 목록을 다시 조회한다. 같은 run 마커의 제출된 리뷰가 있으면
 *         (요청은 처리됐고 응답만 잃었다) 성공으로 본다.
 *    c 뒤의 어느 곳에서든 (d 의 GitHubRejectedError 는 빼고) 실패하면 보류 리뷰를 지우고 오류를 올려 보낸다.
 *    확인 조회가 실패해도 마찬가지다. 보류 리뷰를 지우다 실패해도 원래 오류를 올려 보낸다 (다음 실행의 a 가 지운다).
 *
 * 7. 스레드 닫기. 리뷰를 이번에 게시했든 이미 게시돼 있었든 한다. 여러 번 해도 결과가 같다.
 *    `rereview.resolveThreads` 가 켜져 있을 때, 다시 계산한 판정 중 settled 가 true 이고 이 계정의 스레드인 것을
 *    이 계정이 닫은 상태로 만든다.
 *    - 열려 있으면 닫는다.
 *    - 작성자가 스스로 닫은 must 스레드면 다시 열었다가 닫는다 (unresolveThread, resolveThread).
 *      닫은 계정이 작성자로 남으면 다음 회차에도 끝나지 않은 스레드로 다뤄져(isPending) 회차마다 다시 판정하고,
 *      에이전트가 한 번 빠뜨리는 것만으로 끝난 지적이 다시 판정을 막는다. 닫은 계정을 이 계정으로 바꿔
 *      끝났다는 사실을 GitHub 의 상태로 남긴다. 그 뒤 누가 다시 열거나 작성자가 되닫으면 닫은 계정이 바뀌어
 *      다시 판정 대상이 된다.
 *      이 계정이 PR 작성자면 하지 않는다 (닫은 계정을 바꿔도 작성자다).
 *    - 그 밖의 닫힌 스레드(작성자가 아닌 계정이 닫았다)는 건드리지 않는다.
 *    닫을 수 있는지 미리 가리지 않고 요청을 보낸다. GitHubRejectedError 면 건너뛰고 경고한다
 *    (publish 잡에 `contents: write` 가 필요하다고 안내한다).
 *    GraphQL 의 viewerCanResolve 는 쓰지 않는다. Actions 토큰에서는 닫을 수 있는데도 false 로 읽힌 측정이 있다
 *    (https://github.com/alibaba/open-code-review/blob/main/examples/github_actions/README.md). 그 값으로 가리면 기본 토큰에서 스레드를 영영 닫지 못한다.
 *    다시 여는 요청이 거부되면 스레드는 그대로다. 연 뒤 닫는 요청이 거부되면 스레드가 열린 채 남는다.
 *    어느 쪽이든 다음 회차에 다시 판정한다.
 *
 * 8. 출력과 잡 요약을 쓴다. 잡 요약에는 게시 판정과 함께 오케스트레이터의 판정을 적는다.
 *
 * dryRun 이면 1~5 와 6b 까지 하고, 붙일 스레드·답글·본문·닫을 스레드·철회할 리뷰를 로그로 보여 준 뒤 끝낸다.
 */
export async function runPublish(
  deps: PublishDeps,
  options: PublishOptions,
): Promise<PublishResult> {
  const { host, reader, writer } = deps;

  // 1
  const result = await readResult(options);
  const pullRef = { ...options.repo, number: result.pr.number };

  // 2
  const [pr, reviews, remoteThreads, files, viewer] = await Promise.all([
    reader.getPullRequest(pullRef),
    reader.listReviews(pullRef),
    reader.listThreads(pullRef),
    reader.listFiles(pullRef),
    reader.viewerLogin(),
  ]);
  if (pr.state !== 'open') {
    host.notice(`PR #${pr.number} 이 열려 있지 않아 (${pr.state}) 게시하지 않습니다.`);
    return { ...EMPTY_COUNTS, status: 'skipped_closed', reviewUrl: null, verdict: 'comment' };
  }

  // 3
  const config = await readConfigFile(
    createApiTree(reader, options.repo, pr.baseSha),
    options.configDir,
  );
  const viewerLogin = normalizeLogin(viewer);
  const own = new Set([viewerLogin]);
  const bots = new Set([viewerLogin, ...config.identity.botLogins.map(normalizeLogin)]);
  const ownReviews = botReviewsOf(reviews, own);
  const botThreads = new Map(
    botThreadsOf(remoteThreads, bots, botReviewsOf(reviews, bots)).map((thread) => [
      thread.threadId,
      thread,
    ]),
  );
  const ownThreadIds = new Set(
    botThreadsOf(remoteThreads, own, ownReviews).map((thread) => thread.threadId),
  );
  /** 이 계정의 스레드면 그 스레드. 쓰기(닫기, 답글)는 이 계정의 스레드에만 한다. */
  const ownThread = (threadId: string): PreviousThread | null => {
    const thread = botThreads.get(threadId);
    return thread !== undefined && ownThreadIds.has(threadId) ? thread : null;
  };
  const strictMust = isStrictMust(config);
  const evidenceCandidates = strictMust
    ? result.previous.flatMap((outcome) => {
        const thread = botThreads.get(outcome.threadId);
        return thread !== undefined &&
          thread.marker.id === outcome.findingId &&
          thread.marker.severity === 'must' &&
          outcome.status === 'resolved' &&
          !thread.isOutdated
          ? [thread]
          : [];
      })
    : [];
  for (const threadId of await threadsWithChangedEvidence(
    reader,
    options.repo,
    evidenceCandidates,
    pr.headSha,
  )) {
    const thread = botThreads.get(threadId);
    if (thread !== undefined) botThreads.set(threadId, { ...thread, evidenceChanged: true });
  }
  const outcomes = verifyOutcomes(result.previous, botThreads, strictMust);
  const ignored = result.previous.length - outcomes.length;
  if (ignored > 0) {
    host.warning(`이 봇의 스레드를 가리키지 않는 이전 지적 판정 ${ignored}건을 무시합니다.`);
  }
  const shown: ResultBundle = { ...result, previous: outcomes };
  const notes: Note[] = [];
  if (!result.botLogins.some((login) => normalizeLogin(login) === viewerLogin)) {
    // 설정은 PR 의 base 브랜치에서 읽는다. base 가 기본 브랜치가 아니면(스택 PR) 기본 브랜치의 설정을 고쳐도
    // 이 PR 에는 적용되지 않는다. 어느 브랜치를 고쳐야 하는지 적는다.
    const stacked = pr.baseRef !== pr.defaultBranch;
    host.warning(
      `게시 계정 ${viewer} 가 prepare 가 본 봇 계정(${result.botLogins.join(', ') || '없음'})에 없습니다. ` +
        'prepare 가 이 계정의 이전 리뷰를 보지 못했을 수 있습니다. 설정의 identity.botLogins 에 이 계정을 넣으세요.' +
        (stacked
          ? ` 이 PR 은 base 브랜치 ${pr.baseRef} 의 설정을 씁니다. 기본 브랜치의 설정에 이미 넣었다면 ${pr.baseRef} 에 기본 브랜치(${pr.defaultBranch})를 머지하세요.`
          : ''),
    );
    notes.push({
      kind: 'bot_login_mismatch',
      message:
        `게시 계정 \`${viewer}\` 가 리뷰를 준비할 때 본 봇 계정에 없습니다. ` +
        '다음 리뷰가 이번 리뷰를 알아보지 못해 같은 지적을 다시 달 수 있습니다. ' +
        `설정의 \`identity.botLogins\` 에 \`${viewer}\` 를 넣으세요.` +
        (stacked
          ? ` 이 PR 은 base 브랜치 \`${pr.baseRef}\` 의 설정을 씁니다. 기본 브랜치의 설정에 이미 넣었다면 \`${pr.baseRef}\` 에 기본 브랜치(\`${pr.defaultBranch}\`)를 머지하세요.`
          : ''),
    });
  }
  // 끝난 스레드를 이 계정이 닫은 상태로 만든다. 열린 것은 닫고, 작성자가 스스로 닫은 must 는 다시 열었다 닫는다.
  // 닫혀 있는데 아직 끝나지 않은 것으로 다뤄지는 스레드는 작성자가 스스로 닫은 must 뿐이다 (isPending).
  // 이 계정이 PR 작성자면 닫은 계정을 바꿔도 여전히 작성자다. 회차마다 다시 열었다 닫는 일만 되풀이하므로 하지 않는다.
  const viewerIsAuthor = normalizeLogin(pr.author) === viewerLogin;
  const toResolve: ThreadToResolve[] = [];
  if (config.rereview.resolveThreads) {
    for (const outcome of outcomes) {
      const thread = outcome.settled ? ownThread(outcome.threadId) : null;
      if (thread === null) continue;
      if (!thread.isResolved) toResolve.push({ thread, reopenFirst: false });
      else if (isPending(thread, pr.author) && !viewerIsAuthor) {
        toResolve.push({ thread, reopenFirst: true });
      }
    }
  }
  const closing = new Set(toResolve.map(({ thread }) => thread.threadId));
  const replies = outcomes.flatMap((outcome): ThreadReply[] => {
    if (outcome.note.trim() === '') return [];
    const thread = ownThread(outcome.threadId);
    if (thread === null || !isPending(thread, pr.author)) return [];
    // 설명을 받아들여 지금 닫는 스레드에는 언제나 이유를 남긴다. 닫히므로 한 번뿐이다.
    if (outcome.status === 'accepted' && closing.has(thread.threadId)) {
      return [{ outcome, kind: 'accepted' }];
    }
    // 코드가 고쳐져 닫는 스레드에는 달지 않는다. 바뀐 코드가 근거다.
    if (outcome.settled && closing.has(thread.threadId)) return [];
    // 열어 두는 스레드에는 새로 할 말이 있을 때만 단다 (같은 답글이 회차마다 쌓이지 않게).
    if (!shouldReply(thread, { fileChanged: outcome.fileChanged, prAuthor: pr.author })) return [];
    if (outcome.status === 'unresolved') return [{ outcome, kind: 'unresolved' }];
    // 에이전트는 끝났다고 봤지만 닫지 않는 경우다.
    // 끝난 것으로 치는데 닫지 않는 것(resolveThreads 가 꺼짐, 게시 계정이 작성자)에는 사람을 부르지 않는다.
    if (outcome.settled) {
      return outcome.status === 'accepted' ? [{ outcome, kind: 'accepted' }] : [];
    }
    return [
      {
        outcome,
        kind: outcome.status === 'accepted' ? 'accepted_needs_human' : 'resolved_needs_human',
      },
    ];
  });
  const writes: Writes = {
    host,
    writer,
    dryRun: options.dryRun,
  };
  const blockingPrevious = unresolvedPreviousMust([...botThreads.values()], outcomes, pr.author);
  const blocking =
    result.findings.filter(
      (finding) => finding.severity === 'must' && finding.disposition !== 'dropped',
    ).length + blockingPrevious.length;
  const proposed = result.proposedVerdict;

  // 4
  const existing = ownReviews.find((review) => review.marker.run === result.runId);
  if (existing !== undefined) {
    const verdict = verdictOfState(existing.state);
    host.info(
      `실행 ${result.runId} 의 리뷰가 이미 있습니다 (${existing.url}). 다시 게시하지 않습니다.`,
    );
    const earlier = ownReviews.filter(
      (review) =>
        review.reviewId !== existing.reviewId &&
        Date.parse(review.submittedAt) < Date.parse(existing.submittedAt),
    );
    const { dismiss, kept } = toDismiss(verdict, earlier, blocking);
    if (kept.length > 0) host.info(keptLog(blocking));
    const { dismissed } = await dismissReviews(writes, dismiss);
    return finish(
      host,
      {
        status: options.dryRun ? 'dry_run' : 'already_published',
        reviewUrl: existing.url,
        verdict,
        inline: 0,
        file: 0,
        listed: 0,
        resolved: await resolveThreads(writes, toResolve),
        dismissed,
      },
      { proposed, cap: null, lowered: [] },
    );
  }

  // 5
  const reviewersSucceeded = succeededReviewAgents(result.agents).length;
  const settled = settleVerdict({
    proposed,
    findings: result.findings,
    blockingPrevious: blockingPrevious.map((thread) => thread.marker.id),
    status: result.status,
    reviewersSucceeded,
    risk: result.risk?.level ?? null,
    config,
  });
  let verdict = settled.verdict;
  let cap: ReviewBodyInput['cap'] = settled.cap;
  if (blockingPrevious.length > 0) {
    notes.push({ kind: 'previous_must_open', message: renderPreviousMustNote(blockingPrevious) });
  }
  const headMoved = pr.headSha !== result.pr.headSha;
  if (headMoved) {
    if (verdict === 'approve') {
      verdict = 'comment';
      cap = 'head_moved';
    }
    notes.push({
      kind: 'head_moved',
      message: `리뷰하는 동안 새 커밋 ${pr.headSha.slice(0, 7)} 이 올라옴. 이 리뷰는 ${result.pr.headSha.slice(0, 7)} 까지만 봄.`,
    });
  }
  if (verdict !== result.verdict) {
    host.info(`게시 판정이 결과 파일의 판정과 다릅니다: 결과 파일 ${result.verdict} → ${verdict}.`);
  }
  if (cap !== null) {
    host.info(
      `오케스트레이터의 판정 ${proposed ?? '없음'} 을 ${verdict} 로 게시합니다 (이유: ${cap}).`,
    );
  }

  // 6b
  const plan = planThreads(result.findings, headMoved ? null : files);
  const listed = [...plan.listed];
  const lowered = [...plan.lowered];
  const merged = mergedInto(result.findings);
  const commentOf = (finding: FinalFinding) =>
    renderFindingComment(finding, merged.get(finding.id) ?? []);
  const render = () =>
    renderReviewBody({
      result: shown,
      verdict,
      cap,
      extraNotes: notes,
      listedFindings: sortFindings(listed),
      runUrl: options.runUrl,
    });

  let dismissed: number | null = null;
  /** 6f 의 철회. COMMENT 를 처음 제출하기 직전에 한 번만 한다. */
  const dismissBeforeComment = async () => {
    if (dismissed !== null) return;
    const { dismiss, kept } = toDismiss('comment', ownReviews, blocking);
    if (kept.length > 0) {
      host.info(keptLog(blocking));
      notes.push({ kind: 'changes_requested_kept', message: keptMessage(blocking) });
    }
    const outcome = await dismissReviews(writes, dismiss);
    dismissed = outcome.dismissed;
    if (outcome.denied > 0) {
      notes.push({
        kind: 'dismiss_denied',
        message:
          '예전에 남긴 승인이나 수정 요청을 거두지 못함. 그 리뷰는 아직 유효함. 저장소 관리자가 직접 철회해야 함.',
      });
    }
  };

  if (options.dryRun) {
    for (const { finding, target } of plan.threads) {
      host.info(`[dry-run] 스레드 ${describeTarget(finding, target)}\n${commentOf(finding)}`);
    }
    for (const { outcome, kind } of replies) {
      host.info(`[dry-run] 답글 ${outcome.threadId}\n${renderThreadReply(outcome.note, kind)}`);
    }
    if (verdict === 'comment') await dismissBeforeComment();
    host.info(
      `[dry-run] 오케스트레이터 판정 ${proposed === null ? '없음' : EVENT[proposed]}, ` +
        `게시 판정 ${EVENT[verdict]}${cap === null ? '' : ` (이유: ${cap})`}`,
    );
    host.info(`[dry-run] 리뷰 ${EVENT[verdict]}\n${render()}`);
    return finish(
      host,
      {
        status: 'dry_run',
        reviewUrl: null,
        verdict,
        ...countThreads(plan.threads),
        listed: listed.length,
        resolved: await resolveThreads(writes, toResolve),
        dismissed: dismissed ?? 0,
      },
      { proposed, cap, lowered },
    );
  }

  // 6a
  for (const review of reviews) {
    if (review.state === 'PENDING' && normalizeLogin(review.author) === viewerLogin) {
      host.info(`지난 실행이 남긴 보류 리뷰 ${review.id} 를 지웁니다.`);
      await writer.deleteReview(review.id);
    }
  }
  // 보류 리뷰를 만든 뒤에 렌더가 실패하면 보류 리뷰가 남는다. 먼저 만들어 본다.
  render();

  // 6c
  const { reviewId } = await writer.createPendingReview({
    pullRequestId: pr.nodeId,
    commitSha: result.pr.headSha,
  });

  const posted: PlannedThread[] = [];
  const submit = async (event: ReviewEvent): Promise<string> => {
    if (event === 'COMMENT') await dismissBeforeComment();
    const body = render();
    try {
      return (await writer.submitReview({ reviewId, event, body })).url;
    } catch (error) {
      if (error instanceof GitHubRejectedError) throw error;
      // 요청은 처리됐는데 응답만 잃었을 수 있다. 다시 보내지 않고 실제로 올라갔는지 본다.
      const again = botReviewsOf(await reader.listReviews(pullRef), own);
      const found = again.find((review) => review.marker.run === result.runId);
      if (found === undefined) throw error;
      host.warning(`제출 응답을 받지 못했지만 리뷰가 올라가 있습니다: ${messageOf(error)}`);
      return found.url;
    }
  };

  let reviewUrl: string;
  try {
    // 6d
    let rejected = 0;
    for (const planned of plan.threads) {
      try {
        await writer.addThread({
          reviewId,
          path: planned.path,
          body: commentOf(planned.finding),
          target: planned.target,
        });
        posted.push(planned);
      } catch (error) {
        // 거부의 종류와 상관없이 그 스레드는 달 수 없다. 본문 목록으로 내린다.
        if (!(error instanceof GitHubRejectedError)) throw error;
        host.warning(
          `GitHub 가 ${describeTarget(planned.finding, planned.target)} 의 코멘트를 받지 않았습니다: ${error.message}`,
        );
        listed.push(lower(planned.finding, 'comment_rejected'));
        lowered.push({ id: planned.finding.id, reason: 'comment_rejected' });
        rejected += 1;
      }
    }
    if (rejected > 0) {
      notes.push({
        kind: 'comment_rejected',
        message: `GitHub 가 받지 않은 코멘트 ${rejected}건을 본문 목록으로 옮겼습니다.`,
      });
    }

    // 6e
    for (const { outcome, kind } of replies) {
      try {
        await writer.addReply({
          reviewId,
          threadId: outcome.threadId,
          body: renderThreadReply(outcome.note, kind),
        });
      } catch (error) {
        if (!(error instanceof GitHubRejectedError)) throw error;
        host.warning(`스레드 ${outcome.threadId} 에 답글을 달지 못했습니다: ${error.message}`);
      }
    }

    // 6f
    try {
      reviewUrl = await submit(EVENT[verdict]);
    } catch (error) {
      if (!(error instanceof GitHubRejectedError) || verdict === 'comment') throw error;
      host.warning(
        `${EVENT[verdict]} 제출이 거부됐습니다. COMMENT 로 다시 제출합니다: ${error.message}`,
      );
      notes.push({
        kind: 'verdict_denied',
        message: `${VERDICT_LABEL[verdict]} 판정이 거부돼 코멘트로 게시했습니다. 저장소 설정이 Actions 의 PR 승인을 막고 있을 수 있습니다.`,
      });
      verdict = 'comment';
      cap = 'denied';
      reviewUrl = await submit('COMMENT');
    }
  } catch (error) {
    try {
      await writer.deleteReview(reviewId);
    } catch (cleanup) {
      // 원래 오류를 올려 보내는 것이 먼저다. 남은 보류 리뷰는 다음 실행의 6a 가 지운다.
      host.warning(`보류 리뷰 ${reviewId} 를 지우지 못했습니다: ${messageOf(cleanup)}`);
    }
    throw error;
  }
  host.info(`리뷰를 게시했습니다: ${reviewUrl}`);

  // 7
  return finish(
    host,
    {
      status: 'published',
      reviewUrl,
      verdict,
      ...countThreads(posted),
      listed: listed.length,
      resolved: await resolveThreads(writes, toResolve),
      dismissed: dismissed ?? 0,
    },
    { proposed, cap, lowered },
  );
}

const EVENT: Readonly<Record<Verdict, ReviewEvent>> = {
  approve: 'APPROVE',
  request_changes: 'REQUEST_CHANGES',
  comment: 'COMMENT',
};

const EMPTY_COUNTS = { inline: 0, file: 0, listed: 0, resolved: 0, dismissed: 0 } as const;

type PlannedThread = { finding: FinalFinding; path: string; target: ThreadTarget };
/** 재리뷰가 이전 지적의 스레드에 달 답글 하나. */
type ThreadReply = { outcome: PreviousOutcome; kind: ThreadReplyKind };
/** 게시 단계가 본문 목록으로 내린 지적. 잡 요약에 적는다. */
type Lowered = { id: string; reason: DispositionReason };

async function readResult(options: PublishOptions): Promise<ResultBundle> {
  const source = options.result;
  // 오류 메시지에 쓸 이름.
  const file =
    source.from === 'dir' ? path.join(source.dir, WORK_FILES.result) : 'result-data 입력';
  const invalid = (message: string) => new UserError('E_BUNDLE_INVALID', message);
  let text: string;
  if (source.from === 'data') {
    text = source.json;
  } else {
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw invalid(
        `${file} 이 없습니다. review 잡의 result-data 출력을 result-data 입력으로 넘기거나, ` +
          '결과 아티팩트를 result-dir 에 내려받았는지 확인하세요.',
      );
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw invalid(`${file} 이 JSON 이 아닙니다 (${messageOf(error)}). review 잡을 다시 돌리세요.`);
  }
  const parsed = ResultBundleSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `- ${issue.path.join('.') || '(최상위)'}: ${issue.message}`);
    throw invalid(
      `${file} 이 형식에 맞지 않습니다.\n${issues.join('\n')}\n같은 버전의 액션으로 review 잡을 다시 돌리세요.`,
    );
  }
  const result = parsed.data;
  if (!sameRepo(result.repo, options.repo)) {
    throw invalid(
      `결과의 저장소 ${result.repo.owner}/${result.repo.name} 가 이 워크플로의 저장소 ${options.repo.owner}/${options.repo.name} 와 다릅니다. 게시하지 않습니다.`,
    );
  }
  if (options.prNumber !== result.pr.number) {
    throw invalid(
      `결과의 PR #${result.pr.number} 가 이 워크플로의 PR #${options.prNumber} 와 다릅니다. 게시하지 않습니다.`,
    );
  }
  return result;
}

function sameRepo(a: RepoRef, b: RepoRef): boolean {
  // GitHub 의 저장소 이름은 대소문자를 가리지 않는다.
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/**
 * 결과 파일의 판정 중 이 봇의 스레드를 가리키고 지적 ID 가 맞는 것만 남긴다 (스레드마다 첫 판정).
 * 판정의 status 와 note 만 결과 파일의 것이다. 나머지는 지금 조회한 스레드에서 얻고 settled 는 다시 계산한다.
 * must 를 엄격하게 볼지는 base ref 의 설정에서 온다 (isStrictMust).
 */
function verifyOutcomes(
  outcomes: readonly PreviousOutcome[],
  threads: ReadonlyMap<string, PreviousThread>,
  strictMust: boolean,
): PreviousOutcome[] {
  const seen = new Set<string>();
  return outcomes.flatMap((outcome) => {
    const thread = threads.get(outcome.threadId);
    if (thread === undefined || thread.marker.id !== outcome.findingId) return [];
    if (seen.has(outcome.threadId)) return [];
    seen.add(outcome.threadId);
    const severity = thread.marker.severity;
    return [
      {
        ...outcome,
        severity,
        title: thread.title,
        url: thread.url,
        settled: isSettled({
          status: outcome.status,
          severity,
          isOutdated: thread.isOutdated,
          evidenceChanged: thread.evidenceChanged,
          strictMust,
        }),
      },
    ];
  });
}

/** 게시 단계가 본문 목록으로 내린 지적. 렌더가 이유를 dispositionReason 으로 적는다. */
function lower(finding: FinalFinding, reason: DispositionReason): FinalFinding {
  return { ...finding, disposition: 'summary', dispositionReason: reason };
}

/**
 * 붙일 스레드와 본문 목록으로 갈 지적을 나눈다. files 가 null 이면 (head 가 바뀜) 줄을 다시 대조하지 않는다.
 * inline 은 줄 앵커가 지금 diff 의 한 hunk 안에 통째로 들어갈 때만 줄에 단다.
 * lowered 는 listed 중 게시 단계가 내린 것이다.
 */
function planThreads(
  findings: readonly FinalFinding[],
  files: readonly RemoteFile[] | null,
): { threads: PlannedThread[]; listed: FinalFinding[]; lowered: Lowered[] } {
  const threads: PlannedThread[] = [];
  const listed: FinalFinding[] = [];
  const lowered: Lowered[] = [];
  const down = (finding: FinalFinding, reason: DispositionReason) => {
    listed.push(lower(finding, reason));
    lowered.push({ id: finding.id, reason });
  };
  for (const finding of [...findings].sort(compareFindings)) {
    const { anchor } = finding;
    if (finding.disposition === 'summary') listed.push(finding);
    else if (finding.disposition === 'inline') {
      if (anchor.kind !== 'line') down(finding, 'unanchored');
      else if (files !== null && !fitsCurrentDiff(anchor, files))
        down(finding, 'outside_current_diff');
      else {
        threads.push({
          finding,
          path: anchor.path,
          target: {
            kind: 'line',
            side: anchor.side,
            line: anchor.line,
            startLine: anchor.startLine === anchor.line ? null : anchor.startLine,
          },
        });
      }
    } else if (finding.disposition === 'file') {
      if (anchor.kind === 'none') down(finding, 'unanchored');
      else threads.push({ finding, path: anchor.path, target: { kind: 'file' } });
    }
  }
  return { threads, listed, lowered };
}

function fitsCurrentDiff(
  anchor: Extract<FinalFinding['anchor'], { kind: 'line' }>,
  files: readonly RemoteFile[],
): boolean {
  const patch = files.find((file) => file.path === anchor.path)?.patch ?? null;
  if (patch === null || anchor.startLine > anchor.line) return false;
  return parsePatch(patch).some((hunk) => {
    const range = commentableRange(hunk, anchor.side);
    return range !== null && range.start <= anchor.startLine && anchor.line <= range.end;
  });
}

/**
 * 이번 판정이 comment 일 때 철회할 이 계정의 리뷰와 남길 수정 요청. 승인·수정 요청은 COMMENT 로 지워지지 않는다.
 * 막는 지적이 1건 이상이면 수정 요청은 거두지 않는다 (kept). 승인은 언제나 철회한다.
 * 판정이 approve 나 request_changes 면 GitHub 가 이 계정의 상태를 새 판정으로 바꾸므로 둘 다 비어 있다.
 */
function toDismiss(
  verdict: Verdict,
  earlier: readonly PreviousReview[],
  blocking: number,
): { dismiss: PreviousReview[]; kept: PreviousReview[] } {
  if (verdict !== 'comment') return { dismiss: [], kept: [] };
  const kept = blocking > 0 ? earlier.filter((review) => review.state === 'CHANGES_REQUESTED') : [];
  const dismiss = earlier.filter(
    (review) =>
      review.state === 'APPROVED' || (review.state === 'CHANGES_REQUESTED' && blocking === 0),
  );
  return { dismiss, kept };
}

/** 로그에 남기는 같은 사실. 리뷰 본문의 문장(keptMessage)과 따로 둔다. */
function keptLog(blocking: number): string {
  return `끝나지 않은 버그 지적이 ${blocking}건 있어 이 봇의 예전 수정 요청을 거두지 않았습니다.`;
}

function keptMessage(blocking: number): string {
  return `끝나지 않은 버그 지적이 ${blocking}건 있어 예전에 남긴 수정 요청을 그대로 둠.`;
}

function verdictOfState(state: string): Verdict {
  if (state === 'APPROVED') return 'approve';
  if (state === 'CHANGES_REQUESTED') return 'request_changes';
  return 'comment';
}

type Writes = {
  host: Host;
  writer: GitHubWriter;
  dryRun: boolean;
};

/** 리뷰를 철회한다. 거부된 것은 경고하고 denied 로 센다. */
async function dismissReviews(
  writes: Writes,
  reviews: readonly PreviousReview[],
): Promise<{ dismissed: number; denied: number }> {
  const { host, writer } = writes;
  if (writes.dryRun) {
    for (const review of reviews)
      host.info(`[dry-run] 리뷰 철회 ${review.reviewId} (${review.state}, ${review.url})`);
    return { dismissed: reviews.length, denied: 0 };
  }
  let dismissed = 0;
  let denied = 0;
  for (const review of reviews) {
    try {
      await writer.dismissReview({
        reviewId: review.reviewId,
        message: '새 AI 코드 리뷰가 코멘트로 올라와 이전 판정을 거둠.',
      });
      dismissed += 1;
    } catch (error) {
      if (!(error instanceof GitHubRejectedError)) throw error;
      host.warning(`이전 리뷰 ${review.url} 를 철회하지 못했습니다: ${error.message}`);
      denied += 1;
    }
  }
  return { dismissed, denied };
}

/** 닫을 스레드. reopenFirst 면 작성자가 스스로 닫아 둔 것이라 다시 열었다가 닫는다. */
type ThreadToResolve = { thread: PreviousThread; reopenFirst: boolean };

/** 7번. 끝난 스레드를 이 계정이 닫은 상태로 만든다. 여러 번 해도 결과가 같다. 닫은 수를 돌려준다. */
async function resolveThreads(
  writes: Writes,
  threads: readonly ThreadToResolve[],
): Promise<number> {
  const { host, writer } = writes;
  if (writes.dryRun) {
    for (const { thread, reopenFirst } of threads) {
      host.info(
        `[dry-run] 스레드 ${reopenFirst ? '다시 열고 닫기' : '닫기'} ${thread.threadId} (${thread.url})`,
      );
    }
    return threads.length;
  }
  const permissionHint = 'publish 잡에 contents: write 권한이 필요합니다.';
  let resolved = 0;
  for (const { thread, reopenFirst } of threads) {
    if (reopenFirst) {
      try {
        await writer.unresolveThread(thread.threadId);
      } catch (error) {
        if (!(error instanceof GitHubRejectedError)) throw error;
        host.warning(
          `작성자가 닫은 스레드 ${thread.url} 를 이 계정이 닫은 것으로 바꾸지 못했습니다: ${error.message}. ` +
            `다음 리뷰에서 이 지적을 다시 판정합니다. ${permissionHint}`,
        );
        continue;
      }
    }
    try {
      await writer.resolveThread(thread.threadId);
      resolved += 1;
    } catch (error) {
      if (!(error instanceof GitHubRejectedError)) throw error;
      host.warning(
        `스레드 ${thread.url} 를 닫지 못했습니다: ${error.message}. ${permissionHint}` +
          (reopenFirst ? ' 작성자가 닫아 둔 스레드를 다시 연 상태로 남았습니다.' : ''),
      );
    }
  }
  return resolved;
}

function countThreads(threads: readonly PlannedThread[]): { inline: number; file: number } {
  const inline = threads.filter((thread) => thread.target.kind === 'line').length;
  return { inline, file: threads.length - inline };
}

function sortFindings(findings: readonly FinalFinding[]): FinalFinding[] {
  return [...findings].sort(compareFindings);
}

function describeTarget(finding: FinalFinding, target: ThreadTarget): string {
  const where =
    target.kind === 'file'
      ? '파일 단위'
      : `${target.side} L${target.startLine === null ? '' : `${target.startLine}-L`}${target.line}`;
  return `${finding.id} ${JSON.stringify(finding.anchor.kind === 'none' ? '' : finding.anchor.path)} ${where}`;
}

/** 8번. 잡 요약을 쓰고 결과를 돌려준다. */
async function finish(
  host: Host,
  result: PublishResult,
  extra: {
    /** 오케스트레이터의 판정. 판정하지 못했으면 null. */
    proposed: Verdict | null;
    /** 게시 판정이 오케스트레이터의 판정보다 낮은 이유. 모르거나 낮추지 않았으면 null. */
    cap: ReviewBodyInput['cap'];
    lowered: readonly Lowered[];
  },
): Promise<PublishResult> {
  const { proposed, cap, lowered } = extra;
  const lines = [
    '### AI 코드 리뷰 게시',
    '',
    `- 상태: ${result.status}`,
    `- 리뷰: ${result.reviewUrl === null ? '없음' : `[링크](${result.reviewUrl})`}`,
    `- 판정: ${VERDICT_LABEL[result.verdict]}${cap === null ? '' : ` (낮춘 이유: \`${cap}\`)`}`,
    `- 오케스트레이터 판정: ${proposed === null ? '없음 (판정하지 못함)' : VERDICT_LABEL[proposed]}`,
    `- 줄 코멘트 ${result.inline}건, 파일 코멘트 ${result.file}건, 본문 목록 ${result.listed}건`,
    `- 닫은 스레드 ${result.resolved}건, 철회한 리뷰 ${result.dismissed}건`,
  ];
  if (lowered.length > 0) {
    lines.push('', '본문 목록으로 내린 지적:', '');
    for (const { id, reason } of lowered)
      lines.push(`- \`${id}\`: ${DISPOSITION_REASON_LABEL[reason]}`);
  }
  await host.appendSummary(lines.join('\n'));
  return result;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
