import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { minimalFakeBackendModule } from '../backends/fake.ts';
import { UserError } from '../core/errors.ts';
import type { RepoRef, ResultBundle } from '../core/schema/bundle.ts';
import { WORK_FILES } from '../core/schema/bundle.ts';
import { spawnGit } from '../git/exec.ts';
import { createGitRepo } from '../git/index.ts';
import { createGitHub } from '../github/index.ts';
import { createLocalReader, LOCAL_PR_NUMBER } from '../github/local-reader.ts';
import type { GitHubReader } from '../github/types.ts';
import { parseRepo } from '../host/context.ts';
import type { Host } from '../host/types.ts';
import { runPrepare } from '../stages/prepare.ts';
import { runReview } from '../stages/review.ts';
import { configDirInput, oneOf } from './common.ts';
import type { Command } from './types.ts';

const BUILTIN_AGENTS_DIR = fileURLToPath(new URL('../../agents', import.meta.url));

export type LocalTarget = { kind: 'pr'; number: number } | { kind: 'base'; ref: string };

/** `pr` 과 `base` 중 정확히 하나를 받는다. */
export function localTarget(host: Host): LocalTarget {
  const pr = host.input('pr');
  const base = host.input('base');
  if ((pr === '') === (base === '')) {
    throw new UserError(
      'E_INPUT_INVALID',
      '--pr 과 --base 중 하나만 준다. GitHub 의 PR 을 보려면 --pr 123, 현재 브랜치를 보려면 --base main.',
    );
  }
  if (base !== '') return { kind: 'base', ref: base };
  if (!/^[1-9]\d*$/.test(pr)) {
    throw new UserError('E_INPUT_INVALID', `pr 입력이 잘못됐다: "${pr}". 양의 정수를 준다.`);
  }
  return { kind: 'pr', number: Number(pr) };
}

/** git 원격 주소에서 `owner/name` 을 뽑는다. https, ssh(`git@host:o/n`, `ssh://`) 모두 받는다. */
export function parseOriginUrl(url: string): RepoRef | null {
  const match = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (match === null) return null;
  const [, owner = '', name = ''] = match;
  return owner === '' || name === '' ? null : { owner, name };
}

async function originRepo(repoPath: string): Promise<RepoRef | null> {
  const result = await spawnGit(repoPath, ['remote', 'get-url', 'origin']);
  if (result.code !== 0) return null;
  return parseOriginUrl(result.stdout.toString('utf8'));
}

function ghAuthToken(): Promise<string> {
  return new Promise((done) => {
    execFile('gh', ['auth', 'token'], { encoding: 'utf8' }, (error, stdout) => {
      done(error ? '' : stdout.trim());
    });
  });
}

async function localToken(host: Host): Promise<string> {
  const token =
    host.input('github-token') ||
    host.env.GITHUB_TOKEN ||
    host.env.GH_TOKEN ||
    (await ghAuthToken());
  if (token === '') {
    throw new UserError(
      'E_INPUT_INVALID',
      'GitHub 토큰이 없다. gh auth login 으로 로그인하거나 --github-token, GITHUB_TOKEN 으로 준다.',
    );
  }
  host.maskSecret(token);
  return token;
}

async function resolveLocalRepo(host: Host, repoPath: string): Promise<RepoRef | null> {
  const text = host.input('repo');
  if (text === '') return originRepo(repoPath);
  const repo = parseRepo(text);
  if (repo === null) {
    throw new UserError(
      'E_INPUT_INVALID',
      `저장소 이름이 잘못됐다: "${text}". owner/name 모양으로 준다.`,
    );
  }
  return repo;
}

/**
 * 로컬 실행의 한 줄 결론: 누가 왜 돌았는지, 오케스트레이터의 판정과 게시될 판정.
 * 예: `리뷰어: general (항상), ui (오케스트레이터). 오케스트레이터 판정 approve, 게시 판정 comment (not_allowed).`
 */
export function describeOutcome(
  result: Pick<ResultBundle, 'mode' | 'selection' | 'proposedVerdict' | 'verdict' | 'verdictCap'>,
): string {
  const reviewers =
    result.mode === 'rereview'
      ? '재리뷰 에이전트'
      : result.selection.selected
          .map((item) => `${item.name} (${SELECTED_BY[item.by]})`)
          .join(', ') || '없음';
  const cap = result.verdictCap === null ? '' : ` (${result.verdictCap})`;
  return `리뷰어: ${reviewers}. 오케스트레이터 판정 ${result.proposedVerdict ?? '없음'}, 게시 판정 ${result.verdict}${cap}.`;
}

const SELECTED_BY: Readonly<Record<ResultBundle['selection']['selected'][number]['by'], string>> = {
  always: '항상',
  paths: '경로 규칙',
  labels: '라벨 규칙',
  orchestrator: '오케스트레이터',
  fallback: '선별 실패로 실행',
};

export const command: Command = {
  name: 'local',
  summary: 'prepare 와 review 를 로컬에서 돌린다. 게시하지 않는다.',
  inputs: [
    { name: 'pr', description: '볼 PR 번호. HEAD 가 그 PR 의 head 커밋이어야 한다.' },
    { name: 'base', description: 'PR 없이 현재 브랜치(HEAD)와 이 ref 의 차이를 본다.' },
    { name: 'repo', description: 'owner/name. 비우면 origin 원격 주소에서 얻는다.' },
    { name: 'repo-path', description: '저장소 경로.', default: '.' },
    { name: 'config-dir', description: '설정 디렉터리.', default: '.github/code-review' },
    { name: 'config-ref', description: 'worktree 나 base.', default: 'worktree' },
    { name: 'mode', description: 'auto, full, rereview 중 하나.', default: 'auto' },
    {
      name: 'backend',
      description: 'real 이나 fake. fake 면 모델을 부르지 않는다.',
      default: 'real',
    },
    {
      name: 'out',
      description: '작업 디렉터리. 저장소 밖이어야 한다. 비우면 임시 디렉터리를 새로 만든다.',
    },
    {
      name: 'github-token',
      description: '--pr 에 쓸 토큰. 비우면 GITHUB_TOKEN, GH_TOKEN, gh auth token 순으로 찾는다.',
    },
  ],
  async run(host) {
    const target = localTarget(host);
    const backend = oneOf('backend', host.input('backend') || 'real', ['real', 'fake']);
    const mode = oneOf('mode', host.input('mode') || 'auto', ['auto', 'full', 'rereview']);
    const configRef = oneOf('config-ref', host.input('config-ref') || 'worktree', [
      'base',
      'worktree',
    ]);
    const configDir = configDirInput(host);
    const repoPath = resolve(host.input('repo-path') || '.');
    let git = createGitRepo(repoPath);
    const origin = await resolveLocalRepo(host, repoPath);

    let reader: GitHubReader;
    let repo: RepoRef;
    let prNumber: number;
    let token: string | null = null;
    if (target.kind === 'pr') {
      if (origin === null) {
        throw new UserError(
          'E_INPUT_INVALID',
          'origin 원격 주소에서 저장소를 알 수 없다. --repo owner/name 으로 준다.',
        );
      }
      token = await localToken(host);
      // 부분 클론이면 지난 내용을 이 토큰으로 받는다. 사람의 credential helper 에 기대지 않는다.
      git = createGitRepo(repoPath, { token });
      reader = createGitHub({ token, log: (m) => host.debug(m) }).reader;
      repo = origin;
      prNumber = target.number;
      // prepare 는 HEAD 가 다르면 체크아웃한다. 로컬에서는 사람의 작업 트리를 바꾸지 않는다.
      const [pr, head] = await Promise.all([
        reader.getPullRequest({ ...repo, number: prNumber }),
        git.headSha(),
      ]);
      if (pr.headSha !== head) {
        throw new UserError(
          'E_CHECKOUT_INVALID',
          `HEAD(${head.slice(0, 7)})가 PR 의 head 커밋(${pr.headSha})이 아니다. ` +
            `PR 의 head 커밋을 체크아웃한 뒤 다시 실행한다 (gh pr checkout ${prNumber}).`,
        );
      }
    } else {
      reader = createLocalReader(git, { baseRef: target.ref });
      repo = origin ?? { owner: 'local', name: basename(repoPath) };
      prNumber = LOCAL_PR_NUMBER;
    }

    const out = host.input('out');
    const workDir = resolve(out || (await mkdtemp(join(tmpdir(), 'code-review-local-'))));
    host.info(`작업 디렉터리: ${workDir}`);

    const prepared = await runPrepare(
      { host, github: reader, git, builtinAgentsDir: BUILTIN_AGENTS_DIR, now: () => new Date() },
      {
        repo,
        prNumber,
        mode,
        configDir,
        configRef,
        workDir,
        token,
        trigger: { event: 'local', action: null, actor: 'local' },
      },
    );
    if (!prepared.run) {
      host.notice(`리뷰를 건너뛰었다 (${prepared.reason}): ${prepared.message}`);
      return;
    }

    const reviewed = await runReview(
      {
        host,
        git,
        now: () => new Date(),
        ...(backend === 'fake'
          ? {
              builtins: {
                claude: async () => minimalFakeBackendModule,
                codex: async () => minimalFakeBackendModule,
              },
            }
          : {}),
      },
      { workDir, runId: `local-${Date.now()}` },
    );
    if (reviewed.status === 'nothing_to_do') {
      host.notice(reviewed.message);
      return;
    }
    // 보고서 내용은 review 단계가 잡 요약(로컬에서는 표준 출력)에 이미 썼다.
    host.notice(describeOutcome(reviewed.result));
    host.notice(`보고서: ${join(reviewed.resultDir, WORK_FILES.report)}. 게시하지 않았다.`);
  },
};
