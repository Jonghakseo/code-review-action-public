import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUserError } from '../core/errors.ts';
import { formatReviewMarker } from '../core/marker.ts';
import { renderFindingComment } from '../core/render.ts';
import { ContextBundleSchema } from '../core/schema/bundle.ts';
import { createGitRepo } from '../git/index.ts';
import type { GitRepo } from '../git/types.ts';
import type {
  CompareResult,
  GitHubReader,
  RemoteFile,
  RemotePullRequest,
  RemoteReview,
  RemoteThread,
} from '../github/types.ts';
import { createLocalHost } from '../host/local.ts';
import { makeFinding } from '../testing/builders.ts';
import {
  createFakeGitHub,
  type FakeGitHubSeed,
  makeRemotePullRequest,
} from '../testing/fake-github.ts';
import { type PrepareOptions, runPrepare } from './prepare.ts';

const BUILTIN_AGENTS_DIR = fileURLToPath(new URL('../../agents', import.meta.url));
const REPO = { owner: 'acme', name: 'app' };
const CONFIG_DIR = '.github/code-review';
const BOT = 'github-actions';
const PAY_PATCH = '@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;';

let temp: string;
let counter = 0;

before(async () => {
  temp = await realpath(await mkdtemp(path.join(tmpdir(), 'cra-prepare-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// ── 임시 저장소 ───────────────────────────────────────────────────────────

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).trim();
}

async function commit(dir: string, files: Record<string, string>, message: string) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

type Fixture = { dir: string; workDir: string; baseSha: string; headSha: string };

/**
 * main 에 base 커밋, feature 에 head 커밋이 있는 저장소. HEAD 는 head 커밋이다.
 * base 의 설정은 baseConfig (null 이면 설정 디렉터리 없음), head 는 headFiles 를 더 바꾼다.
 */
async function fixture(
  options: { baseConfig?: string | null; headFiles?: Record<string, string> } = {},
): Promise<Fixture> {
  counter += 1;
  const dir = path.join(temp, `repo-${counter}`);
  await mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', '테스트');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  const baseConfig = options.baseConfig === undefined ? 'version: 1\n' : options.baseConfig;
  const baseFiles: Record<string, string> = {
    'src/pay.ts': 'const a = 1;\nconst b = 2;\nconst c = 4;\n',
  };
  if (baseConfig !== null) baseFiles[`${CONFIG_DIR}/config.yml`] = baseConfig;
  const baseSha = await commit(dir, baseFiles, 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  const headSha = await commit(
    dir,
    { 'src/pay.ts': 'const a = 1;\nconst b = 3;\nconst c = 4;\n', ...options.headFiles },
    'head',
  );
  return { dir, workDir: path.join(temp, `work-${counter}`), baseSha, headSha };
}

// ── 보조 ──────────────────────────────────────────────────────────────────

function remoteFile(filePath: string, overrides: Partial<RemoteFile> = {}): RemoteFile {
  return {
    path: filePath,
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: PAY_PATCH,
    ...overrides,
  };
}

function compareResult(overrides: Partial<CompareResult> = {}): CompareResult {
  return { status: 'ahead', aheadBy: 1, behindBy: 0, files: [], truncated: false, ...overrides };
}

function githubFor(
  fx: Fixture,
  overrides: Omit<FakeGitHubSeed, 'pr'> = {},
  pr: Partial<RemotePullRequest> = {},
) {
  return createFakeGitHub({
    viewer: BOT,
    files: [remoteFile('src/pay.ts'), remoteFile('package-lock.json')],
    ...overrides,
    pr: makeRemotePullRequest({ baseSha: fx.baseSha, headSha: fx.headSha, ...pr }),
  });
}

function recordingHost() {
  const logs: string[] = [];
  const host = createLocalHost(
    { inputs: {}, env: {} },
    { stdout: () => {}, stderr: (text) => logs.push(text) },
  );
  return { host, logs, warnings: () => logs.filter((line) => line.startsWith('[warn]')) };
}

async function prepare(
  fx: Fixture,
  github: GitHubReader,
  options: Partial<PrepareOptions> = {},
  wrapGit: (repo: GitRepo) => GitRepo = (repo) => repo,
) {
  const recorder = recordingHost();
  const result = await runPrepare(
    {
      host: recorder.host,
      github,
      git: wrapGit(createGitRepo(fx.dir)),
      builtinAgentsDir: BUILTIN_AGENTS_DIR,
      now: () => new Date('2026-01-01T00:00:00Z'),
    },
    {
      repo: REPO,
      prNumber: 7,
      mode: 'auto',
      configDir: CONFIG_DIR,
      configRef: 'base',
      workDir: fx.workDir,
      token: null,
      trigger: { event: 'pull_request', action: 'opened', actor: 'alice' },
      ...options,
    },
  );
  return { result, ...recorder };
}

async function prepared(fx: Fixture, github: GitHubReader, options: Partial<PrepareOptions> = {}) {
  const { result, ...rest } = await prepare(fx, github, options);
  assert.ok(result.run, '리뷰를 건너뛰었다');
  return { bundle: result.bundle, contextPath: result.contextPath, ...rest };
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isUserError(error), `UserError 가 아니다: ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

function review(id: string, overrides: Partial<RemoteReview> & { head?: string; round?: number }) {
  const { head = 'e'.repeat(40), round = 1, ...rest } = overrides;
  return {
    id,
    author: BOT,
    body: `리뷰\n\n${formatReviewMarker({ run: `run-${id}`, head, mode: 'full', round })}`,
    state: 'COMMENTED',
    commitSha: head,
    submittedAt: '2025-01-01T00:00:00Z',
    url: `https://github.com/acme/app/pull/7#${id}`,
    ...rest,
  } satisfies RemoteReview;
}

function thread(
  id: string,
  body: string,
  overrides: Partial<RemoteThread> & { author?: string } = {},
) {
  const { author = BOT, ...rest } = overrides;
  return {
    id,
    path: 'src/pay.ts',
    side: 'RIGHT',
    line: 2,
    startLine: null,
    subject: 'line',
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    comments: [
      {
        id: `${id}-c1`,
        reviewId: 'R1',
        author,
        body,
        createdAt: '2025-01-01T00:00:00Z',
        url: `https://github.com/acme/app/pull/7#discussion_${id}`,
        thumbsUpBy: [],
        thumbsDownBy: [],
      },
    ],
    ...rest,
  } satisfies RemoteThread;
}

// ── 테스트 ────────────────────────────────────────────────────────────────

describe('runPrepare 처음 열린 PR', () => {
  test('스키마에 맞는 context.json 을 쓰고 full, 1회차이며 파일에 patch 와 제외 사유가 있다', async () => {
    const fx = await fixture();
    const { bundle, contextPath } = await prepared(fx, githubFor(fx).reader);

    const written = ContextBundleSchema.parse(JSON.parse(await readFile(contextPath, 'utf8')));
    assert.deepEqual(written, bundle);
    assert.equal(contextPath, path.join(fx.workDir, 'context.json'));
    assert.equal(bundle.mode, 'full');
    assert.equal(bundle.round, 1);
    assert.equal(bundle.pr.mergeBaseSha, fx.baseSha);
    assert.equal(bundle.repoDir, fx.dir);
    assert.deepEqual(bundle.botLogins, [BOT]);
    assert.deepEqual(
      bundle.files.map((file) => [file.path, file.patch !== null, file.excludedBy]),
      [
        ['src/pay.ts', true, null],
        ['package-lock.json', true, '**/package-lock.json'],
      ],
    );
    assert.equal(bundle.previous.incremental, null);
  });

  test('게이트가 건너뛰면 run 이 false 이고 남아 있던 context.json 을 지운다', async () => {
    const fx = await fixture();
    await mkdir(fx.workDir, { recursive: true });
    await writeFile(path.join(fx.workDir, 'context.json'), '{}');
    const github = githubFor(fx, {}, { state: 'closed' });
    const { result } = await prepare(fx, github.reader);

    assert.equal(result.run, false);
    assert.equal(!result.run && result.reason, 'not_open');
    assert.equal(await exists(path.join(fx.workDir, 'context.json')), false);
  });

  test('리뷰하면 지운 쪽 파일 내용(merge base)을 받아 둔다. 추가된 파일은 빼고 이름이 바뀐 파일은 옛 이름이다', async () => {
    const fx = await fixture();
    const github = githubFor(fx, {
      files: [
        remoteFile('src/pay.ts'),
        remoteFile('src/new.ts', { status: 'added' }),
        remoteFile('src/renamed.ts', { status: 'renamed', previousPath: 'src/old.ts' }),
        remoteFile('src/gone.ts', { status: 'removed' }),
      ],
    });
    const calls: Array<[string, string[]]> = [];
    const record = (repo: GitRepo): GitRepo => ({
      ...repo,
      async prefetchFilesAt(sha, paths) {
        calls.push([sha, [...paths]]);
        return 2;
      },
    });
    const { result, logs } = await prepare(fx, github.reader, {}, record);
    assert.ok(result.run);
    assert.deepEqual(calls, [[fx.baseSha, ['src/pay.ts', 'src/old.ts', 'src/gone.ts']]]);
    assert.ok(
      logs.some((line) => line.includes('부분 클론: merge base 의 파일 내용 2개를 받았습니다.')),
    );

    // 게이트가 건너뛰면 받지 않는다.
    calls.length = 0;
    const closed = githubFor(fx, {}, { state: 'closed' });
    await prepare(fx, closed.reader, {}, record);
    assert.deepEqual(calls, []);
  });

  test('체크아웃에 자격 증명이 남아 있으면 E_CHECKOUT_INVALID 이다', async () => {
    const fx = await fixture();
    git(fx.dir, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic eDp5');
    await rejectsWithCode(prepare(fx, githubFor(fx).reader), 'E_CHECKOUT_INVALID');
  });

  test('원격 주소에 토큰이 박혀 있으면 E_CHECKOUT_INVALID 이고 persist-credentials 와 ssh-key 를 안내한다', async () => {
    const fx = await fixture();
    git(fx.dir, 'remote', 'add', 'origin', 'https://x-access-token:ghs_secret@github.com/acme/app');
    await assert.rejects(prepare(fx, githubFor(fx).reader), (error: unknown) => {
      assert.ok(isUserError(error));
      assert.equal(error.code, 'E_CHECKOUT_INVALID');
      assert.match(error.message, /persist-credentials: false/);
      assert.match(error.message, /ssh-key/);
      return true;
    });
  });

  test('작업 디렉터리가 저장소 안이면 E_INPUT_INVALID 이다', async () => {
    const fx = await fixture();
    const github = githubFor(fx);
    await rejectsWithCode(
      prepare(fx, github.reader, { workDir: path.join(fx.dir, 'work') }),
      'E_INPUT_INVALID',
    );
    await rejectsWithCode(prepare(fx, github.reader, { workDir: fx.dir }), 'E_INPUT_INVALID');
  });

  test('HEAD 가 다른 커밋이면 head 커밋으로 체크아웃한다', async () => {
    const fx = await fixture();
    git(fx.dir, 'checkout', '-q', 'main');
    await prepared(fx, githubFor(fx).reader);
    assert.equal(git(fx.dir, 'rev-parse', 'HEAD'), fx.headSha);
  });
});

describe('runPrepare 설정', () => {
  const headConfig = { [`${CONFIG_DIR}/config.yml`]: 'verdict:\n  approve: true\n' };

  test('head 커밋이 설정을 바꿔도 base 커밋의 설정을 쓴다', async () => {
    const fx = await fixture({ headFiles: headConfig });
    const { bundle } = await prepared(fx, githubFor(fx).reader);
    assert.equal(bundle.config.verdict.approve, false);
  });

  test('configRef 가 worktree 면 작업 트리(head)의 설정을 쓴다', async () => {
    const fx = await fixture({ headFiles: headConfig });
    const { bundle } = await prepared(fx, githubFor(fx).reader, { configRef: 'worktree' });
    assert.equal(bundle.config.verdict.approve, true);
  });

  test('설정 디렉터리를 trusted-config 에 base 의 내용으로 풀어 둔다', async () => {
    const fx = await fixture({ headFiles: headConfig });
    await mkdir(path.join(fx.workDir, 'trusted-config'), { recursive: true });
    await writeFile(path.join(fx.workDir, 'trusted-config', 'stale.txt'), '지난 실행');
    const { bundle } = await prepared(fx, githubFor(fx).reader);

    const target = path.join(fx.workDir, 'trusted-config');
    assert.equal(bundle.trustedConfigDir, target);
    assert.equal(await readFile(path.join(target, 'config.yml'), 'utf8'), 'version: 1\n');
    assert.equal(await exists(path.join(target, 'stale.txt')), false);
  });

  test('base 에 설정 디렉터리가 없으면 trustedConfigDir 는 null 이다', async () => {
    const fx = await fixture({ baseConfig: null });
    const { bundle } = await prepared(fx, githubFor(fx).reader);
    assert.equal(bundle.trustedConfigDir, null);
  });

  test('base 에 설정 파일이 없으면 기본 설정으로 진행한다고 알린다', async () => {
    const fx = await fixture({ baseConfig: null });
    const { logs } = await prepared(fx, githubFor(fx).reader);
    assert.ok(
      logs.some((line) =>
        line.includes(`${CONFIG_DIR}/config.yml 이 base 에 없어 기본 설정으로 진행합니다`),
      ),
      logs.join(''),
    );

    const configured = await fixture();
    const { logs: quiet } = await prepared(configured, githubFor(configured).reader);
    assert.ok(!quiet.some((line) => line.includes('기본 설정으로 진행합니다')));
  });
});

describe('runPrepare 스택 PR', () => {
  // 실제로 본 경우다. 다른 PR 의 브랜치를 base 로 하는 PR 이, 그 브랜치가 갈라진 때의 설정과 워크플로로 리뷰됐다.
  // 기본 브랜치에서는 게시 계정을 바꾼 뒤였고, 그 PR 의 리뷰만 예전 계정으로 달렸다.
  test('base 가 기본 브랜치가 아니면 설정을 어느 브랜치에서 읽는지 알린다', async () => {
    const fx = await fixture();
    const stacked = githubFor(fx, {}, { baseRef: 'feat/parent', defaultBranch: 'main' });
    const { logs } = await prepared(fx, stacked.reader);
    const line = logs.find((text) => text.includes('기본 브랜치(main)가 아니라 feat/parent'));
    assert.ok(line, logs.join(''));
    assert.match(line, /설정과 에이전트 정의는 feat\/parent 의 것을 씁니다/);
  });

  test('base 가 기본 브랜치면 알리지 않는다. 설정을 작업 트리에서 읽을 때도 알리지 않는다', async () => {
    const fx = await fixture();
    const { logs } = await prepared(fx, githubFor(fx).reader);
    assert.ok(!logs.some((text) => text.includes('기본 브랜치(')), logs.join(''));

    const stacked = githubFor(fx, {}, { baseRef: 'feat/parent', defaultBranch: 'main' });
    const { logs: worktree } = await prepared(fx, stacked.reader, { configRef: 'worktree' });
    assert.ok(!worktree.some((text) => text.includes('기본 브랜치(')), worktree.join(''));
  });
});

describe('runPrepare 이전 리뷰', () => {
  const finding = makeFinding({ id: 'f_0000000000aa', title: '재시도 상한 없음' });
  const findingBody = renderFindingComment(finding);

  test('봇의 마커 있는 리뷰와 스레드만 모아 재리뷰 2회차로 정한다', async () => {
    const fx = await fixture();
    const reviews: RemoteReview[] = [
      review('R1', { round: 1 }),
      review('R_human', { author: 'mallory', submittedAt: '2025-01-03T00:00:00Z' }),
      { ...review('R_plain', {}), body: '마커 없는 봇 리뷰' },
      { ...review('R_pending', {}), state: 'PENDING', submittedAt: null },
    ];
    const botThread = thread('T1', findingBody);
    botThread.comments.push({
      ...botThread.comments[0],
      id: 'T1-c2',
      reviewId: null,
      author: 'alice',
      body: '일부러 이렇게 했어요',
      createdAt: '2025-01-02T00:00:00Z',
    } as RemoteThread['comments'][number]);
    const github = githubFor(fx, {
      reviews,
      threads: [botThread, thread('T_human', findingBody, { author: 'mallory' })],
    });
    const { bundle } = await prepared(fx, github.reader);

    assert.equal(bundle.mode, 'rereview');
    assert.equal(bundle.round, 2);
    assert.deepEqual(
      bundle.previous.reviews.map((r) => r.reviewId),
      ['R1'],
    );
    assert.equal(bundle.previous.threads.length, 1);
    const [first] = bundle.previous.threads;
    assert.equal(first?.threadId, 'T1');
    assert.equal(first?.title, '재시도 상한 없음');
    assert.equal(first?.body, finding.body);
    assert.equal(first?.round, 1);
    assert.deepEqual(
      first?.replies.map((r) => [r.author, r.isBot, r.body]),
      [['alice', false, '일부러 이렇게 했어요']],
    );
  });

  test('스레드마다 지적을 단 커밋과 근거 위치를 읽고, 엄격하게 볼 때 근거 위치가 바뀌었는지 적는다', async () => {
    const posted = 'e'.repeat(40);
    const evidenceBody = renderFindingComment(
      makeFinding({
        id: 'f_0000000000aa',
        evidence: ['src/web.ts:3', 'src/web.ts:1-100', '장애회고 문서'],
      }),
    );
    const changedWeb = compareResult({
      files: [
        {
          ...remoteFile('src/web.ts'),
          patch: ['@@ -2,3 +2,2 @@', ' a', '-b', ' c'].join('\n'),
        },
      ],
    });
    const read = async (baseConfig: string) => {
      const fx = await fixture({ baseConfig });
      const github = githubFor(fx, {
        reviews: [review('R1', { head: posted })],
        threads: [thread('T1', evidenceBody)],
        compare: { [`${posted}...${fx.headSha}`]: changedWeb },
      });
      const { bundle } = await prepared(fx, github.reader);
      return bundle.previous.threads[0];
    };

    const strict = await read('version: 1\nverdict:\n  approve: true\n');
    assert.equal(strict?.postedHead, posted);
    // 30줄보다 넓은 범위와 위치가 아닌 근거는 읽지 않는다.
    assert.deepEqual(strict?.evidence, [{ path: 'src/web.ts', startLine: 3, endLine: 3 }]);
    assert.equal(strict?.evidenceChanged, true);

    // 판정이 코멘트뿐이면 must 를 에이전트에 맡기므로 구하지 않는다.
    const advisory = await read('version: 1\n');
    assert.equal(advisory?.evidenceChanged, false);
  });

  test('identity.botLogins 의 계정도 이 봇으로 본다', async () => {
    const fx = await fixture({ baseConfig: 'identity:\n  botLogins: [review-app]\n' });
    const github = githubFor(fx, {
      reviews: [review('R1', { author: 'review-app[bot]' })],
      threads: [thread('T1', findingBody, { author: 'review-app' })],
    });
    const { bundle } = await prepared(fx, github.reader);

    assert.deepEqual(bundle.botLogins, [BOT, 'review-app']);
    assert.equal(bundle.mode, 'rereview');
    assert.equal(bundle.previous.threads.length, 1);
  });

  test('지난 리뷰의 head 가 앞에 있으면 증분은 ok 이고 파일을 분류한다', async () => {
    const fx = await fixture();
    const last = 'e'.repeat(40);
    const github = githubFor(fx, {
      reviews: [review('R1', { head: last })],
      compare: {
        [`${last}...${fx.headSha}`]: compareResult({
          files: [remoteFile('src/pay.ts'), remoteFile('package-lock.json')],
        }),
      },
    });
    const { bundle } = await prepared(fx, github.reader);
    const incremental = bundle.previous.incremental;
    assert.equal(incremental?.status, 'ok');
    assert.equal(incremental?.fromSha, last);
    assert.deepEqual(
      incremental?.files.map((file) => file.excludedBy),
      [null, '**/package-lock.json'],
    );
  });

  test('지난 리뷰 뒤에 base 를 머지해 들어온 파일은 증분에서 뺀다', async () => {
    // PR 브랜치에 main 을 머지하면 지난 head 와 지금 head 의 차이에 main 의 변경이 모두 들어온다.
    // 이 PR 이 바꾸는 파일(src/pay.ts, package-lock.json)과 이전 스레드가 달린 파일만 남긴다.
    const fx = await fixture();
    const last = 'e'.repeat(40);
    const github = githubFor(fx, {
      reviews: [review('R1', { head: last })],
      threads: [thread('T1', findingBody, { path: 'src/removed.ts' })],
      compare: {
        [`${last}...${fx.headSha}`]: compareResult({
          files: [
            remoteFile('src/pay.ts'),
            remoteFile('src/merged-from-main.ts'),
            remoteFile('docs/merged-from-main.md'),
            remoteFile('src/removed.ts'),
          ],
        }),
      },
    });
    const { bundle, logs } = await prepared(fx, github.reader);
    assert.deepEqual(
      bundle.previous.incremental?.files.map((file) => file.path),
      ['src/pay.ts', 'src/removed.ts'],
    );
    assert.ok(
      logs.some((line) => line.includes('이 PR 의 파일이 아닌 2개는 뺐습니다')),
      logs.join('\n'),
    );
  });

  test('이력이 갈라졌으면 diverged, 비교할 수 없으면 unavailable 이다', async () => {
    const fx = await fixture();
    const last = 'e'.repeat(40);
    const diverged = githubFor(fx, {
      reviews: [review('R1', { head: last })],
      compare: { [`${last}...${fx.headSha}`]: compareResult({ status: 'diverged' }) },
    });
    assert.equal(
      (await prepared(fx, diverged.reader)).bundle.previous.incremental?.status,
      'diverged',
    );

    const missing = githubFor(fx, { reviews: [review('R1', { head: last })] });
    assert.equal(
      (await prepared(fx, missing.reader)).bundle.previous.incremental?.status,
      'unavailable',
    );
  });

  test('지난 리뷰와 head 가 같으면 증분은 ok 이고 파일이 없다', async () => {
    const fx = await fixture();
    const github = githubFor(fx, { reviews: [review('R1', { head: fx.headSha })] });
    const { bundle } = await prepared(fx, github.reader);
    assert.deepEqual(bundle.previous.incremental, {
      fromSha: fx.headSha,
      status: 'ok',
      files: [],
      truncated: false,
    });
  });
});

describe('runPrepare staleness', () => {
  test('base 가 앞서 있으면 그 커밋 수와 이 PR 과 겹치는 파일을 적는다', async () => {
    const fx = await fixture();
    const github = githubFor(fx, {
      compare: {
        [`${fx.headSha}...${fx.baseSha}`]: compareResult({
          aheadBy: 3,
          files: [remoteFile('src/zeta.ts'), remoteFile('src/pay.ts')],
        }),
      },
    });
    const { bundle } = await prepared(fx, github.reader);
    assert.deepEqual(bundle.staleness, { behindBy: 3, overlappingFiles: ['src/pay.ts'] });
  });

  test('겹치는 파일은 코드와 테스트를 먼저 늘어놓는다. 자를 때 코드가 남는다', async () => {
    // 알림은 코드와 테스트가 겹칠 때만 나간다. 문서가 많아 코드가 잘려 나가면 알림이 사라진다.
    const fx = await fixture();
    const files = [
      remoteFile('README.md'),
      remoteFile('package-lock.json'),
      remoteFile('src/pay.ts'),
    ];
    const github = githubFor(fx, {
      files,
      compare: { [`${fx.headSha}...${fx.baseSha}`]: compareResult({ aheadBy: 2, files }) },
    });
    const { bundle } = await prepared(fx, github.reader);
    assert.deepEqual(bundle.staleness?.overlappingFiles, [
      'src/pay.ts',
      'README.md',
      'package-lock.json',
    ]);
  });

  test('비교할 커밋이 없으면 (로컬 실행) staleness 는 null 이고 경고하지 않는다', async () => {
    const fx = await fixture();
    const { bundle, logs, warnings } = await prepared(fx, githubFor(fx).reader);
    assert.equal(bundle.staleness, null);
    assert.deepEqual(warnings(), []);
    assert.ok(
      logs.some((line) => /base 브랜치가 얼마나 앞서 있는지 확인하지 못했습니다/.test(line)),
    );
  });

  test('비교가 실패하면 staleness 는 null 이고 경고만 남긴다', async () => {
    const fx = await fixture();
    const { reader } = githubFor(fx);
    const failing: GitHubReader = {
      ...reader,
      compare: async () => {
        throw new Error('비교 API 장애');
      },
    };
    const { bundle, warnings } = await prepared(fx, failing);
    assert.equal(bundle.staleness, null);
    assert.ok(warnings().some((line) => /비교 API 장애/.test(line)));
  });
});
