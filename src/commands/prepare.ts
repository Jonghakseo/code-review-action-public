import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldAnnounceSkip } from '../core/plan.ts';
import { WORK_FILES } from '../core/schema/bundle.ts';
import { createGitRepo } from '../git/index.ts';
import { createGitHub } from '../github/index.ts';
import type { ActionsContext } from '../host/context.ts';
import type { Host } from '../host/types.ts';
import { type PrepareOptions, type PrepareResult, runPrepare } from '../stages/prepare.ts';
import {
  configDirInput,
  GITHUB_TOKEN_INPUT,
  oneOf,
  prNumberInput,
  REPO_INPUT,
  readContext,
  resolveRepo,
  resolveToken,
  resolveWorkDir,
} from './common.ts';
import type { Command } from './types.ts';

const BUILTIN_AGENTS_DIR = fileURLToPath(new URL('../../agents', import.meta.url));

export type PrepareInvocation = { options: PrepareOptions; repoPath: string; token: string };

/** 입력과 실행 맥락을 prepare 단계의 옵션으로 바꾼다. */
export function prepareInvocation(host: Host, context: ActionsContext): PrepareInvocation {
  const repo = resolveRepo(host, context);
  const prNumber = prNumberInput(host, context);
  const token = resolveToken(host);
  return {
    token,
    options: {
      repo,
      prNumber,
      mode: oneOf('mode', host.input('mode') || 'auto', ['auto', 'full', 'rereview']),
      configDir: configDirInput(host),
      configRef: oneOf('config-ref', host.input('config-ref') || 'base', ['base', 'worktree']),
      workDir: resolveWorkDir(host),
      token,
      trigger: { event: context.event, action: context.action, actor: context.actor },
    },
    repoPath: resolve(host.input('repo-path') || host.env.GITHUB_WORKSPACE || '.'),
  };
}

/** prepare 단계의 결과를 액션 출력으로 바꾼다. `announce-skip` 은 게시 잡이 건너뜀을 PR 에 알릴지다. */
export function prepareOutputs(
  result: PrepareResult,
  options: Pick<PrepareOptions, 'prNumber' | 'workDir' | 'trigger'>,
): Record<string, string> {
  if (!result.run) {
    return {
      run: 'false',
      'skip-reason': result.reason,
      'announce-skip': String(shouldAnnounceSkip(result.reason, options.trigger)),
      'pr-number': String(options.prNumber),
    };
  }
  return {
    run: 'true',
    'announce-skip': 'false',
    mode: result.bundle.mode,
    depth: result.bundle.depth,
    'pr-number': String(result.bundle.pr.number),
    'head-sha': result.bundle.pr.headSha,
    'work-dir': options.workDir,
    'result-dir': join(options.workDir, WORK_FILES.resultDir),
  };
}

export const command: Command = {
  name: 'prepare',
  summary: 'PR 을 리뷰할지 정하고 context.json 을 만든다. 로컬에서는 --repo owner/name 도 준다.',
  inputs: [
    GITHUB_TOKEN_INPUT,
    REPO_INPUT,
    { name: 'pr-number', description: '리뷰할 PR 번호. 비우면 이벤트에서 얻는다.', default: '' },
    { name: 'mode', description: 'auto, full, rereview 중 하나.', default: 'auto' },
    { name: 'config-dir', description: '설정 디렉터리.', default: '.github/code-review' },
    { name: 'config-ref', description: 'base 나 worktree.', default: 'base' },
    {
      name: 'repo-path',
      description: '저장소 체크아웃 경로. 비우면 GITHUB_WORKSPACE 나 현재 디렉터리.',
      default: '',
    },
    {
      name: 'work-dir',
      description: '작업 디렉터리. 비우면 $RUNNER_TEMP/code-review.',
      default: '',
    },
  ],
  async run(host) {
    const { options, repoPath, token } = prepareInvocation(host, readContext(host));
    const github = createGitHub({ token, log: (m) => host.debug(m) });
    const result = await runPrepare(
      {
        host,
        github: github.reader,
        git: createGitRepo(repoPath, { token: options.token }),
        builtinAgentsDir: BUILTIN_AGENTS_DIR,
        now: () => new Date(),
      },
      options,
    );
    for (const [name, value] of Object.entries(prepareOutputs(result, options))) {
      host.output(name, value);
    }
    if (!result.run) {
      host.notice(`코드 리뷰를 건너뛰었다: ${result.message}`);
      await host.appendSummary(`- 코드 리뷰를 건너뛰었다 (${result.reason}): ${result.message}`);
    }
  },
};
