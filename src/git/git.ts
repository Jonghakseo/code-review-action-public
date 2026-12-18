import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { UserError } from '../core/errors.ts';
import { authCall, gitFailure, runGit, spawnGit } from './exec.ts';
import { trimDir } from './files.ts';
import type { GitRepo, LocalFileDiff } from './types.ts';

export type GitRepoOptions = {
  /**
   * 부분 클론에서 빠진 파일 내용을 받아 올 때 쓰는 GitHub 토큰. 명령마다 환경변수로만 붙인다 (exec.ts 의 authCall).
   * prepare 만 준다. 그 뒤의 단계는 prepare 가 받아 둔 것을 읽는다 (prefetchFilesAt).
   */
  token?: string | null;
  /**
   * 부분 클론에서 빠진 내용을 원격에서 받아 올지. 기본은 받는다.
   * review 단계는 끈다. 토큰이 없어 받지 못하고, 빠진 내용은 null 로 읽혀 줄 대조가 파일 단위로 내려간다.
   */
  fetchMissing?: boolean;
};

type TreeEntry = { mode: string; type: string; oid: string; path: string };

const REGULAR_MODES = new Set(['100644', '100755']);

/**
 * 사용자 입력(ref, 경로)은 모두 인자 배열로 넘기고 `--end-of-options` 나 `--` 뒤에 둔다.
 * `-` 로 시작하는 ref 나 경로가 옵션으로 읽히지 않게 하려는 것이다.
 * ls-tree 는 `--end-of-options` 뒤의 `--` 를 경로로 읽으므로 둘을 함께 쓰지 않는다.
 */
export function createGitRepo(dir: string, options: GitRepoOptions = {}): GitRepo {
  const root = path.resolve(dir);
  const token = options.token ?? null;
  const fetchMissing = options.fetchMissing ?? true;
  let checked: Promise<void> | null = null;
  let partial: Promise<boolean> | null = null;
  let originUrl: Promise<string> | null = null;

  function ensureRepo(): Promise<void> {
    checked ??= spawnGit(root, ['rev-parse', '--is-inside-work-tree']).then((result) => {
      if (result.code !== 0 || result.stdout.toString('utf8').trim() !== 'true') {
        throw new UserError(
          'E_CHECKOUT_INVALID',
          `${root} 은 git 작업 트리가 아니다. actions/checkout 으로 저장소를 체크아웃했는지 확인한다.`,
        );
      }
    });
    return checked;
  }

  async function git(args: readonly string[]): Promise<string> {
    await ensureRepo();
    return (await runGit(root, args)).toString('utf8');
  }

  /** 종료 코드 1 은 "없음"이고 그 밖의 실패는 예외다. */
  async function gitOrNull(args: readonly string[]): Promise<string | null> {
    await ensureRepo();
    const result = await spawnGit(root, args);
    if (result.code === 1) return null;
    if (result.code !== 0) throw gitFailure(args, result, []);
    return result.stdout.toString('utf8');
  }

  async function lsTree(
    sha: string,
    recursive: boolean,
    target: string | undefined,
  ): Promise<TreeEntry[]> {
    const args = [
      'ls-tree',
      '-z',
      '--full-tree',
      ...(recursive ? ['-r'] : []),
      '--end-of-options',
      sha,
    ];
    // `--end-of-options` 뒤의 `--` 는 구분자가 아니라 경로다. 루트의 `--` 파일이 결과에 섞인다.
    if (target !== undefined) args.push(target);
    return parseLsTree(await git(args));
  }

  async function listUnder(sha: string, prefix: string | undefined): Promise<TreeEntry[]> {
    if (prefix === undefined) return lsTree(sha, true, undefined);
    const dirPath = trimDir(prefix);
    const entries = await lsTree(sha, true, dirPath);
    return entries.filter((entry) => entry.path.startsWith(`${dirPath}/`));
  }

  /** 부분 클론(`--filter=blob:none` 등)인지. 그렇다면 지난 커밋의 파일 내용이 없을 수 있다. */
  function isPartialClone(): Promise<boolean> {
    partial ??= ensureRepo()
      .then(() => spawnGit(root, ['config', '--get', 'remote.origin.promisor']))
      .then((result) => result.code === 0 && result.stdout.toString('utf8').trim() === 'true');
    return partial;
  }

  function remoteUrl(): Promise<string> {
    originUrl ??= spawnGit(root, ['config', '--get', 'remote.origin.url']).then((result) =>
      result.code === 0 ? result.stdout.toString('utf8').trim() : '',
    );
    return originUrl;
  }

  /**
   * 부분 클론에서 빠진 객체를 고른다. 부분 클론이 아니면 빈 목록이다.
   * 지연 가져오기를 막는 변수(GIT_NO_LAZY_FETCH)는 git 2.45 부터 있다. 그 전의 git 은 확인하면서 하나씩 받아 온다.
   * 느리지만 결과는 같다. 그래서 받아 오는 모드면 확인에도 인증을 붙인다.
   */
  async function findMissing(oids: readonly string[]): Promise<Set<string>> {
    if (oids.length === 0 || !(await isPartialClone())) return new Set();
    const auth = fetchMissing ? authCall(token, await remoteUrl()) : { env: {}, secrets: [] };
    const presence = await runGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      env: { ...auth.env, GIT_NO_LAZY_FETCH: '1' },
      secrets: auth.secrets,
      input: `${[...new Set(oids)].join('\n')}\n`,
    });
    return new Set(
      presence
        .toString('utf8')
        .split('\n')
        .filter((line) => line.endsWith(' missing'))
        .map((line) => line.slice(0, line.indexOf(' '))),
    );
  }

  /**
   * 부분 클론에서 빠진 객체를 모아 한 번에 받아 온다. 받은 수를 돌려준다. fetchMissing 이 꺼져 있으면 받지 않는다.
   * git 이 객체를 하나씩 받아 오는 것(지연 가져오기)은 파일마다 한 번 왕복한다. 파일이 많으면 수백 번이다.
   */
  async function ensureObjects(oids: readonly string[]): Promise<number> {
    if (!fetchMissing) return 0;
    const missing = await findMissing(oids);
    if (missing.size === 0) return 0;
    const auth = authCall(token, await remoteUrl());
    // git 이 지연 가져오기에 쓰는 것과 같은 인자다 (promisor-remote.c). --stdin 은 인자 길이의 한계를 피한다.
    try {
      await runGit(
        root,
        [
          '-c',
          'fetch.negotiationAlgorithm=noop',
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          '--recurse-submodules=no',
          '--filter=blob:none',
          '--stdin',
          'origin',
        ],
        { ...auth, input: `${[...missing].join('\n')}\n` },
      );
    } catch (error) {
      throw new UserError(
        'E_CHECKOUT_INVALID',
        `부분 클론(filter: blob:none)에서 빠진 파일 내용 ${missing.size}개를 받지 못했다. ` +
          '토큰에 contents: read 권한이 있는지, 러너의 git 이 2.31 이상인지 확인한다. ' +
          `안 되면 actions/checkout 의 filter 를 뺀다. (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
    return missing.size;
  }

  /** blob 의 내용. 부분 클론에서 빠졌고 받아 오지 않는 모드(fetchMissing: false)면 null. */
  async function readBlob(oid: string): Promise<Buffer | null> {
    if (fetchMissing) await ensureObjects([oid]);
    else if ((await findMissing([oid])).size > 0) return null;
    return runGit(root, ['cat-file', 'blob', oid], { env: { GIT_NO_LAZY_FETCH: '1' } });
  }

  /** 그 커밋의 모든 blob. */
  async function blobsAt(sha: string): Promise<string[]> {
    return (await lsTree(sha, true, undefined))
      .filter((entry) => entry.type === 'blob')
      .map((entry) => entry.oid);
  }

  return {
    dir: root,

    async headSha() {
      return (await git(['rev-parse', '--verify', 'HEAD'])).trim();
    },

    async hasCommit(sha) {
      await ensureRepo();
      const result = await spawnGit(root, [
        'cat-file',
        '-e',
        '--end-of-options',
        `${sha}^{commit}`,
      ]);
      return result.code === 0;
    },

    async mergeBase(a, b) {
      const out = await gitOrNull(['merge-base', '--end-of-options', a, b]);
      return out === null ? null : out.trim();
    },

    async fetchCommits(shas, fetchToken) {
      await ensureRepo();
      const remote = await spawnGit(root, ['config', '--get', 'remote.origin.url']);
      if (remote.code !== 0) {
        throw new UserError(
          'E_CHECKOUT_INVALID',
          `${root} 에 원격 origin 이 없다. actions/checkout 으로 체크아웃한 저장소에서 실행한다.`,
        );
      }
      const shallow = (await git(['rev-parse', '--is-shallow-repository'])).trim() === 'true';
      if (!shallow && shas.length === 0) return;

      const args = [
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        ...(shallow ? ['--unshallow'] : []),
        '--end-of-options',
        'origin',
        ...shas,
      ];
      await runGit(root, args, authCall(fetchToken, remote.stdout.toString('utf8').trim()));
    },

    async checkoutDetached(sha) {
      await ensureRepo();
      // 부분 클론이면 그 커밋의 빠진 내용을 먼저 받는다. checkout 에는 토큰을 붙이지 않는다.
      // checkout 은 PR 이 정한 .gitattributes 의 필터 드라이버를 부를 수 있다.
      if (await isPartialClone()) await ensureObjects(await blobsAt(sha));
      await runGit(
        root,
        [
          '-c',
          'advice.detachedHead=false',
          'checkout',
          '--quiet',
          '--detach',
          '--end-of-options',
          sha,
        ],
        { env: { GIT_NO_LAZY_FETCH: '1' } },
      );
    },

    async prefetchFilesAt(sha, paths) {
      if (paths.length === 0 || !(await isPartialClone())) return 0;
      const wanted = new Set(paths);
      const entries = await lsTree(sha, true, undefined);
      return ensureObjects(
        entries
          .filter((entry) => entry.type === 'blob' && wanted.has(entry.path))
          .map((entry) => entry.oid),
      );
    },

    async hasPersistedCredentials() {
      // 로컬 설정만 보지 않는다. actions/checkout v6 는 헤더를 includeIf 로 불러오는 별도 파일에 둔다.
      const out = await gitOrNull(['config', '-z', '--get-regexp', CREDENTIAL_KEYS]);
      if (out === null) return false;
      return out
        .split('\0')
        .filter((record) => record !== '')
        .some((record) => {
          const newline = record.indexOf('\n');
          // 출력의 섹션과 변수 이름은 소문자다.
          const key = newline === -1 ? record : record.slice(0, newline);
          const value = newline === -1 ? '' : record.slice(newline + 1);
          if (key === 'core.sshcommand') return value.trim() !== '';
          if (key.startsWith('remote.')) return hasUserInfo(value);
          // url.<base>.insteadof: 토큰이 키 이름 가운데(base, 대소문자 그대로)에도 값에도 들 수 있다.
          if (key.startsWith('url.')) {
            return (
              hasUserInfo(key.slice('url.'.length, key.lastIndexOf('.'))) || hasUserInfo(value)
            );
          }
          return value.trimStart().toUpperCase().startsWith('AUTHORIZATION');
        });
    },

    // 일반 파일만 읽는다. 심볼릭 링크의 내용은 링크 대상 경로라서 파일 내용으로 쓰면 안 된다.
    async readFileAt(sha, filePath) {
      const [entry] = await lsTree(sha, false, filePath);
      if (entry === undefined || entry.path !== filePath || !REGULAR_MODES.has(entry.mode))
        return null;
      return (await readBlob(entry.oid))?.toString('utf8') ?? null;
    },

    async listFilesAt(sha, prefix) {
      const entries = await listUnder(sha, prefix);
      return entries.filter((entry) => REGULAR_MODES.has(entry.mode)).map((entry) => entry.path);
    },

    async exportDirAt(sha, dirPath, targetDir) {
      const source = trimDir(dirPath);
      const entries = await listUnder(sha, source);
      if (entries.length === 0) return false;
      await ensureObjects(
        entries.filter((entry) => REGULAR_MODES.has(entry.mode)).map((entry) => entry.oid),
      );
      for (const entry of entries) {
        // 심볼릭 링크는 설정 디렉터리 밖을 가리킬 수 있어 풀지 않는다. 서브모듈도 건너뛴다.
        if (!REGULAR_MODES.has(entry.mode)) continue;
        const target = path.join(targetDir, entry.path.slice(source.length + 1));
        await mkdir(path.dirname(target), { recursive: true });
        const content = await readBlob(entry.oid);
        if (content === null) throw new Error(`${entry.path} 의 내용이 로컬에 없다 (부분 클론).`);
        await writeFile(target, content);
        await chmod(target, entry.mode === '100755' ? 0o755 : 0o644);
      }
      return true;
    },

    async diff(baseSha, headSha) {
      const common = [
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--find-renames',
        '--diff-algorithm=myers',
        '--end-of-options',
        baseSha,
        headSha,
        '--',
      ];
      const names = parseNameStatus(await git(['diff', '--name-status', '-z', ...common]));
      const sections = splitPatch(await git(['diff', '--unified=3', ...common]));
      // 파일 유형이 바뀐 항목(T)은 patch 에서 삭제와 추가 두 절로 나온다.
      const expected = names.reduce((sum, name) => sum + (name.status === 'T' ? 2 : 1), 0);
      if (expected !== sections.length) {
        throw new Error(
          `git diff 결과를 파일별로 나누지 못했다 (파일 ${expected}개, patch ${sections.length}개).`,
        );
      }
      let index = 0;
      return names.map((name) => {
        const parts = sections.slice(index, index + (name.status === 'T' ? 2 : 1));
        index += parts.length;
        return toFileDiff(name, parts);
      });
    },

    async commitMessage(sha) {
      const out = await git([
        'show',
        '-s',
        '--encoding=UTF-8',
        '--format=%s%x00%b',
        '--end-of-options',
        sha,
      ]);
      const separator = out.indexOf('\0');
      return { subject: out.slice(0, separator), body: out.slice(separator + 1).trim() };
    },

    async resolveRef(ref) {
      const out = await gitOrNull([
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${ref}^{commit}`,
      ]);
      return out === null ? null : out.trim();
    },
  };
}

/** 인증 헤더, 원격 URL, URL 치환, ssh 명령. 에이전트가 읽을 수 있는 자격 증명이 담기는 설정이다. */
const CREDENTIAL_KEYS =
  '^(http\\.(.+\\.)?extraheader|remote\\..+\\.(url|pushurl)|url\\..+\\.(insteadof|pushinsteadof)|core\\.sshcommand)$';

/**
 * URL 에 박힌 사용자 정보(`user:pass@`, `token@`)가 있는지.
 * ssh 의 `git@` 처럼 비밀번호 없는 사용자 이름은 http(s) 에서만 토큰으로 본다.
 * scp 모양(`git@host:path`)과 로컬 경로는 URL 로 읽히지 않아 false 다.
 */
function hasUserInfo(remote: string): boolean {
  const url = URL.parse(remote);
  if (url === null) return false;
  if (url.password !== '') return true;
  return url.username !== '' && (url.protocol === 'http:' || url.protocol === 'https:');
}

function parseLsTree(out: string): TreeEntry[] {
  return out
    .split('\0')
    .filter((record) => record !== '')
    .map((record) => {
      const tab = record.indexOf('\t');
      const [mode = '', type = '', oid = ''] = record.slice(0, tab).split(' ');
      return { mode, type, oid, path: record.slice(tab + 1) };
    });
}

type NameStatus = { status: string; path: string; previousPath: string | null };

function parseNameStatus(out: string): NameStatus[] {
  const tokens = out.split('\0');
  const result: NameStatus[] = [];
  let i = 0;
  while (i < tokens.length && tokens[i] !== '') {
    const status = (tokens[i] ?? '').charAt(0);
    if (status === 'R' || status === 'C') {
      result.push({ status, previousPath: tokens[i + 1] ?? '', path: tokens[i + 2] ?? '' });
      i += 3;
    } else {
      result.push({ status, previousPath: null, path: tokens[i + 1] ?? '' });
      i += 2;
    }
  }
  return result;
}

/** 내용 줄은 ` `, `+`, `-`, `\` 로 시작하므로 줄 첫머리의 `diff --git ` 은 언제나 파일 머리다. */
function splitPatch(out: string): string[][] {
  const sections: string[][] = [];
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) sections.push([]);
    sections.at(-1)?.push(line);
  }
  return sections;
}

const STATUS: Record<string, LocalFileDiff['status']> = {
  A: 'added',
  D: 'removed',
  M: 'modified',
  T: 'modified',
  R: 'renamed',
};

function toFileDiff(name: NameStatus, sections: string[][]): LocalFileDiff {
  const hunks = sections.map(hunkLines);
  const binary = hunks.every((lines) => lines.length === 0) && sections.some(isBinarySection);
  const lines = hunks.flat();
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  const status = STATUS[name.status];
  if (status === undefined)
    throw new Error(`git diff 의 알 수 없는 상태: ${name.status} (${name.path})`);
  return {
    path: name.path,
    previousPath: name.previousPath,
    status,
    additions,
    deletions,
    patch: binary ? null : lines.join('\n'),
  };
}

/** GitHub API 의 patch 처럼 파일 머리를 떼고 첫 `@@` 부터 남긴다. 끝의 빈 줄도 뗀다. */
function hunkLines(section: string[]): string[] {
  const start = section.findIndex((line) => line.startsWith('@@'));
  if (start === -1) return [];
  const lines = section.slice(start);
  while (lines.at(-1) === '') lines.pop();
  return lines;
}

function isBinarySection(section: string[]): boolean {
  return section.some((line) => line.startsWith('Binary files ') || line === 'GIT binary patch');
}
