import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { UserError } from '../core/errors.ts';
import type { RepoRef } from '../core/schema/bundle.ts';
import { type ActionsContext, parseRepo, readActionsContext } from '../host/context.ts';
import type { Host } from '../host/types.ts';

/** 명령들이 함께 쓰는 입력 해석. 판단 로직은 두지 않는다. */

export const GITHUB_TOKEN_INPUT = {
  name: 'github-token',
  description: 'GitHub 토큰. 비우면 GITHUB_TOKEN, GH_TOKEN 환경변수.',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: action.yml 의 기본값과 같은 워크플로 식이다.
  default: '${{ github.token }}',
} as const;

/** 터미널에서만 쓰는 저장소 입력. Actions 에서는 GITHUB_REPOSITORY 에서 얻는다. */
export const REPO_INPUT = {
  name: 'repo',
  description: 'owner/name. GitHub Actions 밖에서 저장소를 알려 줄 때 쓴다.',
  cliOnly: true,
} as const;

export function readContext(host: Host): ActionsContext {
  return readActionsContext(host.env, (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  });
}

/** 실행 맥락의 저장소, 없으면 입력 `repo` (`owner/name`). */
export function resolveRepo(host: Host, context: ActionsContext): RepoRef {
  if (context.repo) return context.repo;
  const text = host.input('repo');
  const repo = parseRepo(text);
  if (repo) return repo;
  throw new UserError(
    'E_INPUT_INVALID',
    text === ''
      ? '저장소를 알 수 없다. GitHub Actions 밖에서는 --repo owner/name 으로 준다.'
      : `저장소 이름이 잘못됐다: "${text}". owner/name 모양으로 준다.`,
  );
}

/** 입력 `github-token`, 없으면 GITHUB_TOKEN, GH_TOKEN 환경변수. 찾은 토큰은 가리도록 등록한다. */
export function resolveToken(host: Host): string {
  const token = host.input('github-token') || host.env.GITHUB_TOKEN || host.env.GH_TOKEN || '';
  if (token === '') {
    throw new UserError(
      'E_INPUT_INVALID',
      'GitHub 토큰이 없다. github-token 입력이나 GITHUB_TOKEN 환경변수로 준다. 로컬에서는 GH_TOKEN=$(gh auth token) 으로 줄 수 있다.',
    );
  }
  host.maskSecret(token);
  return token;
}

/** 입력 `work-dir`, 없으면 `<RUNNER_TEMP 또는 임시 디렉터리>/code-review`. 절대 경로다. */
export function resolveWorkDir(host: Host): string {
  const input = host.input('work-dir');
  return resolve(input || join(host.env.RUNNER_TEMP || tmpdir(), 'code-review'));
}

/** 받을 수 있는 값 중 하나인지 검사한다. */
export function oneOf<const T extends string>(
  name: string,
  value: string,
  allowed: readonly T[],
): T {
  const found = allowed.find((item) => item === value);
  if (found !== undefined) return found;
  throw new UserError(
    'E_INPUT_INVALID',
    `${name} 입력이 잘못됐다: "${value}". 받을 수 있는 값: ${allowed.join(', ')}.`,
  );
}

/** 입력 하나가 비어 있지 않아야 한다. */
export function requireInput(host: Host, name: string): string {
  const value = host.input(name);
  if (value === '') throw new UserError('E_INPUT_INVALID', `${name} 입력이 필요하다.`);
  return value;
}

export const DEFAULT_CONFIG_DIR = '.github/code-review';

/**
 * 입력 `config-dir`. 저장소 루트 기준 상대 경로로 정규화한다.
 * 설정 읽기는 경로를 그대로 이어 붙이므로, `./x` 나 `x/` 를 그대로 넘기면 파일을 못 찾고 조용히 기본 설정으로 돈다.
 */
export function configDirInput(host: Host): string {
  const text = host.input('config-dir') || DEFAULT_CONFIG_DIR;
  const normalized = posix.normalize(text.replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''));
  if (
    text.startsWith('/') ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new UserError(
      'E_INPUT_INVALID',
      `config-dir 입력이 잘못됐다: "${text}". 저장소 루트 기준 상대 경로를 준다 (예: ${DEFAULT_CONFIG_DIR}).`,
    );
  }
  return normalized;
}

/** 입력 `pr-number`, 없으면 이벤트의 PR 번호. 둘 다 없으면 오류다. */
export function prNumberInput(
  host: Host,
  context: Pick<ActionsContext, 'prNumber' | 'event'>,
): number {
  const text = host.input('pr-number');
  if (text !== '' && !/^[1-9]\d*$/.test(text)) {
    throw new UserError(
      'E_INPUT_INVALID',
      `pr-number 입력이 잘못됐다: "${text}". 양의 정수를 준다.`,
    );
  }
  const prNumber = text === '' ? context.prNumber : Number(text);
  if (prNumber === null) {
    throw new UserError(
      'E_INPUT_INVALID',
      `PR 번호를 알 수 없다. ${context.event} 이벤트에는 PR 이 없다. pr-number 입력으로 준다.`,
    );
  }
  return prNumber;
}
