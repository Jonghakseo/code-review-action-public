import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError } from '../core/errors.ts';
import { ContextBundleSchema, WORK_FILES } from '../core/schema/bundle.ts';
import { createGitRepo } from '../git/index.ts';
import type { ActionsContext } from '../host/context.ts';
import type { Host } from '../host/types.ts';
import { type ReviewOptions, type ReviewResult, runReview } from '../stages/review.ts';
import { readContext, resolveWorkDir } from './common.ts';
import { encodeResultData } from './handoff.ts';
import type { Command } from './types.ts';

/** 입력과 실행 맥락을 review 단계의 옵션으로 바꾼다. */
export function reviewOptions(host: Host, context: ActionsContext, now: Date): ReviewOptions {
  return {
    workDir: resolveWorkDir(host),
    runId: context.runId ?? `local-${now.getTime()}`,
  };
}

/**
 * review 단계의 결과를 액션 출력으로 바꾼다.
 * resultData 는 `result.json` 을 잡 출력에 실을 수 있게 인코딩한 글이다. 싣지 못하면 빈 문자열을 준다.
 */
export function reviewOutputs(result: ReviewResult, resultData = ''): Record<string, string> {
  if (result.status === 'nothing_to_do') return { publish: 'false' };
  return {
    publish: 'true',
    'result-dir': result.resultDir,
    'result-data': resultData,
    status: result.result.status,
    verdict: result.result.verdict,
    findings: String(result.result.findings.filter((f) => f.disposition !== 'dropped').length),
  };
}

/**
 * 줄 대조에 쓸 저장소 경로. prepare 가 context.json 에 적어 둔 것을 쓴다.
 * 번들 전체의 검증은 단계가 한다. 여기서는 이 필드만 본다.
 */
function readRepoDir(workDir: string): string {
  const path = join(workDir, WORK_FILES.context);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new UserError(
      'E_BUNDLE_INVALID',
      `${path} 를 읽을 수 없다. 같은 잡에서 prepare 를 먼저 돌리고, 같은 work-dir 를 준다.`,
      { cause: error },
    );
  }
  const parsed = ContextBundleSchema.pick({ repoDir: true }).safeParse(json);
  if (!parsed.success) {
    throw new UserError('E_BUNDLE_INVALID', `${path} 에 repoDir 가 없다. prepare 를 다시 돌린다.`);
  }
  return parsed.data.repoDir;
}

/**
 * 게시 잡에 넘길 결과. 단계가 쓴 `result.json` 을 그대로 읽어 인코딩한다.
 * 너무 커서 잡 출력에 싣지 못하면 빈 문자열을 주고 알린다. 그때 게시 잡은 아티팩트에서 읽는다.
 */
function resultDataOf(host: Host, result: ReviewResult): string {
  if (result.status !== 'reviewed') return '';
  const json = readFileSync(join(result.resultDir, WORK_FILES.result), 'utf8');
  const data = encodeResultData(json);
  if (data !== null) return data;
  host.warning(
    `결과가 커서(${Buffer.byteLength(json)}바이트) 잡 출력으로 넘기지 못했습니다. ` +
      '게시 잡은 결과 아티팩트에서 읽습니다. 아티팩트를 올리지 못하면 리뷰가 게시되지 않습니다.',
  );
  return '';
}

export const command: Command = {
  name: 'review',
  summary:
    'context.json 으로 리뷰어 에이전트를 돌려 결과 디렉터리를 만든다. 모델 자격 증명은 환경변수로 받는다.',
  inputs: [
    {
      name: 'work-dir',
      description: 'prepare 의 작업 디렉터리. 비우면 $RUNNER_TEMP/code-review.',
      default: '',
    },
  ],
  async run(host) {
    const now = new Date();
    const options = reviewOptions(host, readContext(host), now);
    const result = await runReview(
      {
        host,
        git: createGitRepo(readRepoDir(options.workDir), { fetchMissing: false }),
        now: () => new Date(),
      },
      options,
    );
    for (const [name, value] of Object.entries(reviewOutputs(result, resultDataOf(host, result)))) {
      host.output(name, value);
    }
    if (result.status === 'nothing_to_do') host.notice(result.message);
  },
};
