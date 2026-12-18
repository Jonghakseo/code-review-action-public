import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { UserError } from '../core/errors.ts';
import type { RepoRef } from '../core/schema/bundle.ts';
import { normalizeLogin } from '../core/schema/common.ts';
import { collectFeedback } from '../feedback/collect.ts';
import { buildMetricsReport, loadPullFeedbacks, renderMetricsReport } from '../feedback/metrics.ts';
import { createGitHub } from '../github/index.ts';
import type { Host } from '../host/types.ts';
import { GITHUB_TOKEN_INPUT } from './common.ts';
import type { Command } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export type FeedbackInputs =
  | {
      command: 'collect';
      token: string;
      repo: RepoRef;
      dataDir: string;
      sinceDays: number;
      /** normalizeLogin 을 거친 값. 비어 있으면 토큰 계정을 쓴다. */
      botLogins: string[];
    }
  | {
      command: 'report';
      dataDir: string;
      sinceDays: number;
      reportFile: string;
    };

/** 입력을 읽고 검증한다. 순수 함수. */
export function parseFeedbackInputs(
  input: (name: string) => string,
  env: Readonly<Record<string, string | undefined>>,
): FeedbackInputs {
  const command = input('command').trim() || 'collect';
  const dataDir = input('data-dir').trim();
  if (dataDir === '') {
    throw new UserError(
      'E_INPUT_INVALID',
      '`data-dir` 입력이 비어 있습니다. 피드백 파일을 둘 디렉터리를 지정하세요.',
    );
  }
  const sinceDaysText = input('since-days').trim() || '30';
  if (!/^\d+$/.test(sinceDaysText)) {
    throw new UserError(
      'E_INPUT_INVALID',
      `\`since-days\` 는 0 이상의 정수여야 합니다: ${sinceDaysText}`,
    );
  }
  const sinceDays = Number(sinceDaysText);

  if (command === 'report') {
    const reportFile = input('report-file').trim() || join(dataDir, 'report.md');
    return { command, dataDir, sinceDays, reportFile };
  }
  if (command !== 'collect') {
    throw new UserError(
      'E_INPUT_INVALID',
      `\`command\` 는 collect 나 report 여야 합니다: ${command}`,
    );
  }

  const token = input('github-token').trim() || env.GITHUB_TOKEN || env.GH_TOKEN || '';
  if (token === '') {
    throw new UserError(
      'E_INPUT_INVALID',
      'GitHub 토큰이 없습니다. `github-token` 입력이나 GITHUB_TOKEN 환경변수를 주세요.',
    );
  }
  const botLogins = input('bot-logins')
    .split(',')
    .map((login) => login.trim())
    .filter((login) => login !== '')
    .map(normalizeLogin);
  return {
    command,
    token,
    repo: parseRepo(input('repo').trim() || env.GITHUB_REPOSITORY || ''),
    dataDir,
    sinceDays,
    botLogins,
  };
}

function parseRepo(text: string): RepoRef {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(text);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new UserError(
      'E_INPUT_INVALID',
      `저장소를 알 수 없습니다: "${text}". \`repo\` 를 owner/name 형식으로 주세요.`,
    );
  }
  return { owner: match[1], name: match[2] };
}

/** since-days 가 0 이면 전체 기간이다. */
function sinceOf(now: Date, sinceDays: number): Date | null {
  return sinceDays === 0 ? null : new Date(now.getTime() - sinceDays * DAY_MS);
}

export const command: Command = {
  name: 'feedback',
  summary: '게시한 지적의 결과를 모으고(collect) 리뷰어별 지표를 낸다(report).',
  inputs: [
    GITHUB_TOKEN_INPUT,
    { name: 'command', description: 'collect 또는 report.', default: 'collect' },
    { name: 'data-dir', description: '피드백 파일을 두는 디렉터리.' },
    {
      name: 'since-days',
      description:
        '최근 며칠을 볼지. collect 는 갱신 시각, report 는 PR 생성 시각 기준. 0 이면 전체 기간.',
      default: '30',
    },
    {
      name: 'bot-logins',
      description: '이 봇의 계정들. 쉼표로 구분한다. 비어 있으면 토큰의 계정.',
    },
    { name: 'report-file', description: '지표 마크다운을 쓸 파일. 기본은 <data-dir>/report.md.' },
    { name: 'repo', description: 'owner/name. 없으면 GITHUB_REPOSITORY.', cliOnly: true },
  ],
  async run(host: Host): Promise<void> {
    const inputs = parseFeedbackInputs((name) => host.input(name), host.env);
    const now = new Date();

    if (inputs.command === 'collect') {
      host.maskSecret(inputs.token);
      const { reader } = createGitHub({
        token: inputs.token,
        log: (message) => host.info(message),
      });
      const botLogins =
        inputs.botLogins.length > 0
          ? inputs.botLogins
          : [normalizeLogin(await reader.viewerLogin())];
      const { collected } = await collectFeedback(
        { reader, host },
        {
          repo: inputs.repo,
          botLogins,
          since: sinceOf(now, inputs.sinceDays) ?? new Date(0),
          now,
          dataDir: inputs.dataDir,
        },
      );
      host.output('collected', String(collected));
      return;
    }

    if (!existsSync(inputs.dataDir)) {
      throw new UserError(
        'E_INPUT_INVALID',
        `피드백 디렉터리가 없습니다: ${inputs.dataDir}. 먼저 collect 를 돌리거나 \`data-dir\` 을 확인하세요.`,
      );
    }
    const pulls = await loadPullFeedbacks(inputs.dataDir, (message) => host.warning(message));
    const report = buildMetricsReport(pulls, { now, since: sinceOf(now, inputs.sinceDays) });
    const markdown = renderMetricsReport(report);
    await mkdir(dirname(inputs.reportFile), { recursive: true });
    await writeFile(inputs.reportFile, markdown);
    await writeFile(
      join(dirname(inputs.reportFile), 'report.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    await host.appendSummary(markdown);
    host.output('report-file', inputs.reportFile);
  },
};
