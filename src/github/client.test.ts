import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOctokit } from './client.ts';
import { type FakeResponse, fakeFetch } from './fake-fetch.ts';
import { createGitHub } from './index.ts';

/** throttling 을 운영과 같이 켜 두고 대기 시간만 없앤 클라이언트로 PR 을 조회한다. */
async function fetchPullWith(respond: (attempt: number) => FakeResponse) {
  const logs: string[] = [];
  const { fetch, requests } = fakeFetch(() => respond(requests.length));
  const octokit = createOctokit(
    { token: 't', fetch, log: (message) => logs.push(message) },
    { retryAfterBaseValue: 0 },
  );
  const result = await octokit
    .request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      owner: 'acme',
      repo: 'web',
      pull_number: 7,
    })
    .then(
      () => 'ok' as const,
      () => 'failed' as const,
    );
  return { result, requests, logs };
}

function primaryLimit(resetInSeconds: number): FakeResponse {
  return {
    status: 403,
    body: { message: 'API rate limit exceeded' },
    headers: {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + resetInSeconds),
    },
  };
}

const secondaryLimit: FakeResponse = {
  status: 403,
  body: { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' },
  headers: { 'retry-after': '1' },
};

describe('createGitHub', () => {
  it('토큰과 User-Agent 를 붙여 기본 주소로 요청한다', async () => {
    const { fetch, requests } = fakeFetch(() => ({ body: { data: { viewer: { login: 'bot' } } } }));
    const { reader } = createGitHub({ token: 'secret-token', fetch });

    await reader.viewerLogin();

    assert.equal(requests[0]?.path, '/graphql');
    assert.equal(requests[0]?.headers.authorization, 'token secret-token');
    assert.match(requests[0]?.headers['user-agent'] ?? '', /^code-review-action /);
  });

  it('baseUrl 을 주면 그 주소로 요청한다', async () => {
    const urls: string[] = [];
    const { fetch } = fakeFetch(() => ({ body: { data: { viewer: { login: 'bot' } } } }));
    const recording: typeof globalThis.fetch = (input, init) => {
      urls.push(String(input));
      return fetch(input, init);
    };
    const { reader } = createGitHub({
      token: 't',
      baseUrl: 'https://ghe.example/api',
      fetch: recording,
    });

    await reader.viewerLogin();

    assert.equal(urls[0], 'https://ghe.example/api/graphql');
  });
});

describe('rate limit', () => {
  it('1차 한도의 대기 시간이 60초 이하면 한 번 기다려 다시 보내고 로그를 남긴다', async () => {
    const { result, requests, logs } = await fetchPullWith((attempt) =>
      attempt === 1 ? primaryLimit(5) : { body: {} },
    );

    assert.equal(result, 'ok');
    assert.equal(requests.length, 2);
    assert.match(logs[0] ?? '', /rate limit/);
  });

  it('1차 한도에 두 번 걸리면 포기한다', async () => {
    const { result, requests } = await fetchPullWith(() => primaryLimit(5));

    assert.equal(result, 'failed');
    assert.equal(requests.length, 2);
  });

  it('1차 한도의 대기 시간이 60초를 넘으면 기다리지 않고 포기한다', async () => {
    const { result, requests, logs } = await fetchPullWith(() => primaryLimit(3600));

    assert.equal(result, 'failed');
    assert.equal(requests.length, 1);
    assert.match(logs[0] ?? '', /포기/);
  });

  it('2차 한도는 두 번까지 기다려 다시 보낸다', async () => {
    const { result, requests, logs } = await fetchPullWith(() => secondaryLimit);

    assert.equal(result, 'failed');
    assert.equal(requests.length, 3);
    assert.equal(logs.length, 3);
  });
});
