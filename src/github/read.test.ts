import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SHA_BASE, SHA_HEAD } from '../testing/builders.ts';
import { type FakeResponse, fakeFetch, type RecordedRequest, testOctokit } from './fake-fetch.ts';
import { createReader } from './read.ts';

const REF = { owner: 'acme', name: 'web', number: 7 };
const REPO = { owner: 'acme', name: 'web' };

function readerWith(handler: (request: RecordedRequest) => FakeResponse) {
  const { fetch, requests } = fakeFetch(handler);
  return { reader: createReader(testOctokit(fetch)), requests };
}

function restPull(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    node_id: 'PR_7',
    html_url: 'https://github.com/acme/web/pull/7',
    title: '제목',
    body: '본문',
    user: { login: 'dev' },
    labels: [{ name: 'bug' }],
    draft: false,
    state: 'open',
    merged_at: null,
    created_at: '2025-01-01T00:00:00Z',
    closed_at: null,
    base: { ref: 'main', sha: SHA_BASE, repo: { id: 1, default_branch: 'trunk' } },
    head: { ref: 'feature', sha: SHA_HEAD, repo: { id: 1 } },
    ...overrides,
  };
}

/** PR 하나를 답하는 가짜. base 브랜치의 끝을 묻는 요청에는 없다고 답해, baseSha 가 PR 응답의 값이 되게 한다. */
function pullReader(overrides: Record<string, unknown> = {}) {
  return readerWith((request) =>
    request.path.startsWith('/repos/acme/web/git/ref/')
      ? { status: 404, body: { message: 'Not Found' } }
      : { body: restPull(overrides) },
  );
}

function restFile(filename: string, overrides: Record<string, unknown> = {}) {
  return {
    filename,
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '@@ -1 +1 @@\n-a\n+b',
    ...overrides,
  };
}

function pageInfo(endCursor: string | null = null) {
  return { hasNextPage: endCursor !== null, endCursor };
}

function gqlComment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    body: `${id} 본문`,
    createdAt: '2025-01-01T00:00:00Z',
    url: `https://github.com/acme/web/pull/7#discussion_${id}`,
    author: { login: 'reviewer' },
    pullRequestReview: { id: 'R1' },
    up: { totalCount: 0 },
    down: { totalCount: 0 },
    ...overrides,
  };
}

function gqlThread(id: string, comments: unknown[], next: string | null = null) {
  return {
    id,
    path: 'src/a.ts',
    diffSide: 'RIGHT',
    line: 10,
    startLine: null,
    subjectType: 'LINE',
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    comments: { pageInfo: pageInfo(next), nodes: comments },
  };
}

function threadsPage(nodes: unknown[], next: string | null = null) {
  return {
    body: {
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: pageInfo(next), nodes } } } },
    },
  };
}

describe('getPullRequest', () => {
  it('baseSha 는 PR 응답의 값이 아니라 base 브랜치의 지금 끝 커밋이다', async () => {
    // 실제로 본 일이다. PR 응답의 base.sha 는 PR 을 열 때의 base 브랜치 끝이고, 브랜치가 나아가도 그대로다.
    // 기본 브랜치에 머지한 리뷰 설정(모델)이 이미 열려 있던 PR 의 재리뷰에 적용되지 않았다.
    const tip = 'd'.repeat(40);
    const { reader, requests } = readerWith((request) =>
      request.path.startsWith('/repos/acme/web/git/ref/')
        ? { body: { ref: 'refs/heads/release/1.x', object: { sha: tip, type: 'commit' } } }
        : {
            body: restPull({
              base: { ref: 'release/1.x', sha: SHA_BASE, repo: { id: 1, default_branch: 'trunk' } },
            }),
          },
    );

    const pr = await reader.getPullRequest(REF);

    assert.equal(pr.baseSha, tip);
    assert.equal(pr.baseRef, 'release/1.x');
    assert.deepEqual(
      requests.map((request) => request.path),
      ['/repos/acme/web/pulls/7', '/repos/acme/web/git/ref/heads%2Frelease%2F1.x'],
    );
  });

  it('base 브랜치가 지워졌으면 PR 응답의 base.sha 를 쓴다', async () => {
    const { reader } = readerWith((request) =>
      request.path.startsWith('/repos/acme/web/git/ref/')
        ? { status: 404, body: { message: 'Not Found' } }
        : { body: restPull() },
    );
    assert.equal((await reader.getPullRequest(REF)).baseSha, SHA_BASE);
  });

  it('열린 PR 을 조회하면 REST 응답을 RemotePullRequest 로 옮긴다', async () => {
    const { reader, requests } = readerWith((request) =>
      request.path.startsWith('/repos/acme/web/git/ref/')
        ? { body: { ref: 'refs/heads/main', object: { sha: SHA_BASE, type: 'commit' } } }
        : { body: restPull() },
    );

    const pr = await reader.getPullRequest(REF);

    assert.equal(requests[0]?.path, '/repos/acme/web/pulls/7');
    assert.deepEqual(pr, {
      number: 7,
      nodeId: 'PR_7',
      url: 'https://github.com/acme/web/pull/7',
      title: '제목',
      body: '본문',
      author: 'dev',
      labels: ['bug'],
      draft: false,
      state: 'open',
      baseRef: 'main',
      baseSha: SHA_BASE,
      headRef: 'feature',
      headSha: SHA_HEAD,
      isFork: false,
      createdAt: '2025-01-01T00:00:00Z',
      closedAt: null,
      defaultBranch: 'trunk',
    });
  });

  it('닫힌 PR 은 merged_at 이 있으면 merged, 없으면 closed 다', async () => {
    const merged = pullReader({ state: 'closed', merged_at: '2025-01-02T00:00:00Z' });
    const closed = pullReader({ state: 'closed' });

    assert.equal((await merged.reader.getPullRequest(REF)).state, 'merged');
    assert.equal((await closed.reader.getPullRequest(REF)).state, 'closed');
  });

  it('head 저장소가 다르거나 지워졌으면 포크로 본다', async () => {
    const other = pullReader({ head: { ref: 'f', sha: SHA_HEAD, repo: { id: 2 } } });
    const deleted = pullReader({ head: { ref: 'f', sha: SHA_HEAD, repo: null } });

    assert.equal((await other.reader.getPullRequest(REF)).isFork, true);
    assert.equal((await deleted.reader.getPullRequest(REF)).isFork, true);
  });

  it('본문이 null 이면 빈 문자열로 준다', async () => {
    const { reader } = pullReader({ body: null });

    assert.equal((await reader.getPullRequest(REF)).body, '');
  });
});

describe('listFiles', () => {
  it('두 페이지에 걸친 파일을 모두 모으고, patch 가 없으면 null 로 준다', async () => {
    const { reader, requests } = readerWith((request) => {
      if (request.path.includes('page=2')) {
        return { body: [restFile('b.png', { patch: undefined, status: 'added' })] };
      }
      return {
        body: [restFile('a.ts', { status: 'renamed', previous_filename: 'old.ts' })],
        headers: {
          link: '<https://api.github.com/repos/acme/web/pulls/7/files?per_page=100&page=2>; rel="next"',
        },
      };
    });

    const files = await reader.listFiles(REF);

    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.path, '/repos/acme/web/pulls/7/files?per_page=100');
    assert.deepEqual(files, [
      {
        path: 'a.ts',
        previousPath: 'old.ts',
        status: 'renamed',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n-a\n+b',
      },
      {
        path: 'b.png',
        previousPath: null,
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: null,
      },
    ]);
  });
});

describe('listIssueComments', () => {
  it('대화 탭 코멘트를 두 페이지까지 모으고, 로그인은 그대로, 지워진 계정은 ghost 로 준다', async () => {
    const restComment = (n: number, user: { login: string } | null) => ({
      id: n,
      node_id: `IC_${n}`,
      user,
      body: `본문 ${n}`,
      created_at: `2025-01-0${n}T00:00:00Z`,
      html_url: `https://github.com/acme/web/pull/7#issuecomment-${n}`,
    });
    const { reader, requests } = readerWith((request) => {
      if (request.path.includes('page=2')) return { body: [restComment(2, null)] };
      return {
        body: [restComment(1, { login: 'github-actions[bot]' })],
        headers: {
          link: '<https://api.github.com/repos/acme/web/issues/7/comments?per_page=100&page=2>; rel="next"',
        },
      };
    });

    const comments = await reader.listIssueComments(REF);

    assert.equal(requests[0]?.path, '/repos/acme/web/issues/7/comments?per_page=100');
    assert.deepEqual(comments, [
      {
        id: 'IC_1',
        author: 'github-actions[bot]',
        body: '본문 1',
        createdAt: '2025-01-01T00:00:00Z',
        url: 'https://github.com/acme/web/pull/7#issuecomment-1',
      },
      {
        id: 'IC_2',
        author: 'ghost',
        body: '본문 2',
        createdAt: '2025-01-02T00:00:00Z',
        url: 'https://github.com/acme/web/pull/7#issuecomment-2',
      },
    ]);
  });
});

describe('listReviews', () => {
  it('리뷰를 끝까지 페이지네이션하고, 작성자가 없으면 ghost 로 준다', async () => {
    const review = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      author: { login: 'bot' },
      body: '',
      state: 'COMMENTED',
      commit: { oid: SHA_HEAD },
      submittedAt: '2025-01-01T00:00:00Z',
      url: `https://github.com/acme/web/pull/7#${id}`,
      ...overrides,
    });
    const { reader, requests } = readerWith((request) => {
      const after = request.variables.after;
      const nodes =
        after === 'c1'
          ? [review('R2', { author: null, state: 'PENDING', submittedAt: null, commit: null })]
          : [review('R1')];
      return {
        body: {
          data: {
            repository: {
              pullRequest: { reviews: { pageInfo: pageInfo(after === 'c1' ? null : 'c1'), nodes } },
            },
          },
        },
      };
    });

    const reviews = await reader.listReviews(REF);

    assert.deepEqual(
      requests.map((r) => r.variables),
      [
        { owner: 'acme', name: 'web', number: 7, after: null },
        { owner: 'acme', name: 'web', number: 7, after: 'c1' },
      ],
    );
    assert.deepEqual(
      reviews.map((r) => [r.id, r.author, r.state, r.commitSha, r.submittedAt]),
      [
        ['R1', 'bot', 'COMMENTED', SHA_HEAD, '2025-01-01T00:00:00Z'],
        ['R2', 'ghost', 'PENDING', null, null],
      ],
    );
  });
});

describe('listThreads', () => {
  it('스레드 페이지와 스레드 안의 다음 코멘트 페이지를 모두 이어 받는다', async () => {
    const { reader, requests } = readerWith((request) => {
      if (request.query.includes('reviewThreads(')) {
        if (request.variables.after === 't1') {
          return threadsPage([gqlThread('T2', [gqlComment('C3')])]);
        }
        return threadsPage([gqlThread('T1', [gqlComment('C1')], 'cc1')], 't1');
      }
      assert.match(request.query, /PullRequestReviewThread/);
      assert.deepEqual(request.variables, { id: 'T1', after: 'cc1' });
      return {
        body: {
          data: {
            node: {
              comments: {
                pageInfo: pageInfo(),
                nodes: [gqlComment('C2', { author: { login: 'dev' } })],
              },
            },
          },
        },
      };
    });

    const threads = await reader.listThreads(REF);

    assert.equal(requests.length, 3);
    assert.deepEqual(
      threads.map((t) => [t.id, t.comments.map((c) => `${c.id}:${c.author}`)]),
      [
        ['T1', ['C1:reviewer', 'C2:dev']],
        ['T2', ['C3:reviewer']],
      ],
    );
  });

  it('스레드와 코멘트의 필드를 옮긴다. 작성자가 없으면 ghost, 파일 단위 스레드는 subject 가 file 이다', async () => {
    const { reader } = readerWith(() =>
      threadsPage([
        {
          ...gqlThread('T1', [gqlComment('C1', { author: null, pullRequestReview: null })]),
          path: 'docs/a.md',
          diffSide: 'LEFT',
          line: null,
          startLine: null,
          subjectType: 'FILE',
          isResolved: true,
          isOutdated: true,
          resolvedBy: { login: 'lead' },
        },
      ]),
    );

    const [thread] = await reader.listThreads(REF);

    assert.deepEqual(thread, {
      id: 'T1',
      path: 'docs/a.md',
      side: 'LEFT',
      line: null,
      startLine: null,
      subject: 'file',
      isResolved: true,
      isOutdated: true,
      resolvedBy: 'lead',
      comments: [
        {
          id: 'C1',
          reviewId: null,
          author: 'ghost',
          body: 'C1 본문',
          createdAt: '2025-01-01T00:00:00Z',
          url: 'https://github.com/acme/web/pull/7#discussion_C1',
          thumbsUpBy: [],
          thumbsDownBy: [],
        },
      ],
    });
  });

  it('반응이 있는 코멘트만 따로 조회해 👍·👎 로그인을 옮기고, 100개를 넘는 반응은 이어 받는다', async () => {
    const { reader, requests } = readerWith((request) => {
      if (request.query.includes('reviewThreads(')) {
        return threadsPage([
          gqlThread('T1', [
            gqlComment('C1', { up: { totalCount: 101 }, down: { totalCount: 1 } }),
            gqlComment('C2'),
          ]),
        ]);
      }
      if (request.query.includes('nodes(ids:')) {
        assert.deepEqual(request.variables, { ids: ['C1'] });
        return {
          body: {
            data: {
              nodes: [
                {
                  id: 'C1',
                  up: { pageInfo: pageInfo('u1'), nodes: [{ user: { login: 'a' } }] },
                  down: { pageInfo: pageInfo(), nodes: [{ user: null }] },
                },
              ],
            },
          },
        };
      }
      assert.deepEqual(request.variables, { id: 'C1', content: 'THUMBS_UP', after: 'u1' });
      return {
        body: {
          data: {
            node: { reactions: { pageInfo: pageInfo(), nodes: [{ user: { login: 'b' } }] } },
          },
        },
      };
    });

    const [thread] = await reader.listThreads(REF);

    assert.equal(requests.length, 3);
    assert.deepEqual(
      thread?.comments.map((c) => [c.id, c.thumbsUpBy, c.thumbsDownBy]),
      [
        ['C1', ['a', 'b'], ['ghost']],
        ['C2', [], []],
      ],
    );
  });
});

describe('compare', () => {
  it('비교 결과를 옮긴다', async () => {
    const { reader, requests } = readerWith(() => ({
      body: {
        status: 'diverged',
        ahead_by: 2,
        behind_by: 3,
        files: [restFile('a.ts')],
      },
    }));

    const result = await reader.compare(REPO, SHA_BASE, SHA_HEAD);

    assert.equal(requests[0]?.path, `/repos/acme/web/compare/${SHA_BASE}...${SHA_HEAD}`);
    assert.deepEqual(result, {
      status: 'diverged',
      aheadBy: 2,
      behindBy: 3,
      files: [
        {
          path: 'a.ts',
          previousPath: null,
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1 +1 @@\n-a\n+b',
        },
      ],
      truncated: false,
    });
  });

  it('파일이 300개면 잘렸다고 본다', async () => {
    const files = Array.from({ length: 300 }, (_, i) => restFile(`f${i}.ts`));
    const { reader } = readerWith(() => ({
      body: { status: 'ahead', ahead_by: 1, behind_by: 0, files },
    }));

    assert.equal((await reader.compare(REPO, SHA_BASE, SHA_HEAD))?.truncated, true);
  });

  it('커밋을 찾지 못해 404 면 null 이다', async () => {
    const { reader } = readerWith(() => ({ status: 404, body: { message: 'Not Found' } }));

    assert.equal(await reader.compare(REPO, SHA_BASE, SHA_HEAD), null);
  });
});

describe('listPullsUpdatedSince', () => {
  it('최근 갱신순으로 넘기다가 since 보다 오래된 PR 이 나오면 멈춘다', async () => {
    const pull = (number: number, updatedAt: string, state = 'open', merged = false) => ({
      number,
      state,
      merged_at: merged ? updatedAt : null,
      updated_at: updatedAt,
    });
    const { reader, requests } = readerWith((request) => {
      if (request.path.includes('page=2')) {
        return {
          body: [pull(3, '2025-01-05T00:00:00Z', 'closed'), pull(2, '2025-01-01T00:00:00Z')],
          headers: { link: '<https://api.github.com/repos/acme/web/pulls?page=3>; rel="next"' },
        };
      }
      return {
        body: [pull(5, '2025-01-10T00:00:00Z'), pull(4, '2025-01-09T00:00:00Z', 'closed', true)],
        headers: { link: '<https://api.github.com/repos/acme/web/pulls?page=2>; rel="next"' },
      };
    });

    const pulls = await reader.listPullsUpdatedSince(REPO, new Date('2025-01-03T00:00:00Z'));

    assert.equal(requests.length, 2);
    assert.match(requests[0]?.path ?? '', /state=all&sort=updated&direction=desc/);
    assert.deepEqual(pulls, [
      { number: 5, state: 'open', updatedAt: '2025-01-10T00:00:00Z' },
      { number: 4, state: 'merged', updatedAt: '2025-01-09T00:00:00Z' },
      { number: 3, state: 'closed', updatedAt: '2025-01-05T00:00:00Z' },
    ]);
  });
});

describe('readFile', () => {
  it('base64 내용을 UTF-8 로 풀어 준다', async () => {
    const { reader, requests } = readerWith(() => ({
      body: {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from('설정: 1\n', 'utf8').toString('base64'),
      },
    }));

    const content = await reader.readFile(REPO, SHA_BASE, '.github/code-review/config.yml');

    assert.equal(content, '설정: 1\n');
    const path = requests[0]?.path ?? '';
    assert.match(
      path,
      /^\/repos\/acme\/web\/contents\/\.github(%2F|\/)code-review(%2F|\/)config\.yml\?/,
    );
    assert.match(path, new RegExp(`ref=${SHA_BASE}`));
  });

  it('파일이 없으면 null 이다', async () => {
    const { reader } = readerWith(() => ({ status: 404, body: { message: 'Not Found' } }));

    assert.equal(await reader.readFile(REPO, SHA_BASE, 'none.yml'), null);
  });

  it('디렉터리이거나 1MB 를 넘어 내용이 없으면 null 이다', async () => {
    const dir = readerWith(() => ({ body: [{ type: 'file', name: 'a' }] }));
    const large = readerWith(() => ({ body: { type: 'file', encoding: 'none', content: '' } }));

    assert.equal(await dir.reader.readFile(REPO, SHA_BASE, 'dir'), null);
    assert.equal(await large.reader.readFile(REPO, SHA_BASE, 'big.bin'), null);
  });
});

describe('viewerLogin', () => {
  it('GraphQL viewer 의 로그인을 그대로 준다', async () => {
    const { reader } = readerWith(() => ({
      body: { data: { viewer: { login: 'github-actions' } } },
    }));

    assert.equal(await reader.viewerLogin(), 'github-actions');
  });
});
