import { threadsToRecheck } from '../core/plan.ts';
import { isStrictMust, settlePrevious, unresolvedPreviousMust } from '../core/previous.ts';
import { MetaReviewOutputSchema, RereviewOutputSchema } from '../core/schema/agent-io.ts';
import type { ContextBundle, PreviousOutcome } from '../core/schema/bundle.ts';
import type { AgentSummary } from '../core/summary.ts';
import { applyLimits, type ReviewerFindings } from '../core/synth.ts';
import { catchUp } from './catch-up.ts';
import { requiredReading, unreadDiffFiles } from './coverage.ts';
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
import {
  buildMetaReviewPrompt,
  buildRereviewCatchUpPrompt,
  buildRereviewPrompt,
} from './prompt.ts';

/**
 * 재리뷰. 끝나지 않은 이전 지적의 판정과, 지난 리뷰 이후 변경의 새 지적을 에이전트 하나가 낸다.
 * 끝나지 않은 지적은 열린 스레드와, 작성자가 스스로 닫은 must(버그) 스레드다 (core/previous.ts 의 isPending).
 * 판정은 settlePrevious 가 받아들이고, 새 지적은 줄 대조 뒤 오케스트레이터의 마무리를 거친다.
 * 재리뷰 에이전트가 읽지 않은 변경은 보충 리뷰로 메운다 (catch-up.ts). 성공한 보충 실행이 맡은 스레드의 판정은
 * 그 실행의 것만 쓴다 (첫 실행은 그 파일을 읽지 않고 판정했다). 그 실행이 판정을 빠뜨렸으면 미해결로 남는다.
 * 재리뷰 에이전트가 실패하면 마무리를 돌리지 않는다. 판정은 settleVerdict 가 대신 정한다
 * (막는 지적이 있으면 수정 요청이 유지된다).
 * 설계는 docs/design/architecture.md 5.2 절이다.
 */
export async function runRereview(bundle: ContextBundle, deps: FlowDeps): Promise<FlowResult> {
  const { runner, log } = deps;
  const agent = enabledAgent(bundle, 'rereview');
  if (agent === null) {
    return {
      kind: 'nothing_to_do',
      message: '재리뷰 에이전트(rereview)가 꺼져 있어 재리뷰를 하지 않습니다.',
    };
  }

  const threads = threadsToRecheck(bundle.previous.threads, bundle.pr.author);
  const incrementalOk = bundle.previous.incremental?.status === 'ok';
  const meta = enabledAgent(bundle, 'meta-review');
  const runMeta = meta !== null && bundle.config.rereview.metaReviewRounds.includes(bundle.round);
  log(
    `재리뷰 계획 (회차 ${bundle.round}): 다시 볼 이전 지적 ${threads.length}건, ` +
      `증분 diff ${incrementalOk ? '있음' : '없음'}, 메타 리뷰 ${runMeta ? '실행' : '안 함'}`,
  );

  const knowledge = await deps.knowledge.forAgent(agent.name);
  const [outcome, metaOutcome] = await Promise.all([
    runner.run({
      agent,
      label: 'rereview',
      ...buildRereviewPrompt({
        agent,
        bundle,
        threads,
        diff: deps.diff,
        incremental: incrementalOk ? deps.incrementalDiff : null,
        knowledge,
      }),
      schema: RereviewOutputSchema,
      mcpServers: knowledge.mcpServers,
      deep: false,
    }),
    meta !== null && runMeta
      ? runner.run({
          agent: meta,
          label: 'meta-review',
          ...buildMetaReviewPrompt({ agent: meta, bundle, diff: deps.diff }),
          schema: MetaReviewOutputSchema,
          mcpServers: [],
          deep: false,
        })
      : null,
  ]);

  // 재리뷰가 꼭 봐야 하는 것은 지난 리뷰 이후의 변경이다. 증분을 만들지 못했으면 PR 전체 diff 가 그 자리를 대신한다.
  const usedIncremental = incrementalOk && deps.incrementalDiff !== null;
  const given = usedIncremental && deps.incrementalDiff !== null ? deps.incrementalDiff : deps.diff;
  const sources =
    usedIncremental && bundle.previous.incremental !== null
      ? bundle.previous.incremental.files
      : bundle.files;

  let previous: PreviousOutcome[] = [];
  const summaries: AgentSummary[] = [];
  let built: Awaited<ReturnType<typeof anchorFindings>> = { findings: [], discarded: [] };
  let unreadDiffs: string[] = [];
  if (outcome.status === 'ok') {
    const output = outcome.output;
    log(
      `재리뷰: 성공 (${outcome.profile}), 판정 ${output.previous.length}건, 새 지적 ${output.findings.length}건, ${describeWork(outcome)}`,
    );
    summaries.push({
      agent: agent.name,
      summary: output.summary,
      humanReview: output.humanReview,
    });
    const outputs: ReviewerFindings[] = [
      {
        reviewer: agent.name,
        profile: outcome.profile,
        family: outcome.family,
        findings: output.findings,
      },
    ];

    // 같은 변경을 PR 전체 diff 쪽 파일로 읽은 것도 읽은 것이다 (coverage.ts 의 alsoVia).
    const unread = new Set(
      unreadDiffFiles({
        diff: given,
        toolInputs: outcome.toolInputs,
        alsoVia: usedIncremental ? [deps.diff] : [],
      }),
    );
    const missing = requiredReading(given, sources).filter((path) => unread.has(path));
    if (missing.length > 0) {
      log(`재리뷰가 봐야 하는 diff 파일 중 ${missing.length}개를 읽지 않았습니다.`);
    }

    // 보충 실행이 받은 스레드의 판정. 첫 실행의 판정보다 앞에 둔다 (settlePrevious 는 같은 ID 의 첫 판정을 쓴다).
    const caughtUpJudgements: typeof output.previous = [];
    // 성공한 보충 실행이 맡은 스레드. 이 스레드의 판정은 보충 실행의 것만 쓴다.
    const reassigned = new Set<string>();
    const caughtUp = new Set<string>();
    const threadsOf = (paths: readonly string[]) =>
      threads.filter((thread) => paths.includes(thread.path));
    const caught = await catchUp(deps, {
      bundle,
      agent,
      given,
      sources,
      missing,
      invocation: (chunk) => ({
        ...buildRereviewCatchUpPrompt({
          agent,
          bundle,
          threads: threadsOf(chunk.paths),
          diff: deps.diff,
          chunk,
          incremental: usedIncremental,
          knowledge,
        }),
        schema: RereviewOutputSchema,
        mcpServers: knowledge.mcpServers,
        deep: false,
      }),
      describe: (result) => `판정 ${result.previous.length}건, 새 지적 ${result.findings.length}건`,
    });
    for (const { chunk, outcome: caughtOutcome, read } of caught.results) {
      if (caughtOutcome.status !== 'ok') continue;
      for (const path of read) caughtUp.add(path);
      // 받지 않은 스레드의 판정은 버린다. 그 스레드의 파일을 이 실행은 맡지 않았다.
      const assigned = new Set(threadsOf(chunk.paths).map((thread) => thread.marker.id));
      for (const id of assigned) reassigned.add(id);
      caughtUpJudgements.push(
        ...caughtOutcome.output.previous.filter((item) => assigned.has(item.findingId)),
      );
      summaries.push({
        agent: agent.name,
        summary: caughtOutcome.output.summary,
        humanReview: caughtOutcome.output.humanReview,
      });
      outputs.push({
        reviewer: agent.name,
        profile: caughtOutcome.profile,
        family: caughtOutcome.family,
        findings: caughtOutcome.output.findings,
      });
    }
    unreadDiffs = missing.filter((path) => !caughtUp.has(path));
    if (caught.ran) log(`보충 리뷰 뒤 리뷰하지 못한 파일: ${unreadDiffs.length}개.`);

    previous = settlePrevious({
      threads,
      // 첫 실행은 그 파일을 읽지 않고 판정했다. 보충 실행이 맡은 스레드는 첫 실행의 판정을 쓰지 않는다.
      // 보충 실행이 판정을 빠뜨렸으면 미해결로 남는다 (settlePrevious 의 기본). 읽지 않고 낸 "해결됨"으로 스레드를 닫지 않는다.
      judgements: [
        ...caughtUpJudgements,
        ...output.previous.filter((item) => !reassigned.has(item.findingId)),
      ],
      changedPaths: changedSinceLastReview(bundle),
      strictMust: isStrictMust(bundle.config),
    });
    for (const item of previous) {
      log(`  ${item.findingId} [${item.severity}]: ${item.status}${item.settled ? ', 끝남' : ''}`);
    }
    built = await anchorFindings(bundle, deps, outputs);
  } else {
    log(`재리뷰: 실패 (${failureReason(outcome.record)})`);
  }
  let metaAdvice: string | null = null;
  if (metaOutcome !== null) {
    if (metaOutcome.status === 'ok') {
      const advice = metaOutcome.output.advice.trim();
      metaAdvice = advice === '' ? null : advice;
      log(`메타 리뷰: 성공, 제안 ${metaAdvice === null ? '없음' : '있음'}`);
    } else {
      log(`메타 리뷰: 실패 (${failureReason(metaOutcome.record)})`);
    }
  }

  const blockingPrevious = unresolvedPreviousMust(
    bundle.previous.threads,
    previous,
    bundle.pr.author,
  ).map((thread) => thread.marker.id);
  const reviewersSucceeded = outcome.status === 'ok' ? 1 : 0;
  let finalize: FinalizeResult | null = null;
  if (reviewersSucceeded > 0) {
    // 이번 회차에 끝난 스레드는 게시 단계가 닫는다. 곧 닫힐 스레드의 중복이라며 새 지적을 버리지 않게 뺀다.
    const settled = new Set(previous.filter((item) => item.settled).map((item) => item.threadId));
    finalize = await finalizeReview(bundle, deps, {
      findings: built.findings,
      summaries,
      previous,
      existingThreads: existingThreadsFor(bundle, settled),
      selection: EMPTY_SELECTION,
      notes: collectNotes({
        bundle,
        deps,
        records: runner.records(),
        selectionFallback: null,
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
        selection: EMPTY_SELECTION,
        selectionFallback: null,
        unreadDiffs,
        previous,
        discarded: built.discarded,
        metaAdvice,
        reviewersSucceeded,
        blockingPrevious,
      }),
    ),
    reviewersRun: 1,
    reviewersSucceeded,
  };
}

const EMPTY_SELECTION = { selected: [], skipped: [] };

/**
 * 지난 리뷰 이후 바뀐 파일의 경로 (이름을 바꾼 파일은 옛 경로도). 증분을 만들지 못했거나 목록이 잘렸으면 null.
 * 끝나지 않은 스레드에 답글을 달지 정하는 데 쓴다 (previous.ts 의 shouldReply).
 */
function changedSinceLastReview(bundle: ContextBundle): ReadonlySet<string> | null {
  const incremental = bundle.previous.incremental;
  if (incremental === null || incremental.status !== 'ok' || incremental.truncated) return null;
  return new Set(
    incremental.files.flatMap((file) =>
      file.previousPath === null ? [file.path] : [file.path, file.previousPath],
    ),
  );
}
