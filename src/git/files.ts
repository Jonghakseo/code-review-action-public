import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/**
 * root 아래의 파일을 텍스트로 읽는다.
 * 저장소 밖으로 나가는 경로(`..`, 절대 경로, 밖을 가리키는 심볼릭 링크), 없는 파일, 디렉터리, 바이너리(NUL 포함)는 null.
 */
export async function readTextInside(root: string, relPath: string): Promise<string | null> {
  if (path.isAbsolute(relPath)) return null;
  const realRoot = await realpath(root);
  if (!isInside(realRoot, path.resolve(realRoot, relPath))) return null;
  let real: string;
  try {
    real = await realpath(path.resolve(realRoot, relPath));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!isInside(realRoot, real)) return null;
  let content: Buffer;
  try {
    content = await readFile(real);
  } catch (error) {
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw error;
  }
  if (content.includes(0)) return null;
  return content.toString('utf8');
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `a/b/` 같은 디렉터리 인자를 `a/b` 로 맞춘다. */
export function trimDir(dir: string): string {
  return dir.replace(/^\.\/+/, '').replace(/\/+$/, '');
}
