import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GitHubRejectedError, type RemoteReview, type RemoteThread } from '../github/types.ts';
import { SHA_BASE, SHA_HEAD } from './builders.ts';
import { createFakeGitHub } from './fake-github.ts';

const REF = { owner: 'acme', name: 'app', number: 7 };
const REPO = { owner: 'acme', name: 'app' };

function review(id: string, overrides: Partial<RemoteReview> = {}): RemoteReview {
  return {
    id,
    author: 'github-actions',
    body: '',
    state: 'COMMENTED',
    commitSha: SHA_HEAD,
    submittedAt: '2024-12-01T00:00:00Z',
    url: `https://github.com/acme/app/pull/7#${id}`,
    ...overrides,
  };
}

function thread(id: string, overrides: Partial<RemoteThread> = {}): RemoteThread {
  return {
    id,
    path: 'src/a.ts',
    side: 'RIGHT',
    line: 3,
    startLine: null,
    subject: 'line',
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    comments: [
      {
        id: `${id}-c1`,
        reviewId: 'R0',
        author: 'github-actions',
        body: '지적',
        createdAt: '2024-12-01T00:00:00Z',
        url: `https://github.com/acme/app/pull/7#${id}`,
        thumbsUpBy: [],
        thumbsDownBy: [],
      },
    ],
    ...overrides,
  };
}

function kindOf(error: unknown) {
  return error instanceof GitHubRejectedError ? error.kind : null;
}

describe('createFakeGitHub reader', () => {
  it('seed 로 넣은 PR, 파일, compare, 저장소 파일을 돌려준다', async () => {
    const { reader } = createFakeGitHub({
      viewer: 'bot',
      compare: {
        [`${SHA_BASE}...${SHA_HEAD}`]: {
          status: 'ahead',
          aheadBy: 1,
          behindBy: 0,
          files: [],
          truncated: false,
        },
      },
      repoFiles: { [SHA_BASE]: { 'a.yml': 'x: 1' } },
    });

    assert.equal(await reader.viewerLogin(), 'bot');
    assert.equal((await reader.getPullRequest(REF)).nodeId, 'PR_node7');
    assert.equal((await reader.compare(REPO, SHA_BASE, SHA_HEAD))?.aheadBy, 1);
    assert.equal(await reader.compare(REPO, SHA_HEAD, SHA_BASE), null);
    assert.equal(await reader.readFile(REPO, SHA_BASE, 'a.yml'), 'x: 1');
    assert.equal(await reader.readFile(REPO, SHA_HEAD, 'a.yml'), null);
  });

  it('listPullsUpdatedSince 는 since 이후 것을 최근 갱신순으로 준다', async () => {
    const { reader } = createFakeGitHub({
      pulls: [
        { number: 1, state: 'open', updatedAt: '2025-01-01T00:00:00Z' },
        { number: 2, state: 'merged', updatedAt: '2025-01-05T00:00:00Z' },
        { number: 3, state: 'closed', updatedAt: '2025-01-03T00:00:00Z' },
      ],
    });

    const pulls = await reader.listPullsUpdatedSince(REPO, new Date('2025-01-02T00:00:00Z'));

    assert.deepEqual(
      pulls.map((p) => p.number),
      [2, 3],
    );
  });
});

describe('createFakeGitHub writer', () => {
  it('보류 리뷰는 제출 전에는 스레드가 보이지 않고, 제출하면 리뷰와 스레드가 보인다', async () => {
    const { reader, writer } = createFakeGitHub();

    const { reviewId } = await writer.createPendingReview({
      pullRequestId: 'PR_node7',
      commitSha: SHA_HEAD,
    });
    const { threadId } = await writer.addThread({
      reviewId,
      path: 'src/a.ts',
      body: '지적',
      target: { kind: 'line', side: 'RIGHT', line: 5, startLine: 5 },
    });
    assert.equal((await reader.listReviews(REF))[0]?.state, 'PENDING');
    assert.deepEqual(await reader.listThreads(REF), []);

    const submitted = await writer.submitReview({ reviewId, event: 'APPROVE', body: '요약' });

    const [posted] = await reader.listReviews(REF);
    assert.equal(posted?.state, 'APPROVED');
    assert.equal(posted?.body, '요약');
    assert.notEqual(posted?.submittedAt, null);
    assert.deepEqual(submitted, { url: posted?.url, author: 'github-actions' });
    const threads = await reader.listThreads(REF);
    assert.equal(threads[0]?.id, threadId);
    assert.equal(threads[0]?.startLine, null);
    assert.equal(threads[0]?.comments[0]?.reviewId, reviewId);
  });

  it('계정당 보류 리뷰는 하나다. 둘째를 만들면 validation 거부다', async () => {
    const { writer } = createFakeGitHub();
    await writer.createPendingReview({ pullRequestId: 'PR_node7', commitSha: SHA_HEAD });

    await assert.rejects(
      writer.createPendingReview({ pullRequestId: 'PR_node7', commitSha: SHA_HEAD }),
      (error) => kindOf(error) === 'validation',
    );
  });

  it('보류 리뷰를 지우면 리뷰와 그 스레드, 답글이 사라진다', async () => {
    const { reader, writer, state } = createFakeGitHub({ threads: [thread('T0')] });
    const { reviewId } = await writer.createPendingReview({
      pullRequestId: 'PR_node7',
      commitSha: SHA_HEAD,
    });
    await writer.addThread({ reviewId, path: 'a.ts', body: 'b', target: { kind: 'file' } });
    await writer.addReply({ reviewId, threadId: 'T0', body: '답글' });

    await writer.deleteReview(reviewId);

    assert.deepEqual(await reader.listReviews(REF), []);
    assert.equal(state.threads.length, 1);
    assert.equal(state.threads[0]?.comments.length, 1);
  });

  it('답글은 제출하면 기존 스레드에 보인다', async () => {
    const { reader, writer } = createFakeGitHub({ threads: [thread('T0')] });
    const { reviewId } = await writer.createPendingReview({
      pullRequestId: 'PR_node7',
      commitSha: SHA_HEAD,
    });
    await writer.addReply({ reviewId, threadId: 'T0', body: '답글' });
    assert.equal((await reader.listThreads(REF))[0]?.comments.length, 1);

    await writer.submitReview({ reviewId, event: 'COMMENT', body: '' });

    const comments = (await reader.listThreads(REF))[0]?.comments ?? [];
    assert.deepEqual(
      comments.map((c) => [c.body, c.reviewId]),
      [
        ['지적', 'R0'],
        ['답글', reviewId],
      ],
    );
  });

  it('resolve 하면 isResolved 가 바뀌고, dismiss 하면 리뷰가 DISMISSED 가 된다', async () => {
    const { reader, writer } = createFakeGitHub({
      threads: [thread('T0')],
      reviews: [review('R0', { state: 'APPROVED' })],
    });

    await writer.resolveThread('T0');
    await writer.dismissReview({ reviewId: 'R0', message: '판정이 바뀜' });

    const [resolved] = await reader.listThreads(REF);
    assert.equal(resolved?.isResolved, true);
    assert.equal(resolved?.resolvedBy, 'github-actions');
    assert.equal((await reader.listReviews(REF))[0]?.state, 'DISMISSED');
  });

  it('대화 탭 코멘트는 seed 뒤에 더해져 오래된 순으로 보이고, 작성자는 viewer 다', async () => {
    const seeded = {
      id: 'IC_0',
      author: 'dev',
      body: '사람',
      createdAt: '2024-12-01T00:00:00Z',
      url: 'https://github.com/acme/app/pull/7#issuecomment-0',
    };
    const { reader, writer, state } = createFakeGitHub({ viewer: 'bot', issueComments: [seeded] });

    const { url } = await writer.addIssueComment({ ref: REF, body: '건너뜀' });

    const comments = await reader.listIssueComments(REF);
    assert.deepEqual(
      comments.map((c) => [c.author, c.body]),
      [
        ['dev', '사람'],
        ['bot', '건너뜀'],
      ],
    );
    assert.equal(comments[1]?.url, url);
    assert.deepEqual(state.calls, [
      { method: 'addIssueComment', input: { ref: REF, body: '건너뜀' } },
    ]);
  });

  it('호출을 기록한다', async () => {
    const { writer, state } = createFakeGitHub({ threads: [thread('T0')] });

    await writer.resolveThread('T0');

    assert.deepEqual(state.calls, [{ method: 'resolveThread', input: 'T0' }]);
  });

  it('닫힌 스레드를 다시 열면 닫은 계정이 지워지고, 다시 닫으면 이 계정이 닫은 것이 된다', async () => {
    const { reader, writer, state } = createFakeGitHub({
      threads: [thread('T0', { isResolved: true, resolvedBy: 'alice' })],
    });
    const stateOf = async () => {
      const [found] = await reader.listThreads(REF);
      return [found?.isResolved, found?.resolvedBy];
    };

    await writer.unresolveThread('T0');
    assert.deepEqual(await stateOf(), [false, null]);
    await writer.resolveThread('T0');
    assert.deepEqual(await stateOf(), [true, state.viewer]);

    state.failures.rejectUnresolve = true;
    await assert.rejects(writer.unresolveThread('T0'), (error) => kindOf(error) === 'forbidden');
    assert.deepEqual(await stateOf(), [true, state.viewer]);
  });
});

describe('createFakeGitHub failures', () => {
  async function pending(fake: ReturnType<typeof createFakeGitHub>) {
    return (
      await fake.writer.createPendingReview({ pullRequestId: 'PR_node7', commitSha: SHA_HEAD })
    ).reviewId;
  }

  it('지정한 경로와 줄의 스레드만 validation 으로 거부한다', async () => {
    const fake = createFakeGitHub({ failures: { rejectThreadsAt: [{ path: 'a.ts', line: 3 }] } });
    const reviewId = await pending(fake);
    const at = (line: number) => ({
      reviewId,
      path: 'a.ts',
      body: 'b',
      target: { kind: 'line' as const, side: 'RIGHT' as const, line, startLine: null },
    });

    await assert.rejects(fake.writer.addThread(at(3)), (error) => kindOf(error) === 'validation');
    await fake.writer.addThread(at(4));
  });

  it('APPROVE 제출을 지정한 종류로 거부하고, COMMENT 는 받는다', async () => {
    const fake = createFakeGitHub({ failures: { rejectSubmit: { APPROVE: 'forbidden' } } });
    const reviewId = await pending(fake);

    await assert.rejects(
      fake.writer.submitReview({ reviewId, event: 'APPROVE', body: '' }),
      (error) => kindOf(error) === 'forbidden',
    );
    await fake.writer.submitReview({ reviewId, event: 'COMMENT', body: '' });

    assert.equal(fake.state.reviews[0]?.state, 'COMMENTED');
  });

  it('resolve 와 dismiss 를 forbidden 으로 거부한다', async () => {
    const fake = createFakeGitHub({
      threads: [thread('T0')],
      reviews: [review('R0', { state: 'APPROVED' })],
      failures: { rejectResolve: true, rejectDismiss: true },
    });

    await assert.rejects(fake.writer.resolveThread('T0'), (error) => kindOf(error) === 'forbidden');
    await assert.rejects(
      fake.writer.dismissReview({ reviewId: 'R0', message: 'm' }),
      (error) => kindOf(error) === 'forbidden',
    );
    assert.equal(fake.state.threads[0]?.isResolved, false);
  });

  it('대화 탭 코멘트를 forbidden 으로 거부하고 아무것도 달지 않는다', async () => {
    const fake = createFakeGitHub({ failures: { rejectIssueComment: true } });

    await assert.rejects(
      fake.writer.addIssueComment({ ref: REF, body: 'b' }),
      (error) => kindOf(error) === 'forbidden',
    );
    assert.deepEqual(await fake.reader.listIssueComments(REF), []);
    assert.equal(fake.state.calls.length, 1);
  });

  it('n번째 쓰기 호출에서 일반 오류를 던지고 아무것도 바꾸지 않는다', async () => {
    const fake = createFakeGitHub({ failures: { failOnWriteCall: 2 } });
    const reviewId = await pending(fake);

    await assert.rejects(
      fake.writer.addThread({ reviewId, path: 'a.ts', body: 'b', target: { kind: 'file' } }),
      (error) => error instanceof Error && kindOf(error) === null,
    );
    assert.equal(fake.state.threads.length, 0);
    assert.equal(fake.state.calls.length, 2);
  });

  it('응답을 잃은 제출은 오류를 던지지만 리뷰는 제출돼 있다', async () => {
    const fake = createFakeGitHub({ failures: { submitLosesResponse: true } });
    const reviewId = await pending(fake);

    await assert.rejects(fake.writer.submitReview({ reviewId, event: 'COMMENT', body: '본문' }));

    const reviews = await fake.reader.listReviews(REF);
    assert.equal(reviews[0]?.state, 'COMMENTED');
    assert.equal(reviews[0]?.body, '본문');
    assert.equal(fake.state.calls.filter((c) => c.method === 'submitReview').length, 1);
  });
});
