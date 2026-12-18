import type { Dirent } from 'node:fs';
import { copyFile, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isInside, isMissing, readTextInside, trimDir } from './files.ts';
import type { GitRepo, TrustedTree } from './types.ts';

export function createCommitTree(repo: GitRepo, sha: string): TrustedTree {
  return {
    label: `커밋 ${sha.slice(0, 7)}`,
    read: (filePath) => repo.readFileAt(sha, filePath),
    list: (prefix) => repo.listFilesAt(sha, prefix),
    export: (dir, targetDir) => repo.exportDirAt(sha, dir, targetDir),
  };
}

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

export function createWorktreeTree(dir: string): TrustedTree {
  const root = path.resolve(dir);
  return {
    label: '작업 트리',

    async read(filePath) {
      if (filePath.split('/')[0] === '.git') return null;
      return readTextInside(root, filePath);
    },

    async list(prefix) {
      const start = prefix === undefined ? '' : trimDir(prefix);
      if (!(await isListableDir(root, start))) return [];
      return walk(root, start);
    },

    async export(dirPath, targetDir) {
      const source = trimDir(dirPath);
      if (!(await isListableDir(root, source))) return false;
      for (const file of await walk(root, source)) {
        const to = path.join(targetDir, file.slice(source.length + 1));
        await mkdir(path.dirname(to), { recursive: true });
        // copyFile 은 권한 비트도 옮긴다.
        await copyFile(path.join(root, file), to);
      }
      return true;
    },
  };
}

/** 작업 트리 안의 디렉터리인지. `..`, 밖을 가리키는 심볼릭 링크, `.git`, `node_modules` 는 false. */
async function isListableDir(root: string, relDir: string): Promise<boolean> {
  if (relDir === '') return true;
  if (path.isAbsolute(relDir) || relDir.split('/').some((part) => SKIPPED_DIRS.has(part)))
    return false;
  try {
    const real = await realpath(path.join(root, relDir));
    return isInside(await realpath(root), real) && (await stat(real)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * root 기준 상대 경로 relDir 아래의 일반 파일을 `/` 로 구분한 경로로 모은다.
 * 심볼릭 링크는 따라가지 않는다. 작업 트리 밖을 가리킬 수 있다.
 */
async function walk(root: string, relDir: string): Promise<string[]> {
  const entries: Dirent[] = await readdir(path.join(root, relDir), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...(await walk(root, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}
