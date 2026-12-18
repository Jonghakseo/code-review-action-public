import { z } from 'zod';
import { type GitHubOctokit, graphqlParsed, httpStatusOf } from './client.ts';
import { GitHubRejectedError, type GitHubWriter, type ThreadTarget } from './types.ts';

// 뮤테이션은 재시도하지 않는다 (GitHubWriter 의 주석). retry 플러그인은 요청별 retries 를 먼저 본다.
// rate limit 으로 거절된 요청은 처리되지 않았으므로 throttling 플러그인이 다시 보내도 된다.
const NO_RETRY = { retries: 0 };

const ADD_REVIEW = `
mutation($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { id } }
}`;
const AddReviewSchema = z.object({
  addPullRequestReview: z.object({ pullRequestReview: z.object({ id: z.string() }) }),
});

const ADD_THREAD = `
mutation($input: AddPullRequestReviewThreadInput!) {
  addPullRequestReviewThread(input: $input) { thread { id } }
}`;
const AddThreadSchema = z.object({
  addPullRequestReviewThread: z.object({ thread: z.object({ id: z.string() }).nullable() }),
});

const ADD_REPLY = `
mutation($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { clientMutationId }
}`;

const SUBMIT_REVIEW = `
mutation($input: SubmitPullRequestReviewInput!) {
  submitPullRequestReview(input: $input) { pullRequestReview { url author { login } } }
}`;
const SubmitReviewSchema = z.object({
  submitPullRequestReview: z.object({
    pullRequestReview: z.object({ url: z.string(), author: z.object({ login: z.string() }) }),
  }),
});

const DELETE_REVIEW = `
mutation($input: DeletePullRequestReviewInput!) {
  deletePullRequestReview(input: $input) { clientMutationId }
}`;

const RESOLVE_THREAD = `
mutation($input: ResolveReviewThreadInput!) {
  resolveReviewThread(input: $input) { clientMutationId }
}`;

const UNRESOLVE_THREAD = `
mutation($input: UnresolveReviewThreadInput!) {
  unresolveReviewThread(input: $input) { clientMutationId }
}`;

const DISMISS_REVIEW = `
mutation($input: DismissPullRequestReviewInput!) {
  dismissPullRequestReview(input: $input) { clientMutationId }
}`;

const AnySchema = z.unknown();

/** 요청과 상관없는 일시적인 장애. 거부로 보지 않고 그대로 올린다. */
const TRANSIENT_TYPES = new Set(['RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'INTERNAL']);
/** GraphQL 오류 type 중 권한이 없다는 것. */
const FORBIDDEN_TYPES = new Set(['FORBIDDEN', 'INSUFFICIENT_SCOPES']);
/** GitHub App 토큰(GITHUB_TOKEN 포함)과 세분화된 PAT 가 권한이 없을 때 주는 메시지. */
const FORBIDDEN_MESSAGE = /Resource not accessible by/i;

const GraphqlErrorsSchema = z.object({
  errors: z.array(
    z.object({
      type: z.string().optional(),
      message: z.string(),
      extensions: z.object({ code: z.string().optional() }).optional(),
    }),
  ),
});

export function createWriter(octokit: GitHubOctokit): GitHubWriter {
  async function mutate<S extends z.ZodType>(
    schema: S,
    mutation: string,
    input: Record<string, unknown>,
  ): Promise<z.output<S>> {
    try {
      return await graphqlParsed(octokit, schema, mutation, { input, request: NO_RETRY });
    } catch (error) {
      throw toRejected(error) ?? error;
    }
  }

  return {
    async createPendingReview({ pullRequestId, commitSha }) {
      // event 를 주지 않으면 보류(PENDING) 리뷰가 된다.
      const data = await mutate(AddReviewSchema, ADD_REVIEW, {
        pullRequestId,
        commitOID: commitSha,
      });
      return { reviewId: data.addPullRequestReview.pullRequestReview.id };
    },

    async addThread({ reviewId, path, body, target }) {
      const data = await mutate(AddThreadSchema, ADD_THREAD, {
        pullRequestReviewId: reviewId,
        path,
        body,
        ...threadPosition(target),
      });
      const thread = data.addPullRequestReviewThread.thread;
      // GitHub 는 diff 밖의 줄 같은 요청을 오류 없이 thread: null 로 돌려줄 때가 있다.
      if (thread === null) {
        throw new GitHubRejectedError(
          'validation',
          `GitHub 가 ${path} 의 스레드를 만들지 않았습니다.`,
        );
      }
      return { threadId: thread.id };
    },

    async addReply({ reviewId, threadId, body }) {
      await mutate(AnySchema, ADD_REPLY, {
        pullRequestReviewId: reviewId,
        pullRequestReviewThreadId: threadId,
        body,
      });
    },

    async submitReview({ reviewId, event, body }) {
      const data = await mutate(SubmitReviewSchema, SUBMIT_REVIEW, {
        pullRequestReviewId: reviewId,
        event,
        body,
      });
      const review = data.submitPullRequestReview.pullRequestReview;
      return { url: review.url, author: review.author.login };
    },

    async deleteReview(reviewId) {
      await mutate(AnySchema, DELETE_REVIEW, { pullRequestReviewId: reviewId });
    },

    async resolveThread(threadId) {
      await mutate(AnySchema, RESOLVE_THREAD, { threadId });
    },

    async unresolveThread(threadId) {
      await mutate(AnySchema, UNRESOLVE_THREAD, { threadId });
    },

    async addIssueComment({ ref, body }) {
      try {
        const { data } = await octokit.request(
          'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
          { owner: ref.owner, repo: ref.name, issue_number: ref.number, body, request: NO_RETRY },
        );
        return { url: data.html_url };
      } catch (error) {
        // 404 는 PR 이 없다는 뜻이다. 내용 하나만 건너뛸 일이 아니므로 그대로 올린다.
        const status = httpStatusOf(error);
        if (error instanceof Error && (status === 403 || status === 422)) {
          const kind = status === 403 ? 'forbidden' : 'validation';
          throw new GitHubRejectedError(kind, error.message, { cause: error });
        }
        throw error;
      }
    },

    async dismissReview({ reviewId, message }) {
      await mutate(AnySchema, DISMISS_REVIEW, { pullRequestReviewId: reviewId, message });
    },
  };
}

function threadPosition(target: ThreadTarget): Record<string, unknown> {
  if (target.kind === 'file') return { subjectType: 'FILE' };
  const position = { subjectType: 'LINE', line: target.line, side: target.side };
  // startLine 이 line 과 같으면 한 줄 코멘트로 보낸다.
  if (target.startLine === null || target.startLine === target.line) return position;
  return { ...position, startLine: target.startLine, startSide: target.side };
}

/** GitHub 가 요청 내용을 이유로 거부한 오류면 GitHubRejectedError 로 바꾼다. 아니면 null. */
function toRejected(error: unknown): GitHubRejectedError | null {
  if (!(error instanceof Error)) return null;
  const parsed = GraphqlErrorsSchema.safeParse(error);
  if (parsed.success) {
    const errors = parsed.data.errors;
    // type 없이 extensions.code 만 있으면 쿼리 문서가 GitHub 스키마와 맞지 않는 것이다 (argumentNotAccepted 등).
    // 우리 코드의 결함이다. 거부로 보면 모든 스레드가 조용히 본문으로 내려가므로 잡을 실패시킨다.
    if (errors.some((e) => e.type === undefined && e.extensions?.code !== undefined)) return null;
    if (
      errors.some((e) => FORBIDDEN_TYPES.has(e.type ?? '') || FORBIDDEN_MESSAGE.test(e.message))
    ) {
      return new GitHubRejectedError('forbidden', error.message, { cause: error });
    }
    // 일시적인 장애로 알려진 종류만 그대로 올린다. 그 밖의 GraphQL 오류는 GitHub 가 요청을 읽고 거부한 것이다.
    // 어떤 type 이 오는지 다 알지 못한다. 모르는 거부를 장애로 보면 게시 전체가 매번 실패하고,
    // 거부로 보면 그 항목 하나만 요약으로 내려간다. 뒤쪽이 안전하다.
    if (errors.every((e) => TRANSIENT_TYPES.has(e.type ?? ''))) return null;
    return new GitHubRejectedError('validation', error.message, { cause: error });
  }
  const status = httpStatusOf(error);
  if (status === 422) return new GitHubRejectedError('validation', error.message, { cause: error });
  if (status === 403 && FORBIDDEN_MESSAGE.test(error.message)) {
    return new GitHubRejectedError('forbidden', error.message, { cause: error });
  }
  return null;
}
