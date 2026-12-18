import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * 명령을 실행할 수 있는지. 경로 구분자가 있으면 cwd 기준 경로로, 이름만 있으면 PATH 에서 찾는다.
 * 지식 명령이 실행될 때와 같은 규칙이다 (작업 디렉터리는 설정 디렉터리).
 */
export async function findExecutable(
  command: string,
  cwd: string,
  pathEnv: string,
): Promise<boolean> {
  if (command.includes('/')) return isExecutableFile(resolve(cwd, command));
  for (const dir of pathEnv.split(delimiter)) {
    if (dir !== '' && (await isExecutableFile(join(dir, command)))) return true;
  }
  return false;
}
