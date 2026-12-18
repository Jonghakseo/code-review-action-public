import type { ChangedFile, PullRequest, RepoRef } from '../core/schema/bundle.ts';
import type { DiffSide } from '../core/schema/common.ts';

/**
 * GitHub 와 닿는 포트. 단계 코드는 이 인터페이스만 쓰고, REST 와 GraphQL 의 세부는 구현(`read.ts`, `write.ts`)에 둔다.
 * 테스트는 `src/testing/` 의 가짜 구현을 쓴다.
 *
 * 로그인 표기: 이 포트가 돌려주는 로그인은 GitHub 가 준 그대로다 (REST 는 `name[bot]`, GraphQL 은 `name`).
 * 비교할 때는 `normalizeLogin` 을 쓴다.
 */

export type PullRef = RepoRef & { number: number };

// ── 읽기 ──────────────────────────────────────────────────────────────────

/** GitHub 가 알려 준 PR. merge base 는 prepare 가 로컬 git 으로 구해 채운다. */
export type RemotePullRequest = Omit<PullRequest, 'mergeBaseSha'> & {
  createdAt: string;
  closedAt: string | null;
  /**
   * 저장소의 기본 브랜치 이름. baseRef 와 다르면 다른 브랜치로 들어가는 PR 이다 (스택 PR, 릴리스 브랜치).
   * 그때는 설정을 기본 브랜치가 아니라 그 브랜치에서 읽는다는 것을 알리는 데만 쓴다.
   */
  defaultBranch: string;
};

/** GitHub 가 알려 준 변경 파일. 리뷰 대상 여부(excludedBy)는 classifyFiles 가 채운다. */
export type RemoteFile = Omit<ChangedFile, 'excludedBy'>;

export type RemoteReview = {
  /** GraphQL 노드 ID. */
  id: string;
  author: string;
  body: string;
  /** PENDING, COMMENTED, APPROVED, CHANGES_REQUESTED, DISMISSED. */
  state: string;
  /** 리뷰가 달린 커밋. */
  commitSha: string | null;
  /** PENDING 이면 null. */
  submittedAt: string | null;
  url: string;
};

export type RemoteThreadComment = {
  id: string;
  /** 이 코멘트가 속한 리뷰의 GraphQL 노드 ID. 리뷰 없이 단 코멘트면 null. */
  reviewId: string | null;
  author: string;
  body: string;
  createdAt: string;
  url: string;
  /** 👍 를 누른 로그인들. */
  thumbsUpBy: string[];
  /** 👎 를 누른 로그인들. */
  thumbsDownBy: string[];
};

export type RemoteThread = {
  /** GraphQL 노드 ID. */
  id: string;
  path: string;
  side: DiffSide;
  /** 현재 diff 기준 줄. 위치를 잃었거나 파일 단위 스레드면 null. */
  line: number | null;
  startLine: number | null;
  subject: 'line' | 'file';
  isResolved: boolean;
  isOutdated: boolean;
  /** 닫은 계정. 안 닫혔으면 null. */
  resolvedBy: string | null;
  /** 시간순. 첫 항목이 스레드를 연 코멘트다. */
  comments: RemoteThreadComment[];
};

export type CompareResult = {
  /** base 에서 본 head 의 위치. */
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  /** head 에만 있는 커밋 수. */
  aheadBy: number;
  /** base 에만 있는 커밋 수. */
  behindBy: number;
  /** 공통 조상에서 head 까지 바뀐 파일. GitHub 가 300개까지만 준다. */
  files: RemoteFile[];
  /** 파일 목록이 잘렸을 수 있다 (files 가 300개다). */
  truncated: boolean;
};

/** PR 의 대화 탭에 달린 코멘트 (리뷰 스레드가 아닌 것). */
export type IssueComment = {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
};

export type PullSummary = {
  number: number;
  state: 'open' | 'closed' | 'merged';
  updatedAt: string;
};

export interface GitHubReader {
  /** 이 토큰의 계정. */
  viewerLogin(): Promise<string>;

  getPullRequest(ref: PullRef): Promise<RemotePullRequest>;

  /** PR 의 변경 파일 전부. */
  listFiles(ref: PullRef): Promise<RemoteFile[]>;

  /** PR 의 리뷰 전부. 이 토큰 계정의 PENDING 리뷰도 들어 있다. */
  listReviews(ref: PullRef): Promise<RemoteReview[]>;

  /** PR 의 리뷰 스레드 전부. */
  listThreads(ref: PullRef): Promise<RemoteThread[]>;

  /** 두 커밋을 비교한다 (`base...head`). 커밋을 찾을 수 없으면 null. */
  compare(repo: RepoRef, base: string, head: string): Promise<CompareResult | null>;

  /** since 이후에 갱신된 PR 목록. 최근 갱신순. 피드백 수집에 쓴다. */
  listPullsUpdatedSince(repo: RepoRef, since: Date): Promise<PullSummary[]>;

  /** PR 의 대화 탭 코멘트 전부. 오래된 순. 건너뜀 알림을 이미 달았는지 확인하는 데 쓴다. */
  listIssueComments(ref: PullRef): Promise<IssueComment[]>;

  /**
   * 그 커밋의 파일 내용(UTF-8 텍스트). 파일이 없으면 null.
   * 체크아웃이 없는 게시 단계가 base ref 의 설정을 읽는 데 쓴다.
   */
  readFile(repo: RepoRef, sha: string, path: string): Promise<string | null>;
}

// ── 쓰기 ──────────────────────────────────────────────────────────────────

export type ThreadTarget =
  | { kind: 'line'; side: DiffSide; line: number; startLine: number | null }
  | { kind: 'file' };

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * 게시 연산. 보류(pending) 리뷰를 만들고, 스레드를 하나씩 붙이고, 한 번에 제출한다.
 * 스레드 하나가 거부돼도 나머지는 살리기 위해서다.
 *
 * GitHub 가 요청 내용을 이유로 거부하면 GitHubRejectedError 를 던진다.
 * 네트워크 오류나 서버 오류는 그대로 올라간다.
 *
 * 쓰기 요청은 자동으로 재시도하지 않는다. 응답을 못 받은 요청이 실제로는 처리됐을 수 있고,
 * 다시 보내면 코멘트가 두 번 달린다. 실패하면 게시 단계가 보류 리뷰를 지우고 잡을 실패시킨다.
 * 잡을 다시 돌리면 처음부터 게시한다.
 */
export interface GitHubWriter {
  /** 보류 리뷰를 만든다. 한 계정은 PR 하나에 보류 리뷰를 하나만 가질 수 있다. */
  createPendingReview(input: {
    pullRequestId: string;
    commitSha: string;
  }): Promise<{ reviewId: string }>;

  /** 보류 리뷰에 스레드를 붙인다. */
  addThread(input: {
    reviewId: string;
    path: string;
    body: string;
    target: ThreadTarget;
  }): Promise<{ threadId: string }>;

  /** 보류 리뷰에 기존 스레드의 답글을 붙인다. */
  addReply(input: { reviewId: string; threadId: string; body: string }): Promise<void>;

  /** 보류 리뷰를 제출한다. 이때 알림이 한 번 나간다. */
  submitReview(input: {
    reviewId: string;
    event: ReviewEvent;
    body: string;
  }): Promise<{ url: string; author: string }>;

  /** 보류 리뷰를 지운다. 제출된 리뷰에는 쓰지 않는다. */
  deleteReview(reviewId: string): Promise<void>;

  resolveThread(threadId: string): Promise<void>;

  /**
   * 닫힌 스레드를 다시 연다.
   * 끝난 것으로 확인된 스레드를 작성자가 이미 닫아 두었을 때, 닫은 계정을 이 계정으로 바꾸려고 닫기 직전에만 쓴다.
   */
  unresolveThread(threadId: string): Promise<void>;

  /** PR 의 대화 탭에 코멘트를 단다. 리뷰를 건너뛰었다고 알리는 데만 쓴다. */
  addIssueComment(input: { ref: PullRef; body: string }): Promise<{ url: string }>;

  /**
   * 제출된 리뷰를 철회(dismiss)한다. 이 봇의 예전 APPROVED 나 CHANGES_REQUESTED 가
   * 새 판정과 다를 때 쓴다. COMMENT 리뷰로는 예전 상태가 지워지지 않기 때문이다.
   */
  dismissReview(input: { reviewId: string; message: string }): Promise<void>;
}

/**
 * GitHub 가 요청 내용을 이유로 거부했다.
 * - validation: 내용이 유효하지 않다 (diff 밖의 줄, 없는 파일 등). 그 항목만 건너뛰면 된다.
 * - forbidden: 이 토큰으로는 할 수 없다 (승인 권한 없음, 스레드를 닫을 권한 없음).
 */
export class GitHubRejectedError extends Error {
  readonly kind: 'validation' | 'forbidden';

  constructor(kind: 'validation' | 'forbidden', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GitHubRejectedError';
    this.kind = kind;
  }
}
