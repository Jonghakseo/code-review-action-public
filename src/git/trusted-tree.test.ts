import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createCommitTree, createGitRepo, createWorktreeTree } from './index.ts';

let temp: string;
let dir: string;
let sha: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await writeFile(path.join(dir, file), content);
}

before(async () => {
  temp = await realpath(await mkdtemp(path.join(tmpdir(), 'cra-tree-')));
  dir = path.join(temp, 'repo');
  await mkdir(dir);
  git('init', '-q');
  git('config', 'user.name', '테스트');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await put('.github/code-review/config.yml', 'mode: full\n');
  await put('.github/code-review/docs/규칙 1.md', '# 규칙\n');
  await put('.github/code-review/run.sh', '#!/bin/sh\n');
  await chmod(path.join(dir, '.github/code-review/run.sh'), 0o755);
  await put('src/a.ts', 'export {};\n');
  git('add', '-A');
  git('commit', '-q', '-m', '처음');
  sha = git('rev-parse', 'HEAD');

  // 작업 트리에만 있는 변경. 커밋 트리는 이것을 보면 안 된다.
  await put('.github/code-review/config.yml', 'mode: changed\n');
  await put('node_modules/pkg/index.js', 'x\n');
  await writeFile(path.join(temp, 'outside.txt'), '밖\n');
  await symlink(path.join(temp, 'outside.txt'), path.join(dir, '.github/code-review/outside.txt'));
  await symlink(temp, path.join(dir, 'out-dir'));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe('createCommitTree', () => {
  test('커밋의 파일을 읽고 작업 트리의 변경은 보지 않는다', async () => {
    const tree = createCommitTree(createGitRepo(dir), sha);
    assert.equal(tree.label, `커밋 ${sha.slice(0, 7)}`);
    assert.equal(await tree.read('.github/code-review/config.yml'), 'mode: full\n');
    assert.equal(await tree.read('none.txt'), null);
    assert.deepEqual(await tree.list('.github/code-review'), [
      '.github/code-review/config.yml',
      '.github/code-review/docs/규칙 1.md',
      '.github/code-review/run.sh',
    ]);
  });

  test('export 는 커밋의 디렉터리를 대상에 푼다', async () => {
    const tree = createCommitTree(createGitRepo(dir), sha);
    const target = path.join(temp, 'commit-export');
    assert.equal(await tree.export('.github/code-review', target), true);
    assert.equal(await readFile(path.join(target, 'config.yml'), 'utf8'), 'mode: full\n');
    assert.equal(await tree.export('.github/none', path.join(temp, 'commit-none')), false);
  });
});

describe('createWorktreeTree', () => {
  test('작업 트리의 파일을 그대로 읽는다', async () => {
    const tree = createWorktreeTree(dir);
    assert.equal(tree.label, '작업 트리');
    assert.equal(await tree.read('.github/code-review/config.yml'), 'mode: changed\n');
    assert.equal(await tree.read('none.txt'), null);
  });

  test('.git 과 저장소 밖의 파일은 읽지 않는다', async () => {
    const tree = createWorktreeTree(dir);
    assert.equal(await tree.read('.git/config'), null);
    assert.equal(await tree.read('../outside.txt'), null);
    assert.equal(await tree.read('.github/code-review/outside.txt'), null);
  });

  test('list 는 .git, node_modules, 심볼릭 링크를 건너뛰고 / 로 구분한 상대 경로를 돌려준다', async () => {
    const tree = createWorktreeTree(dir);
    assert.deepEqual(await tree.list(), [
      '.github/code-review/config.yml',
      '.github/code-review/docs/규칙 1.md',
      '.github/code-review/run.sh',
      'src/a.ts',
    ]);
    assert.deepEqual(await tree.list('src/'), ['src/a.ts']);
    assert.deepEqual(await tree.list('none'), []);
    assert.deepEqual(await tree.list('node_modules'), []);
    assert.deepEqual(await tree.list('..'), []);
    assert.deepEqual(await tree.list('out-dir'), []);
  });

  test('export 는 디렉터리를 대상에 풀고 실행 권한을 지키며 없으면 false', async () => {
    const tree = createWorktreeTree(dir);
    const target = path.join(temp, 'worktree-export');
    assert.equal(await tree.export('.github/code-review', target), true);
    assert.equal(await readFile(path.join(target, 'config.yml'), 'utf8'), 'mode: changed\n');
    assert.equal(await readFile(path.join(target, 'docs/규칙 1.md'), 'utf8'), '# 규칙\n');
    assert.equal((await stat(path.join(target, 'run.sh'))).mode & 0o777, 0o755);
    await assert.rejects(stat(path.join(target, 'outside.txt')), { code: 'ENOENT' });
    assert.equal(await tree.export('.github/none', path.join(temp, 'worktree-none')), false);
    assert.equal(await tree.export('..', path.join(temp, 'worktree-escape')), false);
  });
});
