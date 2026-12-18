import { createOctokit, type GitHubOctokit } from './client.ts';

/**
 * 테스트용 HTTP 가짜. Octokit 이 보내는 요청을 기록하고 handler 가 정한 응답을 돌려준다.
 * 테스트 파일에서만 쓴다.
 */

export type RecordedRequest = {
  method: string;
  /** 경로와 쿼리 문자열. 예: `/repos/o/r/pulls/1/files?per_page=100`. */
  path: string;
  headers: Record<string, string>;
  /** GraphQL 요청의 쿼리. REST 면 빈 문자열. */
  query: string;
  variables: Record<string, unknown>;
  /** JSON 본문. 없으면 null. */
  body: unknown;
};

export type FakeResponse = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

export function fakeFetch(handler: (request: RecordedRequest) => FakeResponse) {
  const requests: RecordedRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    const graphql = isGraphqlBody(body) ? body : { query: '', variables: {} };
    const request: RecordedRequest = {
      method: init?.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      query: graphql.query,
      variables: graphql.variables ?? {},
      body,
    };
    requests.push(request);
    const response = handler(request);
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status ?? 200,
      headers: { 'content-type': 'application/json; charset=utf-8', ...response.headers },
    });
  };
  return { fetch, requests };
}

function isGraphqlBody(
  body: unknown,
): body is { query: string; variables?: Record<string, unknown> } {
  return (
    typeof body === 'object' && body !== null && 'query' in body && typeof body.query === 'string'
  );
}

/** 대기 시간과 쓰기 간격을 없앤 Octokit. */
export function testOctokit(
  fetch: typeof globalThis.fetch,
  log?: (message: string) => void,
): GitHubOctokit {
  return createOctokit(
    { token: 'test-token', fetch, ...(log === undefined ? {} : { log }) },
    { retryAfterBaseValue: 0, throttle: false },
  );
}
