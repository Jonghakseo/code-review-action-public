import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/** codex CLI 를 한 번 실행한 결과. 시간 안에 끝나지 않아 죽였으면 code 는 null 이다. */
export type CodexProcessResult = { code: number | null; stdout: string; stderr: string };

/**
 * 표준 입력으로 주고받는 실행. app-server 는 입력이 닫히면 처리 중인 요청을 버리고 끝난다.
 * 그래서 lines 를 보낸 뒤 입력을 열어 두고, closeWhen 이 참인 출력 줄을 받으면 닫는다.
 */
export type CodexSession = {
  lines: readonly string[];
  closeWhen: (stdoutLine: string) => boolean;
  timeoutMs: number;
};

export type RunCodex = (
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  session: CodexSession,
) => Promise<CodexProcessResult>;

/**
 * SDK 가 쓰는 것과 같은 `@openai/codex` 패키지의 실행 파일을 찾는다.
 * 그 패키지는 SDK 의 의존성이라 SDK 위치에서 찾는다.
 */
function codexEntry(): string {
  const sdkPath = fileURLToPath(import.meta.resolve('@openai/codex-sdk'));
  return createRequire(sdkPath).resolve('@openai/codex/bin/codex.js');
}

/** 실제 codex 를 띄운다. env 는 그대로 쓴다 (process.env 를 물려받지 않는다). */
export const runCodexProcess: RunCodex = (args, env, session) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [codexEntry(), ...args], {
      env: { ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: string[] = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), session.timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      stdout.push(line);
      if (session.closeWhen(line)) child.stdin.end();
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.join('\n'), stderr });
    });
    child.stdin.write(session.lines.map((line) => `${line}\n`).join(''));
  });
