import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import { createGitRepo } from '../git/index.ts';
import { createLocalReader } from './local-reader.ts';

const REPO = { owner: 'local', name: 'repo' };
const PULL = { ...REPO, number: 1 };

let dir: string;
let baseSha: string;
let headSha: string;

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).trim();
}

async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [file, content] of Object.entries(files)) {
    await writeFile(path.join(dir, file), content);
  }
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cra-local-reader-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', '테스트');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await commit({ 'a.txt': '하나\n' }, '처음');
  git('switch', '-q', '-c', 'feature');
  await commit({ 'a.txt': '하나\n둘\n', 'b.txt': '새 파일\n' }, '기능 추가\n\n자세한 설명');
  headSha = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  baseSha = await commit({ 'c.txt': 'main 에만\n' }, 'main 진행');
  git('switch', '-q', 'feature');
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createLocalReader', () => {
  test('PR 정보는 HEAD 커밋의 메시지와 base ref 의 커밋으로 채운다', async () => {
    const reader = createLocalReader(createGitRepo(dir), { baseRef: 'main' });
    const pr = await reader.getPullRequest(PULL);
    assert.equal(pr.number, 1);
    assert.equal(pr.nodeId, 'local');
    assert.equal(pr.title, '기능 추가');
    assert.equal(pr.body, '자세한 설명');
    assert.equal(pr.author, 'local');
    assert.equal(pr.state, 'open');
    assert.equal(pr.baseRef, 'main');
    assert.equal(pr.baseSha, baseSha);
    assert.equal(pr.headSha, headSha);
    assert.equal(pr.isFork, false);
  });

  test('변경 파일은 merge base 와 HEAD 의 차이다 (base 에서만 바뀐 파일은 빠진다)', async () => {
    const reader = createLocalReader(createGitRepo(dir), { baseRef: 'main' });
    const files = await reader.listFiles(PULL);
    assert.deepEqual(
      files.map((f) => [f.path, f.status, f.additions, f.deletions]),
      [
        ['a.txt', 'modified', 1, 0],
        ['b.txt', 'added', 1, 0],
      ],
    );
    assert.match(files[0]?.patch ?? '', /^@@/);
  });

  test('이전 리뷰, 스레드, 대화 탭 코멘트, 비교 결과는 없다', async () => {
    const reader = createLocalReader(createGitRepo(dir), { baseRef: 'main' });
    assert.deepEqual(await reader.listReviews(PULL), []);
    assert.deepEqual(await reader.listIssueComments(PULL), []);
    assert.deepEqual(await reader.listThreads(PULL), []);
    assert.equal(await reader.compare(REPO, baseSha, headSha), null);
    assert.deepEqual(await reader.listPullsUpdatedSince(REPO, new Date()), []);
    assert.equal(await reader.viewerLogin(), 'local');
  });

  test('파일 내용은 그 커밋에서 읽는다', async () => {
    const reader = createLocalReader(createGitRepo(dir), { baseRef: 'main' });
    assert.equal(await reader.readFile(REPO, headSha, 'b.txt'), '새 파일\n');
    assert.equal(await reader.readFile(REPO, baseSha, 'b.txt'), null);
  });

  test('없는 base ref 를 주면 UserError 로 알린다', async () => {
    const reader = createLocalReader(createGitRepo(dir), { baseRef: 'no-such-branch' });
    await assert.rejects(
      () => reader.getPullRequest(PULL),
      (error) => isUserError(error) && error.code === 'E_INPUT_INVALID',
    );
  });
});
