import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseFindingMarker, parseOutcomesMarker, parseReviewMarker } from '../core/marker.ts';
import type { RepoRef } from '../core/schema/bundle.ts';
import { normalizeLogin, type PreviousStatus } from '../core/schema/common.ts';
import {
  FEEDBACK_SCHEMA_VERSION,
  type FindingOutcome,
  type FindingRecord,
  type OutcomeBasis,
  type PullFeedback,
} from '../core/schema/feedback.ts';
import type { GitHubReader } from '../github/types.ts';
import type { Host } from '../host/types.ts';

/**
 * 신호에서 결과를 판정한다. 순수 함수.
 * 규칙은 docs/design/architecture.md 9절의 표다. 위에서부터 처음 맞는 것을 쓴다.
 */
export function classifyOutcome(
  signals: FindingRecord['signals'],
  prState: 'open' | 'closed' | 'merged',
): { outcome: FindingOutcome; basis: OutcomeBasis } {
  if (signals.thumbsDown > signals.thumbsUp) return { outcome: 'rejected', basis: 'thumbs_down' };
  if (signals.rereviewStatus === 'resolved') return { outcome: 'addressed', basis: 'rereview' };
  if (signals.rereviewStatus === 'accepted') return { outcome: 'dismissed', basis: 'rereview' };
  if (signals.isResolved) {
    return signals.isOutdated
      ? { outcome: 'addressed', basis: 'resolved_outdated' }
      : { outcome: 'dismissed', basis: 'resolved' };
  }
  if (signals.isOutdated) return { outcome: 'addressed', basis: 'outdated' };
  if (prState === 'open') return { outcome: 'pending', basis: 'none' };
  if (signals.humanReplies > 0) return { outcome: 'dismissed', basis: 'replied' };
  return { outcome: 'ignored', basis: 'none' };
}

/** PR 하나의 피드백을 모은다. 이 봇의 리뷰가 하나도 없는 PR 이면 null. */
export async function collectPullFeedback(input: {
  reader: GitHubReader;
  repo: RepoRef;
  prNumber: number;
  /** 이 봇의 계정 (normalizeLogin 을 거친 값). */
  botLogins: readonly string[];
  now: Date;
}): Promise<PullFeedback | null> {
  const { reader, repo, prNumber } = input;
  const ref = { ...repo, number: prNumber };
  const bots = new Set(input.botLogins);
  const isBot = (login: string) => bots.has(normalizeLogin(login));

  const botReviews = (await reader.listReviews(ref))
    .flatMap((review) => {
      if (review.submittedAt === null || review.state === 'PENDING' || !isBot(review.author)) {
        return [];
      }
      const marker = parseReviewMarker(review.body);
      return marker === null ? [] : [{ ...review, submittedAt: review.submittedAt, marker }];
    })
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  if (botReviews.length === 0) return null;

  const [pull, threads] = await Promise.all([reader.getPullRequest(ref), reader.listThreads(ref)]);

  const roundByReviewId = new Map(botReviews.map((review) => [review.id, review.marker.round]));
  // 제출 순서대로 덮어써서 가장 나중 리뷰의 판정이 남게 한다.
  const rereviewById = new Map<string, PreviousStatus>();
  for (const review of botReviews) {
    for (const [id, status] of Object.entries(parseOutcomesMarker(review.body))) {
      rereviewById.set(id, status);
    }
  }

  const findings = threads.flatMap((thread): FindingRecord[] => {
    const [first, ...replies] = thread.comments;
    if (first === undefined || !isBot(first.author)) return [];
    const marker = parseFindingMarker(first.body);
    if (marker === null) return [];

    const signals: FindingRecord['signals'] = {
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      resolvedBy: thread.resolvedBy,
      resolvedByBot: thread.resolvedBy !== null && isBot(thread.resolvedBy),
      thumbsUp: first.thumbsUpBy.filter((login) => !isBot(login)).length,
      thumbsDown: first.thumbsDownBy.filter((login) => !isBot(login)).length,
      humanReplies: replies.filter((comment) => !isBot(comment.author)).length,
      rereviewStatus: rereviewById.get(marker.id) ?? null,
    };
    return [
      {
        marker,
        round: roundByReviewId.get(first.reviewId ?? '') ?? null,
        path: thread.path,
        commentUrl: first.url,
        createdAt: first.createdAt,
        signals,
        ...classifyOutcome(signals, pull.state),
      },
    ];
  });

  return {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    collectedAt: input.now.toISOString(),
    repo: { owner: repo.owner, name: repo.name },
    pr: {
      number: pull.number,
      url: pull.url,
      author: pull.author,
      state: pull.state,
      createdAt: pull.createdAt,
      closedAt: pull.closedAt,
    },
    reviews: botReviews.map((review) => ({
      marker: review.marker,
      state: review.state,
      submittedAt: review.submittedAt,
      url: review.url,
    })),
    findings,
  };
}

/** PR 피드백 파일의 경로. `<dataDir>/<owner>/<name>/pr-<번호>.json`. */
export function feedbackFilePath(dataDir: string, repo: RepoRef, prNumber: number): string {
  return join(dataDir, repo.owner, repo.name, `pr-${prNumber}.json`);
}

/**
 * since 이후에 갱신된 PR 을 모두 수집해 dataDir 에 쓴다.
 * - collected: 피드백 파일을 쓴 (또는 내용이 같아 그대로 둔) PR 수.
 * - skipped: 이 봇의 리뷰가 없어 건너뛴 PR 수.
 * PR 하나가 실패하면 경고하고 계속한다. 전부 실패하면 예외를 던진다.
 */
export async function collectFeedback(
  deps: { reader: GitHubReader; host: Pick<Host, 'info' | 'warning'> },
  options: {
    repo: RepoRef;
    /** normalizeLogin 을 거친 값. */
    botLogins: readonly string[];
    since: Date;
    now: Date;
    dataDir: string;
  },
): Promise<{ collected: number; skipped: number }> {
  const { reader, host } = deps;
  const pulls = await reader.listPullsUpdatedSince(options.repo, options.since);
  let collected = 0;
  let skipped = 0;
  const failures: Array<{ number: number; error: unknown }> = [];

  for (const pull of pulls) {
    try {
      const feedback = await collectPullFeedback({
        reader,
        repo: options.repo,
        prNumber: pull.number,
        botLogins: options.botLogins,
        now: options.now,
      });
      if (feedback === null) {
        skipped += 1;
        continue;
      }
      await writeFeedbackFile(
        feedbackFilePath(options.dataDir, options.repo, pull.number),
        feedback,
      );
      collected += 1;
    } catch (error) {
      failures.push({ number: pull.number, error });
      host.warning(`PR #${pull.number} 의 피드백을 모으지 못했습니다: ${errorMessage(error)}`);
    }
  }

  if (pulls.length > 0 && failures.length === pulls.length) {
    throw new Error(`PR ${pulls.length}건의 피드백 수집이 모두 실패했습니다.`, {
      cause: failures[0]?.error,
    });
  }
  host.info(
    `피드백 수집: PR ${pulls.length}건 중 ${collected}건 저장, ${skipped}건 건너뜀, ${failures.length}건 실패.`,
  );
  return { collected, skipped };
}

/** collectedAt 만 다르면 쓰지 않는다. 데이터를 git 에 커밋할 때 의미 없는 변경을 만들지 않기 위해서다. */
async function writeFeedbackFile(path: string, feedback: PullFeedback): Promise<void> {
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (isNotFound(error)) return null;
    throw error;
  });
  const previousCollectedAt = existing === null ? null : readCollectedAt(existing);
  if (
    previousCollectedAt !== null &&
    serialize({ ...feedback, collectedAt: previousCollectedAt }) === existing
  ) {
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serialize(feedback));
}

/** 깨진 파일이면 null. 덮어쓰면 되므로 오류로 보지 않는다. */
function readCollectedAt(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' &&
      parsed !== null &&
      'collectedAt' in parsed &&
      typeof parsed.collectedAt === 'string'
      ? parsed.collectedAt
      : null;
  } catch {
    return null;
  }
}

function serialize(feedback: PullFeedback): string {
  return `${JSON.stringify(feedback, null, 2)}\n`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
