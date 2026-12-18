import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { SYSTEM_ENV_NAMES, urlCredentials } from '../backends/registry.ts';
import { runCodexProcess } from '../codex-auth/process.ts';
import { type CodexAuthOptions, refreshCodexAuth } from '../codex-auth/refresh.ts';
import { UserError } from '../core/errors.ts';
import type { Host } from '../host/types.ts';
import { oneOf, requireInput } from './common.ts';
import type { Command } from './types.ts';

/** 명령의 실행 부품. 테스트에서 가짜 codex 를 넣는다. */
export type CodexAuthDeps = Pick<CodexAuthOptions, 'runCodex' | 'now'>;

export async function runCodexAuthCommand(host: Host, deps: CodexAuthDeps): Promise<void> {
  const outputDir = resolve(requireInput(host, 'output-dir'));
  const refresh = oneOf('refresh', host.input('refresh') || 'auto', ['auto', 'never'] as const);
  const minText = host.input('min-valid-hours') || '48';
  if (!/^\d+(?:\.\d+)?$/.test(minText)) {
    throw new UserError(
      'E_INPUT_INVALID',
      `min-valid-hours 는 0 이상의 수여야 한다: "${minText}".`,
    );
  }
  const minValidHours = Number(minText);
  const authJson = host.env.CODEX_AUTH_JSON_FULL ?? '';
  if (authJson === '') {
    throw new UserError(
      'E_CODEX_AUTH',
      'CODEX_AUTH_JSON_FULL 환경변수가 없다. `codex login` 으로 만든 auth.json 내용 전체를 시크릿으로 넣고 이 변수로 넘긴다.',
    );
  }
  host.maskSecret(authJson);

  const systemEnv: Record<string, string> = {};
  for (const name of SYSTEM_ENV_NAMES) {
    const value = host.env[name];
    if (value === undefined) continue;
    systemEnv[name] = value;
    for (const secret of urlCredentials(value)) host.maskSecret(secret);
  }

  const report = await refreshCodexAuth({
    authJson,
    outputDir,
    refresh,
    minValidHours,
    systemEnv,
    tempRoot: host.env.RUNNER_TEMP || tmpdir(),
    now: deps.now,
    runCodex: deps.runCodex,
    reportChanged: (changed) => host.output('changed', String(changed)),
    log: (message) => host.info(message),
    warn: (message) => host.warning(message),
    maskSecret: (value) => host.maskSecret(value),
  });

  host.output('expires-at', report.expiresAt?.toISOString() ?? '');
  host.output('last-refresh', report.lastRefresh ?? '');
  host.output('valid-hours', report.validHours === null ? '' : String(report.validHours));
  host.info(`auth.full.json 과 auth.review.json 을 ${outputDir} 에 썼다.`);
}

export const command: Command = {
  name: 'codex-auth',
  summary: 'Codex 인증 파일(CODEX_AUTH_JSON_FULL)을 점검하고 필요하면 토큰을 갱신한다.',
  inputs: [
    {
      name: 'output-dir',
      description: '갱신한 인증 파일(auth.full.json, auth.review.json)을 쓸 디렉터리.',
    },
    {
      name: 'refresh',
      description:
        'auto (남은 시간이 모자라거나 마지막 갱신이 7일을 넘었으면 갱신) 나 never (점검만 한다).',
      default: 'auto',
    },
    {
      name: 'min-valid-hours',
      description: 'access 토큰의 남은 시간이 이보다 길면 갱신하지 않는다.',
      default: '48',
    },
  ],
  run: (host) => runCodexAuthCommand(host, { runCodex: runCodexProcess, now: () => new Date() }),
};
