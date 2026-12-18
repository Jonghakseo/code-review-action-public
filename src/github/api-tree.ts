import type { RepoRef } from '../core/schema/bundle.ts';
import type { TrustedTree } from '../git/types.ts';
import type { GitHubReader } from './types.ts';

/**
 * 한 커밋의 파일을 GitHub API 로 읽는 TrustedTree. 체크아웃이 없는 게시 단계가 base 의 설정 파일을 읽는 데 쓴다.
 * 파일 하나씩 읽기만 한다. 목록과 풀기는 게시 단계에 필요 없고, API 로 하면 요청이 많아서 지원하지 않는다.
 */
export function createApiTree(reader: GitHubReader, repo: RepoRef, sha: string): TrustedTree {
  const label = `커밋 ${sha.slice(0, 7)} (API)`;
  const unsupported = async (what: string): Promise<never> => {
    throw new Error(`${label}: ${what}는 지원하지 않습니다.`);
  };
  return {
    label,
    read: (path) => reader.readFile(repo, sha, path),
    list: () => unsupported('파일 목록'),
    export: () => unsupported('디렉터리 풀기'),
  };
}
