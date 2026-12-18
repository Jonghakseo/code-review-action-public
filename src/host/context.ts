import { z } from 'zod';
import type { RepoRef } from '../core/schema/bundle.ts';

/** GitHub Actions 의 실행 맥락. 로컬에서는 대부분 null 이다. */
export type ActionsContext = {
  /** GITHUB_REPOSITORY. */
  repo: RepoRef | null;
  /** 이벤트 페이로드의 PR 번호. PR 에 달린 코멘트 이벤트면 그 PR 이다. */
  prNumber: number | null;
  /** GITHUB_EVENT_NAME. 없으면 'local'. */
  event: string;
  /** 페이로드의 action. */
  action: string | null;
  /** GITHUB_ACTOR. 없으면 빈 문자열. */
  actor: string;
  /** `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`. Actions 밖이면 null 이고, 부르는 쪽이 정한다. */
  runId: string | null;
  /** 워크플로 실행 주소. */
  runUrl: string | null;
};

// 쓰는 필드만 본다. 나머지는 버린다.
const PayloadSchema = z.object({
  action: z.string().optional(),
  pull_request: z.object({ number: z.int().positive() }).optional(),
  issue: z
    .object({
      number: z.int().positive(),
      /** PR 에 달린 코멘트면 있다. 이슈면 없다. */
      pull_request: z.unknown().optional(),
    })
    .optional(),
});

/**
 * 환경변수와 이벤트 페이로드에서 실행 맥락을 읽는다.
 * readEventFile 은 파일이 없으면 null 을 준다. 페이로드가 없거나 JSON 이 아니면 PR 번호와 action 이 null 이다.
 */
export function readActionsContext(
  env: Readonly<Record<string, string | undefined>>,
  readEventFile: (path: string) => string | null,
): ActionsContext {
  const repo = parseRepo(env.GITHUB_REPOSITORY ?? '');
  const payload = readPayload(env.GITHUB_EVENT_PATH, readEventFile);
  const runId = env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || '1'}` : null;
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : null;
  return {
    repo,
    prNumber: prNumberOf(payload),
    event: env.GITHUB_EVENT_NAME || 'local',
    action: payload?.action ?? null,
    actor: env.GITHUB_ACTOR ?? '',
    runId,
    runUrl,
  };
}

/** `owner/name` 을 나눈다. 모양이 다르면 null. */
export function parseRepo(text: string): RepoRef | null {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(text.trim());
  if (!match?.[1] || !match[2]) return null;
  return { owner: match[1], name: match[2] };
}

type Payload = z.infer<typeof PayloadSchema>;

function readPayload(
  path: string | undefined,
  readEventFile: (path: string) => string | null,
): Payload | null {
  if (!path) return null;
  const text = readEventFile(path);
  if (text === null) return null;
  try {
    return PayloadSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

function prNumberOf(payload: Payload | null): number | null {
  if (payload?.pull_request) return payload.pull_request.number;
  if (payload?.issue && payload.issue.pull_request != null) return payload.issue.number;
  return null;
}
