import { execFile } from 'node:child_process';
import { UserError } from '../core/errors.ts';

export type GitResult = { code: number; stdout: Buffer; stderr: string };

export type GitCall = {
  /** 이 호출에만 더할 환경변수. */
  env?: Record<string, string>;
  /** 오류 메시지에서 지울 값. */
  secrets?: readonly string[];
  /** 표준 입력으로 넘길 글. 없으면 표준 입력을 닫는다. */
  input?: string;
};

const MAX_BUFFER = 256 * 1024 * 1024;

/**
 * 사람의 git 환경(GIT_DIR, 별칭 설정, 페이저, 색, 외부 diff)이 결과를 바꾸지 않게 한다.
 * GIT_* 변수는 모두 지우고 필요한 것만 다시 넣는다. 전역 설정(~/.gitconfig)은 그대로 읽는다.
 * Actions 가 남긴 자격 증명 확인과 safe.directory 가 거기 있기 때문이다.
 */
function gitEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_') && key !== 'PAGER') env[key] = value;
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    ...extra,
  };
}

const BASE_ARGS = ['-c', 'color.ui=never', '-c', 'core.quotePath=false'];

/** git 을 실행하고 종료 코드와 출력을 돌려준다. 0 이 아닌 종료 코드는 예외가 아니다. */
export function spawnGit(
  dir: string,
  args: readonly string[],
  call: GitCall = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...BASE_ARGS, ...args],
      { cwd: dir, env: gitEnv(call.env), encoding: 'buffer', maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          if (error.code === 'ENOENT') {
            reject(
              new UserError(
                'E_CHECKOUT_INVALID',
                `${dir} 에서 git 을 실행할 수 없다. git 이 설치돼 있는지, 디렉터리가 있는지 확인한다.`,
                { cause: error },
              ),
            );
            return;
          }
          reject(error);
          return;
        }
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr: stderr.toString('utf8') });
      },
    );
    // git 이 입력을 다 읽기 전에 끝나면 쓰기가 EPIPE 로 실패한다. 처리하지 않으면 프로세스가 죽는다.
    // 그 실패는 git 의 종료 코드와 stderr 가 말한다. 입력이 없으면 아무것도 쓰지 않고 닫는다 (빈 글도 쓰기다).
    child.stdin?.on('error', () => {});
    if (call.input === undefined) child.stdin?.end();
    else child.stdin?.end(call.input);
  });
}

/**
 * 이 호출에만 붙이는 GitHub 인증 헤더. 명령줄(-c)에 두면 프로세스 목록에 보이고, 설정 파일에 두면 남는다.
 * 환경변수(GIT_CONFIG_*)로만 준다. 헤더는 원격의 호스트로 범위를 좁힌다 (`http.<https://호스트/>.extraheader`).
 * 이 git 이 띄우는 하위 프로세스가 다른 호스트에 요청해도 헤더가 붙지 않는다. actions/checkout 과 같은 방식이다.
 * token 이 null 이거나 원격이 http(s) 가 아니면 빈 값이다 (공개 저장소, 로컬 원격).
 */
export function authCall(
  token: string | null,
  remoteUrl: string,
): Required<Pick<GitCall, 'env' | 'secrets'>> {
  const scope = httpScope(remoteUrl);
  if (token === null || scope === null) return { env: {}, secrets: [] };
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const header = `AUTHORIZATION: basic ${basic}`;
  return {
    env: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${scope}.extraheader`,
      GIT_CONFIG_VALUE_0: header,
    },
    secrets: [header, basic, token],
  };
}

/** 원격 주소의 `<scheme>://<호스트[:포트]>/`. http(s) 가 아니면 null. */
function httpScope(remoteUrl: string): string | null {
  try {
    const url = new URL(remoteUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.protocol}//${url.host}/`;
  } catch {
    return null;
  }
}

/** 0 이 아닌 종료 코드면 예외를 던진다. 메시지의 stderr 에서 secrets 를 지운다. */
export async function runGit(
  dir: string,
  args: readonly string[],
  call: GitCall = {},
): Promise<Buffer> {
  const result = await spawnGit(dir, args, call);
  if (result.code !== 0) throw gitFailure(args, result, call.secrets ?? []);
  return result.stdout;
}

export function gitFailure(
  args: readonly string[],
  result: GitResult,
  secrets: readonly string[],
): Error {
  let stderr = result.stderr.trim();
  for (const secret of secrets) {
    if (secret) stderr = stderr.replaceAll(secret, '***');
  }
  return new Error(`git ${args[0]} 실패 (종료 코드 ${result.code}): ${stderr}`);
}
