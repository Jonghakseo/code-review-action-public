import type { RepoRef } from '../core/schema/bundle.ts';
import type {
  CompareResult,
  GitHubReader,
  GitHubWriter,
  IssueComment,
  PullRef,
  PullSummary,
  RemoteFile,
  RemotePullRequest,
  RemoteReview,
  RemoteThread,
  RemoteThreadComment,
  ReviewEvent,
  ThreadTarget,
} from '../github/types.ts';
import { GitHubRejectedError } from '../github/types.ts';
import { makePullRequest } from './builders.ts';

/**
 * GitHub 포트의 메모리 가짜. 단계 테스트가 쓴다.
 * writer 는 실제 GitHub 와 같은 규칙으로 state 를 바꾸고, reader 는 state 를 보여 준다.
 * 거부와 장애는 state.failures 로 흉내 낸다 (테스트 도중에 바꿔도 된다).
 */

export type FakeFailures = {
  /** 이 경로(와 줄)에 붙이는 스레드를 validation 으로 거부한다. line 이 없으면 그 경로의 모든 스레드. */
  rejectThreadsAt: Array<{ path: string; line?: number }>;
  /** 이 판정의 제출을 거부한다. 예: `{ APPROVE: 'forbidden' }`. */
  rejectSubmit: Partial<Record<ReviewEvent, 'validation' | 'forbidden'>>;
  /** resolveThread 를 forbidden 으로 거부한다. */
  rejectResolve: boolean;
  /** unresolveThread 를 forbidden 으로 거부한다. */
  rejectUnresolve: boolean;
  /** dismissReview 를 forbidden 으로 거부한다. */
  rejectDismiss: boolean;
  /** addIssueComment 를 forbidden 으로 거부한다. */
  rejectIssueComment: boolean;
  /** n번째 쓰기 호출(1부터, 모든 writer 메서드를 센다)에서 아무것도 하지 않고 일반 오류를 던진다. */
  failOnWriteCall: number | null;
  /** submitReview 가 제출을 처리한 뒤 오류를 던진다 (응답 유실). */
  submitLosesResponse: boolean;
};

export type FakeWriteCall = {
  [M in keyof GitHubWriter]: { method: M; input: Parameters<GitHubWriter[M]>[0] };
}[keyof GitHubWriter];

/** 보류 리뷰에 붙어 아직 보이지 않는 코멘트는 pending 이 true 다. */
type StoredComment = RemoteThreadComment & { pending: boolean };
type StoredThread = Omit<RemoteThread, 'comments'> & { comments: StoredComment[] };

export type FakeGitHubState = {
  viewer: string;
  pr: RemotePullRequest;
  files: RemoteFile[];
  reviews: RemoteReview[];
  threads: StoredThread[];
  /** 키는 `${base}...${head}`. 없으면 compare 가 null 을 준다. */
  compare: Record<string, CompareResult>;
  pulls: PullSummary[];
  /** PR 의 대화 탭 코멘트. 오래된 순. */
  issueComments: IssueComment[];
  /** 커밋 SHA → 경로 → 내용. */
  repoFiles: Record<string, Record<string, string>>;
  failures: FakeFailures;
  calls: FakeWriteCall[];
};

export type FakeGitHubSeed = {
  /** 이 토큰의 계정. 기본 `github-actions`. */
  viewer?: string;
  pr?: RemotePullRequest;
  files?: RemoteFile[];
  reviews?: RemoteReview[];
  threads?: RemoteThread[];
  compare?: Record<string, CompareResult>;
  pulls?: PullSummary[];
  issueComments?: IssueComment[];
  repoFiles?: Record<string, Record<string, string>>;
  failures?: Partial<FakeFailures>;
};

export function makeRemotePullRequest(
  overrides: Partial<RemotePullRequest> = {},
): RemotePullRequest {
  const { mergeBaseSha: _, ...pr } = makePullRequest();
  return {
    ...pr,
    createdAt: '2025-01-01T00:00:00Z',
    closedAt: null,
    defaultBranch: 'main',
    ...overrides,
  };
}

export function createFakeGitHub(seed: FakeGitHubSeed = {}) {
  // seed 는 테스트가 단언에 다시 쓸 수 있으므로 복사해서 바꾼다.
  const initial = structuredClone(seed);
  const state: FakeGitHubState = {
    viewer: initial.viewer ?? 'github-actions',
    pr: initial.pr ?? makeRemotePullRequest(),
    files: initial.files ?? [],
    reviews: initial.reviews ?? [],
    threads: (initial.threads ?? []).map((thread) => ({
      ...thread,
      comments: thread.comments.map((comment) => ({ ...comment, pending: false })),
    })),
    compare: initial.compare ?? {},
    pulls: initial.pulls ?? [],
    issueComments: initial.issueComments ?? [],
    repoFiles: initial.repoFiles ?? {},
    failures: {
      rejectThreadsAt: [],
      rejectSubmit: {},
      rejectResolve: false,
      rejectUnresolve: false,
      rejectDismiss: false,
      rejectIssueComment: false,
      failOnWriteCall: null,
      submitLosesResponse: false,
      ...initial.failures,
    },
    calls: [],
  };

  let sequence = 0;
  const nextId = (prefix: string) => `${prefix}_fake_${++sequence}`;
  // 시계 대신 호출마다 1초씩 가는 시각을 쓴다. 테스트 결과가 실행 시각에 따라 바뀌지 않게 한다.
  const now = () => new Date(Date.UTC(2025, 0, 1) + sequence * 1000).toISOString();

  function checkPull(ref: PullRef) {
    if (ref.number !== state.pr.number)
      throw new Error(`가짜 GitHub 에 PR #${ref.number} 가 없습니다.`);
  }

  function record(call: FakeWriteCall) {
    state.calls.push(structuredClone(call));
    if (state.failures.failOnWriteCall === state.calls.length) {
      throw new Error(`가짜 GitHub 장애: ${state.calls.length}번째 쓰기 호출 (${call.method})`);
    }
  }

  function pendingReview(reviewId: string): RemoteReview {
    const review = state.reviews.find((r) => r.id === reviewId);
    if (review === undefined || review.state !== 'PENDING' || review.author !== state.viewer) {
      throw rejected('validation', `보류 리뷰 ${reviewId} 가 없습니다.`);
    }
    return review;
  }

  function findThread(threadId: string): StoredThread {
    const thread = state.threads.find((t) => t.id === threadId && !t.comments[0]?.pending);
    if (thread === undefined) throw rejected('validation', `스레드 ${threadId} 가 없습니다.`);
    return thread;
  }

  function comment(reviewId: string, body: string): StoredComment {
    const id = nextId('PRRC');
    return {
      id,
      reviewId,
      author: state.viewer,
      body,
      createdAt: now(),
      url: `${state.pr.url}#discussion_${id}`,
      thumbsUpBy: [],
      thumbsDownBy: [],
      pending: true,
    };
  }

  function newThread(path: string, target: ThreadTarget, first: StoredComment): StoredThread {
    const line = target.kind === 'line';
    return {
      id: nextId('PRRT'),
      path,
      side: line ? target.side : 'RIGHT',
      line: line ? target.line : null,
      startLine: line && target.startLine !== target.line ? target.startLine : null,
      subject: target.kind,
      isResolved: false,
      isOutdated: false,
      resolvedBy: null,
      comments: [first],
    };
  }

  const reader: GitHubReader = {
    async viewerLogin() {
      return state.viewer;
    },
    async getPullRequest(ref) {
      checkPull(ref);
      return structuredClone(state.pr);
    },
    async listFiles(ref) {
      checkPull(ref);
      return structuredClone(state.files);
    },
    async listReviews(ref) {
      checkPull(ref);
      return structuredClone(state.reviews);
    },
    async listThreads(ref) {
      checkPull(ref);
      return state.threads
        .filter((thread) => !thread.comments[0]?.pending)
        .map(({ comments, ...thread }) => ({
          ...structuredClone(thread),
          comments: comments
            .filter((c) => !c.pending)
            .map(({ pending: _, ...c }) => structuredClone(c)),
        }));
    },
    async compare(_repo: RepoRef, base, head) {
      const result = state.compare[`${base}...${head}`];
      return result === undefined ? null : structuredClone(result);
    },
    async listPullsUpdatedSince(_repo, since) {
      return state.pulls
        .filter((pull) => Date.parse(pull.updatedAt) >= since.getTime())
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .map((pull) => ({ ...pull }));
    },
    async listIssueComments(ref) {
      checkPull(ref);
      return structuredClone(state.issueComments);
    },
    async readFile(_repo, sha, path) {
      return state.repoFiles[sha]?.[path] ?? null;
    },
  };

  const writer: GitHubWriter = {
    async createPendingReview(input) {
      record({ method: 'createPendingReview', input });
      if (input.pullRequestId !== state.pr.nodeId) {
        throw rejected('validation', `PR ${input.pullRequestId} 가 없습니다.`);
      }
      if (state.reviews.some((r) => r.state === 'PENDING' && r.author === state.viewer)) {
        throw rejected('validation', '이 계정의 보류 리뷰가 이미 있습니다.');
      }
      const id = nextId('PRR');
      state.reviews.push({
        id,
        author: state.viewer,
        body: '',
        state: 'PENDING',
        commitSha: input.commitSha,
        submittedAt: null,
        url: `${state.pr.url}#pullrequestreview-${id}`,
      });
      return { reviewId: id };
    },

    async addThread(input) {
      record({ method: 'addThread', input });
      pendingReview(input.reviewId);
      const line = input.target.kind === 'line' ? input.target.line : undefined;
      const blocked = state.failures.rejectThreadsAt.some(
        (rule) => rule.path === input.path && (rule.line === undefined || rule.line === line),
      );
      if (blocked) throw rejected('validation', `${input.path} 에 스레드를 달 수 없습니다.`);
      const thread = newThread(input.path, input.target, comment(input.reviewId, input.body));
      state.threads.push(thread);
      return { threadId: thread.id };
    },

    async addReply(input) {
      record({ method: 'addReply', input });
      pendingReview(input.reviewId);
      findThread(input.threadId).comments.push(comment(input.reviewId, input.body));
    },

    async submitReview(input) {
      record({ method: 'submitReview', input });
      const review = pendingReview(input.reviewId);
      const denied = state.failures.rejectSubmit[input.event];
      if (denied !== undefined) throw rejected(denied, `${input.event} 제출이 거부됐습니다.`);
      review.state = SUBMITTED_STATE[input.event];
      review.body = input.body;
      review.submittedAt = now();
      for (const thread of state.threads) {
        for (const c of thread.comments) {
          if (c.reviewId === review.id) c.pending = false;
        }
      }
      if (state.failures.submitLosesResponse) {
        throw new Error('가짜 GitHub 장애: 제출은 처리됐지만 응답을 잃었습니다.');
      }
      return { url: review.url, author: state.viewer };
    },

    async deleteReview(reviewId) {
      record({ method: 'deleteReview', input: reviewId });
      pendingReview(reviewId);
      state.reviews = state.reviews.filter((r) => r.id !== reviewId);
      for (const thread of state.threads) {
        thread.comments = thread.comments.filter((c) => c.reviewId !== reviewId);
      }
      state.threads = state.threads.filter((thread) => thread.comments.length > 0);
    },

    async resolveThread(threadId) {
      record({ method: 'resolveThread', input: threadId });
      if (state.failures.rejectResolve)
        throw rejected('forbidden', '스레드를 닫을 권한이 없습니다.');
      const thread = findThread(threadId);
      thread.isResolved = true;
      thread.resolvedBy = state.viewer;
    },

    async unresolveThread(threadId) {
      record({ method: 'unresolveThread', input: threadId });
      if (state.failures.rejectUnresolve)
        throw rejected('forbidden', '스레드를 다시 열 권한이 없습니다.');
      const thread = findThread(threadId);
      thread.isResolved = false;
      thread.resolvedBy = null;
    },

    async addIssueComment(input) {
      record({ method: 'addIssueComment', input });
      checkPull(input.ref);
      if (state.failures.rejectIssueComment)
        throw rejected('forbidden', '대화 탭에 코멘트를 달 권한이 없습니다.');
      const id = nextId('IC');
      const url = `${state.pr.url}#issuecomment-${id}`;
      state.issueComments.push({
        id,
        author: state.viewer,
        body: input.body,
        createdAt: now(),
        url,
      });
      return { url };
    },

    async dismissReview(input) {
      record({ method: 'dismissReview', input });
      if (state.failures.rejectDismiss)
        throw rejected('forbidden', '리뷰를 철회할 권한이 없습니다.');
      const review = state.reviews.find((r) => r.id === input.reviewId);
      // GitHub 는 승인과 수정 요청만 철회할 수 있다.
      if (review === undefined || !['APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) {
        throw rejected('validation', `리뷰 ${input.reviewId} 는 철회할 수 없습니다.`);
      }
      review.state = 'DISMISSED';
    },
  };

  return { reader, writer, state };
}

const SUBMITTED_STATE: Record<ReviewEvent, string> = {
  APPROVE: 'APPROVED',
  REQUEST_CHANGES: 'CHANGES_REQUESTED',
  COMMENT: 'COMMENTED',
};

function rejected(kind: 'validation' | 'forbidden', message: string) {
  return new GitHubRejectedError(kind, message);
}
