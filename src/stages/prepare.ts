import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config/load.ts';
import { UserError } from '../core/errors.ts';
import {
  classifyFiles,
  decideDepth,
  decideGate,
  decideMode,
  type SkipReason,
} from '../core/plan.ts';
import { isPending, isStrictMust } from '../core/previous.ts';
import {
  BUNDLE_SCHEMA_VERSION,
  type ChangedFile,
  type ContextBundle,
  ContextBundleSchema,
  type IncrementalDiff,
  type PreviousReview,
  type RepoRef,
  type Staleness,
  WORK_FILES,
} from '../core/schema/bundle.ts';
import { normalizeLogin, type ReviewMode } from '../core/schema/common.ts';
import type { Config } from '../core/schema/config.ts';
import { createCommitTree, createWorktreeTree } from '../git/index.ts';
import type { GitRepo } from '../git/types.ts';
import type { GitHubReader, RemotePullRequest } from '../github/types.ts';
import type { Host } from '../host/types.ts';
import { promptPriority } from '../pipeline/prompt.ts';
import { botReviewsOf, botThreadsOf } from './bot-history.ts';
import { threadsWithChangedEvidence } from './evidence-changes.ts';

/**
 * prepare 단계. 모델을 부르지 않는다.
 * 리뷰를 돌릴지 정하고, 돌린다면 리뷰에 필요한 모든 입력을 `context.json` 하나로 모은다.
 */

export type PrepareOptions = {
  repo: RepoRef;
  prNumber: number;
  /** auto 면 이 봇의 이전 리뷰가 있을 때 rereview, 없을 때 full. */
  mode: 'auto' | ReviewMode;
  /** 저장소 루트 기준 설정 디렉터리. */
  configDir: string;
  /**
   * 설정을 어디서 읽는지.
   * base = PR 의 base 브랜치 (기본). worktree = 작업 트리. 설정을 바꾸는 PR 을 시험하거나 로컬에서 돌릴 때만 쓴다.
   */
  configRef: 'base' | 'worktree';
  /**
   * 작업 디렉터리의 절대 경로. 없으면 만든다. 저장소 체크아웃 밖이어야 한다.
   * 안에 있으면 에이전트가 설정과 번들을 저장소 파일로 보게 되고, 사용자 정의 모듈의 import 가
   * PR 이 설치한 `node_modules` 로 올라갈 수 있다.
   */
  workDir: string;
  /** git fetch 에 쓸 토큰. 필요한 커밋이 로컬에 다 있으면 쓰지 않는다. */
  token: string | null;
  trigger: { event: string; action: string | null; actor: string };
};

export type PrepareDeps = {
  host: Host;
  github: GitHubReader;
  git: GitRepo;
  /** 이 액션 저장소의 `agents/` 절대 경로. */
  builtinAgentsDir: string;
  now: () => Date;
};

export type PrepareResult =
  | { run: true; bundle: ContextBundle; contextPath: string }
  | { run: false; reason: SkipReason; message: string };

/**
 * 순서:
 * 0. workDir 가 저장소 체크아웃 안에 있으면 UserError(E_INPUT_INVALID).
 * 1. PR 을 조회한다.
 * 2. 작업 트리를 확인한다. 저장된 자격 증명이 있으면 UserError(E_CHECKOUT_INVALID).
 *    HEAD 가 PR 의 head 커밋이 아니면 그 커밋을 가져와 체크아웃한다. base 커밋과 merge base 도 확보한다.
 *    (얕은 이력이면 token 으로 가져온다. 그래도 안 되면 UserError 에 `fetch-depth: 0` 을 안내한다.)
 * 3. 설정과 에이전트 정의를 읽는다 (configRef 에 따라 base 커밋 또는 작업 트리).
 *    설정 디렉터리가 있으면 작업 디렉터리의 trusted-config 에 풀어 둔다.
 * 4. 변경 파일을 조회해 리뷰 대상을 가리고(classifyFiles), 게이트를 판단한다(decideGate).
 *    건너뛰면 여기서 끝낸다.
 * 5. 이 봇의 이전 리뷰와 스레드를 모은다. 봇 계정은 viewerLogin 과 `identity.botLogins` 다 (normalizeLogin 으로 비교).
 *    - 리뷰: 제출됐고(PENDING 이 아님), 작성자가 봇 계정이고, 본문에 리뷰 마커가 있는 것. 제출 시각순.
 *    - 스레드: 첫 코멘트의 작성자가 봇 계정이고 그 본문에 지적 마커가 있는 것.
 *      title 과 body 는 parseFindingComment 로 되찾는다 (실패하면 마커를 뗀 본문 전체를 body 로, 첫 줄을 title 로).
 *      round 는 첫 코멘트의 reviewId 가 가리키는 리뷰의 마커에서 얻는다. replies 의 isBot 도 봇 계정 기준이다.
 * 6. 방식(decideMode), 깊이(decideDepth), 회차(이전 리뷰 수 + 1)를 정한다.
 *    재리뷰면 지난 리뷰(가장 최근 리뷰 마커의 head) 이후의 변경을 비교 API 로 구한다:
 *    status 가 ahead 면 ok (files 는 classifyFiles 를 거친다), diverged 나 behind 면 diverged, null 이면 unavailable.
 *    head 가 지난 리뷰와 같으면 (identical) ok 이고 files 는 비어 있다.
 *    재리뷰이고 must 를 엄격하게 보면(isStrictMust), 끝나지 않은 must 스레드 중 outdated 가 아닌 것의 근거 위치가
 *    지적을 단 뒤에 바뀌었는지 구해 스레드의 evidenceChanged 에 적는다 (evidence-changes.ts).
 *    review 단계의 판정(settled)과 마무리가 보는 "끝나지 않은 이전 must" 가 게시 단계와 같은 사실을 쓰게 한다.
 * 7. base 가 얼마나 앞서 있는지 구한다 (staleness). 실패해도 리뷰를 막지 않는다.
 * 8. `context.json` 을 쓴다.
 */
export async function runPrepare(
  deps: PrepareDeps,
  options: PrepareOptions,
): Promise<PrepareResult> {
  const { host, github, git } = deps;
  const workDir = path.resolve(options.workDir);
  const repoDir = path.resolve(git.dir);
  await assertOutsideRepo(workDir, repoDir);
  const contextPath = path.join(workDir, WORK_FILES.context);

  // 1
  const remote = await github.getPullRequest({ ...options.repo, number: options.prNumber });

  // 2
  const mergeBaseSha = await prepareCheckout(git, remote, options.token);

  // 3
  const tree =
    options.configRef === 'base'
      ? createCommitTree(git, remote.baseSha)
      : createWorktreeTree(repoDir);
  const loaded = await loadConfig({
    tree,
    configDir: options.configDir,
    builtinAgentsDir: deps.builtinAgentsDir,
  });
  for (const warning of loaded.warnings) host.warning(warning);
  const { config } = loaded;
  if (loaded.configPath === null) {
    host.info(
      `${options.configDir}/config.yml 이 ${options.configRef} 에 없어 기본 설정으로 진행합니다 (${tree.label}).`,
    );
  } else {
    host.info(`설정을 읽었습니다: ${loaded.configPath} (${tree.label}).`);
  }
  // 다른 PR 의 브랜치나 릴리스 브랜치로 들어가는 PR. 그 브랜치가 기본 브랜치보다 뒤처져 있으면
  // 기본 브랜치에서 바꾼 설정과 워크플로가 이 PR 에는 아직 적용되지 않는다. 로그에서 이유를 찾을 수 있게 한다.
  if (options.configRef === 'base' && remote.baseRef !== remote.defaultBranch) {
    host.info(
      `이 PR 의 base 는 기본 브랜치(${remote.defaultBranch})가 아니라 ${remote.baseRef} 입니다. ` +
        `설정과 에이전트 정의는 ${remote.baseRef} 의 것을 씁니다. ` +
        `pull_request 이벤트로 도는 워크플로도 ${remote.baseRef} 와 합친 버전입니다. ` +
        `기본 브랜치에서 바꾼 설정과 워크플로는 ${remote.baseRef} 에 들어온 뒤에 적용됩니다.`,
    );
  }

  await mkdir(workDir, { recursive: true });
  const trustedTarget = path.join(workDir, WORK_FILES.trustedConfigDir);
  // 지난 실행이 남긴 파일이 base 에서 지워진 파일을 되살리지 않게 비우고 푼다.
  await rm(trustedTarget, { recursive: true, force: true });
  const trustedConfigDir = (await tree.export(options.configDir, trustedTarget))
    ? trustedTarget
    : null;

  // 4
  const pr = { ...remote, mergeBaseSha };
  const files = classifyFiles(
    await github.listFiles({ ...options.repo, number: pr.number }),
    config,
  );
  logFiles(host, files);
  const gate = decideGate({ pr, files, config });
  if (!gate.run) {
    // 지난 실행의 context.json 이 남아 있으면 뒤 스텝이 그것으로 리뷰할 수 있다.
    await rm(contextPath, { force: true });
    host.info(`게이트: 건너뜀 (${gate.reason}). ${gate.message}`);
    return gate;
  }
  host.info('게이트: 리뷰합니다.');
  // 줄 대조가 지운 쪽의 내용을 merge base 에서 읽는다 (review 의 readContent). review 단계에는 토큰이 없으므로
  // 부분 클론이면 여기서 받아 둔다. 부분 클론이 아니면 아무것도 하지 않는다.
  const fetchedBlobs = await git.prefetchFilesAt(
    mergeBaseSha,
    files.filter((file) => file.status !== 'added').map((file) => file.previousPath ?? file.path),
  );
  if (fetchedBlobs > 0) {
    host.info(`부분 클론: merge base 의 파일 내용 ${fetchedBlobs}개를 받았습니다.`);
  }

  // 5
  const pullRef = { ...options.repo, number: pr.number };
  const [viewer, remoteReviews, remoteThreads] = await Promise.all([
    github.viewerLogin(),
    github.listReviews(pullRef),
    github.listThreads(pullRef),
  ]);
  const botLogins = [
    ...new Set([viewer, ...config.identity.botLogins].map((login) => normalizeLogin(login))),
  ];
  const botSet = new Set(botLogins);
  const reviews = botReviewsOf(remoteReviews, botSet);
  const found = botThreadsOf(remoteThreads, botSet, reviews);

  // 6
  const rereviewEnabled = loaded.agents.some((agent) => agent.role === 'rereview' && agent.enabled);
  const mode = decideMode(options.mode, reviews, rereviewEnabled);
  const depth = decideDepth(files, config);
  const round = reviews.length + 1;
  const last = reviews.at(-1);
  // 증분에는 이 PR 의 파일과 이전 스레드가 달린 파일만 남긴다 (incrementalDiff 의 주석).
  const ownPaths = new Set([
    ...files.map((file) => file.path),
    ...found.map((thread) => thread.path),
  ]);
  const incremental =
    mode === 'rereview' && last !== undefined
      ? await incrementalDiff(host, github, options.repo, last, pr.headSha, config, ownPaths)
      : null;
  const evidenceChanged =
    mode === 'rereview' && isStrictMust(config)
      ? await threadsWithChangedEvidence(
          github,
          options.repo,
          found.filter(
            (thread) =>
              thread.marker.severity === 'must' &&
              isPending(thread, pr.author) &&
              !thread.isOutdated,
          ),
          pr.headSha,
        )
      : new Set<string>();
  const threads = found.map((thread) =>
    evidenceChanged.has(thread.threadId) ? { ...thread, evidenceChanged: true } : thread,
  );
  if (evidenceChanged.size > 0) {
    host.info(`근거로 든 위치가 지적 뒤에 바뀐 must 스레드: ${evidenceChanged.size}건.`);
  }
  host.info(
    `방식 ${mode}, 깊이 ${depth}, ${round}회차. 이 봇의 이전 리뷰 ${reviews.length}건, 스레드 ${threads.length}건 (열린 것 ${threads.filter((t) => !t.isResolved).length}건).`,
  );
  if (incremental !== null) {
    host.info(
      `지난 리뷰(${incremental.fromSha.slice(0, 7)}) 이후 변경: ${incremental.status}, 파일 ${incremental.files.length}개.`,
    );
  }

  // 7
  const staleness = await computeStaleness(host, github, options.repo, pr, files);

  // 8
  const bundle: ContextBundle = ContextBundleSchema.parse({
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    createdAt: deps.now().toISOString(),
    repo: options.repo,
    pr: {
      number: pr.number,
      nodeId: pr.nodeId,
      url: pr.url,
      title: pr.title,
      body: pr.body,
      author: pr.author,
      labels: pr.labels,
      draft: pr.draft,
      state: pr.state,
      baseRef: pr.baseRef,
      baseSha: pr.baseSha,
      headRef: pr.headRef,
      headSha: pr.headSha,
      mergeBaseSha,
      isFork: pr.isFork,
    },
    mode,
    depth,
    round,
    trigger: options.trigger,
    files,
    previous: { reviews, threads, incremental },
    staleness,
    botLogins,
    config,
    agents: loaded.agents,
    knowledgeDocuments: loaded.knowledgeDocuments,
    repoDir,
    trustedConfigDir,
  } satisfies ContextBundle);
  await writeFile(contextPath, `${JSON.stringify(bundle, null, 2)}\n`);
  host.info(`${contextPath} 를 썼습니다.`);
  return { run: true, bundle, contextPath };
}

/** 작업 디렉터리가 저장소 체크아웃 안(같은 디렉터리 포함)이면 UserError. 심볼릭 링크를 풀어 비교한다. */
async function assertOutsideRepo(workDir: string, repoDir: string): Promise<void> {
  const [work, repo] = await Promise.all([realpathLoose(workDir), realpathLoose(repoDir)]);
  const rel = path.relative(repo, work);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new UserError(
      'E_INPUT_INVALID',
      `작업 디렉터리 ${workDir} 가 저장소 체크아웃 ${repoDir} 안에 있습니다. ` +
        'work-dir 를 저장소 밖(예: $RUNNER_TEMP/code-review)으로 바꾸세요.',
    );
  }
}

/** 아직 없는 경로는 있는 조상까지 풀고 나머지를 붙인다. */
async function realpathLoose(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    const parent = path.dirname(target);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === target) throw error;
    return path.join(await realpathLoose(parent), path.basename(target));
  }
}

/** 작업 트리를 PR 의 head 커밋으로 맞추고 merge base 를 돌려준다. */
async function prepareCheckout(
  git: GitRepo,
  pr: RemotePullRequest,
  token: string | null,
): Promise<string> {
  if (await git.hasPersistedCredentials()) {
    throw new UserError(
      'E_CHECKOUT_INVALID',
      '체크아웃에 GitHub 자격 증명이 남아 있습니다 (git 설정의 인증 헤더, 원격 주소나 url.*.insteadOf 에 박힌 토큰, core.sshCommand). ' +
        '에이전트가 읽을 수 있으므로 리뷰하지 않습니다. ' +
        'actions/checkout 에 persist-credentials: false 를 주고, ssh-key 입력은 쓰지 마세요. ' +
        '토큰을 넣은 git config 스텝이 있으면 리뷰 잡에서 빼세요.',
    );
  }
  const shas = [pr.baseSha, pr.headSha];
  const present = await Promise.all(shas.map((sha) => git.hasCommit(sha)));
  let fetched = false;
  if (present.includes(false)) {
    await git.fetchCommits(shas, token);
    fetched = true;
    for (const sha of shas) {
      if (!(await git.hasCommit(sha))) {
        throw new UserError(
          'E_CHECKOUT_INVALID',
          `커밋 ${sha} 를 가져오지 못했습니다. actions/checkout 에 fetch-depth: 0 을 주세요.`,
        );
      }
    }
  }

  let mergeBase = await git.mergeBase(pr.baseSha, pr.headSha);
  if (mergeBase === null && !fetched) {
    // 얕은 이력이면 공통 조상이 없다. 이력을 채우고 한 번 더 본다.
    await git.fetchCommits(shas, token);
    mergeBase = await git.mergeBase(pr.baseSha, pr.headSha);
  }
  if (mergeBase === null) {
    throw new UserError(
      'E_CHECKOUT_INVALID',
      `base(${pr.baseSha.slice(0, 7)})와 head(${pr.headSha.slice(0, 7)})의 공통 조상을 찾지 못했습니다. ` +
        '이력이 얕을 수 있습니다. actions/checkout 에 fetch-depth: 0 을 주세요.',
    );
  }

  if ((await git.headSha()) !== pr.headSha) {
    try {
      await git.checkoutDetached(pr.headSha);
    } catch (error) {
      throw new UserError(
        'E_CHECKOUT_INVALID',
        `작업 트리를 PR 의 head 커밋 ${pr.headSha} 로 바꾸지 못했습니다. ` +
          '작업 트리에 커밋하지 않은 변경이 있는지, actions/checkout 이 PR 의 head 커밋을 받았는지 확인하세요.',
        { cause: error },
      );
    }
  }
  return mergeBase;
}

function logFiles(host: Host, files: readonly ChangedFile[]): void {
  const excluded = new Map<string, number>();
  for (const file of files) {
    if (file.excludedBy !== null)
      excluded.set(file.excludedBy, (excluded.get(file.excludedBy) ?? 0) + 1);
  }
  const total = [...excluded.values()].reduce((sum, count) => sum + count, 0);
  const reasons = [...excluded].map(([glob, count]) => `${glob} ${count}개`).join(', ');
  host.info(
    `변경 파일 ${files.length}개: 리뷰 대상 ${files.length - total}개, 제외 ${total}개${reasons === '' ? '' : ` (${reasons})`}.`,
  );
}

/**
 * 지난 리뷰의 head 에서 지금 head 까지의 변경.
 *
 * ownPaths (이 PR 이 바꾸는 파일과 이전 스레드가 달린 파일)에 든 파일만 남긴다. 작성자가 PR 브랜치에 base 를 머지하면
 * 두 head 의 차이에 base 의 변경이 모두 들어온다. 그것은 이 PR 의 변경이 아니다. 그대로 두면 재리뷰가 봐야 할 파일이
 * 백 개를 넘어, 다 읽지 못하고 리뷰가 온전하지 않은 것(partial)이 된다 (2026-12-09 에 main 을 머지한 시험 PR 에서 119개였다).
 * 이전 스레드가 달린 파일은 PR 에서 빠졌어도 남긴다. 그 지적이 해결됐는지 보려면 그 변경이 필요하다.
 */
async function incrementalDiff(
  host: Host,
  github: GitHubReader,
  repo: RepoRef,
  last: PreviousReview,
  headSha: string,
  config: Config,
  ownPaths: ReadonlySet<string>,
): Promise<IncrementalDiff> {
  const fromSha = last.marker.head;
  const empty = { fromSha, files: [], truncated: false };
  if (fromSha === headSha) return { ...empty, status: 'ok' };
  const compared = await github.compare(repo, fromSha, headSha);
  if (compared === null) return { ...empty, status: 'unavailable' };
  switch (compared.status) {
    case 'ahead': {
      const own = compared.files.filter((file) => ownPaths.has(file.path));
      const others = compared.files.length - own.length;
      if (others > 0) {
        host.info(
          `지난 리뷰 이후 바뀐 파일 ${compared.files.length}개 중 이 PR 의 파일이 아닌 ${others}개는 뺐습니다 (base 를 머지해 들어온 변경).`,
        );
      }
      return {
        fromSha,
        status: 'ok',
        files: classifyFiles(own, config),
        truncated: compared.truncated,
      };
    }
    case 'identical':
      return { ...empty, status: 'ok' };
    case 'behind':
    case 'diverged':
      return { ...empty, status: 'diverged' };
  }
}

const MAX_OVERLAPPING_FILES = 20;

/**
 * base 가 PR 보다 얼마나 앞서 있는지. compare 의 base 자리에 head 를, head 자리에 base 를 넣는다.
 * 그러면 aheadBy 가 base 에만 있는 커밋 수이고, files 는 공통 조상에서 base 까지 바뀐 파일이다.
 */
async function computeStaleness(
  host: Host,
  github: GitHubReader,
  repo: RepoRef,
  pr: { headSha: string; baseSha: string },
  files: readonly ChangedFile[],
): Promise<Staleness | null> {
  try {
    const compared = await github.compare(repo, pr.headSha, pr.baseSha);
    if (compared === null) {
      // 로컬 실행처럼 GitHub 에 없는 커밋이면 이렇다. 알림용 정보라 경고하지 않는다.
      host.info('base 브랜치가 얼마나 앞서 있는지 확인하지 못했습니다 (비교할 커밋이 없음).');
      return null;
    }
    const changed = new Set(files.map((file) => file.path));
    // 코드가 먼저 오게 늘어놓고 자른다. 알림은 코드와 테스트가 겹칠 때만 나가므로, 문서가 많아도 코드가 잘려 나가면 안 된다.
    const overlapping = [
      ...new Set(compared.files.map((file) => file.path).filter((p) => changed.has(p))),
    ].sort((a, b) => promptPriority(a) - promptPriority(b) || (a < b ? -1 : a > b ? 1 : 0));
    const overlappingFiles = overlapping.slice(0, MAX_OVERLAPPING_FILES);
    if (compared.aheadBy > 0) {
      const code = overlapping.filter((path) => promptPriority(path) < 2).length;
      host.info(
        `base 브랜치가 커밋 ${compared.aheadBy}개 앞서 있습니다. 겹치는 파일 ${overlapping.length}개 (코드와 테스트 ${code}개).`,
      );
    }
    return { behindBy: compared.aheadBy, overlappingFiles };
  } catch (error) {
    // 알림용 정보다. 이것 때문에 리뷰를 막지 않는다.
    host.warning(
      `base 브랜치가 얼마나 앞서 있는지 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
