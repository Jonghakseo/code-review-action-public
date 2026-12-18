import { z } from 'zod';
import type { RepoRef } from '../core/schema/bundle.ts';
import { type GitHubOctokit, graphqlParsed, httpStatusOf } from './client.ts';
import type {
  CompareResult,
  GitHubReader,
  IssueComment,
  PullRef,
  PullSummary,
  RemoteFile,
  RemotePullRequest,
  RemoteReview,
  RemoteThread,
  RemoteThreadComment,
} from './types.ts';

/** 삭제된 계정. GitHub 화면도 이 이름으로 보여 준다. */
const GHOST = 'ghost';
const PAGE = 100;
/** 반응을 한 번에 조회할 코멘트 수. 코멘트당 두 연결(👍, 👎) × 100 이 노드 상한(500,000) 안에 들어야 한다. */
const REACTION_BATCH = 50;
/** 비교 API 가 돌려주는 파일 수의 상한. */
const COMPARE_FILE_LIMIT = 300;

// ── GraphQL 응답 스키마 ───────────────────────────────────────────────────

const PageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const ActorSchema = z.object({ login: z.string() }).nullable();

function connection<T extends z.ZodType>(node: T) {
  return z.object({ pageInfo: PageInfoSchema, nodes: z.array(node) });
}

const ReviewNodeSchema = z.object({
  id: z.string(),
  author: ActorSchema,
  body: z.string(),
  state: z.string(),
  commit: z.object({ oid: z.string() }).nullable(),
  submittedAt: z.string().nullable(),
  url: z.string(),
});

// 반응은 여기서 개수만 받는다. 반응을 고른 사람까지 받으면 스레드 100 × 코멘트 100 × 반응 수가
// GraphQL 의 노드 상한과 비용 한도를 넘는다. 반응이 있는 코멘트만 따로 조회한다.
const COMMENT_FIELDS = `
  id body createdAt url
  author { login }
  pullRequestReview { id }
  up: reactions(content: THUMBS_UP) { totalCount }
  down: reactions(content: THUMBS_DOWN) { totalCount }
`;
const CommentNodeSchema = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
  author: ActorSchema,
  pullRequestReview: z.object({ id: z.string() }).nullable(),
  up: z.object({ totalCount: z.int() }),
  down: z.object({ totalCount: z.int() }),
});
type CommentNode = z.infer<typeof CommentNodeSchema>;
const CommentConnectionSchema = connection(CommentNodeSchema);

const ThreadNodeSchema = z.object({
  id: z.string(),
  path: z.string(),
  diffSide: z.enum(['LEFT', 'RIGHT']),
  line: z.int().nullable(),
  startLine: z.int().nullable(),
  subjectType: z.enum(['LINE', 'FILE']),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  resolvedBy: ActorSchema,
  comments: CommentConnectionSchema,
});

const ReactionConnectionSchema = connection(z.object({ user: ActorSchema }));

const VIEWER_QUERY = 'query { viewer { login } }';
const ViewerSchema = z.object({ viewer: z.object({ login: z.string() }) });

const REVIEWS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviews(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { login } body state commit { oid } submittedAt url }
      }
    }
  }
}`;
const ReviewsSchema = z.object({
  repository: z.object({
    pullRequest: z.object({ reviews: connection(ReviewNodeSchema) }),
  }),
});

const THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id path diffSide line startLine subjectType isResolved isOutdated
          resolvedBy { login }
          comments(first: ${PAGE}) {
            pageInfo { hasNextPage endCursor }
            nodes { ${COMMENT_FIELDS} }
          }
        }
      }
    }
  }
}`;
const ThreadsSchema = z.object({
  repository: z.object({
    pullRequest: z.object({ reviewThreads: connection(ThreadNodeSchema) }),
  }),
});

const THREAD_COMMENTS_QUERY = `
query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${COMMENT_FIELDS} }
      }
    }
  }
}`;
const ThreadCommentsSchema = z.object({ node: z.object({ comments: CommentConnectionSchema }) });

const REACTION_FIELDS = `pageInfo { hasNextPage endCursor } nodes { user { login } }`;
const REACTIONS_BATCH_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequestReviewComment {
      id
      up: reactions(first: ${PAGE}, content: THUMBS_UP) { ${REACTION_FIELDS} }
      down: reactions(first: ${PAGE}, content: THUMBS_DOWN) { ${REACTION_FIELDS} }
    }
  }
}`;
const ReactionsBatchSchema = z.object({
  // 조회 사이에 지워진 코멘트는 null 로 온다.
  nodes: z.array(
    z
      .object({ id: z.string(), up: ReactionConnectionSchema, down: ReactionConnectionSchema })
      .nullable(),
  ),
});

const REACTIONS_PAGE_QUERY = `
query($id: ID!, $content: ReactionContent!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewComment {
      reactions(first: ${PAGE}, content: $content, after: $after) { ${REACTION_FIELDS} }
    }
  }
}`;
const ReactionsPageSchema = z.object({ node: z.object({ reactions: ReactionConnectionSchema }) });

// ── 구현 ──────────────────────────────────────────────────────────────────

export function createReader(octokit: GitHubOctokit): GitHubReader {
  /** cursor 를 따라 연결을 끝까지 읽는다. */
  async function collect<T>(
    first: { pageInfo: z.infer<typeof PageInfoSchema>; nodes: T[] },
    next: (after: string) => Promise<{ pageInfo: z.infer<typeof PageInfoSchema>; nodes: T[] }>,
  ): Promise<T[]> {
    const nodes = [...first.nodes];
    let pageInfo = first.pageInfo;
    while (pageInfo.hasNextPage && pageInfo.endCursor !== null) {
      const page = await next(pageInfo.endCursor);
      nodes.push(...page.nodes);
      pageInfo = page.pageInfo;
    }
    return nodes;
  }

  async function reactionPages(
    id: string,
    content: 'THUMBS_UP' | 'THUMBS_DOWN',
    first: z.infer<typeof ReactionConnectionSchema>,
  ): Promise<string[]> {
    const nodes = await collect(first, async (after) => {
      const page = await graphqlParsed(octokit, ReactionsPageSchema, REACTIONS_PAGE_QUERY, {
        id,
        content,
        after,
      });
      return page.node.reactions;
    });
    return nodes.map((reaction) => reaction.user?.login ?? GHOST);
  }

  /** 반응이 있는 코멘트의 👍, 👎 로그인. 코멘트 ID → 로그인 목록. */
  async function reactionsOf(
    comments: CommentNode[],
  ): Promise<Map<string, { up: string[]; down: string[] }>> {
    const ids = comments
      .filter((comment) => comment.up.totalCount > 0 || comment.down.totalCount > 0)
      .map((comment) => comment.id);
    const result = new Map<string, { up: string[]; down: string[] }>();
    for (let index = 0; index < ids.length; index += REACTION_BATCH) {
      const batch = await graphqlParsed(octokit, ReactionsBatchSchema, REACTIONS_BATCH_QUERY, {
        ids: ids.slice(index, index + REACTION_BATCH),
      });
      for (const node of batch.nodes) {
        if (node === null) continue;
        result.set(node.id, {
          up: await reactionPages(node.id, 'THUMBS_UP', node.up),
          down: await reactionPages(node.id, 'THUMBS_DOWN', node.down),
        });
      }
    }
    return result;
  }

  return {
    async viewerLogin() {
      return (await graphqlParsed(octokit, ViewerSchema, VIEWER_QUERY, {})).viewer.login;
    },

    async getPullRequest(ref: PullRef): Promise<RemotePullRequest> {
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: ref.owner,
        repo: ref.name,
        pull_number: ref.number,
      });
      const baseTip = await branchTip(octokit, ref, data.base.ref);
      return {
        number: data.number,
        nodeId: data.node_id,
        url: data.html_url,
        title: data.title,
        body: data.body ?? '',
        author: data.user.login,
        labels: data.labels.map((label) => label.name),
        draft: data.draft ?? false,
        state: pullState(data.state, data.merged_at),
        baseRef: data.base.ref,
        // 응답의 base.sha 는 PR 을 열 때의 base 브랜치 끝이다. 브랜치가 나아가도 바뀌지 않는다.
        baseSha: baseTip ?? data.base.sha,
        headRef: data.head.ref,
        headSha: data.head.sha,
        // head 저장소가 지워졌으면(null) 어디서 왔는지 알 수 없으므로 포크로 본다.
        isFork: data.head.repo === null || data.head.repo.id !== data.base.repo.id,
        createdAt: data.created_at,
        closedAt: data.closed_at,
        defaultBranch: data.base.repo.default_branch,
      };
    },

    async listFiles(ref: PullRef): Promise<RemoteFile[]> {
      const files = await octokit.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
        owner: ref.owner,
        repo: ref.name,
        pull_number: ref.number,
        per_page: PAGE,
      });
      return files.map(toRemoteFile);
    },

    async listReviews(ref: PullRef): Promise<RemoteReview[]> {
      const page = (after: string | null) =>
        graphqlParsed(octokit, ReviewsSchema, REVIEWS_QUERY, { ...pullVariables(ref), after }).then(
          (data) => data.repository.pullRequest.reviews,
        );
      const nodes = await collect(await page(null), page);
      return nodes.map((review) => ({
        id: review.id,
        author: review.author?.login ?? GHOST,
        body: review.body,
        state: review.state,
        commitSha: review.commit?.oid ?? null,
        submittedAt: review.submittedAt,
        url: review.url,
      }));
    },

    async listThreads(ref: PullRef): Promise<RemoteThread[]> {
      const page = (after: string | null) =>
        graphqlParsed(octokit, ThreadsSchema, THREADS_QUERY, { ...pullVariables(ref), after }).then(
          (data) => data.repository.pullRequest.reviewThreads,
        );
      const threads = await collect(await page(null), page);

      const commentsByThread = new Map<string, CommentNode[]>();
      for (const thread of threads) {
        const comments = await collect(thread.comments, async (after) => {
          const data = await graphqlParsed(octokit, ThreadCommentsSchema, THREAD_COMMENTS_QUERY, {
            id: thread.id,
            after,
          });
          return data.node.comments;
        });
        commentsByThread.set(thread.id, comments);
      }
      const reactions = await reactionsOf([...commentsByThread.values()].flat());

      return threads.map((thread) => ({
        id: thread.id,
        path: thread.path,
        side: thread.diffSide,
        line: thread.line,
        startLine: thread.startLine,
        subject: thread.subjectType === 'FILE' ? 'file' : 'line',
        isResolved: thread.isResolved,
        isOutdated: thread.isOutdated,
        resolvedBy: thread.resolvedBy?.login ?? null,
        comments: (commentsByThread.get(thread.id) ?? []).map(
          (comment): RemoteThreadComment => ({
            id: comment.id,
            reviewId: comment.pullRequestReview?.id ?? null,
            author: comment.author?.login ?? GHOST,
            body: comment.body,
            createdAt: comment.createdAt,
            url: comment.url,
            thumbsUpBy: reactions.get(comment.id)?.up ?? [],
            thumbsDownBy: reactions.get(comment.id)?.down ?? [],
          }),
        ),
      }));
    },

    async compare(repo: RepoRef, base: string, head: string): Promise<CompareResult | null> {
      try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
          owner: repo.owner,
          repo: repo.name,
          basehead: `${base}...${head}`,
        });
        const files = (data.files ?? []).map(toRemoteFile);
        return {
          status: data.status,
          aheadBy: data.ahead_by,
          behindBy: data.behind_by,
          files,
          truncated: files.length >= COMPARE_FILE_LIMIT,
        };
      } catch (error) {
        if (httpStatusOf(error) === 404) return null;
        throw error;
      }
    },

    async listPullsUpdatedSince(repo: RepoRef, since: Date): Promise<PullSummary[]> {
      const result: PullSummary[] = [];
      const pages = octokit.paginate.iterator('GET /repos/{owner}/{repo}/pulls', {
        owner: repo.owner,
        repo: repo.name,
        state: 'all',
        sort: 'updated',
        direction: 'desc',
        per_page: PAGE,
      });
      for await (const { data } of pages) {
        for (const pull of data) {
          // 최근 갱신순이므로 since 보다 오래된 것이 나오면 그 뒤는 모두 더 오래됐다.
          if (Date.parse(pull.updated_at) < since.getTime()) return result;
          result.push({
            number: pull.number,
            state: pullState(pull.state, pull.merged_at),
            updatedAt: pull.updated_at,
          });
        }
      }
      return result;
    },

    async listIssueComments(ref: PullRef): Promise<IssueComment[]> {
      const comments = await octokit.paginate(
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { owner: ref.owner, repo: ref.name, issue_number: ref.number, per_page: PAGE },
      );
      return comments.map((comment) => ({
        id: comment.node_id,
        author: comment.user?.login ?? GHOST,
        body: comment.body ?? '',
        createdAt: comment.created_at,
        url: comment.html_url,
      }));
    },

    async readFile(repo: RepoRef, sha: string, path: string): Promise<string | null> {
      try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner: repo.owner,
          repo: repo.name,
          path,
          ref: sha,
        });
        // 디렉터리면 배열이 온다. 1MB 를 넘는 파일은 content 가 비고 encoding 이 none 이다.
        if (Array.isArray(data) || data.type !== 'file' || data.encoding !== 'base64') return null;
        return Buffer.from(data.content, 'base64').toString('utf8');
      } catch (error) {
        if (httpStatusOf(error) === 404) return null;
        throw error;
      }
    },
  };
}

/**
 * 브랜치의 지금 끝 커밋. 브랜치가 없으면 null (머지된 뒤 지워진 base 브랜치 등).
 *
 * 설정은 base 브랜치에서 읽는다. PR 응답의 `base.sha` 로 읽던 때에는 실제로 이런 일이 있었다:
 * 기본 브랜치에 리뷰 설정(모델)을 머지했는데, 그 전에 열린 PR 은 `/review` 로 다시 돌려도 예전 설정으로 돌았다.
 * `base.sha` 는 PR 을 열 때의 기본 브랜치 끝에 머물러 있었다.
 */
async function branchTip(
  octokit: GitHubOctokit,
  repo: { owner: string; name: string },
  branch: string,
): Promise<string | null> {
  try {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
      owner: repo.owner,
      repo: repo.name,
      ref: `heads/${branch}`,
    });
    return data.object.sha;
  } catch (error) {
    if (httpStatusOf(error) === 404) return null;
    throw error;
  }
}

function pullVariables(ref: PullRef) {
  return { owner: ref.owner, name: ref.name, number: ref.number };
}

function pullState(state: string, mergedAt: string | null): PullSummary['state'] {
  if (state === 'open') return 'open';
  return mergedAt === null ? 'closed' : 'merged';
}

function toRemoteFile(file: {
  filename: string;
  previous_filename?: string;
  status: RemoteFile['status'];
  additions: number;
  deletions: number;
  patch?: string;
}): RemoteFile {
  return {
    path: file.filename,
    previousPath: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
  };
}
