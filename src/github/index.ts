import { createOctokit } from './client.ts';
import { createReader } from './read.ts';
import type { GitHubReader, GitHubWriter } from './types.ts';
import { createWriter } from './write.ts';

export type GitHubClients = {
  reader: GitHubReader;
  writer: GitHubWriter;
};

export type CreateGitHubOptions = {
  token: string;
  /** API 주소. 기본은 `https://api.github.com`. */
  baseUrl?: string;
  /** 재시도, rate limit 대기 같은 일을 알린다. */
  log?: (message: string) => void;
  /** 테스트에서 HTTP 를 가로챈다. */
  fetch?: typeof globalThis.fetch;
};

/**
 * GitHub 클라이언트를 만든다. 명령 코드는 이 함수만 쓴다.
 * 재시도와 rate limit 대응이 붙은 Octokit 하나를 reader 와 writer 가 함께 쓴다.
 */
export function createGitHub(options: CreateGitHubOptions): GitHubClients {
  const octokit = createOctokit(options);
  return { reader: createReader(octokit), writer: createWriter(octokit) };
}
