import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScriptedBackendModule, readListedDiffs } from '../backends/fake.ts';
import type {
  AgentRequest,
  AgentRunResult,
  BackendModule,
  TranscriptEvent,
} from '../backends/types.ts';
import { parsePatch } from '../core/diff.ts';
import type { SkipReason } from '../core/plan.ts';
import {
  type FinalizeOutput,
  type NormalizedFinding,
  REQUIRED_CHECKS,
  type ReviewerOutput,
  type SelectionOutput,
} from '../core/schema/agent-io.ts';
import { type AgentFailureReason, WORK_FILES } from '../core/schema/bundle.ts';
import { type RiskLevel, SEVERITIES, type Severity } from '../core/schema/common.ts';
import type { BackendAuth, ConfigInput } from '../core/schema/config.ts';
import { createGitRepo } from '../git/index.ts';
import type { GitRepo } from '../git/types.ts';
import type { RemoteFile, RemoteReview, RemoteThread } from '../github/types.ts';
import { createLocalHost } from '../host/local.ts';
import type { Host } from '../host/types.ts';
import { type AnnounceSkipResult, runAnnounceSkip } from '../stages/announce.ts';
import { type PrepareResult, runPrepare } from '../stages/prepare.ts';
import { type PublishResult, runPublish } from '../stages/publish.ts';
import { type ReviewResult, runReview } from '../stages/review.ts';
import { makeFinalizeDecision, makeNormalizedFinding, makeRisk } from '../testing/builders.ts';
import { createFakeGitHub, makeRemotePullRequest } from '../testing/fake-github.ts';

/**
 * 처음부터 끝까지 도는 테스트의 도구.
 * 모델과 GitHub 만 가짜다. git 저장소, 설정 읽기, 프롬프트 조립, 줄 대조, 합성, 렌더, 게시 단계는 실제 코드다.
 */

export const REPO = { owner: 'acme', name: 'app' };
export const PR_NUMBER = 7;
export const CONFIG_DIR = '.github/code-review';
export const CONFIG_PATH = `${CONFIG_DIR}/config.yml`;
export const BOT = 'github-actions';
export const AUTHOR = 'alice';

/** 두 계열이 모두 쓸 수 있는 가짜 자격 증명. 이름이 시크릿 패턴에 맞아 리뷰 단계가 가린다. */
export const CLAUDE_TOKEN = 'sk-ant-oat01-fake-claude-token-0123456789';
export const CODEX_ACCESS = 'codex-fake-access-token-0123456789';
export const DEFAULT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN,
  CODEX_AUTH_JSON: JSON.stringify({ tokens: { access_token: CODEX_ACCESS } }),
};

const BUILTIN_AGENTS_DIR = fileURLToPath(new URL('../../agents', import.meta.url));

const CREDENTIAL_ENV: Readonly<Record<Family, Readonly<Record<BackendAuth, readonly string[]>>>> = {
  claude: { subscription: ['CLAUDE_CODE_OAUTH_TOKEN'], 'api-key': ['ANTHROPIC_API_KEY'] },
  codex: { subscription: ['CODEX_AUTH_JSON'], 'api-key': ['OPENAI_API_KEY'] },
};

// ── 소스 파일 ─────────────────────────────────────────────────────────────

/** base 의 결제 모듈. */
export const PAY_BASE = [
  'export function pay(amount: number) {',
  '  const fee = amount * 0.1;',
  '  return charge(amount + fee);',
  '}',
  '',
  'export function refund(id: string) {',
  '  return cancel(id);',
  '}',
  '',
  'function charge(total: number) {',
  '  return total;',
  '}',
  '',
].join('\n');

/**
 * head 의 결제 모듈. 줄 번호를 테스트가 쓴다.
 * 2: fee, 4: while, 6: if charge, 15: return total > 0.
 */
export const PAY_HEAD = [
  'export function pay(amount: number) {',
  '  const fee = amount * 0.2;',
  '  let attempt = 0;',
  '  while (true) {',
  '    attempt += 1;',
  '    if (charge(amount + fee)) return attempt;',
  '  }',
  '}',
  '',
  'export function refund(id: string) {',
  '  return cancel(id);',
  '}',
  '',
  'function charge(total: number) {',
  '  return total > 0;',
  '}',
  '',
].join('\n');

export const LINES = {
  fee: { line: 2, quote: '  const fee = amount * 0.2;' },
  loop: { line: 4, quote: '  while (true) {' },
  charge: { line: 15, quote: '  return total > 0;' },
} as const;

// ── 가짜 백엔드 ───────────────────────────────────────────────────────────

export type Family = 'claude' | 'codex';

/** 에이전트 한 번의 응답. 함수면 요청을 보고 정한다. */
export type Reply =
  /** events 가 없으면 프롬프트가 알려 준 diff 파일을 모두 읽은 것으로 한다 (readListedDiffs). */
  | { output: unknown; events?: TranscriptEvent[] }
  | { fail: AgentFailureReason; message?: string }
  | ((request: AgentRequest) => Reply);

/**
 * label 별 응답. 키는 요청의 label 이거나, `orchestrator-select` 같은 label 의 앞부분(`orchestrator`)이다.
 * 보충 리뷰(`general.catch-up-1`)는 순번을 뺀 `general.catch-up` 으로도 정할 수 있다.
 * 없는 label 은 error 로 실패한다. 테스트가 예상하지 못한 요청을 알아챌 수 있게 한다.
 * 다만 오케스트레이터의 마무리(`orchestrator-finalize`)는 테스트가 정하지 않으면 finalize() 가 답한다.
 */
export type Replies = Record<string, Reply>;

export function reply(output: unknown): Reply {
  return { output };
}

export function fail(reason: AgentFailureReason, message = '가짜 실패'): Reply {
  return { fail: reason, message };
}

export function review(findings: NormalizedFinding[], summary = '변경을 확인했다.'): Reply {
  const output: ReviewerOutput = { summary, findings, humanReview: null };
  return { output };
}

/** pay.ts 의 한 줄을 가리키는 지적. */
export function finding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  return makeNormalizedFinding({
    path: 'src/pay.ts',
    startLine: LINES.loop.line,
    endLine: LINES.loop.line,
    quote: LINES.loop.quote,
    ...overrides,
  });
}

// ── 오케스트레이터 ────────────────────────────────────────────────────────

/** 마무리 프롬프트에 나온 지적 하나. */
export type ListedFinding = { id: string; title: string; severity: Severity };

/** 마무리 프롬프트의 `## <제목>` 절. 다음 `## ` 앞까지. */
function promptSection(prompt: string, heading: string): string {
  const start = prompt.indexOf(`\n## ${heading}`);
  if (start === -1) return '';
  const rest = prompt.slice(start + 1);
  const end = rest.indexOf('\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

function severityIn(chunk: string, label: string): Severity {
  const value = new RegExp(`^- ${label}: \`(\\w+)\``, 'm').exec(chunk)?.[1];
  return SEVERITIES.find((severity) => severity === value) ?? 'should';
}

/** 마무리 프롬프트의 `## 지적` 절에서 지적마다 ID, 제목, 리뷰어의 분류를 읽는다. */
export function listedFindings(prompt: string): ListedFinding[] {
  return promptSection(prompt, '지적')
    .split(/^### /m)
    .slice(1)
    .map((chunk) => ({
      id: /^(f_[0-9a-f]{12})/.exec(chunk)?.[1] ?? '',
      title: /^제목: (.*)$/m.exec(chunk)?.[1] ?? '',
      severity: severityIn(chunk, '리뷰어의 분류'),
    }));
}

/** 마무리 프롬프트의 `## 이미 달린 스레드` 절에서 스레드마다 지적 ID 와 제목을 읽는다. */
export function existingThreadsIn(prompt: string): Array<{ id: string; title: string }> {
  return promptSection(prompt, '이미 달린 스레드')
    .split(/^### /m)
    .slice(1)
    .map((chunk) => ({
      id: /^(f_[0-9a-f]{12})/.exec(chunk)?.[1] ?? '',
      title: /^제목: (.*)$/m.exec(chunk)?.[1] ?? '',
    }));
}

/** 마무리 프롬프트의 "리뷰 상태" 에 적힌 끝나지 않은 이전 버그 지적 수. */
export function blockingPreviousIn(prompt: string): number {
  return Number(/^- 끝나지 않은 이전 버그\(`must`\) 지적: (\d+)건$/m.exec(prompt)?.[1] ?? 0);
}

/** 마무리 프롬프트의 "이전 지적의 판정" 에 적힌 끝나지 않은 이전 should 지적 수. */
export function pendingPreviousShouldIn(prompt: string): number {
  const start = prompt.indexOf('\n## 이전 지적의 판정');
  if (start === -1) return 0;
  const rest = prompt.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  return (end === -1 ? rest : rest.slice(0, end))
    .split(/^### /m)
    .filter((item) => /^- 분류: `should`/m.test(item) && /^- 끝나지 않았다$/m.test(item)).length;
}

export type FinalizeDecision = FinalizeOutput['findings'][number];

/** 지적 하나를 그대로 받아들이는 항목. 이미 달린 스레드와 제목이 같으면 그 스레드의 중복으로 본다. */
function acceptAsIs(item: ListedFinding, existing: ReadonlyArray<{ id: string; title: string }>) {
  return makeFinalizeDecision({
    ids: [item.id],
    severity: item.severity,
    duplicateOf: existing.find((thread) => thread.title === item.title)?.id ?? null,
  });
}

/**
 * 오케스트레이터의 판정 규칙 (agents/orchestrator.md): 게시될 must 나 끝나지 않은 이전 버그 지적이 있으면 수정 요청,
 * 게시될 should 나 끝나지 않은 이전 should 지적이 있으면 코멘트, 아니면 승인.
 */
function verdictFor(
  decisions: readonly FinalizeDecision[],
  blockingPrevious: number,
  pendingShould: number,
): FinalizeOutput['verdict'] {
  const kept = decisions
    .filter(
      (decision) =>
        decision.duplicateOf === null && REQUIRED_CHECKS.every((check) => decision.checks[check]),
    )
    .map((decision) =>
      decision.severity === 'must' && !decision.checks.pathTraced ? 'should' : decision.severity,
    );
  if (blockingPrevious > 0 || kept.includes('must')) return 'request_changes';
  return kept.includes('should') || pendingShould > 0 ? 'comment' : 'approve';
}

/**
 * 오케스트레이터의 마무리 응답. 기본은 지적을 모두 따로, 리뷰어의 분류 그대로 받아들이고 판정 규칙대로 판정한다.
 * decide 로 항목을, verdict 로 판정을 바꾼다. 이벤트를 정하지 않으면 프롬프트가 알려 준 diff 파일을 모두 읽는다.
 */
export function finalize(
  options: {
    decide?: (
      listed: ListedFinding[],
      existing: Array<{ id: string; title: string }>,
    ) => FinalizeDecision[];
    verdict?: FinalizeOutput['verdict'];
    verdictReason?: string;
    /** 마무리가 내는 위험도의 단계. 기본은 medium 이다. */
    risk?: RiskLevel;
    summary?: string;
    humanReview?: string | null;
    events?: TranscriptEvent[];
  } = {},
): Reply {
  return (request) => {
    const listed = listedFindings(request.prompt);
    const existing = existingThreadsIn(request.prompt);
    const findings =
      options.decide?.(listed, existing) ?? listed.map((item) => acceptAsIs(item, existing));
    const output: FinalizeOutput = {
      summary: options.summary ?? '오케스트레이터가 정리한 변경 요약.',
      findings,
      verdict:
        options.verdict ??
        verdictFor(
          findings,
          blockingPreviousIn(request.prompt),
          pendingPreviousShouldIn(request.prompt),
        ),
      verdictReason: options.verdictReason ?? '오케스트레이터의 판정 근거.',
      risk: makeRisk(options.risk),
      humanReview: options.humanReview ?? null,
    };
    return options.events === undefined ? { output } : { output, events: options.events };
  };
}

/** 오케스트레이터의 선별 응답. */
export function select(chosen: Record<string, string>): Reply {
  const output: SelectionOutput = {
    selected: Object.entries(chosen).map(([name, reason]) => ({ name, reason })),
  };
  return { output };
}

/** 테스트가 정하지 않았을 때 쓰는 응답. */
const DEFAULT_REPLIES: Replies = { 'orchestrator-finalize': finalize() };

function resolveReply(replies: Replies, request: AgentRequest): AgentRunResult {
  const prefix = request.label.split('-')[0] ?? request.label;
  const catchUp = /^(.+\.catch-up)-\d+$/.exec(request.label)?.[1];
  let found =
    replies[request.label] ??
    (catchUp === undefined ? undefined : replies[catchUp]) ??
    replies[prefix];
  while (typeof found === 'function') found = found(request);
  if (found === undefined) {
    return {
      status: 'failed',
      reason: 'error',
      message: `스크립트에 없는 요청: ${request.label}`,
      usage: null,
    };
  }
  if ('fail' in found) {
    return {
      status: 'failed',
      reason: found.fail,
      message: found.message ?? '가짜 실패',
      usage: null,
    };
  }
  // 이벤트를 정해 주지 않은 응답은 프롬프트가 알려 준 diff 파일을 모두 읽은 에이전트로 본다.
  // 읽지 않은 경우를 시험하려면 events 를 빈 배열로 준다.
  for (const event of found.events ?? readListedDiffs(request.prompt)) request.onEvent(event);
  return { status: 'ok', output: found.output, usage: null };
}

type FakeFamily = { replies: Replies; calls: AgentRequest[]; module: BackendModule };

/**
 * 실제 어댑터처럼 auth 에 따라 자격 증명 변수를 고르고, 값이 없으면 점검에서 missing_credentials 로 답한다.
 */
function fakeFamily(family: Family, replies: Replies): FakeFamily {
  // handler 는 리뷰 중에만 불리므로 그때는 self 가 있다. 테스트가 회차 사이에 replies 를 바꾼다.
  const scripted = createScriptedBackendModule({
    family,
    handler: (request) => resolveReply(self.replies, request),
  });
  const module: BackendModule = {
    ...scripted.module,
    credentialEnv: (auth) => CREDENTIAL_ENV[family][auth],
    async create(context) {
      const backend = await scripted.module.create(context);
      if (Object.keys(context.env).length > 0) return backend;
      return {
        ...backend,
        check: async () => ({
          ok: false,
          reason: 'missing_credentials',
          message: `${family} 자격 증명이 없습니다`,
        }),
      };
    },
  };
  const self: FakeFamily = { replies, calls: scripted.calls, module };
  return self;
}

// ── 도구 ──────────────────────────────────────────────────────────────────

export type HarnessOptions = {
  /** base 의 설정. 없으면 기본 설정 (`version: 1`). null 이면 설정 파일이 없다. */
  config?: ConfigInput | null;
  /** base 커밋의 파일. 기본은 pay.ts 와 package-lock.json. */
  baseFiles?: Record<string, string>;
  /** head 커밋이 바꾸는 파일. null 이면 지운다. 기본은 pay.ts 를 PAY_HEAD 로. */
  headFiles?: Record<string, string | null>;
  /** PR 작성자. */
  author?: string;
  /** 리뷰 단계의 환경변수. 기본은 DEFAULT_ENV. */
  env?: Record<string, string>;
  /** 계열별 응답. 기본은 claude 의 general 이 지적 없이 끝나는 것. 마무리는 두 계열 모두 finalize() 가 기본이다. */
  claude?: Replies;
  codex?: Replies;
};

export type Round = {
  prepare: Extract<PrepareResult, { run: true }>;
  review: Extract<ReviewResult, { status: 'reviewed' }>;
  publish: PublishResult;
};

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export async function createHarness(options: HarnessOptions = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cra-e2e-')));
  const dir = path.join(root, 'repo');
  const workDir = path.join(root, 'work');
  await mkdir(dir);

  const run = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();

  const commit = async (files: Record<string, string | null>, message: string) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(dir, file);
      if (content === null) {
        await rm(target, { force: true });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    run('add', '-A');
    run('commit', '-q', '--allow-empty', '-m', message);
    return run('rev-parse', 'HEAD');
  };

  run('init', '-q', '-b', 'main');
  run('config', 'user.name', '테스트');
  run('config', 'user.email', 'test@example.com');
  run('config', 'commit.gpgsign', 'false');

  const baseFiles: Record<string, string> = options.baseFiles ?? {
    'src/pay.ts': PAY_BASE,
    'package-lock.json': '{ "lockfileVersion": 3 }\n',
  };
  if (options.config !== null) {
    // JSON 은 YAML 이다.
    baseFiles[CONFIG_PATH] = `${JSON.stringify(options.config ?? { version: 1 }, null, 2)}\n`;
  }
  const baseSha = await commit(baseFiles, 'base');
  run('checkout', '-q', '-b', 'feature');
  const firstHead = await commit(options.headFiles ?? { 'src/pay.ts': PAY_HEAD }, 'head');

  const git: GitRepo = createGitRepo(dir);
  const toRemote = async (from: string, to: string): Promise<RemoteFile[]> =>
    (await git.diff(from, to)).map((file) => ({ ...file }));

  const repoFiles: Record<string, string> = {};
  for (const file of await git.listFilesAt(baseSha)) {
    const content = await git.readFileAt(baseSha, file);
    if (content !== null) repoFiles[file] = content;
  }

  const github = createFakeGitHub({
    viewer: BOT,
    pr: makeRemotePullRequest({
      number: PR_NUMBER,
      baseSha,
      headSha: firstHead,
      author: options.author ?? AUTHOR,
    }),
    files: await toRemote(baseSha, firstHead),
    repoFiles: { [baseSha]: repoFiles },
  });

  const claude = fakeFamily('claude', {
    ...DEFAULT_REPLIES,
    ...(options.claude ?? { general: review([]) }),
  });
  const codex = fakeFamily('codex', { ...DEFAULT_REPLIES, ...options.codex });
  const env = options.env ?? { ...DEFAULT_ENV };
  const logs: string[] = [];
  const summaries: string[] = [];
  const host: Host = createLocalHost(
    { inputs: {}, env },
    { stdout: (text) => summaries.push(text), stderr: (text) => logs.push(text) },
  );

  /** 지금까지 올라간 head 커밋. 증분 비교를 모든 이전 head 에서 구할 수 있게 둔다. */
  const heads = [firstHead];
  let round = 0;

  const resultDir = path.join(workDir, WORK_FILES.resultDir);

  const prepare = () =>
    runPrepare(
      {
        host,
        github: github.reader,
        git,
        builtinAgentsDir: BUILTIN_AGENTS_DIR,
        now: () => new Date(),
      },
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        mode: 'auto',
        configDir: CONFIG_DIR,
        configRef: 'base',
        workDir,
        token: null,
        trigger: { event: 'pull_request', action: 'opened', actor: AUTHOR },
      },
    );

  const reviewStage = () => {
    round += 1;
    return runReview(
      {
        host,
        git,
        now: () => new Date(),
        builtins: { claude: async () => claude.module, codex: async () => codex.module },
      },
      { workDir, runId: `run-${round}` },
    );
  };

  const announceSkip = (reason: SkipReason): Promise<AnnounceSkipResult> =>
    runAnnounceSkip(
      { host, reader: github.reader, writer: github.writer },
      { repo: REPO, prNumber: PR_NUMBER, reason, runUrl: null, dryRun: false },
    );

  const publish = () =>
    runPublish(
      { host, reader: github.reader, writer: github.writer },
      {
        result: { from: 'dir', dir: resultDir },
        repo: REPO,
        prNumber: PR_NUMBER,
        configDir: CONFIG_DIR,
        runUrl: null,
        dryRun: false,
      },
    );

  return {
    dir,
    workDir,
    resultDir,
    baseSha,
    github,
    git,
    claude,
    codex,
    logs,
    summaries,
    get headSha(): string {
      return github.state.pr.headSha;
    },

    prepare,
    review: reviewStage,
    publish,
    announceSkip,

    /** prepare → review → publish. 건너뛰거나 할 일이 없으면 실패한다 (그런 시나리오는 단계를 직접 부른다). */
    async runRound(): Promise<Round> {
      const prepared = await prepare();
      if (!prepared.run) throw new Error(`prepare 가 건너뛰었습니다: ${prepared.reason}`);
      const reviewed = await reviewStage();
      if (reviewed.status !== 'reviewed') throw new Error(`review: ${reviewed.message}`);
      const published = await publish();
      return { prepare: prepared, review: reviewed, publish: published };
    },

    /**
     * 작성자가 head 브랜치에 커밋을 더한다. 가짜 GitHub 의 PR head, 파일 목록, 비교 결과를 갱신한다.
     * diverged 면 base 에서 새로 갈라진 커밋을 만든다 (force-push). 이전 head 와의 비교는 diverged 다.
     * GitHub 처럼, 지운(바꾼) 줄에 달린 줄 스레드는 outdated 가 되고 지금 diff 의 줄을 잃는다.
     */
    async push(files: Record<string, string | null>, options: { diverged?: boolean } = {}) {
      const previous = heads.at(-1) ?? firstHead;
      if (options.diverged === true) {
        run('checkout', '-q', '-B', 'feature', baseSha);
      }
      const head = await commit(files, options.diverged === true ? 'rewrite' : 'next');
      const changed = await toRemote(previous, head);
      for (const thread of github.state.threads) {
        if (thread.subject !== 'line' || thread.side !== 'RIGHT' || thread.line === null) continue;
        const from = thread.startLine ?? thread.line;
        const to = thread.line;
        const patch = changed.find((file) => file.path === thread.path)?.patch ?? '';
        const touched = parsePatch(patch).some((hunk) =>
          hunk.lines.some(
            (line) => line.kind === 'del' && line.oldLine >= from && line.oldLine <= to,
          ),
        );
        if (touched) Object.assign(thread, { isOutdated: true, line: null, startLine: null });
      }
      for (const earlier of heads) {
        github.state.compare[`${earlier}...${head}`] =
          options.diverged === true
            ? { status: 'diverged', aheadBy: 1, behindBy: 1, files: [], truncated: false }
            : {
                status: 'ahead',
                aheadBy: 1,
                behindBy: 0,
                files: await toRemote(earlier, head),
                truncated: false,
              };
      }
      heads.push(head);
      github.state.pr = { ...github.state.pr, headSha: head };
      github.state.files = await toRemote(baseSha, head);
      return head;
    },

    /** 사람이 스레드에 답글을 단다. */
    reply(threadId: string, author: string, body: string) {
      const thread = github.state.threads.find((t) => t.id === threadId);
      if (thread === undefined) throw new Error(`스레드 ${threadId} 가 없습니다.`);
      thread.comments.push({
        id: `PRRC_human_${thread.comments.length}`,
        reviewId: null,
        author,
        body,
        createdAt: '2025-06-01T00:00:00Z',
        url: `${github.state.pr.url}#discussion_human`,
        thumbsUpBy: [],
        thumbsDownBy: [],
        pending: false,
      });
    },

    /** 사람이 스레드를 닫는다. */
    resolveThread(threadId: string, by: string) {
      const thread = github.state.threads.find((t) => t.id === threadId);
      if (thread === undefined) throw new Error(`스레드 ${threadId} 가 없습니다.`);
      thread.isResolved = true;
      thread.resolvedBy = by;
    },

    /** 사람이 닫힌 스레드를 다시 연다. */
    unresolveThread(threadId: string) {
      const thread = github.state.threads.find((t) => t.id === threadId);
      if (thread === undefined) throw new Error(`스레드 ${threadId} 가 없습니다.`);
      thread.isResolved = false;
      thread.resolvedBy = null;
    },

    /** 제출된 리뷰 (보류 리뷰는 뺀다). */
    submittedReviews(): RemoteReview[] {
      return github.state.reviews.filter((r) => r.state !== 'PENDING');
    },

    /** 보이는 스레드 (보류 코멘트는 뺀다). */
    threads(): Promise<RemoteThread[]> {
      return github.reader.listThreads({ ...REPO, number: PR_NUMBER });
    },

    /** result 디렉터리의 모든 파일 내용 (트랜스크립트 포함). */
    async resultFiles(): Promise<Record<string, string>> {
      const out: Record<string, string> = {};
      const walk = async (current: string): Promise<void> => {
        for (const entry of await readdir(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) await walk(full);
          else out[path.relative(resultDir, full)] = await readFile(full, 'utf8');
        }
      };
      await walk(resultDir);
      return out;
    },

    async dispose() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** 하네스를 만들어 쓰고 지운다. */
export async function withHarness<T>(
  options: HarnessOptions,
  body: (harness: Harness) => Promise<T>,
): Promise<T> {
  const harness = await createHarness(options);
  try {
    return await body(harness);
  } finally {
    await harness.dispose();
  }
}
