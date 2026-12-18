import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type BackendRegistry,
  type BlockedState,
  createBackendRegistry,
  unusableGuidance,
} from '../backends/registry.ts';
import type { BackendModule } from '../backends/types.ts';
import { agentsInUse, profilesInUse } from '../config/load.ts';
import { UserError } from '../core/errors.ts';
import { createRedactor, secretValuesFromEnv } from '../core/redact.ts';
import { renderReport } from '../core/render.ts';
import {
  BUNDLE_SCHEMA_VERSION,
  type ContextBundle,
  ContextBundleSchema,
  type ResultBundle,
  ResultBundleSchema,
  WORK_FILES,
} from '../core/schema/bundle.ts';
import { failedReviewRuns } from '../core/summary.ts';
import { createMermaidChecker } from '../diagram/mermaid.ts';
import type { CheckDiagram } from '../diagram/types.ts';
import type { GitRepo } from '../git/types.ts';
import type { Host } from '../host/types.ts';
import { type FlowDeps, failureReason } from '../pipeline/flow.ts';
import { runFullReview } from '../pipeline/full.ts';
import { createKnowledgeProvider, knowledgeEnvNames } from '../pipeline/knowledge.ts';
import { buildPromptDiff, type PromptDiff } from '../pipeline/prompt.ts';
import { runRereview } from '../pipeline/rereview.ts';
import { createAgentRunner } from '../pipeline/runner.ts';

/**
 * review 단계. `context.json` 을 읽어 에이전트를 돌리고 `result/` 디렉터리를 만든다.
 * GitHub 에 쓰지 않는다. 이 단계의 토큰은 읽기 전용이고, 에이전트에는 토큰을 넘기지 않는다.
 */

export type ReviewOptions = {
  /** prepare 가 쓴 작업 디렉터리의 절대 경로. */
  workDir: string;
  /** 이 리뷰 실행의 ID. Actions 에서는 `<run_id>-<run_attempt>` 다. */
  runId: string;
};

export type ReviewDeps = {
  host: Host;
  /** 줄 대조에 쓸 파일 내용을 읽는다. */
  git: GitRepo;
  now: () => Date;
  /** 내장 어댑터를 바꿔 끼운다. 테스트와 `local --backend fake` 가 쓴다. */
  builtins?: Readonly<Record<string, () => Promise<BackendModule>>>;
  /** mermaid 다이어그램의 문법을 확인한다. 없으면 실제 파서를 쓴다 (diagram/mermaid.ts). */
  checkDiagram?: CheckDiagram;
};

export type ReviewResult =
  | {
      status: 'reviewed';
      result: ResultBundle;
      /** `result.json`, `report.md`, `transcripts/` 가 든 디렉터리의 절대 경로. */
      resultDir: string;
    }
  | {
      /** 실행할 리뷰어가 없어서 아무것도 하지 않았다. 게시할 것이 없다. */
      status: 'nothing_to_do';
      message: string;
    };

/**
 * 순서:
 * 1. `context.json` 을 읽고 검증한다. 없거나 맞지 않으면 UserError(E_BUNDLE_INVALID).
 * 2. 시크릿 가리개(Redactor)를 만든다. secretValuesFromEnv 로 고른 값을 등록한다.
 *    extraNames 는 설정의 프로필 `env`, 지식 소스의 `env`, MCP 헤더가 참조하는 변수 이름이다.
 *    백엔드와 지식 소스가 maskSecret 으로 알려 오는 값도 여기에 더한다.
 * 3. 프롬프트용 diff 파일을 작업 디렉터리에 쓴다.
 * 4. 켜진 에이전트의 profiles 를 모아 백엔드 레지스트리와 에이전트 실행기를 만든다. 쓸 수 있는 프로필이 하나도 없으면
 *    UserError(E_BACKEND_UNAVAILABLE). 메시지에 프로필마다 왜 쓸 수 없는지 적는다.
 * 5. 방식에 따라 runFullReview 또는 runRereview 를 돌린다. 전체 제한 시간(`limits.totalTimeoutMinutes`)을 건다.
 *    전체 리뷰에서 실행할 리뷰어가 하나도 없으면 (규칙으로도 오케스트레이터로도 고르지 못함) nothing_to_do 로 끝낸다.
 *    판정은 오케스트레이터가 하고, 코드가 설정과 사실에 맞춰 내린다 (verdict, proposedVerdict, verdictCap).
 *    흐름의 끝에서 게시할 글의 mermaid 다이어그램을 확인하고 그릴 수 없는 것을 고친다 (pipeline/diagrams.ts).
 * 6. 결과의 모든 문자열에서 시크릿을 지우고(redactDeep) 스키마로 다시 검증한 뒤 `result.json`, `report.md` 를 쓴다.
 *    가리개가 식별 필드(runId, botLogins, URL)를 지워 스키마가 깨졌으면 UserError(E_BUNDLE_INVALID).
 *    트랜스크립트는 실행기가 이미 썼다. 보고서를 잡 요약에 붙인다.
 * 7. 리뷰어(재리뷰면 재리뷰 에이전트)를 하나 이상 실행했는데 모두 실패했으면,
 *    결과물을 쓴 뒤 UserError(E_REVIEW_FAILED)를 던진다. 메시지에 실패 사유를 적는다.
 *    오케스트레이터(선별, 마무리)의 실패는 잡을 실패시키지 않는다. 결과가 partial 이 되거나 후보를 모두 실행한다.
 */
export async function runReview(deps: ReviewDeps, options: ReviewOptions): Promise<ReviewResult> {
  const { host, git } = deps;
  const startedAt = deps.now();
  const bundle = await readBundle(join(options.workDir, WORK_FILES.context));
  const { config } = bundle;

  const redactor = createRedactor(
    secretValuesFromEnv(host.env, [
      ...Object.values(config.backends).flatMap((profile) => profile.env),
      ...knowledgeEnvNames(config.knowledge.sources),
    ]),
  );
  const maskSecret = (value: string): void => {
    redactor.add(value);
    host.maskSecret(value);
  };
  const log = (message: string): void => host.info(redactor.redact(message));
  host.info(
    `리뷰 시작: ${bundle.repo.owner}/${bundle.repo.name}#${bundle.pr.number} ` +
      `(${bundle.mode}, 깊이 ${bundle.depth}, 회차 ${bundle.round}, 커밋 ${bundle.pr.headSha.slice(0, 7)})`,
  );

  const diffDir = join(options.workDir, WORK_FILES.diffDir);
  const resultDir = join(options.workDir, WORK_FILES.resultDir);
  // 같은 작업 디렉터리로 다시 돌릴 때 지난 실행의 파일이 섞이지 않게 한다.
  await rm(diffDir, { recursive: true, force: true });
  await rm(resultDir, { recursive: true, force: true });
  await mkdir(resultDir, { recursive: true });
  const { diff, incrementalDiff } = await writePromptDiffs(bundle, diffDir);

  const profiles = profilesInUse(agentsInUse(bundle));
  const tempDir = await mkdtemp(join(tmpdir(), 'code-review-backends-'));
  let registry: BackendRegistry | null = null;
  try {
    registry = await host.group('백엔드 준비', () =>
      createBackendRegistry({
        config,
        profiles,
        env: host.env,
        trustedConfigDir: bundle.trustedConfigDir,
        tempDir,
        log,
        maskSecret,
        ...(deps.builtins === undefined ? {} : { builtins: deps.builtins }),
      }),
    );
    assertUsable(registry, profiles);

    const controller = new AbortController();
    const totalMs = config.limits.totalTimeoutMinutes * 60_000;
    const deadline = deps.now().getTime() + totalMs;
    const timer = setTimeout(() => controller.abort(), totalMs);
    const runner = createAgentRunner({
      registry,
      config,
      repoDir: bundle.repoDir,
      readableDirs: [diffDir],
      transcriptsDir: join(resultDir, WORK_FILES.transcriptsDir),
      signal: controller.signal,
      log,
      redact: redactor.redact,
      now: () => deps.now().getTime(),
    });
    const flowDeps: FlowDeps = {
      runner,
      knowledge: createKnowledgeProvider({
        bundle,
        env: host.env,
        maskSecret,
        log,
        signal: controller.signal,
      }),
      readContent: (path, side) =>
        git.readFileAt(side === 'new' ? bundle.pr.headSha : bundle.pr.mergeBaseSha, path),
      diff,
      incrementalDiff,
      checkDiagram: deps.checkDiagram ?? createMermaidChecker(),
      signal: controller.signal,
      remainingMs: () => deadline - deps.now().getTime(),
      log,
      redact: redactor.redact,
    };
    let flow: Awaited<ReturnType<typeof runFullReview>>;
    try {
      flow = await host.group(bundle.mode === 'full' ? '전체 리뷰' : '재리뷰', () =>
        bundle.mode === 'full' ? runFullReview(bundle, flowDeps) : runRereview(bundle, flowDeps),
      );
    } finally {
      clearTimeout(timer);
    }
    if (flow.kind === 'nothing_to_do') return { status: 'nothing_to_do', message: flow.message };

    const records = runner.records();
    const result = parseRedacted(
      redactor.redactDeep(
        ResultBundleSchema.parse({
          schemaVersion: BUNDLE_SCHEMA_VERSION,
          runId: options.runId,
          createdAt: deps.now().toISOString(),
          repo: bundle.repo,
          pr: {
            number: bundle.pr.number,
            nodeId: bundle.pr.nodeId,
            url: bundle.pr.url,
            headSha: bundle.pr.headSha,
          },
          mode: bundle.mode,
          depth: bundle.depth,
          round: bundle.round,
          ...flow.outcome,
          agents: records,
          durationMs: Math.max(0, deps.now().getTime() - startedAt.getTime()),
          botLogins: bundle.botLogins,
        } satisfies ResultBundle),
      ),
    );
    const report = renderReport(result);
    await writeFile(
      join(resultDir, WORK_FILES.result),
      `${JSON.stringify(result, null, 2)}\n`,
      'utf8',
    );
    await writeFile(join(resultDir, WORK_FILES.report), report, 'utf8');
    await host.appendSummary(report);
    const posted = result.findings.filter((finding) => finding.disposition !== 'dropped').length;
    host.info(
      `결과: ${result.status}, 오케스트레이터 판정 ${result.proposedVerdict ?? '없음'}, 게시 판정 ${result.verdict}, 남은 지적 ${posted}건 / 전체 ${result.findings.length}건. ${resultDir}`,
    );

    if (flow.reviewersRun >= 1 && flow.reviewersSucceeded === 0) {
      // 실행마다 적는다. 에이전트마다 마지막 기록만 적으면 보충 실행의 사유만 남고 첫 실행의 사유가 빠진다.
      const reasons = failedReviewRuns(result.agents)
        .map((record) => `${record.label}: ${failureReason(record)}`)
        .join('; ');
      throw new UserError(
        'E_REVIEW_FAILED',
        `리뷰어가 모두 실패해 게시할 결과가 없습니다 (${reasons}). ` +
          `보고서(${join(resultDir, WORK_FILES.report)})와 트랜스크립트에서 원인을 확인하세요.`,
      );
    }
    return { status: 'reviewed', result, resultDir };
  } finally {
    await registry?.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function readBundle(path: string): Promise<ContextBundle> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new UserError(
      'E_BUNDLE_INVALID',
      `${path} 를 읽지 못했습니다. 같은 잡에서 prepare 를 먼저 돌리고 같은 work-dir 를 주세요.`,
      { cause: error },
    );
  }
  const parsed = ContextBundleSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.map(String).join('.') || '(최상위)'}: ${issue.message}`)
      .join('; ');
    throw new UserError(
      'E_BUNDLE_INVALID',
      `${path} 가 형식에 맞지 않습니다 (${issues}). 같은 버전의 액션으로 prepare 를 다시 돌리세요.`,
    );
  }
  return parsed.data;
}

/**
 * 시크릿을 지운 결과를 다시 검증한다. 어떤 환경변수의 값이 결과의 식별자와 같으면 가리개가 그것을 지워 스키마가 깨진다.
 * 메시지에는 필드 경로만 적는다 (값은 시크릿일 수 있다).
 */
function parseRedacted(value: ResultBundle): ResultBundle {
  const parsed = ResultBundleSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const fields = [
    ...new Set(parsed.error.issues.map((issue) => issue.path.map(String).join('.') || '(최상위)')),
  ].slice(0, 5);
  throw new UserError(
    'E_BUNDLE_INVALID',
    `시크릿을 지운 결과가 형식에 맞지 않습니다 (${fields.join(', ')}). ` +
      '어떤 환경변수의 값이 결과의 식별자(실행 ID, 봇 계정, 주소)와 같아서 지워졌습니다. ' +
      '그 값을 가진 시크릿 환경변수를 이 스텝에서 빼거나 값을 바꾸세요.',
  );
}

/** 프롬프트용 diff 를 만들고 파일로 쓴다. 재리뷰면 지난 리뷰 이후의 변경도 따로 만든다. */
async function writePromptDiffs(
  bundle: ContextBundle,
  diffDir: string,
): Promise<{ diff: PromptDiff; incrementalDiff: PromptDiff | null }> {
  const maxBytes = bundle.config.limits.promptDiffBytes;
  const full = buildPromptDiff(bundle.files, { maxBytes, diffDir });
  const incremental = bundle.previous.incremental;
  const partial =
    bundle.mode === 'rereview' && incremental?.status === 'ok'
      ? buildPromptDiff(incremental.files, { maxBytes, diffDir: join(diffDir, 'incremental') })
      : null;
  for (const { file, content } of [...full.writes, ...(partial?.writes ?? [])]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  }
  await mkdir(diffDir, { recursive: true });
  return { diff: full.diff, incrementalDiff: partial?.diff ?? null };
}

/** 쓰일 프로필 중 쓸 수 있는 것이 하나도 없으면 프로필마다 사유를 적어 멈춘다. */
function assertUsable(registry: BackendRegistry, profiles: readonly string[]): void {
  if (registry.isUsable(profiles)) return;
  const blockedBy = new Map<string, BlockedState>();
  for (const profile of profiles) {
    const blocked = registry.blocked(profile);
    if (blocked !== null) blockedBy.set(profile, blocked);
  }
  const lines = [...blockedBy].map(
    ([profile, blocked]) => `- ${profile}: ${blocked.reason}: ${blocked.message}`,
  );
  const reasons = [...blockedBy.values()].map((blocked) => blocked.reason);
  throw new UserError(
    'E_BACKEND_UNAVAILABLE',
    `쓸 수 있는 백엔드 프로필이 없습니다.\n${lines.join('\n')}\n${unusableGuidance(reasons)}`,
  );
}
