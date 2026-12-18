/**
 * GitHub API 오류에 붙일 안내. 토큰, 권한, 저장소 이름처럼 사용자가 고칠 수 있는 원인을 짚는다.
 *
 * UserError 로 바꾸지 않는다. 원인을 하나로 정할 수 없기 때문이다 (404 는 없는 저장소일 수도 있고,
 * 토큰이 볼 수 없는 비공개 저장소일 수도 있다). `src/cli.ts` 가 원래 오류 앞에 이 안내를 붙여 내보낸다.
 * GitHub 오류가 아니거나 짚을 원인이 없으면 null 이다.
 *
 * 이 파일은 아무것도 임포트하지 않는다. `src/cli.ts` 가 명령 모듈보다 먼저 읽는다.
 */
export function explainGitHubError(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const what = requestOf(error);

  if (error.name === 'HttpError') {
    const status = 'status' in error && typeof error.status === 'number' ? error.status : 0;
    const hint = hintForStatus(status, error.message);
    return hint === null ? null : `GitHub 요청이 실패했다 (${status}${what}). ${hint}`;
  }

  if (error.name === 'GraphqlResponseError') {
    const types = graphqlErrorTypes(error);
    if (types.some((type) => type === 'FORBIDDEN' || type === 'INSUFFICIENT_SCOPES')) {
      return `GitHub 요청이 실패했다 (GraphQL ${types.join(', ')}). ${PERMISSION_HINT}`;
    }
    if (types.includes('NOT_FOUND')) {
      return `GitHub 요청이 실패했다 (GraphQL NOT_FOUND). ${NOT_FOUND_HINT}`;
    }
  }
  return null;
}

const TOKEN_HINT =
  '토큰이 만료됐거나 잘못됐다. github-token 입력을 확인한다 (터미널에서는 GITHUB_TOKEN, GH_TOKEN 환경변수).';

const PERMISSION_HINT =
  '토큰에 이 요청의 권한이 없다. 워크플로 잡의 permissions 를 확인한다 ' +
  '(review 잡: contents: read, pull-requests: read. ' +
  'publish 잡: pull-requests: write, contents: read (스레드를 닫으려면 write). ' +
  'feedback 잡: contents: write, pull-requests: read). ' +
  'doctor 액션으로 권한을 점검할 수 있다.';

const NOT_FOUND_HINT =
  '저장소 이름이나 PR 번호가 틀렸거나, 토큰이 이 저장소를 볼 수 없다 ' +
  '(비공개 저장소는 권한이 없을 때도 "없음"으로 답한다). repo, pr-number 입력과 토큰의 권한을 확인한다.';

const RATE_LIMIT_HINT =
  'GitHub 의 요청 한도에 걸렸다. 잠시 뒤에 다시 돌린다. 반복되면 같은 토큰을 쓰는 다른 작업을 확인한다.';

const SERVER_HINT = 'GitHub 쪽 장애일 수 있다. 잠시 뒤에 다시 돌린다.';

function hintForStatus(status: number, message: string): string | null {
  if (status === 401) return TOKEN_HINT;
  if (status === 403 || status === 429) {
    return status === 429 || /rate limit/i.test(message) ? RATE_LIMIT_HINT : PERMISSION_HINT;
  }
  if (status === 404) return NOT_FOUND_HINT;
  if (status >= 500) return SERVER_HINT;
  return null;
}

/** ` GET /repos/o/r/pulls/1` 처럼 어떤 요청이었는지. 알 수 없으면 빈 문자열. */
function requestOf(error: Error): string {
  if (!('request' in error) || typeof error.request !== 'object' || error.request === null) {
    return '';
  }
  const { method, url } = error.request as { method?: unknown; url?: unknown };
  if (typeof method !== 'string' || typeof url !== 'string') return '';
  // 쿼리 문자열은 뺀다. 경로만으로 어떤 요청인지 알 수 있고, 값이 로그에 남지 않는다.
  const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
  return ` ${method} ${path}`;
}

function graphqlErrorTypes(error: Error): string[] {
  if (!('errors' in error) || !Array.isArray(error.errors)) return [];
  const types = error.errors.flatMap((item: unknown) =>
    typeof item === 'object' && item !== null && 'type' in item && typeof item.type === 'string'
      ? [item.type]
      : [],
  );
  return [...new Set(types)];
}
