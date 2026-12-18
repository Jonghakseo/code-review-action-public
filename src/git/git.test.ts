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
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import { createGitRepo } from './index.ts';

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(path.join(tmpdir(), 'cra-git-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).trim();
}

let counter = 0;

/** 커밋 하나가 있는 새 저장소. */
async function newRepo(files: Record<string, string> = { 'README.md': '처음\n' }): Promise<string> {
  counter += 1;
  const dir = path.join(temp, `repo-${counter}`);
  await mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', '테스트');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await commit(dir, files, '처음');
  return dir;
}

async function commit(
  dir: string,
  files: Record<string, string | null>,
  message: string,
): Promise<string> {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    if (content === null) {
      await rm(target, { force: true });
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isUserError(error), `UserError 가 아니다: ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail('예외가 나지 않았다');
}

describe('createGitRepo', () => {
  test('저장소가 아닌 디렉터리에서 메서드를 부르면 경로가 든 E_CHECKOUT_INVALID 를 던진다', async () => {
    const dir = path.join(temp, 'not-a-repo');
    await mkdir(dir);
    const error = await rejectsWithCode(createGitRepo(dir).headSha(), 'E_CHECKOUT_INVALID');
    assert.match(error.message, new RegExp(dir));
  });

  test('없는 디렉터리에서 메서드를 부르면 E_CHECKOUT_INVALID 를 던진다', async () => {
    await rejectsWithCode(
      createGitRepo(path.join(temp, 'missing')).headSha(),
      'E_CHECKOUT_INVALID',
    );
  });

  test('headSha, hasCommit, resolveRef 는 커밋을 찾는다', async () => {
    const dir = await newRepo();
    const repo = createGitRepo(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    assert.equal(repo.dir, dir);
    assert.equal(await repo.headSha(), head);
    assert.equal(await repo.hasCommit(head), true);
    assert.equal(await repo.hasCommit('0'.repeat(40)), false);
    assert.equal(await repo.resolveRef('main'), head);
    assert.equal(await repo.resolveRef('HEAD'), head);
    assert.equal(await repo.resolveRef('no-such-branch'), null);
    assert.equal(await repo.resolveRef('--help'), null);
  });

  test('`-` 로 시작하는 ref 는 옵션으로 읽히지 않는다', async () => {
    const dir = await newRepo();
    const head = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/heads/-weird', head);
    const repo = createGitRepo(dir);
    assert.equal(await repo.resolveRef('-weird'), head);
    assert.equal(await repo.resolveRef('--output=x'), null);
    assert.equal(await repo.hasCommit('--output=x'), false);
    await assert.rejects(stat(path.join(dir, 'x')), { code: 'ENOENT' });
    assert.equal(await repo.readFileAt('-weird', 'README.md'), '처음\n');
  });

  test('commitMessage 는 제목과 본문을 나눈다', async () => {
    const dir = await newRepo();
    const sha = await commit(dir, {}, '제목 줄\n\n본문 첫 줄\n본문 둘째 줄\n');
    assert.deepEqual(await createGitRepo(dir).commitMessage(sha), {
      subject: '제목 줄',
      body: '본문 첫 줄\n본문 둘째 줄',
    });
  });

  test('checkoutDetached 는 HEAD 를 그 커밋으로 옮긴다', async () => {
    const dir = await newRepo();
    const first = git(dir, 'rev-parse', 'HEAD');
    await commit(dir, { 'b.txt': 'b\n' }, '둘째');
    const repo = createGitRepo(dir);
    await repo.checkoutDetached(first);
    assert.equal(await repo.headSha(), first);
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  });

  describe('mergeBase', () => {
    test('갈라진 두 브랜치의 공통 조상을 돌려준다', async () => {
      const dir = await newRepo();
      const base = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'checkout', '-q', '-b', 'feature');
      const feature = await commit(dir, { 'f.txt': 'f\n' }, '기능');
      git(dir, 'checkout', '-q', 'main');
      const main = await commit(dir, { 'm.txt': 'm\n' }, '메인');
      assert.equal(await createGitRepo(dir).mergeBase(main, feature), base);
    });

    test('공통 조상이 없으면 null 을 돌려준다', async () => {
      const dir = await newRepo();
      const main = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'checkout', '-q', '--orphan', 'other');
      const other = await commit(dir, { 'o.txt': 'o\n' }, '고아');
      assert.equal(await createGitRepo(dir).mergeBase(main, other), null);
    });

    test('없는 커밋을 주면 예외를 던진다', async () => {
      const dir = await newRepo();
      await assert.rejects(createGitRepo(dir).mergeBase('HEAD', '0'.repeat(40)));
    });
  });

  describe('fetchCommits', () => {
    async function remoteWithBranches(): Promise<{
      url: string;
      main: string;
      feature: string;
      base: string;
    }> {
      const source = await newRepo();
      const base = git(source, 'rev-parse', 'HEAD');
      await commit(source, { 'm.txt': 'm1\n' }, '메인 1');
      const main = await commit(source, { 'm.txt': 'm2\n' }, '메인 2');
      git(source, 'checkout', '-q', '-b', 'feature', base);
      await commit(source, { 'f.txt': 'f1\n' }, '기능 1');
      const feature = await commit(source, { 'f.txt': 'f2\n' }, '기능 2');
      counter += 1;
      const bare = path.join(temp, `remote-${counter}.git`);
      git(temp, 'clone', '-q', '--bare', source, bare);
      return { url: `file://${bare}`, main, feature, base };
    }

    test('얕은 저장소의 이력을 채워 merge base 를 구할 수 있게 한다', async () => {
      const remote = await remoteWithBranches();
      counter += 1;
      const dir = path.join(temp, `shallow-${counter}`);
      git(temp, 'clone', '-q', '--depth', '1', '--branch', 'feature', remote.url, dir);
      const repo = createGitRepo(dir);
      assert.equal(git(dir, 'rev-parse', '--is-shallow-repository'), 'true');
      assert.equal(await repo.hasCommit(remote.main), false);

      const configBefore = await readFile(path.join(dir, '.git', 'config'), 'utf8');
      await repo.fetchCommits([remote.main, remote.feature], 'secret-token');

      assert.equal(git(dir, 'rev-parse', '--is-shallow-repository'), 'false');
      assert.equal(await repo.hasCommit(remote.main), true);
      assert.equal(await repo.mergeBase(remote.main, remote.feature), remote.base);
      assert.equal(await readFile(path.join(dir, '.git', 'config'), 'utf8'), configBefore);
      assert.equal(await repo.hasPersistedCredentials(), false);
    });

    test('얕지 않은 저장소에는 주어진 커밋을 가져온다', async () => {
      const remote = await remoteWithBranches();
      counter += 1;
      const dir = path.join(temp, `full-${counter}`);
      git(temp, 'clone', '-q', '--single-branch', '--branch', 'feature', remote.url, dir);
      const repo = createGitRepo(dir);
      assert.equal(await repo.hasCommit(remote.main), false);
      await repo.fetchCommits([remote.main], null);
      assert.equal(await repo.hasCommit(remote.main), true);
    });

    test('원격 origin 이 없으면 E_CHECKOUT_INVALID 를 던진다', async () => {
      const dir = await newRepo();
      await rejectsWithCode(
        createGitRepo(dir).fetchCommits(['a'.repeat(40)], null),
        'E_CHECKOUT_INVALID',
      );
    });

    test('http 원격에는 토큰을 x-access-token basic 인증 헤더로 보내고, 실패 메시지에 토큰이 없다', async () => {
      const headers: Array<string | undefined> = [];
      const server = createServer((request, response) => {
        headers.push(request.headers.authorization);
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const dir = await newRepo();
        git(dir, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/o/r.git`);
        const token = 'ghs_tok';
        const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
        await assert.rejects(
          createGitRepo(dir).fetchCommits(['a'.repeat(40)], token),
          (error: Error) => {
            assert.ok(!error.message.includes(token));
            assert.ok(!error.message.includes(basic));
            return true;
          },
        );
        assert.ok(headers.length > 0);
        assert.ok(headers.every((value) => value === `basic ${basic}`));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test('가져오기가 실패해도 오류 메시지에 토큰이 없다', async () => {
      const remote = await remoteWithBranches();
      counter += 1;
      const dir = path.join(temp, `fail-${counter}`);
      git(temp, 'clone', '-q', remote.url, dir);
      const token = 'ghs_supersecret';
      const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
      await assert.rejects(
        createGitRepo(dir).fetchCommits(['d'.repeat(40)], token),
        (error: Error) => {
          assert.doesNotMatch(error.message, new RegExp(token));
          assert.ok(!error.message.includes(basic));
          return true;
        },
      );
    });
  });

  describe('hasPersistedCredentials', () => {
    test('저장소 설정에 인증 헤더가 없으면 false', async () => {
      const dir = await newRepo();
      git(dir, 'config', '--local', 'http.https://github.com/.extraheader', 'X-Other: 1');
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), false);
    });

    test('저장소 설정에 인증 헤더가 있으면 true', async () => {
      const dir = await newRepo();
      git(
        dir,
        'config',
        '--local',
        'http.https://github.com/.extraheader',
        'AUTHORIZATION: basic xxx',
      );
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), true);
    });

    test('includeIf 로 불러온 파일에 인증 헤더가 있어도 true', async () => {
      const dir = await newRepo();
      const credentials = path.join(temp, `credentials-${counter}.config`);
      await writeFile(
        credentials,
        '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic xxx\n',
      );
      git(dir, 'config', '--local', `includeIf.gitdir:${dir}/.git.path`, credentials);
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), true);
    });

    test('원격 URL 에 사용자 정보(토큰)가 박혀 있으면 true', async () => {
      for (const [key, url] of [
        ['remote.origin.url', 'https://x-access-token:ghs_secret@github.com/o/r.git'],
        ['remote.origin.url', 'https://ghp_token@github.com/o/r.git'],
        ['remote.origin.pushurl', 'https://u:p@github.com/o/r.git'],
        ['remote.other.url', 'https://u:p@github.com/o/r.git'],
      ] as const) {
        const dir = await newRepo();
        git(dir, 'config', '--local', key, url);
        assert.equal(await createGitRepo(dir).hasPersistedCredentials(), true, `${key}=${url}`);
      }
    });

    test('사용자 정보가 없는 원격 URL 은 false', async () => {
      const dir = await newRepo();
      git(dir, 'config', '--local', 'remote.origin.url', 'https://github.com/o/r.git');
      git(dir, 'config', '--local', 'remote.mirror.url', 'git@github.com:o/r.git');
      git(dir, 'config', '--local', 'remote.local.url', '/tmp/a@b/repo');
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), false);
    });

    test('url.<base>.insteadOf 의 base 나 값에 사용자 정보(토큰)가 있으면 true', async () => {
      for (const [key, value] of [
        ['url.https://x-access-token:ghs_SECRET@github.com/.insteadOf', 'https://github.com/'],
        ['url.https://x-access-token:ghs_SECRET@github.com/.pushInsteadOf', 'https://github.com/'],
        ['url.https://ghp_token@github.com/.insteadOf', 'https://github.com/'],
        ['url.https://github.com/.insteadOf', 'https://u:p@github.com/'],
      ] as const) {
        const dir = await newRepo();
        git(dir, 'config', '--local', key, value);
        assert.equal(await createGitRepo(dir).hasPersistedCredentials(), true, `${key}=${value}`);
      }
    });

    test('사용자 정보가 없는 url.<base>.insteadOf 는 false', async () => {
      const dir = await newRepo();
      git(dir, 'config', '--local', 'url.git@github.com:.insteadOf', 'https://github.com/');
      git(dir, 'config', '--local', 'url.https://github.com/.insteadOf', 'git://github.com/');
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), false);
    });

    test('core.sshCommand 가 설정돼 있으면 true', async () => {
      const dir = await newRepo();
      git(dir, 'config', '--local', 'core.sshCommand', 'ssh -i /tmp/key');
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), true);
    });
  });

  describe('커밋의 파일 읽기', () => {
    async function repoWithFiles(): Promise<{ dir: string; sha: string }> {
      const dir = await newRepo({
        '.github/code-review/config.yml': 'mode: full\n',
        '.github/code-review/agents/보안 리뷰.md': '# 보안\n',
        '.github/code-review/run.sh': '#!/bin/sh\n',
        '.github/code-reviewer.txt': '다른 디렉터리\n',
        'src/a b.ts': 'export {};\n',
      });
      await chmod(path.join(dir, '.github/code-review/run.sh'), 0o755);
      await symlink('../../src/a b.ts', path.join(dir, '.github/code-review/link.ts'));
      git(dir, 'config', 'core.fileMode', 'true');
      const sha = await commit(dir, {}, '실행 권한과 링크');
      return { dir, sha };
    }

    test('readFileAt 은 공백과 한글이 든 경로를 읽고, 없는 파일과 심볼릭 링크는 null 이다', async () => {
      const { dir, sha } = await repoWithFiles();
      await writeFile(path.join(dir, 'src/a b.ts'), '작업 트리에서 바꿈\n');
      const repo = createGitRepo(dir);
      assert.equal(await repo.readFileAt(sha, 'src/a b.ts'), 'export {};\n');
      assert.equal(
        await repo.readFileAt(sha, '.github/code-review/agents/보안 리뷰.md'),
        '# 보안\n',
      );
      assert.equal(await repo.readFileAt(sha, 'nope.txt'), null);
      assert.equal(await repo.readFileAt(sha, 'src'), null);
      assert.equal(await repo.readFileAt(sha, '.github/code-review/link.ts'), null);
    });

    test('저장소 루트에 `--` 파일이 있어도 readFileAt 과 listFilesAt 은 요청한 경로를 읽는다', async () => {
      const dir = await newRepo({
        '--': '대시 둘\n',
        '-dash.txt': '대시\n',
        'a.txt': 'a\n',
        'dir/b.txt': 'b\n',
      });
      const sha = git(dir, 'rev-parse', 'HEAD');
      const repo = createGitRepo(dir);
      assert.equal(await repo.readFileAt(sha, 'a.txt'), 'a\n');
      assert.equal(await repo.readFileAt(sha, 'dir/b.txt'), 'b\n');
      assert.equal(await repo.readFileAt(sha, '-dash.txt'), '대시\n');
      assert.equal(await repo.readFileAt(sha, '--'), '대시 둘\n');
      assert.deepEqual(await repo.listFilesAt(sha, 'dir'), ['dir/b.txt']);
      const target = path.join(temp, `export-dash-${counter}`);
      assert.equal(await repo.exportDirAt(sha, 'dir', target), true);
      assert.equal(await readFile(path.join(target, 'b.txt'), 'utf8'), 'b\n');
      // diff 는 `--end-of-options` 뒤의 `--` 를 구분자로 읽는다. 경로로 읽으면 `--` 파일만 나온다.
      const head = await commit(dir, { 'a.txt': 'A\n' }, '수정');
      assert.deepEqual(
        (await repo.diff(sha, head)).map((d) => d.path),
        ['a.txt'],
      );
    });

    test('readFileAt 은 없는 커밋이면 예외를 던진다', async () => {
      const { dir } = await repoWithFiles();
      await assert.rejects(createGitRepo(dir).readFileAt('0'.repeat(40), 'src/a b.ts'));
    });

    test('listFilesAt 은 prefix 디렉터리 아래의 파일만 돌려준다', async () => {
      const { dir, sha } = await repoWithFiles();
      const repo = createGitRepo(dir);
      assert.deepEqual((await repo.listFilesAt(sha, '.github/code-review')).sort(), [
        '.github/code-review/agents/보안 리뷰.md',
        '.github/code-review/config.yml',
        '.github/code-review/run.sh',
      ]);
      assert.deepEqual(await repo.listFilesAt(sha, 'src/'), ['src/a b.ts']);
      assert.deepEqual(await repo.listFilesAt(sha, 'none'), []);
      // 심볼릭 링크는 파일 목록에 넣지 않는다.
      assert.equal((await repo.listFilesAt(sha)).length, 5);
    });

    test('exportDirAt 은 디렉터리 내용을 대상에 풀고 실행 권한을 지키며 심볼릭 링크는 건너뛴다', async () => {
      const { dir, sha } = await repoWithFiles();
      const target = path.join(temp, `export-${counter}`);
      assert.equal(await createGitRepo(dir).exportDirAt(sha, '.github/code-review', target), true);
      assert.equal(await readFile(path.join(target, 'config.yml'), 'utf8'), 'mode: full\n');
      assert.equal(await readFile(path.join(target, 'agents/보안 리뷰.md'), 'utf8'), '# 보안\n');
      assert.equal((await stat(path.join(target, 'run.sh'))).mode & 0o777, 0o755);
      assert.equal((await stat(path.join(target, 'config.yml'))).mode & 0o111, 0);
      await assert.rejects(stat(path.join(target, 'link.ts')), { code: 'ENOENT' });
    });

    test('exportDirAt 은 없는 디렉터리면 false 를 돌려준다', async () => {
      const { dir, sha } = await repoWithFiles();
      const target = path.join(temp, `export-none-${counter}`);
      assert.equal(await createGitRepo(dir).exportDirAt(sha, '.github/none', target), false);
    });
  });

  describe('diff', () => {
    test('추가, 수정, 삭제, 이름 변경, 바이너리 파일을 GitHub patch 모양으로 나눈다', async () => {
      const lines = Array.from({ length: 20 }, (_, i) => `줄 ${i + 1}`).join('\n');
      const dir = await newRepo({
        'keep.txt': 'a\nb\nc\n',
        'gone.txt': 'bye\n',
        'old name.txt': `${lines}\n`,
        'image.bin': '\u0000\u0001',
      });
      const base = git(dir, 'rev-parse', 'HEAD');
      await rm(path.join(dir, 'old name.txt'));
      const head = await commit(
        dir,
        {
          'keep.txt': 'a\nB\nc\n',
          'gone.txt': null,
          'new dir/new file.txt': 'hello\n',
          'new name.txt': `${lines}\n줄 21\n`,
          'image.bin': '\u0000\u0002',
        },
        '여러 변경',
      );

      const diffs = await createGitRepo(dir).diff(base, head);
      const byPath = new Map(diffs.map((d) => [d.path, d]));
      assert.equal(diffs.length, 5);

      assert.deepEqual(byPath.get('keep.txt'), {
        path: 'keep.txt',
        previousPath: null,
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c',
      });
      assert.deepEqual(byPath.get('gone.txt'), {
        path: 'gone.txt',
        previousPath: null,
        status: 'removed',
        additions: 0,
        deletions: 1,
        patch: '@@ -1 +0,0 @@\n-bye',
      });
      assert.deepEqual(byPath.get('new dir/new file.txt'), {
        path: 'new dir/new file.txt',
        previousPath: null,
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: '@@ -0,0 +1 @@\n+hello',
      });
      const renamed = byPath.get('new name.txt');
      assert.equal(renamed?.status, 'renamed');
      assert.equal(renamed?.previousPath, 'old name.txt');
      assert.equal(renamed?.additions, 1);
      assert.match(renamed?.patch ?? '', /^@@ -18,3 \+18,4 @@\n/);
      assert.deepEqual(byPath.get('image.bin'), {
        path: 'image.bin',
        previousPath: null,
        status: 'modified',
        additions: 0,
        deletions: 0,
        patch: null,
      });
      for (const d of diffs) {
        if (d.patch === null) continue;
        assert.match(d.patch, /^@@ /);
        assert.doesNotMatch(d.patch, /^(diff --git|index |--- |\+\+\+ |rename from)/m);
        assert.ok(!d.patch.endsWith('\n'));
      }
    });

    test('파일이 심볼릭 링크로 바뀌면 수정 하나로 묶는다', async () => {
      const dir = await newRepo({ 'x.txt': 'hi\n' });
      const base = git(dir, 'rev-parse', 'HEAD');
      await rm(path.join(dir, 'x.txt'));
      await symlink('target', path.join(dir, 'x.txt'));
      const head = await commit(dir, {}, '링크로');
      const [only, ...rest] = await createGitRepo(dir).diff(base, head);
      assert.deepEqual(rest, []);
      assert.equal(only?.status, 'modified');
      assert.equal(only?.additions, 1);
      assert.equal(only?.deletions, 1);
    });

    test('같은 커밋이면 빈 목록을 돌려준다', async () => {
      const dir = await newRepo();
      const head = git(dir, 'rev-parse', 'HEAD');
      assert.deepEqual(await createGitRepo(dir).diff(head, head), []);
    });
  });

  describe('부분 클론 (filter: blob:none)', () => {
    /** base 와 head 두 커밋을 가진 원격과, 그것을 blob 없이 클론해 head 를 체크아웃한 저장소. */
    async function partialClone(): Promise<{ dir: string; base: string; head: string }> {
      const source = await newRepo({
        'a.txt': 'a 처음\n',
        'b.txt': 'b 처음\n',
        '.github/code-review/config.yml': 'version: 1\n',
        '.github/code-review/agents/x.md': '처음 지침\n',
      });
      const base = git(source, 'rev-parse', 'HEAD');
      const head = await commit(
        source,
        {
          'a.txt': 'a 바뀜\n',
          'b.txt': 'b 바뀜\n',
          '.github/code-review/config.yml': 'version: 2\n',
          '.github/code-review/agents/x.md': '바뀐 지침\n',
        },
        '바꿈',
      );
      counter += 1;
      const bare = path.join(temp, `promisor-${counter}.git`);
      git(temp, 'clone', '-q', '--bare', source, bare);
      git(bare, 'config', 'uploadpack.allowFilter', 'true');
      git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      const dir = path.join(temp, `partial-${counter}`);
      git(temp, 'clone', '-q', '--filter=blob:none', `file://${bare}`, dir);
      return { dir, base, head };
    }

    /** 원격을 쓸 수 없게 한다. 그 뒤로는 로컬에 있는 내용만 읽힌다. */
    function cutRemote(dir: string): void {
      git(dir, 'remote', 'set-url', 'origin', `file://${path.join(temp, 'no-such-remote.git')}`);
    }

    test('지난 커밋의 빠진 파일 내용을 받아 와 읽는다', async () => {
      const { dir, base } = await partialClone();
      assert.equal(await createGitRepo(dir).readFileAt(base, 'a.txt'), 'a 처음\n');
    });

    test('prefetchFilesAt 은 빠진 것만 한 번에 받고, 받은 뒤에는 원격 없이 읽힌다', async () => {
      const { dir, base } = await partialClone();
      const repo = createGitRepo(dir);
      assert.equal(await repo.prefetchFilesAt(base, ['a.txt', 'gone.txt']), 1);
      assert.equal(await repo.prefetchFilesAt(base, ['a.txt']), 0);
      cutRemote(dir);
      // review 단계처럼 받아 오지 않는 저장소로 읽는다. 받아 둔 것은 읽히고, 빠진 것은 null 이다.
      const later = createGitRepo(dir, { fetchMissing: false });
      assert.equal(await later.readFileAt(base, 'a.txt'), 'a 처음\n');
      assert.equal(await later.readFileAt(base, 'b.txt'), null);
      // 받아 오는 저장소는 원격이 없으면 고칠 방법을 담은 오류로 실패한다.
      const error = await rejectsWithCode(repo.readFileAt(base, 'b.txt'), 'E_CHECKOUT_INVALID');
      assert.match(error.message, /contents: read/);
    });

    test('디렉터리를 풀 때 빠진 내용을 모아 받는다', async () => {
      const { dir, base } = await partialClone();
      const target = path.join(temp, `export-${counter}`);
      assert.equal(await createGitRepo(dir).exportDirAt(base, '.github/code-review', target), true);
      assert.equal(await readFile(path.join(target, 'config.yml'), 'utf8'), 'version: 1\n');
      assert.equal(await readFile(path.join(target, 'agents', 'x.md'), 'utf8'), '처음 지침\n');
    });

    test('다른 커밋으로 체크아웃할 때 빠진 내용을 받는다', async () => {
      const { dir, base } = await partialClone();
      await createGitRepo(dir).checkoutDetached(base);
      assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'a 처음\n');
    });

    test('부분 클론의 설정은 저장된 자격 증명이 아니다', async () => {
      const { dir } = await partialClone();
      assert.equal(await createGitRepo(dir).hasPersistedCredentials(), false);
    });

    test('부분 클론이 아니면 아무것도 받지 않는다', async () => {
      const dir = await newRepo({ 'a.txt': 'a\n' });
      const head = git(dir, 'rev-parse', 'HEAD');
      assert.equal(await createGitRepo(dir).prefetchFilesAt(head, ['a.txt']), 0);
    });

    test('받아 올 때 토큰을 인증 헤더로만 보내고, 실패 메시지와 저장소 설정에 토큰이 없다', async () => {
      const { dir, base } = await partialClone();
      const headers: Array<string | undefined> = [];
      const server = createServer((request, response) => {
        headers.push(request.headers.authorization);
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        git(dir, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/o/r.git`);
        const token = 'ghs_partial';
        const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
        const configBefore = await readFile(path.join(dir, '.git', 'config'), 'utf8');
        await assert.rejects(
          createGitRepo(dir, { token }).prefetchFilesAt(base, ['a.txt']),
          (error: Error) => {
            assert.ok(!error.message.includes(token));
            assert.ok(!error.message.includes(basic));
            return true;
          },
        );
        assert.ok(headers.length > 0);
        assert.ok(headers.every((value) => value === `basic ${basic}`));
        assert.equal(await readFile(path.join(dir, '.git', 'config'), 'utf8'), configBefore);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
