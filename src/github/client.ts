import { Octokit } from '@octokit/core';
import { paginateRest } from '@octokit/plugin-paginate-rest';
import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import type { z } from 'zod';
import type { CreateGitHubOptions } from './index.ts';

const PluggedOctokit = Octokit.plugin(paginateRest, retry, throttling);
export type GitHubOctokit = InstanceType<typeof PluggedOctokit>;

/** 1차 rate limit 은 이보다 짧게 기다리면 될 때만 한 번 기다린다. 길면 잡을 붙잡아 두지 않고 포기한다. */
const PRIMARY_LIMIT_MAX_WAIT_SECONDS = 60;
const SECONDARY_LIMIT_MAX_RETRIES = 2;

/** 테스트가 대기 시간을 없애려고 쓴다. 운영 코드는 넘기지 않는다. */
export type OctokitTuning = {
  /** 재시도·rate limit 대기 시간의 단위(ms). 기본 1000. */
  retryAfterBaseValue?: number;
  /** false 면 throttling 플러그인을 끈다. 이 플러그인은 GraphQL 요청 사이에 1초 간격을 둔다. */
  throttle?: boolean;
};

export function createOctokit(
  options: CreateGitHubOptions,
  tuning: OctokitTuning = {},
): GitHubOctokit {
  const log = options.log ?? (() => {});
  const retryAfterBaseValue = tuning.retryAfterBaseValue ?? 1000;
  return new PluggedOctokit({
    auth: options.token,
    userAgent: 'code-review-action',
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    request: options.fetch === undefined ? {} : { fetch: options.fetch },
    log: { debug: () => {}, info: () => {}, warn: log, error: log },
    retry: { retryAfterBaseValue },
    throttle:
      tuning.throttle === false
        ? { enabled: false }
        : {
            retryAfterBaseValue,
            onRateLimit: (retryAfter, request, _octokit, retryCount) => {
              const what = `${request.method} ${request.url}`;
              if (retryCount < 1 && retryAfter <= PRIMARY_LIMIT_MAX_WAIT_SECONDS) {
                log(`GitHub rate limit 에 걸렸습니다. ${retryAfter}초 뒤에 다시 보냅니다: ${what}`);
                return true;
              }
              log(
                `GitHub rate limit 에 걸렸습니다. ${retryAfter}초를 기다려야 해서 포기합니다: ${what}`,
              );
              return false;
            },
            onSecondaryRateLimit: (retryAfter, request, _octokit, retryCount) => {
              const what = `${request.method} ${request.url}`;
              if (retryCount < SECONDARY_LIMIT_MAX_RETRIES) {
                log(
                  `GitHub 2차 rate limit 에 걸렸습니다. ${retryAfter}초 뒤에 다시 보냅니다: ${what}`,
                );
                return true;
              }
              log(`GitHub 2차 rate limit 에 ${retryCount + 1}번 걸려 포기합니다: ${what}`);
              return false;
            },
          },
  });
}

/** GraphQL 을 부르고 응답을 스키마로 검증한다. */
export async function graphqlParsed<S extends z.ZodType>(
  octokit: GitHubOctokit,
  schema: S,
  query: string,
  parameters: Record<string, unknown>,
): Promise<z.output<S>> {
  return schema.parse(await octokit.graphql<unknown>(query, parameters));
}

/** REST 오류의 HTTP 상태. Octokit 의 RequestError 는 status 를 가진다. */
export function httpStatusOf(error: unknown): number | null {
  return error instanceof Error && 'status' in error && typeof error.status === 'number'
    ? error.status
    : null;
}
