import type { RereviewOutput } from './schema/agent-io.ts';
import type { PreviousOutcome, PreviousReview, PreviousThread } from './schema/bundle.ts';
import { normalizeLogin, type PreviousStatus, type Severity } from './schema/common.ts';

/**
 * 이전 지적이 끝났는지 정하는 규칙. 모두 순수 함수다.
 *
 * 에이전트의 판정은 PR 작성자의 답글(신뢰할 수 없는 입력)에 영향을 받는다. 작성자가 스레드를 닫는 것도 작성자의 말이다.
 * 판정이 머지를 막거나 여는 데 쓰이면 그 말만으로 must(버그) 지적이 끝나서는 안 된다. 그때는 must 를 엄격하게 본다
 * (isStrictMust). 판정이 코멘트뿐이면 막을 것이 없으므로 에이전트의 판정에 맡긴다: 답글의 설명을 받아들이면 닫는다.
 *
 * must 를 엄격하게 볼 때, must 지적은 둘 중 하나일 때만 끝난 것으로 본다.
 * - 에이전트가 해결됐다고 판정했고, 코드가 바뀌었다는 사실이 있다 (isSettled). GitHub 가 그 줄이 바뀌었다고 알려 주거나,
 *   지적의 근거로 든 위치의 줄이 지적을 단 뒤에 바뀌었다 (core/evidence.ts).
 *   이렇게 끝난 스레드는 게시 단계가 이 봇이 닫은 상태로 만든다 (작성자가 닫아 둔 것은 다시 열었다가 닫는다).
 *   `rereview.resolveThreads` 가 켜져 있고 게시 계정이 PR 작성자가 아닐 때만 그렇게 한다.
 * - 작성자가 아닌 계정이 스레드를 닫았다.
 *
 * 끝났는지를 따로 적어 두지 않는다. 스레드가 닫혀 있는지와 누가 닫았는지가 곧 상태다. 그래서 끝난 뒤에
 * 누가 다시 열거나 작성자가 되닫으면, 그 스레드는 다시 끝나지 않은 것이 된다.
 */

/**
 * must 지적을 엄격하게 볼지 (`rereview.mustSettlement`).
 * - strict: 언제나 엄격하게 본다.
 * - agent : 에이전트의 판정에 맡긴다.
 * - auto  : 판정이 게이트로 쓰이면 엄격하게 본다. 승인(`verdict.approve`)이나 수정 요청(`verdict.requestChanges`)이
 *           켜져 있으면, 작성자의 답글 하나로 막는 지적이 풀리거나 승인이 나가서는 안 된다.
 *           둘 다 꺼져 있으면 판정은 언제나 코멘트다. 풀릴 게이트가 없으므로 에이전트에 맡긴다.
 */
export function isStrictMust(config: {
  rereview: { mustSettlement: 'auto' | 'agent' | 'strict' };
  verdict: { approve: boolean; requestChanges: boolean };
}): boolean {
  const policy = config.rereview.mustSettlement;
  if (policy !== 'auto') return policy === 'strict';
  return config.verdict.approve || config.verdict.requestChanges;
}

/**
 * 판정 하나로 지적이 끝났다고 볼지.
 *
 * - unresolved → false.
 * - must 가 아닌 지적, 그리고 must 를 엄격하게 보지 않을 때의 must 지적: resolved, accepted → true.
 * - must 를 엄격하게 볼 때(strictMust)의 must 지적:
 *   - accepted → false. 코드는 그대로이고 근거는 작성자의 설명뿐이다. 작성자가 아닌 사람이 스레드를 닫아야 한다.
 *   - resolved → 코드가 바뀌었다는 사실이 있을 때만 true. 둘 중 하나다.
 *     - 스레드가 outdated 다 (GitHub 가 그 줄이 바뀌었다고 알려 준다).
 *     - 근거 위치가 바뀌었다 (evidenceChanged). 지적의 근거 목록에 든 위치의 줄이 지적을 단 뒤에 바뀌었다.
 *       원인 파일이 PR 의 diff 에 없어 지적이 다른 줄에 달린 경우, 고치는 곳은 그 근거 위치다.
 *       그 파일의 아무 줄이 아니라 근거 범위 안의 줄이어야 한다 (core/evidence.ts 의 touchesEvidence).
 *     둘 다 아니면(답글만 있거나, 무관한 곳만 바뀜) 작성자가 아닌 사람이 닫는다.
 *
 * status 를 뺀 입력은 GitHub 와 base ref 의 설정에서 다시 읽을 수 있는 값이라, 게시 단계가 `result.json` 의
 * settled 를 믿지 않고 이 함수로 다시 계산한다.
 */
export function isSettled(input: {
  status: PreviousStatus;
  severity: Severity;
  isOutdated: boolean;
  evidenceChanged: boolean;
  strictMust: boolean;
}): boolean {
  if (input.status === 'unresolved') return false;
  if (input.severity !== 'must' || !input.strictMust) return true;
  return input.status === 'resolved' && (input.isOutdated || input.evidenceChanged);
}

/**
 * 모델의 판정을 이전 스레드와 짝지어 PreviousOutcome 목록으로 만든다. 결과는 threads 의 순서다.
 *
 * - threads 는 판정을 맡긴 스레드다 (threadsToRecheck 의 결과). 작성자가 스스로 닫은 must 스레드도 들어 있다.
 * - 스레드마다 judgements 에서 findingId 가 그 스레드의 지적 ID 와 같은 첫 항목을 쓴다.
 * - 짝이 없는 스레드는 status 가 unresolved 이고 note 가 빈 문자열이다 (모델이 빠뜨렸다).
 * - threads 에 없는 ID 의 판정은 버린다. 같은 ID 가 또 나오면 버린다.
 * - settled 는 isSettled 로 정한다 (심각도는 스레드 마커의 것, 근거 위치가 바뀌었는지는 스레드의 evidenceChanged).
 * - fileChanged 는 스레드의 파일이 changedPaths 에 있는지다. changedPaths 가 null 이면(모름) true 다.
 */
export function settlePrevious(input: {
  threads: readonly PreviousThread[];
  judgements: RereviewOutput['previous'];
  /** 지난 리뷰 이후 바뀐 파일의 경로. 알 수 없으면 null. */
  changedPaths: ReadonlySet<string> | null;
  /** must 지적을 엄격하게 볼지 (isStrictMust). */
  strictMust: boolean;
}): PreviousOutcome[] {
  return input.threads.map((thread) => {
    const judgement = input.judgements.find((item) => item.findingId === thread.marker.id);
    const status = judgement?.status ?? 'unresolved';
    return {
      findingId: thread.marker.id,
      threadId: thread.threadId,
      severity: thread.marker.severity,
      title: thread.title,
      url: thread.url,
      status,
      note: judgement?.note ?? '',
      settled: isSettled({
        status,
        severity: thread.marker.severity,
        isOutdated: thread.isOutdated,
        evidenceChanged: thread.evidenceChanged,
        strictMust: input.strictMust,
      }),
      fileChanged: input.changedPaths === null || input.changedPaths.has(thread.path),
    };
  });
}

/**
 * 끝나지 않은 스레드에 재리뷰의 답글("아직 남았다"와 그 근거)을 달 만한 일이 있었는지.
 *
 * 처음에는 끝나지 않은 스레드마다 회차마다 답글을 달았다. 실제 PR 에서 돌려 보니, 아무것도 바뀌지 않은
 * 스레드에 같은 답글이 회차마다 쌓였다. 새로 할 말이 있을 때만 단다. 다음 중 하나다.
 * - 이 봇의 마지막 코멘트 뒤에 다른 사람이 답글을 달았다. 대화에 답한다.
 * - 지난 리뷰 이후 그 파일이 바뀌었다. 고치려 했는데 남은 것이 있을 수 있다. 모르면 바뀐 것으로 본다.
 * - 작성자가 스스로 닫은 must 스레드인데 이 봇이 답글을 단 적이 없다. 닫힌 스레드가 왜 아직 막는지 한 번 알린다.
 * 달지 않은 스레드도 리뷰 본문의 이전 지적 목록에는 "미해결"로 나온다.
 */
export function shouldReply(
  thread: PreviousThread,
  input: { fileChanged: boolean; prAuthor: string },
): boolean {
  const last = thread.replies.at(-1);
  if (last !== undefined && !last.isBot) return true;
  if (input.fileChanged) return true;
  return isSelfResolvedMust(thread, input.prAuthor) && !thread.replies.some((reply) => reply.isBot);
}

/** 작성자가 스스로 닫은 must 스레드인지. 닫혔고, 닫은 계정이 PR 작성자다. */
export function isSelfResolvedMust(thread: PreviousThread, prAuthor: string): boolean {
  return (
    thread.marker.severity === 'must' &&
    thread.isResolved &&
    thread.resolvedBy !== null &&
    normalizeLogin(thread.resolvedBy) === normalizeLogin(prAuthor)
  );
}

/**
 * 아직 끝나지 않은 것으로 다루는 스레드인지. 열려 있거나, 작성자가 스스로 닫은 must 스레드다.
 *
 * 작성자는 자기 PR 의 must 지적을 혼자 끝낼 수 없다. 닫았다는 사실은 근거가 아니므로 열린 스레드와 똑같이 다룬다:
 * 재리뷰 에이전트에게 판정을 맡기고(threadsToRecheck), isSettled 일 때만 끝난다. 그 줄이 바뀌었는지(outdated)는
 * 여기서 보지 않는다. 닫은 뒤 그 줄을 조금 바꾸는 것만으로 끝나면, 닫지 않은 경우보다 쉬운 길이 된다.
 * 작성자가 아닌 계정이 닫은 스레드는 끝난 것이다. 이 봇이 닫은 것도 그렇다 (게시 단계가 끝난 스레드를 닫는다).
 * 단, 이 봇의 계정이 PR 작성자면 봇이 닫은 스레드도 작성자가 닫은 것으로 보인다. 닫은 계정으로는 가릴 수 없어
 * 그 PR 의 must 지적은 회차마다 다시 판정한다.
 * 닫은 계정을 모르는 스레드(resolvedBy 가 null)도 끝난 것이다.
 */
export function isPending(thread: PreviousThread, prAuthor: string): boolean {
  return !thread.isResolved || isSelfResolvedMust(thread, prAuthor);
}

/**
 * 판정을 막는 이전 must 지적의 스레드. threads 의 순서다.
 *
 * threads (이 봇의 모든 이전 스레드) 중 심각도가 must 이고 isPending 인 것.
 * 단, outcomes 에 settled 가 true 인 판정이 있으면 뺀다.
 */
export function unresolvedPreviousMust(
  threads: readonly PreviousThread[],
  outcomes: readonly PreviousOutcome[],
  prAuthor: string,
): PreviousThread[] {
  const settled = new Set(
    outcomes.filter((outcome) => outcome.settled).map((outcome) => outcome.threadId),
  );
  return threads.filter(
    (thread) =>
      thread.marker.severity === 'must' &&
      isPending(thread, prAuthor) &&
      !settled.has(thread.threadId),
  );
}

/**
 * 판정을 막는 이전 must 지적 중 작성자가 스스로 닫은 것 (unresolvedPreviousMust 의 부분집합).
 * 닫힌 스레드가 왜 아직 막는지 요약에서 알리고, 다른 사람의 확인을 요청하는 데 쓴다.
 */
export function selfResolvedMust(
  threads: readonly PreviousThread[],
  outcomes: readonly PreviousOutcome[],
  prAuthor: string,
): PreviousThread[] {
  return unresolvedPreviousMust(threads, outcomes, prAuthor).filter((thread) =>
    isSelfResolvedMust(thread, prAuthor),
  );
}

/**
 * 사람의 확인이 필요한 판정. 에이전트는 resolved 나 accepted 로 봤지만 settled 가 아닌 것이다
 * (must 지적이고 근거가 약하다). 요약의 "사람 리뷰 권장"에 쓴다.
 */
export function outcomesNeedingHuman(outcomes: readonly PreviousOutcome[]): PreviousOutcome[] {
  return outcomes.filter((outcome) => outcome.status !== 'unresolved' && !outcome.settled);
}

/**
 * 재리뷰가 다시 보지 않는 이전 지적: 본문 목록으로만 알려 스레드가 없는 것. 지적 ID 와 심각도.
 *
 * 마지막 전체 리뷰부터 그 뒤의 리뷰까지의 목록 마커를 모은다. 전체 리뷰는 리뷰어를 PR 전체에 다시 돌리므로
 * 그보다 앞의 목록은 다시 본 것으로 친다. 스레드가 있는 지적(뒤 회차에서 줄에 달린 것)은 재리뷰가 보므로 뺀다.
 * reviews 는 제출 시각순이다 (bot-history.ts 의 botReviewsOf).
 */
export function uncheckedListed(
  reviews: readonly PreviousReview[],
  threads: readonly PreviousThread[],
): Map<string, Severity> {
  const lastFull = reviews.findLastIndex((review) => review.marker.mode === 'full');
  const threaded = new Set(threads.map((thread) => thread.marker.id));
  const unchecked = new Map<string, Severity>();
  for (const review of reviews.slice(Math.max(lastFull, 0))) {
    for (const [id, severity] of Object.entries(review.listed)) {
      if (!threaded.has(id)) unchecked.set(id, severity);
    }
  }
  return unchecked;
}
