import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { explainGitHubError } from './explain.ts';

/** Octokit 의 RequestError 와 같은 모양. */
function httpError(
  status: number,
  message: string,
  url = 'https://api.github.com/repos/a/b/pulls/1',
) {
  return Object.assign(new Error(message), {
    name: 'HttpError',
    status,
    request: { method: 'GET', url, headers: {} },
  });
}

/** Octokit 의 GraphqlResponseError 와 같은 모양. */
function graphqlError(...types: string[]) {
  return Object.assign(new Error('Request failed due to following response errors'), {
    name: 'GraphqlResponseError',
    errors: types.map((type) => ({ type, message: type })),
    request: { method: 'POST', url: 'https://api.github.com/graphql' },
  });
}

describe('explainGitHubError', () => {
  test('401 은 토큰을 확인하라고 한다', () => {
    const hint = explainGitHubError(httpError(401, 'Bad credentials'));
    assert.match(hint ?? '', /^GitHub 요청이 실패했다 \(401 GET \/repos\/a\/b\/pulls\/1\)\. /);
    assert.match(hint ?? '', /github-token 입력을 확인한다/);
  });

  test('403 은 잡의 permissions 를 확인하라고 한다', () => {
    const hint = explainGitHubError(httpError(403, 'Resource not accessible by integration'));
    assert.match(hint ?? '', /\(403 GET /);
    assert.match(hint ?? '', /permissions 를 확인한다/);
    // publish 는 base 의 설정을 contents API 로 읽는다. pull-requests 만 적으면 이미 있는 권한을 보게 한다.
    assert.match(hint ?? '', /publish 잡: pull-requests: write, contents: read/);
    assert.match(hint ?? '', /feedback 잡: contents: write/);
  });

  test('한도에 걸린 403 과 429 는 권한이 아니라 한도라고 한다', () => {
    for (const error of [
      httpError(403, 'API rate limit exceeded for installation ID 1'),
      httpError(403, 'You have exceeded a secondary rate limit'),
      httpError(429, 'Too Many Requests'),
    ]) {
      const hint = explainGitHubError(error) ?? '';
      assert.match(hint, /요청 한도에 걸렸다/);
      assert.doesNotMatch(hint, /permissions/);
    }
  });

  test('404 는 저장소, PR 번호, 토큰의 권한을 확인하라고 한다', () => {
    const hint = explainGitHubError(httpError(404, 'Not Found')) ?? '';
    assert.match(hint, /\(404 GET \/repos\/a\/b\/pulls\/1\)/);
    assert.match(hint, /repo, pr-number 입력과 토큰의 권한을 확인한다/);
  });

  test('5xx 는 다시 돌리라고 한다', () => {
    assert.match(explainGitHubError(httpError(502, 'Bad Gateway')) ?? '', /잠시 뒤에 다시 돌린다/);
  });

  test('요청의 쿼리 문자열은 안내에 넣지 않는다', () => {
    const hint = explainGitHubError(
      httpError(404, 'Not Found', 'https://api.github.com/repos/a/b/pulls?state=open&secret=1'),
    );
    assert.match(hint ?? '', /\(404 GET \/repos\/a\/b\/pulls\)/);
    assert.doesNotMatch(hint ?? '', /secret/);
  });

  test('요청 정보가 없어도 상태로 안내한다', () => {
    const error = Object.assign(new Error('Not Found'), { name: 'HttpError', status: 404 });
    assert.match(explainGitHubError(error) ?? '', /^GitHub 요청이 실패했다 \(404\)\. /);
  });

  test('GraphQL 의 권한 오류와 없음 오류를 알아본다', () => {
    assert.match(explainGitHubError(graphqlError('FORBIDDEN')) ?? '', /permissions 를 확인한다/);
    assert.match(
      explainGitHubError(graphqlError('INSUFFICIENT_SCOPES')) ?? '',
      /permissions 를 확인한다/,
    );
    assert.match(explainGitHubError(graphqlError('NOT_FOUND')) ?? '', /repo, pr-number 입력/);
  });

  test('짚을 원인이 없으면 null 이다', () => {
    assert.equal(explainGitHubError(httpError(422, 'Validation Failed')), null);
    assert.equal(explainGitHubError(graphqlError('UNPROCESSABLE')), null);
    assert.equal(explainGitHubError(new Error('터졌다')), null);
    assert.equal(explainGitHubError('문자열'), null);
    // status 를 가졌어도 Octokit 의 오류가 아니면 안내하지 않는다.
    assert.equal(explainGitHubError(Object.assign(new Error('x'), { status: 404 })), null);
  });
});
