import { applySelection, planReviewers } from '../core/plan.ts';
import { unresolvedPreviousMust } from '../core/previous.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import { ReviewerOutputSchema, SelectionOutputSchema } from '../core/schema/agent-io.ts';
import type { ContextBundle, ResultBundle, ReviewerSelection } from '../core/schema/bundle.ts';
import type { AgentSummary } from '../core/summary.ts';
import { applyLimits, type ReviewerFindings } from '../core/synth.ts';
import { catchUp } from './catch-up.ts';
import { readable, requiredReading, unreadDiffFiles } from './coverage.ts';
import { settleDiagrams } from './diagrams.ts';
import {
  anchorFindings,
  collectNotes,
  concludeReview,
  describeWork,
  enabledAgent,
  existingThreadsFor,
  type FinalizeResult,
  type FlowDeps,
  type FlowResult,
  failureReason,
  finalizeReview,
} from './flow.ts';
import { buildReviewerCatchUpPrompt, buildReviewerPrompt, buildSelectPrompt } from './prompt.ts';

export type { FlowDeps, FlowOutcome, FlowResult } from './flow.ts';

type PreparedReviewer = {
  agent: AgentDefinition;
  knowledge: Awaited<ReturnType<FlowDeps['knowledge']['forAgent']>>;
};

/**
 * 전체 리뷰. 계획 → 오케스트레이터 선별 → 리뷰어 병렬 실행 → 줄 대조 → 오케스트레이터 마무리 → 판정.
 *
 * - 선별은 규칙(always, paths, labels)으로 정해지지 않은 후보가 있을 때만 돈다. light 깊이에는 후보가 없다.
 *   선별이 실패하면 후보를 모두 실행한다 (partial 로 치지 않는다).
 * - 전체를 보는 리뷰어(주인)가 읽지 않은 파일은 보충 리뷰로 메운다 (catch-up.ts). 줄 대조는 그 뒤에 한 번 한다.
 * - 마무리는 성공한 리뷰어가 하나라도 있을 때만 돈다. 지적이 없어도 돈다 (요약과 판정).
 * 설계는 docs/design/architecture.md 5.1 절이다.
 */
export async function runFullReview(bundle: ContextBundle, deps: FlowDeps): Promise<FlowResult> {
  const { runner, log } = deps;
  const plan = planReviewers(bundle);
  log(
    `리뷰 계획 (깊이 ${bundle.depth}): 확정 ${names(plan.selected.map((item) => item.agent))} / 후보 ${names(plan.candidates)}`,
  );
  for (const { name, reason } of plan.skipped) log(`  실행하지 않음: ${name} (${reason})`);

  const selected: ReviewerSelection[] = plan.selected.map(({ agent, by, reason }) => ({
    name: agent.name,
    by,
    reason,
  }));
  const skipped: ResultBundle['selection']['skipped'] = [...plan.skipped];
  const fixed: AgentDefinition[] = plan.selected.map((item) => item.agent);

  const required = requiredReading(deps.diff, bundle.files);
  const readBy = (toolInputs: readonly string[]): string[] => {
    const unread = new Set(unreadDiffFiles({ diff: deps.diff, toolInputs }));
    return required.filter((path) => !unread.has(path));
  };
  const runReviewer = async ({ agent, knowledge: agentKnowledge }: PreparedReviewer) => {
    const outcome = await runner.run({
      agent,
      label: agent.name,
      ...buildReviewerPrompt({ agent, bundle, diff: deps.diff, knowledge: agentKnowledge }),
      schema: ReviewerOutputSchema,
      mcpServers: agentKnowledge.mcpServers,
      deep: false,
    });
    const read = outcome.status === 'ok' ? readBy(outcome.toolInputs) : [];
    // 리뷰어마다 얼마나 읽는지를 로그로 남긴다.
    const coverage = required.length > 0 ? `, diff ${read.length}/${required.length}개 읽음` : '';
    log(
      outcome.status === 'ok'
        ? `  ${agent.name}: 성공 (${outcome.profile}), 지적 ${outcome.output.findings.length}건, ${describeWork(outcome)}${coverage}`
        : `  ${agent.name}: 실패 (${failureReason(outcome.record)})`,
    );
    return { agent, outcome, read };
  };

  // 확정 리뷰어는 선별을 기다리지 않는다. 선별은 후보만 고르고, 확정 리뷰어의 프롬프트는 선별과 상관없다.
  // 선별을 먼저 부른다. 실행기의 자리(limits.concurrency)를 먼저 잡아, 확정 리뷰어 때문에 선별이 밀리지 않게 한다.
  const selecting =
    plan.candidates.length > 0
      ? selectReviewers(bundle, deps, {
          fixed: fixed.map((agent) => agent.name),
          candidates: plan.candidates,
        })
      : null;
  const running: Array<ReturnType<typeof runReviewer>> = [];
  const prepared: PreparedReviewer[] = [];
  // 한쪽이 실패하면 다른 쪽이 리뷰어를 더 시작하지 않게 한다.
  let stopped = false;
  // 지식을 먼저 모은다. 필수 소스가 실패하면 그 리뷰어들을 부르기 전에 멈춘다.
  const startReviewers = async (agents: readonly AgentDefinition[], label: string) => {
    if (agents.length === 0) return;
    const ready = await Promise.all(
      agents.map(async (agent) => ({
        agent,
        knowledge: await deps.knowledge.forAgent(agent.name),
      })),
    );
    if (stopped) return;
    log(`리뷰어 실행: ${names(agents)}${label}`);
    prepared.push(...ready);
    const started = ready.map(runReviewer);
    // 먼저 시작한 쪽은 다른 쪽이 끝난 뒤에야 모아 본다. 그사이의 거부를 처리되지 않은 거부로 두지 않는다.
    // 원래 약속은 그대로 거부되므로 아래 Promise.all 이 예외를 받는다.
    for (const promise of started) promise.catch(() => {});
    running.push(...started);
  };

  const reviewers: AgentDefinition[] = [...fixed];
  let selectionFallback: string[] | null = null;
  // 확정 리뷰어의 시작과 선별 뒤의 시작은 서로 기다리지 않는다. 한쪽의 지식 모으기가 다른 쪽을 늦추지 않는다.
  const fixedStarted = startReviewers(fixed, selecting === null ? '' : ' (선별을 기다리지 않음)');
  const addedStarted =
    selecting === null
      ? Promise.resolve()
      : selecting.then(async (chosen) => {
          // 시작 순서(실행 기록의 순서)가 모델이 적은 순서에 따라 바뀌지 않게 이름 순서로 둔다.
          const added = (
            chosen === null ? [...plan.candidates] : chosen.chosen.map((item) => item.agent)
          ).sort((a, b) => compareText(a.name, b.name));
          if (chosen === null) {
            selectionFallback = plan.candidates.map((agent) => agent.name);
            selected.push(
              ...plan.candidates.map((agent) => ({
                name: agent.name,
                by: 'fallback' as const,
                reason: '',
              })),
            );
          } else {
            selected.push(
              ...chosen.chosen.map(({ agent, reason }) => ({
                name: agent.name,
                by: 'orchestrator' as const,
                reason,
              })),
            );
            skipped.push(
              ...chosen.notChosen.map((agent) => ({ name: agent.name, reason: 'not_selected' })),
            );
          }
          reviewers.push(...added);
          await startReviewers(added, '');
        });
  try {
    await Promise.all([fixedStarted, addedStarted]);
  } catch (error) {
    // 이미 돌던 리뷰어가 끝나기를 기다린 뒤 멈춘다. 버려 둔 실행이 잡을 붙잡지 않게 한다.
    stopped = true;
    await Promise.allSettled([fixedStarted, addedStarted]);
    await Promise.allSettled(running);
    throw error;
  }
  reviewers.sort((a, b) => compareText(a.name, b.name));
  const selection: ResultBundle['selection'] = {
    selected: selected.sort((a, b) => compareText(a.name, b.name)),
    skipped: skipped.sort((a, b) => compareText(a.name, b.name)),
  };

  if (reviewers.length === 0) {
    return {
      kind: 'nothing_to_do',
      message:
        '실행할 리뷰어가 없습니다. 규칙에 맞는 리뷰어가 없고 오케스트레이터도 고르지 않았습니다.',
    };
  }

  // 시작한 순서와 상관없이 이름 순서로 모은다. 지적과 요약의 순서가 실행마다 같다.
  const outcomes = (await Promise.all(running)).sort((a, b) =>
    compareText(a.agent.name, b.agent.name),
  );

  const outputs: ReviewerFindings[] = [];
  const summaries: AgentSummary[] = [];
  for (const { agent, outcome } of outcomes) {
    if (outcome.status !== 'ok') continue;
    outputs.push({
      reviewer: agent.name,
      profile: outcome.profile,
      family: outcome.family,
      findings: outcome.output.findings,
    });
    summaries.push({
      agent: agent.name,
      summary: outcome.output.summary,
      humanReview: outcome.output.humanReview,
    });
  }

  // 주인: 전체를 보는 리뷰어. 읽었는지는 주인을 기준으로 본다. 전문 리뷰어가 자기 관점으로 훑은 것은 리뷰가 아니다.
  // 내장 knowledge 는 always 지만 팀 규칙에 비추어 보는 전문 리뷰어라 주인이 아니다.
  const owners = reviewers.filter((agent) => agent.activation.always && !agent.requiresKnowledge);
  const ownerNames = new Set(owners.map((agent) => agent.name));
  const succeeded = outcomes.filter((item) => item.outcome.status === 'ok');
  const succeededOwners = succeeded.filter((item) => ownerNames.has(item.agent.name));
  const seen = new Set(
    (owners.length > 0 ? succeededOwners : succeeded).flatMap((item) => item.read),
  );
  // 주인이 모두 실패했으면 그 관점의 리뷰가 통째로 빠졌다. 프롬프트에 넣었던 파일도 주인은 보지 못했다.
  const missing =
    owners.length > 0 && succeededOwners.length === 0
      ? reviewTargets(deps.diff, bundle.files)
      : required.filter((path) => !seen.has(path));
  if (deps.diff.files.length > 0) {
    const listed = new Set(deps.diff.files.map((item) => item.path));
    // 성공한 리뷰어도 없고 보충을 맡을 주인도 없으면 셀 것이 없다. 실패 알림으로 충분하다.
    // 주인이 있으면 성공한 리뷰어가 없어도 센다. 그 파일들을 보충 리뷰가 맡는다.
    const uncounted = outputs.length === 0 && owners.length === 0;
    const unreadCount = uncounted ? 0 : missing.filter((path) => listed.has(path)).length;
    log(
      `diff 파일 ${deps.diff.files.length}개 중 읽지 않은 것: ${unreadCount}개${uncounted ? ' (성공한 리뷰어가 없어 세지 않음)' : ''}.`,
    );
  }

  // 보충 리뷰: 주인이 읽지 않은 파일의 diff 를 프롬프트에 넣어 주인에게 다시 맡긴다.
  const caughtUp = new Set<string>();
  let ownerSucceeded = succeededOwners.length > 0;
  let ranCatchUp = false;
  const catchUpAgent = succeededOwners[0]?.agent ?? owners[0];
  if (catchUpAgent !== undefined) {
    const agentKnowledge =
      prepared.find((item) => item.agent.name === catchUpAgent.name)?.knowledge ??
      (await deps.knowledge.forAgent(catchUpAgent.name));
    const caught = await catchUp(deps, {
      bundle,
      agent: catchUpAgent,
      given: deps.diff,
      sources: bundle.files,
      missing,
      invocation: (chunk) => ({
        ...buildReviewerCatchUpPrompt({
          agent: catchUpAgent,
          bundle,
          diff: deps.diff,
          chunk,
          knowledge: agentKnowledge,
        }),
        schema: ReviewerOutputSchema,
        mcpServers: agentKnowledge.mcpServers,
        deep: false,
      }),
      describe: (output) => `지적 ${output.findings.length}건`,
    });
    ranCatchUp = caught.ran;
    for (const { outcome, read } of caught.results) {
      if (outcome.status !== 'ok') continue;
      ownerSucceeded = true;
      for (const path of read) caughtUp.add(path);
      outputs.push({
        reviewer: catchUpAgent.name,
        profile: outcome.profile,
        family: outcome.family,
        findings: outcome.output.findings,
      });
      summaries.push({
        agent: catchUpAgent.name,
        summary: outcome.output.summary,
        humanReview: outcome.output.humanReview,
      });
    }
  }

  const built = await anchorFindings(bundle, deps, outputs);

  // 리뷰하지 못한 파일. 성공한 실행이 없으면 잡이 실패한다. 주인이 끝내 성공하지 못했으면 리뷰어 실패 알림이 그 사실을 말한다.
  // 어느 쪽이든 파일을 다 늘어놓지 않는다.
  const unreadDiffs =
    outputs.length === 0 || (owners.length > 0 && !ownerSucceeded)
      ? []
      : missing.filter((path) => !caughtUp.has(path));
  if (ranCatchUp) log(`보충 리뷰 뒤 리뷰하지 못한 파일: ${unreadDiffs.length}개.`);
  const reviewersSucceeded = new Set(outputs.map((output) => output.reviewer)).size;

  // 전체 리뷰는 이전 지적을 판정하지 않는다. 끝나지 않은 이전 must 는 사람이 닫을 때까지 막는다.
  const blockingPrevious = unresolvedPreviousMust(
    bundle.previous.threads,
    [],
    bundle.pr.author,
  ).map((thread) => thread.marker.id);
  let finalize: FinalizeResult | null = null;
  if (reviewersSucceeded > 0) {
    finalize = await finalizeReview(bundle, deps, {
      findings: built.findings,
      summaries,
      previous: [],
      existingThreads: existingThreadsFor(bundle),
      selection,
      notes: collectNotes({
        bundle,
        deps,
        records: runner.records(),
        selectionFallback,
        unreadDiffs,
        finalize: null,
      }),
      blockingPrevious,
    });
  }

  return {
    kind: 'reviewed',
    outcome: await settleDiagrams(
      bundle,
      deps,
      concludeReview(bundle, deps, {
        findings: finalize?.findings ?? applyLimits(built.findings, bundle.config),
        finalize,
        summaries,
        selection,
        selectionFallback,
        unreadDiffs,
        previous: [],
        discarded: built.discarded,
        metaAdvice: null,
        reviewersSucceeded,
        blockingPrevious,
      }),
    ),
    reviewersRun: reviewers.length,
    reviewersSucceeded,
  };
}

/**
 * 오케스트레이터의 선별을 돌린다. 실패하면 null 이다 (부르는 쪽이 후보를 모두 실행한다).
 * 고른 리뷰어와 이유를 로그에 남긴다.
 */
async function selectReviewers(
  bundle: ContextBundle,
  deps: FlowDeps,
  input: { fixed: readonly string[]; candidates: readonly AgentDefinition[] },
): Promise<ReturnType<typeof applySelection> | null> {
  const { log } = deps;
  const orchestrator = enabledAgent(bundle, 'orchestrator');
  if (orchestrator === null) {
    log('오케스트레이터 선별 실패 (오케스트레이터가 꺼져 있음). 후보를 모두 실행합니다.');
    return null;
  }
  const outcome = await deps.runner.run({
    agent: orchestrator,
    label: 'orchestrator-select',
    ...buildSelectPrompt({
      agent: orchestrator,
      bundle,
      selected: input.fixed,
      candidates: input.candidates,
    }),
    schema: SelectionOutputSchema,
    mcpServers: [],
    deep: false,
  });
  if (outcome.status !== 'ok') {
    log(`오케스트레이터 선별 실패 (${failureReason(outcome.record)}). 후보를 모두 실행합니다.`);
    return null;
  }
  const result = applySelection(
    input.candidates,
    outcome.output.selected.map(({ name, reason }) => ({ name, reason: reason.trim() })),
  );
  for (const { agent, reason } of result.chosen) {
    log(`  오케스트레이터 선택: ${agent.name} — ${reason}`);
  }
  log(
    result.chosen.length === 0
      ? '오케스트레이터: 추가로 고른 리뷰어 없음'
      : `오케스트레이터: ${names(result.chosen.map((item) => item.agent))} 를 더함 (${describeWork(outcome)})`,
  );
  return result;
}

/**
 * 리뷰 대상 파일 전부: 프롬프트에 넣지 않은 것과 넣은 것. 읽을 것이 없는 파일과 지운 파일은 뺀다.
 * 주인이 모두 실패했을 때 보충 리뷰가 맡는다.
 */
function reviewTargets(
  diff: FlowDeps['diff'],
  sources: Parameters<typeof requiredReading>[1],
): string[] {
  return readable(
    [...diff.files, ...diff.inlined].map((item) => item.path),
    sources,
  );
}

function names(agents: readonly AgentDefinition[]): string {
  return agents.length === 0 ? '없음' : agents.map((agent) => agent.name).join(', ');
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
