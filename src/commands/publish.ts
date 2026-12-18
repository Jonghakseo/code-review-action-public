import { resolve } from 'node:path';
import { UserError } from '../core/errors.ts';
import { SKIP_REASONS } from '../core/plan.ts';
import { createGitHub } from '../github/index.ts';
import type { ActionsContext } from '../host/context.ts';
import type { Host } from '../host/types.ts';
import { type AnnounceSkipOptions, runAnnounceSkip } from '../stages/announce.ts';
import { type PublishOptions, type PublishResult, runPublish } from '../stages/publish.ts';
import {
  configDirInput,
  GITHUB_TOKEN_INPUT,
  oneOf,
  prNumberInput,
  REPO_INPUT,
  readContext,
  resolveRepo,
  resolveToken,
} from './common.ts';
import { decodeResultData } from './handoff.ts';
import type { Command } from './types.ts';

/** review = 결과를 리뷰로 게시한다. announce = 리뷰를 건너뛰었다고 알린다 (입력 skip-reason). */
export type PublishInvocation =
  | { kind: 'review'; options: PublishOptions; token: string }
  | { kind: 'announce'; options: AnnounceSkipOptions; token: string };

/** 입력과 실행 맥락을 publish 단계(또는 건너뜀 알림)의 옵션으로 바꾼다. */
export function publishInvocation(host: Host, context: ActionsContext): PublishInvocation {
  const skipText = host.input('skip-reason');
  const reason = skipText === '' ? null : oneOf('skip-reason', skipText, SKIP_REASONS);
  const resultDir = host.input('result-dir');
  const resultData = host.input('result-data');
  if (reason === null && resultDir === '' && resultData === '') {
    throw new UserError(
      'E_INPUT_INVALID',
      'result-data 나 result-dir 입력이 필요하다. 건너뜀을 알리려면 skip-reason 을 준다.',
    );
  }
  const dryRun = oneOf('dry-run', host.input('dry-run') || 'false', ['true', 'false']) === 'true';
  // 토큰을 먼저 가리도록 등록한다. 뒤 입력의 오류 메시지에 토큰 값이 섞여도 가려진다.
  const token = resolveToken(host);
  const repo = resolveRepo(host, context);
  // 이벤트에 PR 이 없어도(workflow_dispatch 등) 항상 대조할 번호가 있어야 한다.
  // 없으면 조작된 결과가 같은 저장소의 다른 PR 에 게시될 수 있다.
  const prNumber = prNumberInput(host, context);
  if (reason !== null) {
    return {
      kind: 'announce',
      token,
      options: { repo, prNumber, reason, runUrl: context.runUrl, dryRun },
    };
  }
  return {
    kind: 'review',
    token,
    options: {
      // 잡 출력으로 받은 결과가 있으면 그것을 쓴다. 비어 있으면(결과가 커서 싣지 못함) 아티팩트 디렉터리에서 읽는다.
      result:
        resultData !== ''
          ? { from: 'data', json: decodeResultData(resultData) }
          : { from: 'dir', dir: resolve(resultDir) },
      repo,
      prNumber,
      configDir: configDirInput(host),
      runUrl: context.runUrl,
      dryRun,
    },
  };
}

/** publish 단계의 결과를 액션 출력으로 바꾼다. */
export function publishOutputs(result: PublishResult): Record<string, string> {
  return {
    status: result.status,
    'review-url': result.reviewUrl ?? '',
    verdict: result.verdict,
    inline: String(result.inline),
    file: String(result.file),
    listed: String(result.listed),
    resolved: String(result.resolved),
    dismissed: String(result.dismissed),
  };
}

export const command: Command = {
  name: 'publish',
  summary:
    'result.json 을 검증해 GitHub 리뷰 한 건으로 게시한다. skip-reason 을 주면 건너뛰었다고 알린다. 로컬에서는 --repo owner/name 도 준다.',
  inputs: [
    GITHUB_TOKEN_INPUT,
    REPO_INPUT,
    {
      name: 'result-data',
      description:
        'review 의 result-data 출력. 있으면 이것으로 게시하고 result-dir 는 보지 않는다.',
      default: '',
    },
    {
      name: 'result-dir',
      description:
        'result.json 이 든 디렉터리 (내려받은 아티팩트). result-data 가 비어 있을 때 쓴다.',
      default: '',
    },
    {
      name: 'pr-number',
      description: '게시할 PR 번호. 비우면 이벤트에서 얻는다. 결과의 PR 과 다르면 게시하지 않는다.',
      default: '',
    },
    {
      name: 'skip-reason',
      description:
        '비어 있지 않으면 리뷰 대신 건너뛰었다고 PR 에 알린다. prepare 의 skip-reason 출력.',
      default: '',
    },
    { name: 'config-dir', description: '설정 디렉터리.', default: '.github/code-review' },
    {
      name: 'dry-run',
      description: 'true 면 GitHub 에 쓰지 않고 보여 주기만 한다. true 나 false.',
      default: 'false',
    },
  ],
  async run(host) {
    const invocation = publishInvocation(host, readContext(host));
    const github = createGitHub({ token: invocation.token, log: (m) => host.debug(m) });
    const deps = { host, reader: github.reader, writer: github.writer };
    const outputs =
      invocation.kind === 'announce'
        ? { status: (await runAnnounceSkip(deps, invocation.options)).status }
        : publishOutputs(await runPublish(deps, invocation.options));
    for (const [name, value] of Object.entries(outputs)) host.output(name, value);
  },
};
