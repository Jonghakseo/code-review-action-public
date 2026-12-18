import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TrustedTree } from '../git/types.ts';

/** 경로→내용 맵으로 만든 TrustedTree. 테스트에서 base ref 의 파일 대신 쓴다. */
export function createMemoryTree(
  files: Readonly<Record<string, string>>,
  label = 'memory',
): TrustedTree {
  const under = (prefix: string) => {
    const dir = prefix.replace(/\/+$/, '');
    return Object.keys(files)
      .filter((path) => path.startsWith(`${dir}/`))
      .sort();
  };
  return {
    label,
    async read(path) {
      return files[path] ?? null;
    },
    async list(prefix) {
      return prefix === undefined ? Object.keys(files).sort() : under(prefix);
    },
    async export(dir, targetDir) {
      const paths = under(dir);
      for (const path of paths) {
        const target = join(targetDir, path.slice(dir.replace(/\/+$/, '').length + 1));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, files[path] ?? '');
      }
      return paths.length > 0;
    },
  };
}
