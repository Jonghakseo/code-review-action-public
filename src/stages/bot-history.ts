import { parseEvidenceLocation } from '../core/evidence.ts';
import {
  parseFindingMarker,
  parseListedMarker,
  parseReviewMarker,
  removeMarkers,
} from '../core/marker.ts';
import { parseFindingComment, parseFindingEvidence } from '../core/render.ts';
import type { PreviousReview, PreviousThread } from '../core/schema/bundle.ts';
import { normalizeLogin } from '../core/schema/common.ts';
import type { RemoteReview, RemoteThread } from '../github/types.ts';

/**
 * 이 봇이 남긴 리뷰와 스레드를 가려낸다. prepare 와 publish 가 같은 규칙을 쓴다.
 * 봇 계정은 normalizeLogin 을 거친 로그인 집합으로 받는다.
 * 작성자만으로는 가리지 않는다. 같은 계정(`github-actions`)을 다른 워크플로도 쓰기 때문에 마커가 있어야 이 봇의 것이다.
 */

/** 제출됐고, 작성자가 봇 계정이고, 본문 끝에 리뷰 마커가 있는 리뷰. 제출 시각순. */
export function botReviewsOf(
  reviews: readonly RemoteReview[],
  botLogins: ReadonlySet<string>,
): PreviousReview[] {
  const result: PreviousReview[] = [];
  for (const review of reviews) {
    if (review.state === 'PENDING' || review.submittedAt === null) continue;
    if (!botLogins.has(normalizeLogin(review.author))) continue;
    const marker = parseReviewMarker(review.body);
    if (marker === null) continue;
    result.push({
      reviewId: review.id,
      marker,
      listed: parseListedMarker(review.body),
      state: review.state,
      submittedAt: review.submittedAt,
      url: review.url,
    });
  }
  return result.sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
}

/**
 * 첫 코멘트의 작성자가 봇 계정이고 그 본문에 지적 마커가 있는 스레드.
 * round 와 postedHead 는 첫 코멘트가 속한 리뷰(reviews 중 하나)의 마커에서 얻는다.
 * evidence 는 첫 코멘트의 근거 목록 중 위치로 읽히는 것이다. evidenceChanged 는 false 로 두고,
 * 필요한 단계가 evidence-changes.ts 로 채운다.
 */
export function botThreadsOf(
  threads: readonly RemoteThread[],
  botLogins: ReadonlySet<string>,
  reviews: readonly PreviousReview[],
): PreviousThread[] {
  const isBot = (login: string) => botLogins.has(normalizeLogin(login));
  const markerOf = new Map(reviews.map((review) => [review.reviewId, review.marker]));
  const result: PreviousThread[] = [];
  for (const thread of threads) {
    const [first, ...replies] = thread.comments;
    if (first === undefined || !isBot(first.author)) continue;
    const marker = parseFindingMarker(first.body);
    if (marker === null) continue;
    const text = parseFindingComment(first.body) ?? fallbackText(first.body);
    const isFile = thread.subject === 'file';
    const posted = first.reviewId === null ? undefined : markerOf.get(first.reviewId);
    result.push({
      threadId: thread.id,
      marker,
      title: text.title,
      body: text.body,
      path: thread.path,
      subject: thread.subject,
      side: thread.side,
      line: isFile ? null : thread.line,
      startLine: isFile ? null : thread.startLine,
      round: posted?.round ?? null,
      isResolved: thread.isResolved,
      resolvedBy: thread.resolvedBy,
      isOutdated: thread.isOutdated,
      postedHead: posted?.head ?? null,
      evidence: parseFindingEvidence(first.body).flatMap(
        (item) => parseEvidenceLocation(item) ?? [],
      ),
      evidenceChanged: false,
      replies: replies.map((reply) => ({
        author: reply.author,
        isBot: isBot(reply.author),
        body: reply.body,
        createdAt: reply.createdAt,
        url: reply.url,
      })),
      url: first.url,
    });
  }
  return result;
}

/** 제목 줄이 없는 본문 (형식이 바뀌었거나 손으로 고쳤다). 마커를 뗀 전체가 본문, 첫 줄이 제목이다. */
function fallbackText(body: string): { title: string; body: string } {
  const text = removeMarkers(body).trim();
  return { title: text.split('\n')[0]?.trim() ?? '', body: text };
}
