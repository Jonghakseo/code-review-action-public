import { join } from 'node:path';
import { z } from 'zod';
import { type BackendRegistry, type ChainEntry, unusableGuidance } from '../backends/registry.ts';
import { agentsInUse, type LoadedConfig, profilesInUse } from '../config/load.ts';
import { isUserError, type UserErrorCode } from '../core/errors.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import { toPortableJsonSchema } from '../core/schema/agent-io.ts';
import type { AgentFailureReason } from '../core/schema/bundle.ts';
import { normalizeLogin } from '../core/schema/common.ts';
import { type Activation, type Config, ENV_REFERENCE_PATTERN } from '../core/schema/config.ts';
import type { CheckDiagram } from '../diagram/types.ts';
import type { GitRepo } from '../git/types.ts';
import {
  type GitHubReader,
  GitHubRejectedError,
  type GitHubWriter,
  type PullRef,
} from '../github/types.ts';

/**
 * doctor 의 점검들. 점검 하나는 표의 한 줄(`CheckResult`)이 된다.
 * 바깥 세계는 DoctorDeps 로 주입받는다. 테스트에서 가짜를 넣는다.
 */

export type CheckStatus = 'pass' | 'fail' | 'skip';

export type CheckResult = {
  name: string;
  status: CheckStatus;
  /** 한 줄 설명. 실패면 고치는 방법도 적는다. */
  detail: string;
  /** 실패일 때 doctor 가 끝에 던질 UserError 의 코드. */
  code?: UserErrorCode;
};

type Env = Readonly<Record<string, string | undefined>>;

export type LiveProbe = {
  /** 요청마다 쓸 빈 임시 디렉터리를 만든다. */
  makeTempDir: () => Promise<string>;
  /** 파일을 쓴다. 명령 실행 점검이 작업 디렉터리에 파일을 미리 두는 데 쓴다. */
  writeFile: (path: string, text: string) => Promise<void>;
  /** 밀리초 단위 시각. 걸린 시간을 잰다. */
  now: () => number;
  timeoutMs: number;
};

export type DoctorDeps = {
  node: { version: string; typescript: unknown };
  /** `git --version` 의 출력. 실행할 수 없으면 예외. */
  gitVersion: () => Promise<string>;
  git: GitRepo;
  isShallow: () => Promise<boolean>;
  /** 작업 트리의 설정을 읽는다. */
  loadConfig: () => Promise<LoadedConfig>;
  /** 레지스트리를 만든다. profiles 는 켜진 에이전트가 쓰는 프로필이다 (profilesInUse). */
  openRegistry: (config: Config, profiles: readonly string[]) => Promise<BackendRegistry>;
  /** 설정 디렉터리의 절대 경로. 지식 명령의 작업 디렉터리다. */
  configDirPath: string;
  env: Env;
  /** 그 명령을 실행할 수 있는지. 상대 경로는 cwd 기준, 이름만 있으면 PATH 에서 찾는다. */
  isExecutable: (command: string, cwd: string) => Promise<boolean>;
  /** 토큰이 없으면 null. */
  github: GitHubReader | null;
  /** 게시 경로 점검을 할 PR. 입력 pr-number 를 주지 않으면 null. */
  publish: PublishProbe | null;
  /** live 점검을 하지 않으면 null. */
  live: LiveProbe | null;
  /** 게시 전에 다이어그램의 문법을 확인하는 파서와 그 버전 (diagram/mermaid.ts). 설치되지 않았으면 version 이 null. */
  diagrams: {
    check: CheckDiagram;
    version: string | null;
    /** GitHub 가 그릴 때 쓰는 mermaid 의 버전을 읽는다. 읽지 못하면 null 로 답한다. live 점검이 아니면 null. */
    githubVersion: (() => Promise<string | null>) | null;
  };
};

const pass = (name: string, detail: string): CheckResult => ({ name, status: 'pass', detail });
const skip = (name: string, detail: string): CheckResult => ({ name, status: 'skip', detail });
const fail = (name: string, code: UserErrorCode, detail: string): CheckResult => ({
  name,
  status: 'fail',
  detail,
  code,
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Attempt<T> = { ok: true; value: T } | { ok: false; failure: CheckResult };

/** 예외를 그 점검의 실패 한 줄로 바꾼다. 나머지 점검은 계속한다. */
async function attempt<T>(
  name: string,
  code: UserErrorCode,
  run: () => T | Promise<T>,
): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const failure = isUserError(error)
      ? fail(name, error.code, error.message)
      : fail(name, code, `점검 중 오류: ${messageOf(error)}`);
    return { ok: false, failure };
  }
}

async function guard(
  name: string,
  code: UserErrorCode,
  run: () => CheckResult | Promise<CheckResult>,
): Promise<CheckResult> {
  const result = await attempt(name, code, run);
  return result.ok ? result.value : result.failure;
}

// ── 점검 ──────────────────────────────────────────────────────────────────

export function checkNode(node: DoctorDeps['node']): CheckResult {
  if (node.typescript)
    return pass('Node', `${node.version} (TypeScript ${String(node.typescript)})`);
  return fail(
    'Node',
    'E_ENVIRONMENT',
    `${node.version} 는 TypeScript 를 그대로 실행하지 못한다. Node 24 이상을 쓴다.`,
  );
}

export async function checkGit(deps: Pick<DoctorDeps, 'gitVersion' | 'git'>): Promise<CheckResult> {
  let version: string;
  try {
    version = (await deps.gitVersion()).trim();
  } catch (error) {
    return fail(
      'git',
      'E_ENVIRONMENT',
      `git 을 실행할 수 없다 (${messageOf(error)}). git 을 설치하고 PATH 에 넣는다.`,
    );
  }
  const head = await deps.git.headSha();
  return pass('git', `${version}. ${deps.git.dir} 의 HEAD 는 ${head.slice(0, 7)}`);
}

export async function checkCheckout(
  deps: Pick<DoctorDeps, 'git' | 'isShallow'>,
): Promise<CheckResult> {
  const problems: string[] = [];
  if (await deps.git.hasPersistedCredentials()) {
    problems.push(
      'git 설정에 저장된 자격 증명이 있다. actions/checkout 에 persist-credentials: false 를 준다',
    );
  }
  if (await deps.isShallow()) {
    problems.push('이력이 얕다. actions/checkout 에 fetch-depth: 0 을 준다');
  }
  if (problems.length > 0) return fail('체크아웃', 'E_CHECKOUT_INVALID', `${problems.join('. ')}.`);
  return pass('체크아웃', '저장된 자격 증명이 없고 이력이 온전하다.');
}

function describeActivation(activation: Activation): string {
  const parts: string[] = [];
  if (activation.always) parts.push('항상');
  if (activation.paths.length > 0) parts.push(`경로 ${activation.paths.join(', ')}`);
  if (activation.labels.length > 0) parts.push(`라벨 ${activation.labels.join(', ')}`);
  if (activation.when.trim() !== '') parts.push('오케스트레이터가 판단');
  return parts.length > 0 ? parts.join(' / ') : '실행 조건 없음';
}

export function checkConfig(loaded: LoadedConfig): CheckResult {
  const reviewers = loaded.agents
    .filter((agent) => agent.enabled && agent.role === 'reviewer')
    .map((agent) => `${agent.name}(${describeActivation(agent.activation)})`);
  const parts = [`켜진 리뷰어 ${reviewers.length}개: ${reviewers.join(', ') || '없음'}`];
  if (loaded.warnings.length > 0) {
    parts.push(`경고 ${loaded.warnings.length}건: ${loaded.warnings.join(' / ')}`);
  }
  return pass('설정', parts.join('. '));
}

/**
 * 프로필마다 쓸 수 있는지 적는다. 쓸 수 있는 프로필이 하나도 없으면 실패다.
 * 오케스트레이터가 쓸 수 있는 프로필이 없어도 실패다. 선별과 마무리가 매번 실패해 모든 리뷰가 온전하지 않은 것(partial)이 된다.
 * 리뷰어만 쓸 수 있는 프로필이 없으면 통과로 두고 그 에이전트를 적는다 (그 에이전트만 실패한다).
 */
export function checkBackends(
  registry: BackendRegistry,
  agents: readonly AgentDefinition[],
): CheckResult {
  const entries = registry.entries(profilesInUse(agents));
  const lines = entries.map((entry) => {
    const blocked = registry.blocked(entry.profile);
    return blocked === null
      ? `${entry.profile}(${entry.family}): 사용 가능`
      : `${entry.profile}(${entry.family}): 쓸 수 없음 [${blocked.reason}] ${blocked.message.replace(/\.$/, '')}`;
  });
  const unusable = agents
    .filter((agent) => !registry.isUsable(agent.profiles))
    .map((agent) => agent.name);
  const reasons = entries.flatMap((entry) => registry.blocked(entry.profile)?.reason ?? []);
  if (reasons.length === entries.length) {
    return fail(
      '백엔드',
      'E_BACKEND_UNAVAILABLE',
      `쓸 수 있는 프로필이 없다. ${lines.join('; ')}. ${unusableGuidance(reasons)}`,
    );
  }
  if (unusable.includes('orchestrator')) {
    return fail(
      '백엔드',
      'E_BACKEND_UNAVAILABLE',
      '오케스트레이터가 쓸 수 있는 프로필이 없습니다. 리뷰어를 고르지 못하고 지적을 취합하지 못해 모든 리뷰가 온전하지 않은 것으로 끝나고 승인되지 않습니다. ' +
        'agents.orchestrator.models 나 chains 를 고치거나 그 프로필의 자격 증명을 넣으세요. ' +
        `${lines.join('; ')}.`,
    );
  }
  const note =
    unusable.length > 0
      ? ` 쓸 수 있는 프로필이 없는 에이전트: ${unusable.join(', ')}. 설정의 chains 나 그 에이전트의 models 를 고친다.`
      : '';
  return pass('백엔드', `${lines.join('; ')}.${note}`);
}

export async function checkKnowledge(
  config: Config,
  deps: Pick<DoctorDeps, 'configDirPath' | 'env' | 'isExecutable'>,
): Promise<CheckResult> {
  const { sources } = config.knowledge;
  if (sources.length === 0) return skip('지식 소스', '설정에 지식 소스가 없다.');
  const ok: string[] = [];
  const problems: string[] = [];
  for (const source of sources) {
    if (source.type === 'command') {
      const [program = ''] = source.run;
      if (await deps.isExecutable(program, deps.configDirPath)) {
        ok.push(`${source.name}: ${program} 실행 가능`);
      } else {
        problems.push(
          `${source.name}: 실행 파일 ${program} 을 찾을 수 없다 (상대 경로는 설정 디렉터리 기준, 이름은 PATH 에서 찾는다)`,
        );
      }
    } else if (source.type === 'mcp') {
      const names = [
        ...new Set(
          Object.values(source.headers).flatMap((value) =>
            [...value.matchAll(ENV_REFERENCE_PATTERN)].map((match) => match[1] ?? ''),
          ),
        ),
      ];
      const missing = names.filter((name) => (deps.env[name] ?? '') === '');
      if (missing.length === 0) {
        ok.push(`${source.name}: 헤더 변수 ${names.length}개 있음`);
      } else {
        problems.push(
          `${source.name}: 헤더가 쓰는 환경변수가 없다 (${missing.join(', ')}). review 스텝의 env 에 시크릿으로 준다`,
        );
      }
    } else {
      ok.push(`${source.name}: 파일 소스`);
    }
  }
  if (problems.length > 0) {
    return fail('지식 소스', 'E_EXTENSION_INVALID', [...problems, ...ok].join('; '));
  }
  return pass('지식 소스', ok.join('; '));
}

export async function checkGitHub(
  github: GitHubReader | null,
  config: Config | null,
): Promise<CheckResult> {
  if (github === null) {
    return skip(
      'GitHub 토큰',
      '토큰이 없다. github-token 이나 GITHUB_TOKEN 으로 주면 계정을 확인한다.',
    );
  }
  let login: string;
  try {
    login = await github.viewerLogin();
  } catch (error) {
    return fail(
      'GitHub 토큰',
      'E_PERMISSION',
      `토큰으로 계정을 확인하지 못했다 (${messageOf(error)}). 토큰이 유효한지 확인한다.`,
    );
  }
  const botLogins = config?.identity.botLogins ?? [];
  return pass(
    'GitHub 토큰',
    `계정 ${login}. 게시 잡이 다른 계정(머신 유저, GitHub App)으로 게시하면 설정의 identity.botLogins 에 그 계정을 적는다 ` +
      `(지금: ${botLogins.join(', ') || '없음'}).`,
  );
}

export type PublishProbe = { reader: GitHubReader; writer: GitHubWriter; ref: PullRef };

const PROBE_COMMENT = '코드 리뷰 환경 점검(doctor)의 시험 코멘트다. 보류 리뷰째로 바로 지운다.';

/**
 * 게시 경로를 실제로 밟아 본다: 보류 리뷰 만들기 → 파일 단위 스레드 붙이기 → 보류 리뷰 지우기.
 * 보류 리뷰는 만든 계정에게만 보이고 알림도 가지 않는다. 만들었으면 실패해도 지운다.
 * 이 계정의 보류 리뷰가 이미 있으면 다른 실행이 게시 중일 수 있으므로 건드리지 않는다
 * (계정 하나는 PR 하나에 보류 리뷰를 하나만 가질 수 있다).
 */
export async function checkPublishPath(probe: PublishProbe): Promise<CheckResult> {
  const name = '게시 경로';
  const { reader, writer, ref } = probe;
  const [viewer, pr, reviews, files] = await Promise.all([
    reader.viewerLogin(),
    reader.getPullRequest(ref),
    reader.listReviews(ref),
    reader.listFiles(ref),
  ]);
  const mine = normalizeLogin(viewer);
  if (reviews.some((r) => r.state === 'PENDING' && normalizeLogin(r.author) === mine)) {
    return skip(
      name,
      `계정 ${viewer} 의 보류 리뷰가 PR #${ref.number} 에 이미 있다. 다른 실행이 게시 중일 수 있어 건드리지 않았다.`,
    );
  }
  const [file] = files;
  if (file === undefined) return skip(name, `PR #${ref.number} 에 변경 파일이 없다.`);

  let stage = '보류 리뷰 만들기';
  let reviewId: string | null = null;
  let failure: unknown = null;
  try {
    reviewId = (
      await writer.createPendingReview({ pullRequestId: pr.nodeId, commitSha: pr.headSha })
    ).reviewId;
    stage = '파일 단위 스레드 붙이기';
    await writer.addThread({
      reviewId,
      path: file.path,
      body: PROBE_COMMENT,
      target: { kind: 'file' },
    });
  } catch (error) {
    failure = error;
  }
  let leftover = '';
  if (reviewId !== null) {
    try {
      await writer.deleteReview(reviewId);
    } catch (error) {
      if (failure === null) {
        failure = error;
        stage = '보류 리뷰 지우기';
      }
      leftover = ` 시험용 보류 리뷰를 지우지 못했다 (${messageOf(error)}). PR #${ref.number} 의 Files changed 탭에서 계정 ${viewer} 의 보류 리뷰를 지운다.`;
    }
  }
  if (failure === null) {
    return pass(
      name,
      `계정 ${viewer} 로 PR #${ref.number} 에 보류 리뷰를 만들고 ${file.path} 에 파일 단위 스레드를 붙인 뒤 지웠다.`,
    );
  }
  if (failure instanceof GitHubRejectedError && failure.kind === 'forbidden') {
    return fail(
      name,
      'E_PERMISSION',
      `${stage} 에서 거부됐다 (${failure.message}). 게시 토큰에 pull-requests: write 권한이 필요하다.${leftover}`,
    );
  }
  return fail(name, 'E_PERMISSION', `${stage} 에서 실패했다 (${messageOf(failure)}).${leftover}`);
}

const LiveOutputSchema = z.object({ ok: z.boolean(), note: z.string() });

/** 쓸 수 있는 프로필마다 아주 짧은 구조화 출력 요청을 실제로 보낸다. */
export async function checkLive(
  registry: BackendRegistry,
  profiles: readonly string[],
  probe: LiveProbe,
): Promise<CheckResult[]> {
  const outputSchema = toPortableJsonSchema(LiveOutputSchema);
  const usable = registry
    .entries(profiles)
    .filter((entry) => registry.blocked(entry.profile) === null);
  if (usable.length === 0) return [skip('실제 요청', '쓸 수 있는 프로필이 없다.')];
  const results: CheckResult[] = [];
  for (const entry of usable) {
    const name = `실제 요청: ${entry.profile}`;
    results.push(
      await guard(name, 'E_BACKEND_UNAVAILABLE', async () => {
        const cwd = await probe.makeTempDir();
        const started = probe.now();
        const result = await entry.backend.run({
          label: `doctor-${entry.profile}`,
          systemPrompt: '환경 점검 요청이다. 도구를 쓰지 말고 바로 답한다.',
          prompt: 'ok 를 true 로, note 에 한 단어를 넣어 답하라.',
          cwd,
          readableDirs: [],
          outputSchema,
          exec: 'none',
          network: false,
          mcpServers: [],
          maxTurns: 3,
          deep: false,
          timeoutMs: probe.timeoutMs,
          signal: AbortSignal.timeout(probe.timeoutMs),
          onEvent: () => {},
        });
        const seconds = `${((probe.now() - started) / 1000).toFixed(1)}초`;
        if (result.status === 'failed') {
          return fail(
            name,
            'E_BACKEND_UNAVAILABLE',
            `${seconds}. 실패 [${result.reason}] ${result.message}`,
          );
        }
        const output = LiveOutputSchema.safeParse(result.output);
        if (!output.success || !output.data.ok) {
          return fail(
            name,
            'E_BACKEND_UNAVAILABLE',
            `${seconds}. 응답이 출력 스키마에 맞지 않는다: ${JSON.stringify(result.output).slice(0, 200)}`,
          );
        }
        return pass(name, `${seconds}. 구조화 출력 성공 (note: ${output.data.note})`);
      }),
    );
  }
  return results;
}

/** 명령 실행 점검이 작업 디렉터리에 미리 두는 파일. 프롬프트에 이름을 적지 않는다 (목록을 봐야만 알 수 있게). */
const EXEC_PROBE_FILE = 'doctor-probe.txt';

/** 샌드박스를 만들기 전에 나는 실패 사유. */
const BEFORE_SANDBOX: ReadonlySet<AgentFailureReason> = new Set([
  'auth',
  'rate_limited',
  'overloaded',
]);

/**
 * 쓸 수 있는 프로필 중 계열마다 하나에, 샌드박스 안에서 명령을 실행하라는 요청을 실제로 보낸다.
 * Codex 는 언제나 샌드박스 안에서 돌므로 실패하면 점검 실패다.
 * 다른 계열은 `exec: sandboxed` 리뷰어를 쓸 때만 필요하므로 건너뜀으로 남긴다.
 */
export async function checkLiveExec(
  registry: BackendRegistry,
  profiles: readonly string[],
  probe: LiveProbe,
): Promise<CheckResult[]> {
  const outputSchema = toPortableJsonSchema(LiveOutputSchema);
  const byFamily = new Map<string, ChainEntry>();
  for (const entry of registry.entries(profiles)) {
    if (registry.blocked(entry.profile) === null && !byFamily.has(entry.family)) {
      byFamily.set(entry.family, entry);
    }
  }
  if (byFamily.size === 0) return [skip('명령 실행', '쓸 수 있는 프로필이 없다.')];
  const results: CheckResult[] = [];
  for (const entry of byFamily.values()) {
    const name = `명령 실행: ${entry.profile}`;
    const unable = (detail: string, reason?: AgentFailureReason): CheckResult => {
      if (entry.family !== 'codex') {
        return skip(name, `${detail}. exec: sandboxed 리뷰어를 쓸 때만 필요하다.`);
      }
      // 인증, 한도, 과부하는 샌드박스를 만들기 전에 난다. 샌드박스 준비 스텝을 탓하면 엉뚱한 곳을 고치게 된다.
      const hint =
        reason !== undefined && BEFORE_SANDBOX.has(reason)
          ? '샌드박스에 닿기 전에 실패했다. 자격 증명이나 한도 문제다 ("실제 요청" 줄을 본다).'
          : 'Codex 는 샌드박스 안에서만 돈다. 워크플로의 "샌드박스 준비" 스텝이 있는지 확인한다.';
      return fail(name, 'E_BACKEND_UNAVAILABLE', `${detail}. ${hint}`);
    };
    results.push(
      await guard(name, 'E_BACKEND_UNAVAILABLE', async () => {
        const cwd = await probe.makeTempDir();
        await probe.writeFile(join(cwd, EXEC_PROBE_FILE), 'doctor\n');
        const started = probe.now();
        const result = await entry.backend.run({
          label: `doctor-exec-${entry.profile}`,
          systemPrompt: '환경 점검 요청이다. 셸 명령을 한 번 실행하고 바로 답한다.',
          prompt:
            '셸 명령(ls)으로 작업 디렉터리의 파일 목록을 확인하라. ok 를 true 로, note 에 목록에 있는 파일 이름 하나를 그대로 넣어 답하라. 명령을 실행할 수 없으면 ok 를 false 로, note 에 이유를 넣어 답하라.',
          cwd,
          readableDirs: [],
          outputSchema,
          exec: 'sandboxed',
          network: false,
          mcpServers: [],
          maxTurns: 5,
          deep: false,
          timeoutMs: probe.timeoutMs,
          signal: AbortSignal.timeout(probe.timeoutMs),
          onEvent: () => {},
        });
        const seconds = `${((probe.now() - started) / 1000).toFixed(1)}초`;
        if (result.status === 'failed') {
          return unable(
            `${seconds}. 실패 [${result.reason}] ${result.message.replace(/\.$/, '')}`,
            result.reason,
          );
        }
        const output = LiveOutputSchema.safeParse(result.output);
        if (!output.success || !output.data.ok || !output.data.note.includes(EXEC_PROBE_FILE)) {
          return unable(
            `${seconds}. 명령으로 파일 목록을 보지 못했다: ${JSON.stringify(result.output).slice(0, 200)}`,
          );
        }
        return pass(name, `${seconds}. 샌드박스 안에서 명령 실행 성공`);
      }),
    );
  }
  return results;
}

// ── 실행 ──────────────────────────────────────────────────────────────────

/** 모든 점검을 차례로 돌린다. 앞 점검이 실패해도 뒤 점검을 돌린다. 설정이 필요한 점검만 건너뛴다. */
/**
 * 게시 전의 다이어그램 확인이 도는지 본다. 실패로 치지 않는다. 파서가 없어도 리뷰는 돌고, 그림을 확인하지 않을 뿐이다.
 * - 파서를 읽지 못하면 건너뜀이다. 사유를 적는다.
 * - live 면 GitHub 가 쓰는 mermaid 의 버전과 견준다. 다르면 통과로 두되 그 사실을 적는다.
 *   버전은 이 액션이 고정한다. 쓰는 쪽이 고칠 수 있는 것은 액션을 올리는 것뿐이다.
 */
export async function checkDiagrams(diagrams: DoctorDeps['diagrams']): Promise<CheckResult> {
  const name = '다이어그램 확인';
  const syntax = await diagrams.check('sequenceDiagram\n  A->>B: 확인');
  if (syntax.status !== 'ok' || diagrams.version === null) {
    const why = syntax.status === 'ok' ? '버전을 읽지 못했다' : syntax.message;
    return skip(
      name,
      `mermaid 파서를 쓸 수 없다 (${why}). 리뷰는 돌지만 다이어그램의 문법을 확인하지 않고 게시한다. 설치 로그에서 mermaid 가 설치됐는지 본다 (루트의 선택 의존성).`,
    );
  }
  const installed = `mermaid ${diagrams.version} 으로 게시 전에 다이어그램의 문법을 확인한다.`;
  if (diagrams.githubVersion === null) return pass(name, installed);
  const github = await diagrams.githubVersion();
  if (github === null) return pass(name, `${installed} GitHub 가 쓰는 버전은 읽지 못했다.`);
  if (github === diagrams.version)
    return pass(name, `${installed} GitHub 도 같은 버전으로 그린다.`);
  return pass(
    name,
    `${installed} ⚠️ GitHub 는 ${github} 으로 그린다. 버전이 달라 여기서 통과한 다이어그램이 GitHub 에서 깨질 수 있다. 액션을 최신으로 올리거나 액션 저장소에 알린다.`,
  );
}

export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [
    checkNode(deps.node),
    await guard('git', 'E_ENVIRONMENT', () => checkGit(deps)),
    await guard('체크아웃', 'E_CHECKOUT_INVALID', () => checkCheckout(deps)),
  ];

  const loaded = await attempt('설정', 'E_CONFIG_INVALID', deps.loadConfig);
  results.push(loaded.ok ? checkConfig(loaded.value) : loaded.failure);
  const config = loaded.ok ? loaded.value.config : null;
  const noConfig = '설정을 읽지 못해 건너뛰었다.';

  if (!loaded.ok) {
    results.push(skip('백엔드', noConfig));
    if (deps.live) results.push(skip('실제 요청', noConfig), skip('명령 실행', noConfig));
  } else {
    const agents = agentsInUse(loaded.value);
    const profiles = profilesInUse(agents);
    const registry = await attempt('백엔드', 'E_BACKEND_UNAVAILABLE', () =>
      deps.openRegistry(loaded.value.config, profiles),
    );
    if (!registry.ok) {
      results.push(registry.failure);
      if (deps.live) {
        const reason = '백엔드를 만들지 못해 건너뛰었다.';
        results.push(skip('실제 요청', reason), skip('명령 실행', reason));
      }
    } else {
      results.push(
        await guard('백엔드', 'E_BACKEND_UNAVAILABLE', () => checkBackends(registry.value, agents)),
      );
      if (deps.live) {
        results.push(...(await checkLive(registry.value, profiles, deps.live)));
        results.push(...(await checkLiveExec(registry.value, profiles, deps.live)));
      }
      await registry.value.dispose();
    }
  }

  results.push(
    config === null
      ? skip('지식 소스', noConfig)
      : await guard('지식 소스', 'E_EXTENSION_INVALID', () => checkKnowledge(config, deps)),
  );
  results.push(await guard('다이어그램 확인', 'E_ENVIRONMENT', () => checkDiagrams(deps.diagrams)));
  results.push(await guard('GitHub 토큰', 'E_PERMISSION', () => checkGitHub(deps.github, config)));
  const { publish } = deps;
  if (publish !== null) {
    results.push(await guard('게시 경로', 'E_PERMISSION', () => checkPublishPath(publish)));
  }
  return results;
}

const STATUS_LABEL: Record<CheckStatus, string> = {
  pass: '✅ 통과',
  fail: '❌ 실패',
  skip: '⏭️ 건너뜀',
};

/** 결과 표 (마크다운). */
export function renderDoctorTable(results: readonly CheckResult[]): string {
  const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
  return [
    '### 코드 리뷰 환경 점검',
    '',
    '| 점검 | 결과 | 설명 |',
    '| --- | --- | --- |',
    ...results.map((r) => `| ${cell(r.name)} | ${STATUS_LABEL[r.status]} | ${cell(r.detail)} |`),
  ].join('\n');
}
