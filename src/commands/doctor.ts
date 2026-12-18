import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackendRegistry } from '../backends/registry.ts';
import { loadConfig } from '../config/load.ts';
import { UserError } from '../core/errors.ts';
import { readGitHubMermaidVersion } from '../diagram/github-version.ts';
import { createMermaidChecker, installedMermaidVersion } from '../diagram/mermaid.ts';
import {
  type CheckResult,
  type CheckStatus,
  type DoctorDeps,
  renderDoctorTable,
  runDoctor,
} from '../doctor/checks.ts';
import { findExecutable } from '../doctor/executable.ts';
import { spawnGit } from '../git/exec.ts';
import { createGitRepo, createWorktreeTree } from '../git/index.ts';
import { createGitHub } from '../github/index.ts';
import type { Host } from '../host/types.ts';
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
import type { Command } from './types.ts';

const BUILTIN_AGENTS_DIR = fileURLToPath(new URL('../../agents', import.meta.url));
const LIVE_TIMEOUT_MS = 2 * 60 * 1000;

const LOG_LABEL: Record<CheckStatus, string> = { pass: '통과', fail: '실패', skip: '건너뜀' };

/** 실패가 있으면 ok=false 를 내고 첫 실패의 코드로 UserError 를 던진다. */
export async function reportDoctor(host: Host, results: readonly CheckResult[]): Promise<void> {
  await host.appendSummary(renderDoctorTable(results));
  // Actions 에서 표는 잡 요약 파일로 가고 스텝 로그에는 나오지 않는다.
  // 로그만 보는 사람(`gh run view --log`)도 결과를 볼 수 있게 한 줄씩 남긴다.
  // 로컬과 잡 요약 파일이 없는 Actions 에서는 표가 이미 로그에 나오므로 남기지 않는다.
  if (host.kind === 'actions' && host.env.GITHUB_STEP_SUMMARY) {
    for (const result of results) {
      const code = result.code === undefined ? '' : ` (${result.code})`;
      host.info(`[${LOG_LABEL[result.status]}] ${result.name}${code}: ${result.detail}`);
    }
  }
  const failed = results.filter((result) => result.status === 'fail');
  host.output('ok', String(failed.length === 0));
  const [first] = failed;
  if (first === undefined) return;
  throw new UserError(
    first.code ?? 'E_CONFIG_INVALID',
    `점검 ${failed.length}개가 실패했다 (${failed.map((r) => r.name).join(', ')}). 표의 설명대로 고친 뒤 다시 돌린다.`,
  );
}

export const command: Command = {
  name: 'doctor',
  summary:
    '설정, 에이전트 정의, 백엔드 자격 증명, 토큰 권한을 점검한다. --pr-number 를 주면 게시 경로도 점검한다.',
  inputs: [
    GITHUB_TOKEN_INPUT,
    REPO_INPUT,
    { name: 'config-dir', description: '설정 디렉터리.', default: '.github/code-review' },
    {
      name: 'repo-path',
      description: '저장소 체크아웃 경로. 비우면 GITHUB_WORKSPACE 나 현재 디렉터리.',
      default: '',
    },
    {
      name: 'live',
      description:
        'true 면 프로필마다 짧은 요청을, 계열마다 샌드박스 안의 명령 실행 요청을 실제로 보낸다.',
      default: 'false',
    },
    {
      name: 'pr-number',
      description:
        '주면 그 PR 에 보류 리뷰를 만들고 파일 단위 스레드를 붙인 뒤 지워 게시 경로를 점검한다. 쓰기 토큰이 필요하다.',
      default: '',
    },
  ],
  async run(host) {
    const live = oneOf('live', host.input('live') || 'false', ['true', 'false']) === 'true';
    const repoPath = resolve(host.input('repo-path') || host.env.GITHUB_WORKSPACE || '.');
    const configDir = configDirInput(host);
    const configDirPath = resolve(repoPath, configDir);
    // pr-number 를 주면 게시 경로를 점검한다. 그때는 토큰이 꼭 있어야 한다.
    const context = readContext(host);
    const publishRef =
      host.input('pr-number') === ''
        ? null
        : { ...resolveRepo(host, context), number: prNumberInput(host, context) };
    const token =
      publishRef !== null
        ? resolveToken(host)
        : host.input('github-token') || host.env.GITHUB_TOKEN || host.env.GH_TOKEN || '';
    if (token !== '') host.maskSecret(token);
    const github = token === '' ? null : createGitHub({ token, log: (m) => host.debug(m) });

    const tempRoot = await mkdtemp(join(host.env.RUNNER_TEMP || tmpdir(), 'code-review-doctor-'));
    let tempCount = 0;
    const deps: DoctorDeps = {
      node: { version: process.version, typescript: process.features.typescript },
      gitVersion: async () => {
        const result = await spawnGit(tempRoot, ['--version']);
        if (result.code !== 0) throw new Error(result.stderr.trim());
        return result.stdout.toString('utf8');
      },
      git: createGitRepo(repoPath),
      isShallow: async () => {
        const result = await spawnGit(repoPath, ['rev-parse', '--is-shallow-repository']);
        return result.stdout.toString('utf8').trim() === 'true';
      },
      loadConfig: () =>
        loadConfig({
          tree: createWorktreeTree(repoPath),
          configDir,
          builtinAgentsDir: BUILTIN_AGENTS_DIR,
        }),
      openRegistry: (config, profiles) =>
        createBackendRegistry({
          config,
          profiles,
          env: host.env,
          trustedConfigDir: existsSync(configDirPath) ? configDirPath : null,
          tempDir: join(tempRoot, 'backends'),
          log: (message) => host.debug(message),
          maskSecret: (value) => host.maskSecret(value),
        }),
      configDirPath,
      env: host.env,
      isExecutable: (program, cwd) => findExecutable(program, cwd, host.env.PATH ?? ''),
      github: github?.reader ?? null,
      publish: publishRef !== null && github !== null ? { ...github, ref: publishRef } : null,
      diagrams: {
        check: createMermaidChecker(),
        version: installedMermaidVersion(),
        githubVersion: live
          ? () =>
              readGitHubMermaidVersion(async (url) => {
                const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.text();
              })
          : null,
      },
      live: live
        ? {
            // 실제 리뷰의 작업 디렉터리는 저장소 체크아웃이다. 점검도 git 저장소에서 한다.
            // Claude 의 샌드박스는 작업 디렉터리의 .git 을 읽기 전용으로 덮는다. .git 이 없으면 그 자리를 만들려다
            // "Read-only file system" 으로 실패한다 (호스티드 러너에서 확인). 빈 디렉터리로 점검하면 그 실패만 보게 된다.
            makeTempDir: async () => {
              const dir = await mkdtemp(join(tempRoot, `live-${++tempCount}-`));
              const init = await spawnGit(dir, ['init', '--quiet']);
              if (init.code !== 0) throw new Error(`git init 실패: ${init.stderr.trim()}`);
              return dir;
            },
            writeFile: (path, text) => writeFile(path, text),
            now: () => performance.now(),
            timeoutMs: LIVE_TIMEOUT_MS,
          }
        : null,
    };

    try {
      await reportDoctor(host, await runDoctor(deps));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  },
};
