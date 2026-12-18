import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SHA_HEAD } from '../testing/builders.ts';
import { createOctokit } from './client.ts';
import { type FakeResponse, fakeFetch, type RecordedRequest, testOctokit } from './fake-fetch.ts';
import { createReader } from './read.ts';
import { GitHubRejectedError } from './types.ts';
import { createWriter } from './write.ts';

function writerWith(handler: (request: RecordedRequest) => FakeResponse) {
  const { fetch, requests } = fakeFetch(handler);
  return { writer: createWriter(testOctokit(fetch)), requests };
}

const threadCreated = { body: { data: { addPullRequestReviewThread: { thread: { id: 'T1' } } } } };

function graphqlError(type: string | undefined, message: string): FakeResponse {
  return { body: { data: null, errors: [{ ...(type === undefined ? {} : { type }), message }] } };
}

function rejectedKind(error: unknown): string | null {
  return error instanceof GitHubRejectedError ? error.kind : null;
}

describe('createPendingReview', () => {
  it('event 없이 리뷰를 만들어 보류 리뷰의 ID 를 준다', async () => {
    const { writer, requests } = writerWith(() => ({
      body: { data: { addPullRequestReview: { pullRequestReview: { id: 'R1' } } } },
    }));

    const result = await writer.createPendingReview({ pullRequestId: 'PR_1', commitSha: SHA_HEAD });

    assert.deepEqual(result, { reviewId: 'R1' });
    assert.match(requests[0]?.query ?? '', /addPullRequestReview\(/);
    assert.deepEqual(requests[0]?.variables, {
      input: { pullRequestId: 'PR_1', commitOID: SHA_HEAD },
    });
  });
});

describe('addThread', () => {
  it('여러 줄 스레드는 line, side, startLine, startSide 를 보낸다', async () => {
    const { writer, requests } = writerWith(() => threadCreated);

    const result = await writer.addThread({
      reviewId: 'R1',
      path: 'src/a.ts',
      body: '지적',
      target: { kind: 'line', side: 'RIGHT', line: 12, startLine: 10 },
    });

    assert.deepEqual(result, { threadId: 'T1' });
    assert.deepEqual(requests[0]?.variables, {
      input: {
        pullRequestReviewId: 'R1',
        path: 'src/a.ts',
        body: '지적',
        subjectType: 'LINE',
        line: 12,
        side: 'RIGHT',
        startLine: 10,
        startSide: 'RIGHT',
      },
    });
  });

  it('startLine 이 null 이거나 line 과 같으면 한 줄 스레드로 보낸다', async () => {
    const { writer, requests } = writerWith(() => threadCreated);

    for (const startLine of [null, 5]) {
      await writer.addThread({
        reviewId: 'R1',
        path: 'a.ts',
        body: 'b',
        target: { kind: 'line', side: 'LEFT', line: 5, startLine },
      });
    }

    for (const request of requests) {
      assert.deepEqual(request.variables, {
        input: {
          pullRequestReviewId: 'R1',
          path: 'a.ts',
          body: 'b',
          subjectType: 'LINE',
          line: 5,
          side: 'LEFT',
        },
      });
    }
  });

  it('파일 단위 스레드는 subjectType FILE 만 보낸다', async () => {
    const { writer, requests } = writerWith(() => threadCreated);

    await writer.addThread({ reviewId: 'R1', path: 'a.ts', body: 'b', target: { kind: 'file' } });

    assert.deepEqual(requests[0]?.variables, {
      input: { pullRequestReviewId: 'R1', path: 'a.ts', body: 'b', subjectType: 'FILE' },
    });
  });

  it('성공 응답인데 thread 가 null 이면 validation 거부다', async () => {
    const { writer } = writerWith(() => ({
      body: { data: { addPullRequestReviewThread: { thread: null } } },
    }));

    await assert.rejects(
      writer.addThread({ reviewId: 'R1', path: 'a.ts', body: 'b', target: { kind: 'file' } }),
      (error) => rejectedKind(error) === 'validation',
    );
  });

  it('UNPROCESSABLE 오류는 validation 거부다', async () => {
    const { writer } = writerWith(() =>
      graphqlError('UNPROCESSABLE', 'line must be part of the diff'),
    );

    await assert.rejects(
      writer.addThread({ reviewId: 'R1', path: 'a.ts', body: 'b', target: { kind: 'file' } }),
      (error) => rejectedKind(error) === 'validation',
    );
  });
});

describe('submitReview', () => {
  it('판정과 본문을 넣어 제출하고 URL 과 작성자를 준다', async () => {
    const { writer, requests } = writerWith(() => ({
      body: {
        data: {
          submitPullRequestReview: {
            pullRequestReview: { url: 'https://x/r/1', author: { login: 'github-actions' } },
          },
        },
      },
    }));

    const result = await writer.submitReview({ reviewId: 'R1', event: 'APPROVE', body: '요약' });

    assert.deepEqual(result, { url: 'https://x/r/1', author: 'github-actions' });
    assert.deepEqual(requests[0]?.variables, {
      input: { pullRequestReviewId: 'R1', event: 'APPROVE', body: '요약' },
    });
  });

  it('권한 오류(FORBIDDEN, INSUFFICIENT_SCOPES, Resource not accessible)는 forbidden 거부다', async () => {
    const responses = [
      graphqlError('FORBIDDEN', 'GitHub Actions is not permitted to approve pull requests.'),
      graphqlError('INSUFFICIENT_SCOPES', 'missing scope'),
      graphqlError(undefined, 'Resource not accessible by integration'),
      { status: 403, body: { message: 'Resource not accessible by integration' } },
    ];
    for (const response of responses) {
      const { writer } = writerWith(() => response);
      await assert.rejects(
        writer.submitReview({ reviewId: 'R1', event: 'APPROVE', body: '' }),
        (error) => rejectedKind(error) === 'forbidden',
      );
    }
  });

  it('모르는 종류의 GraphQL 오류는 거부(validation)로 본다', async () => {
    const { writer } = writerWith(() => graphqlError('NOT_FOUND', 'Could not resolve to a node'));

    await assert.rejects(
      writer.submitReview({ reviewId: 'R1', event: 'COMMENT', body: '' }),
      (error) => error instanceof Error && rejectedKind(error) === 'validation',
    );
  });

  it('type 없이 extensions.code 만 있는 오류(쿼리가 스키마와 안 맞음)는 거부가 아니라 그대로 올라간다', async () => {
    for (const code of ['argumentNotAccepted', 'undefinedField']) {
      const { writer } = writerWith(() => ({
        body: {
          errors: [
            {
              message: `Field 'x' doesn't accept argument 'y'`,
              extensions: { code, name: 'x' },
            },
          ],
        },
      }));

      await assert.rejects(
        writer.submitReview({ reviewId: 'R1', event: 'COMMENT', body: '' }),
        (error) => error instanceof Error && rejectedKind(error) === null,
      );
    }
  });

  it('일시적인 장애로 알려진 GraphQL 오류는 그대로 올라간다', async () => {
    const { writer } = writerWith(() => graphqlError('SERVICE_UNAVAILABLE', 'try again later'));

    await assert.rejects(
      writer.submitReview({ reviewId: 'R1', event: 'COMMENT', body: '' }),
      (error) => error instanceof Error && rejectedKind(error) === null,
    );
  });
});

describe('그 밖의 뮤테이션', () => {
  it('답글, 삭제, 닫기, 다시 열기, 철회가 각자의 입력을 보낸다', async () => {
    const { writer, requests } = writerWith(() => ({ body: { data: {} } }));

    await writer.addReply({ reviewId: 'R1', threadId: 'T1', body: '답글' });
    await writer.deleteReview('R1');
    await writer.resolveThread('T1');
    await writer.unresolveThread('T1');
    await writer.dismissReview({ reviewId: 'R0', message: '새 판정으로 바뀜' });

    assert.deepEqual(
      requests.map((r) => [r.query.match(/\{\s*(\w+)\(/)?.[1], r.variables]),
      [
        [
          'addPullRequestReviewThreadReply',
          { input: { pullRequestReviewId: 'R1', pullRequestReviewThreadId: 'T1', body: '답글' } },
        ],
        ['deletePullRequestReview', { input: { pullRequestReviewId: 'R1' } }],
        ['resolveReviewThread', { input: { threadId: 'T1' } }],
        ['unresolveReviewThread', { input: { threadId: 'T1' } }],
        [
          'dismissPullRequestReview',
          { input: { pullRequestReviewId: 'R0', message: '새 판정으로 바뀜' } },
        ],
      ],
    );
  });

  it('스레드를 닫거나 다시 열 권한이 없으면 forbidden 거부다', async () => {
    const { writer } = writerWith(() =>
      graphqlError('FORBIDDEN', 'Resource not accessible by integration'),
    );

    await assert.rejects(
      writer.resolveThread('T1'),
      (error) => rejectedKind(error) === 'forbidden',
    );
    await assert.rejects(
      writer.unresolveThread('T1'),
      (error) => rejectedKind(error) === 'forbidden',
    );
  });
});

describe('addIssueComment', () => {
  const REF = { owner: 'acme', name: 'web', number: 7 };

  it('REST 로 대화 탭에 코멘트를 달고 URL 을 준다', async () => {
    const { writer, requests } = writerWith(() => ({
      status: 201,
      body: { html_url: 'https://github.com/acme/web/pull/7#issuecomment-1' },
    }));

    const result = await writer.addIssueComment({ ref: REF, body: '건너뜀' });

    assert.deepEqual(result, { url: 'https://github.com/acme/web/pull/7#issuecomment-1' });
    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.path, '/repos/acme/web/issues/7/comments');
    assert.deepEqual(requests[0]?.body, { body: '건너뜀' });
  });

  it('403 은 forbidden, 422 는 validation 거부다', async () => {
    for (const [status, kind] of [
      [403, 'forbidden'],
      [422, 'validation'],
    ] as const) {
      const { writer } = writerWith(() => ({ status, body: { message: '거부' } }));
      await assert.rejects(
        writer.addIssueComment({ ref: REF, body: 'b' }),
        (error) => rejectedKind(error) === kind,
      );
    }
  });

  it('404 는 거부가 아니라 그대로 올라간다', async () => {
    const { writer } = writerWith(() => ({ status: 404, body: { message: 'Not Found' } }));

    await assert.rejects(
      writer.addIssueComment({ ref: REF, body: 'b' }),
      (error) => error instanceof Error && rejectedKind(error) === null,
    );
  });
});

describe('재시도', () => {
  // retry 플러그인과 throttling 플러그인을 운영과 같이 켜 두고 대기 시간만 없앤다.
  const octokitWith = (fetch: typeof globalThis.fetch) =>
    createOctokit({ token: 't', fetch }, { retryAfterBaseValue: 0 });

  it('뮤테이션이 502 를 받으면 다시 보내지 않고 오류를 올린다', async () => {
    const { fetch, requests } = fakeFetch(() => ({
      status: 502,
      body: { message: 'Bad Gateway' },
    }));
    const writer = createWriter(octokitWith(fetch));

    await assert.rejects(
      writer.submitReview({ reviewId: 'R1', event: 'COMMENT', body: '' }),
      (error) => error instanceof Error && rejectedKind(error) === null,
    );
    assert.equal(requests.length, 1);
  });

  it('대화 탭 코멘트가 502 를 받으면 다시 보내지 않고 오류를 올린다', async () => {
    const { fetch, requests } = fakeFetch(() => ({
      status: 502,
      body: { message: 'Bad Gateway' },
    }));
    const writer = createWriter(octokitWith(fetch));

    await assert.rejects(
      writer.addIssueComment({ ref: { owner: 'o', name: 'r', number: 1 }, body: 'b' }),
      (error) => error instanceof Error && rejectedKind(error) === null,
    );
    assert.equal(requests.length, 1);
  });

  it('읽기 쿼리는 502 를 받으면 다시 보낸다', async () => {
    let count = 0;
    const { fetch, requests } = fakeFetch(() => {
      count += 1;
      return count === 1
        ? { status: 502, body: { message: 'Bad Gateway' } }
        : { body: { data: { viewer: { login: 'bot' } } } };
    });
    const reader = createReader(octokitWith(fetch));

    assert.equal(await reader.viewerLogin(), 'bot');
    assert.equal(requests.length, 2);
  });
});
