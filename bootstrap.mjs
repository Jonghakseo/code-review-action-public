// 액션 진입점이 부르는 부트스트랩. 실행될 때는 node_modules 가 없으므로 node: 내장 모듈만 쓴다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const STAMP_PATH = join(ROOT, 'node_modules', '.cra-install.json');

/**
 * 설치 묶음.
 * - core: 모든 명령이 쓰는 것 (GitHub, 설정, 스키마). 게시와 준비는 이것만 쓴다.
 * - extras: 루트의 선택 의존성 (게시 전에 다이어그램을 확인하는 mermaid).
 * - claude, codex: 런타임 워크스페이스(runtimes/<이름>). SDK 와 그 네이티브 바이너리다. 크다 (각각 150~200MB).
 * @typedef {'core' | 'extras' | 'claude' | 'codex'} InstallPart
 */

/** 에이전트 런타임이 필요 없는 명령. */
const CORE_COMMANDS = new Set(['prepare', 'publish', 'feedback']);

/**
 * 명령에 필요한 설치 묶음.
 * 런타임은 자격 증명이 있는 것만 받는다. 자격 증명이 없는 프로필은 어댑터가 SDK 를 읽기 전에 쓸 수 없다고 판정한다.
 * codex-auth 는 Codex 토큰을 갱신하는 명령이라 늘 Codex 를 받는다.
 * @param {string} commandName
 * @param {Record<string, string | undefined>} env
 * @param {Readonly<Record<'claude' | 'codex', readonly string[]>>} credentialEnv
 *   런타임마다 자격 증명 변수 (src/backends/runtime-credentials.ts 의 RUNTIME_CREDENTIAL_ENV)
 * @returns {InstallPart[]}
 */
export function installParts(commandName, env, credentialEnv) {
  if (CORE_COMMANDS.has(commandName)) return ['core'];
  /** @type {InstallPart[]} */
  const runtimes =
    commandName === 'codex-auth'
      ? ['codex']
      : /** @type {('claude' | 'codex')[]} */ (Object.keys(credentialEnv)).filter((name) =>
          credentialEnv[name].some((variable) => (env[variable] ?? '') !== ''),
        );
  return ['core', 'extras', ...runtimes];
}

/**
 * 도장에 비추어 더 설치할 묶음. 처음부터 설치해야 하면 null.
 * 같은 잡의 앞 단계(prepare)가 설치한 것을 지우지 않고 빠진 것만 더한다.
 * @param {unknown} stamp 도장 파일의 내용. 없으면 null.
 * @param {string} lockHash
 * @param {readonly InstallPart[]} parts
 * @returns {InstallPart[] | null}
 */
export function missingParts(stamp, lockHash, parts) {
  if (typeof stamp !== 'object' || stamp === null) return null;
  const { lockHash: stampHash, parts: installed } = /** @type {Record<string, unknown>} */ (stamp);
  if (stampHash !== lockHash || !Array.isArray(installed)) return null;
  return parts.filter((part) => !installed.includes(part));
}

/**
 * npm 인자. 처음이면 npm ci 로 node_modules 를 새로 만든다. 아니면 npm install --no-save 로 빠진 것만 더한다.
 * 둘 다 잠금 파일의 버전을 그대로 쓴다. --no-save 라 잠금 파일과 package.json 을 고치지 않는다.
 * @param {readonly InstallPart[]} parts 설치 뒤에 있어야 할 묶음
 * @param {boolean} fresh
 */
export function npmArgs(parts, fresh) {
  const common = ['--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  const runtimes = parts.filter((part) => part === 'claude' || part === 'codex');
  const scope =
    runtimes.length === 0
      ? ['--workspaces=false']
      : [
          '--include-workspace-root',
          ...runtimes.flatMap((name) => ['--workspace', `runtimes/${name}`]),
        ];
  if (!fresh) return ['install', '--no-save', ...common, ...scope];
  // 런타임의 네이티브 바이너리도 선택 의존성이다. extras 를 받지 않을 때만 선택 의존성을 뺀다.
  const optional = parts.includes('extras') ? [] : ['--omit=optional'];
  return ['ci', ...common, ...optional, ...scope];
}

const PASSED_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'RUNNER_TEMP',
  'RUNNER_OS',
  'RUNNER_ARCH',
  'RUNNER_TOOL_CACHE',
]);

/**
 * npm 에 넘길 환경변수. 리뷰 스텝이 받은 시크릿(모델 자격, 지식 소스 토큰)이 npm 과
 * 그 하위 프로세스에 닿지 않도록 허용 목록으로 고른다.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function npmEnv(env) {
  /** @type {Record<string, string>} */
  const picked = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (PASSED_ENV_NAMES.has(name) || /^npm_config_/i.test(name)) {
      picked[name] = value;
    }
  }
  return picked;
}

/** 워크플로 명령의 메시지 이스케이프. @param {string} message */
export function escapeCommandData(message) {
  return message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** @param {string} message */
function fail(message) {
  process.stdout.write(`::error::${escapeCommandData(message)}\n`);
  process.exitCode = 1;
}

/** @returns {unknown} */
function readStamp() {
  try {
    return JSON.parse(readFileSync(STAMP_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 의존성을 설치한다. 성공하면 true.
 * @param {readonly InstallPart[]} parts
 */
function install(parts) {
  const lockHash = createHash('sha256')
    .update(readFileSync(join(ROOT, 'package-lock.json')))
    .digest('hex');
  const stamp = readStamp();
  const missing = missingParts(stamp, lockHash, parts);
  if (missing !== null && missing.length === 0) return true;
  const fresh = missing === null;
  const installed = fresh
    ? [...parts]
    : [
        .../** @type {InstallPart[]} */ (/** @type {{ parts: InstallPart[] }} */ (stamp).parts),
        ...missing,
      ];

  const args = npmArgs(installed, fresh);
  process.stdout.write(`::group::npm ${args.join(' ')}\n`);
  const result = spawnSync('npm', args, {
    cwd: ROOT,
    env: npmEnv(process.env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(result.stdout ?? '');
  process.stdout.write(result.stderr ?? '');
  process.stdout.write('::endgroup::\n');

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === 'ENOENT') {
    fail('npm 을 찾을 수 없다. 러너에 npm 이 필요하다. GitHub 호스티드 러너에는 있다.');
    return false;
  }
  if (result.error || result.status !== 0) {
    const tail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-20);
    const reason = result.error ? result.error.message : `종료 코드 ${result.status}`;
    fail(`의존성 설치(npm ${args[0]})가 실패했다 (${reason}).\n${tail.join('\n')}`);
    return false;
  }
  writeFileSync(STAMP_PATH, JSON.stringify({ lockHash, parts: installed }));
  return true;
}

/**
 * 액션 진입점. 의존성을 설치하고 src/cli.ts 의 main 을 같은 프로세스에서 부른다.
 * @param {string} commandName
 */
export async function run(commandName) {
  if (process.platform === 'win32') {
    fail('Windows 러너는 지원하지 않는다. Linux 나 macOS 러너에서 돌린다.');
    return;
  }
  if (!process.features.typescript) {
    fail(
      `Node 24 이상이 필요하다 (지금 ${process.version}). action.yml 의 runs.using 이 node24 인지 확인한다.`,
    );
    return;
  }
  if (process.env.CRA_SKIP_INSTALL !== '1') {
    // .ts 는 Node 를 확인한 뒤에 읽는다. 맨 위에서 읽으면 타입 스트리핑이 없는 Node 에서 위의 안내 없이 죽는다.
    const { RUNTIME_CREDENTIAL_ENV } = await import(
      pathToFileURL(join(ROOT, 'src', 'backends', 'runtime-credentials.ts')).href
    );
    if (!install(installParts(commandName, process.env, RUNTIME_CREDENTIAL_ENV))) return;
  }

  const { main } = await import(pathToFileURL(join(ROOT, 'src', 'cli.ts')).href);
  process.exitCode = await main([commandName]);
}
