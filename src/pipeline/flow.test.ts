import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { renderAnnotatedDiff } from '../core/diff.ts';
import { UserError } from '../core/errors.ts';
import type {
  FinalizeOutput,
  MetaReviewOutput,
  RawFinding,
  RereviewOutput,
  ReviewerOutput,
  SelectionOutput,
} from '../core/schema/agent-io.ts';
import type { AgentRunRecord, ChangedFile, ContextBundle, Note } from '../core/schema/bundle.ts';
import type { RiskLevel } from '../core/schema/common.ts';
import type { ConfigInput } from '../core/schema/config.ts';
import { createMermaidChecker } from '../diagram/mermaid.ts';
import {
  makeAgent,
  makeChangedFile,
  makeChecks,
  makeConfig,
  makeContextBundle,
  makeDefaultAgents,
  makeFinalizeDecision,
  makeNormalizedFinding,
  makePreviousReview,
  makeRisk,
  makeThread,
} from '../testing/builders.ts';
import type { FlowDeps, FlowResult } from './flow.ts';
import { runFullReview } from './full.ts';
import type { KnowledgeProvider } from './knowledge.ts';
import { buildPromptDiff, NO_KNOWLEDGE, type PromptDiff } from './prompt.ts';
import { runRereview } from './rereview.ts';
import type { AgentInvocation, AgentOutcome, AgentRunner } from './types.ts';

/** 실제 파서. 다이어그램이 있는 테스트에서만 mermaid 를 읽는다. */
const checkDiagram = createMermaidChecker();

// ── 가짜 실행기 ───────────────────────────────────────────────────────────

/** 성공이면 출력, 실패면 'fail'. family 를 주면 그 계열로 성공한 것으로 친다. */
type Reply = { output: unknown; family?: string; toolInputs?: string[] } | 'fail';

type FakeRunner = AgentRunner & { invocations: Array<AgentInvocation<unknown>> };

/** label 과 프롬프트로 응답을 고르는 실행기. 응답이 없는 label 은 실패한다. */
function fakeRunner(reply: (label: string, prompt: string) => Reply | undefined): FakeRunner {
  const invocations: Array<AgentInvocation<unknown>> = [];
  const records: AgentRunRecord[] = [];
  return {
    invocations,
    async run<T>(invocation: AgentInvocation<T>): Promise<AgentOutcome<T>> {
      invocations.push(invocation as AgentInvocation<unknown>);
      const answer = reply(invocation.label, invocation.prompt) ?? 'fail';
      const family = answer === 'fail' ? null : (answer.family ?? 'claude');
      const record: AgentRunRecord = {
        agent: invocation.agent.name,
        role: invocation.agent.role,
        label: invocation.label,
        status: answer === 'fail' ? 'failed' : 'ok',
        profile: family,
        family,
        attempts: [
          {
            profile: family ?? 'claude',
            family: family ?? 'claude',
            status: answer === 'fail' ? 'failed' : 'ok',
            reason: answer === 'fail' ? 'rate_limited' : null,
            message: answer === 'fail' ? '한도 초과' : null,
            durationMs: 0,
          },
        ],
        durationMs: 0,
        usage: null,
      };
      records.push(record);
      if (answer === 'fail' || family === null) return { status: 'failed', record };
      return {
        status: 'ok',
        output: invocation.schema.parse(answer.output),
        profile: family,
        family,
        record,
        toolInputs: answer.toolInputs ?? [],
      };
    },
    records: () => [...records],
  };
}

const labels = (runner: FakeRunner): string[] =>
  runner.invocations.map((invocation) => invocation.label).sort();

const invocation = (runner: FakeRunner, label: string) =>
  runner.invocations.find((item) => item.label === label);

// ── 입력 ──────────────────────────────────────────────────────────────────

const CONTENT = [
  "import { charge } from './gateway';",
  'export function pay() {',
  '  let retries = 0;',
  '  while (true) {',
  '    retries += 1;',
  '    charge();',
  '  }',
  '}',
].join('\n');
const PATCH = `@@ -0,0 +1,8 @@\n${CONTENT.split('\n')
  .map((line) => `+${line}`)
  .join('\n')}`;

function bundleWith(overrides: Partial<ContextBundle> = {}, config: ConfigInput = {}) {
  return makeContextBundle({
    files: [makeChangedFile('src/pay.ts', { status: 'added', patch: PATCH })],
    agents: [...makeDefaultAgents(), makeAgent('security'), makeAgent('perf')],
    config: makeConfig(config),
    ...overrides,
  });
}

const APPROVING: ConfigInput = { verdict: { approve: true, requestChanges: true } };

function finding(overrides: Partial<RawFinding> = {}): RawFinding {
  return makeNormalizedFinding({
    title: '재시도에 상한이 없음',
    severity: 'should',
    path: 'src/pay.ts',
    startLine: 4,
    endLine: 4,
    quote: 'while (true) {',
    ...overrides,
  });
}

function reviewer(
  findings: RawFinding[] = [],
  summary = '요약',
  humanReview: string | null = null,
): Reply {
  const output: ReviewerOutput = { summary, findings, humanReview };
  return { output };
}

/** 그 응답을 내기까지 에이전트가 한 도구 호출의 입력을 붙인다. */
function withTools(reply: Reply, toolInputs: string[]): Reply {
  return reply === 'fail' ? reply : { ...reply, toolInputs };
}

function select(...names: string[]): Reply {
  const output: SelectionOutput = {
    selected: names.map((name) => ({ name, reason: `${name} 관점이 필요하다` })),
  };
  return { output };
}

/** 마무리 프롬프트의 지적 절에 나온 지적의 ID 와 제목 (pipeline/prompt.ts 의 findingsSection). */
type Listed = { id: string; title: string };

function listedFindings(prompt: string): Listed[] {
  const section = /\n## 지적[^\n]*\n([\s\S]*?)(?=\n## |$)/.exec(prompt)?.[1] ?? '';
  return section
    .split(/^### /m)
    .slice(1)
    .map((chunk) => ({
      id: /^(f_[0-9a-f]{12})/.exec(chunk)?.[1] ?? '',
      title: /^제목: (.*)$/m.exec(chunk)?.[1] ?? '',
    }));
}

/** 지적 파일을 읽은 오케스트레이터. 읽지 않고 답하면 그 항목은 쓰이지 않는다 (coverage.ts 의 readDecisions). */
const READ_PAY = ['{"file_path":"/repo/src/pay.ts"}'];

/**
 * 마무리 응답. decide 가 프롬프트의 지적으로 항목을 만든다. 기본은 모두 따로 받아들이고 분류는 should 다.
 * 판정과 humanReview 는 options 로 정한다.
 */
function finalizer(
  options: {
    decide?: (listed: Listed[]) => FinalizeOutput['findings'];
    verdict?: FinalizeOutput['verdict'];
    humanReview?: string | null;
    toolInputs?: string[];
    risk?: RiskLevel;
  } = {},
): (prompt: string) => Reply {
  return (prompt) => {
    const listed = listedFindings(prompt);
    const output: FinalizeOutput = {
      summary: '오케스트레이터 요약',
      findings: (options.decide ?? acceptAll('should'))(listed),
      verdict: options.verdict ?? 'comment',
      verdictReason: '판정 근거',
      risk: makeRisk(options.risk),
      humanReview: options.humanReview ?? null,
    };
    return { output, toolInputs: options.toolInputs ?? READ_PAY };
  };
}

function acceptAll(severity: FinalizeOutput['findings'][number]['severity']) {
  return (listed: Listed[]) =>
    listed.map(({ id }) => makeFinalizeDecision({ ids: [id], severity }));
}

function noKnowledge(notes: Note[] = []): KnowledgeProvider {
  return { forAgent: async () => NO_KNOWLEDGE, notes: () => notes };
}

function deps(runner: AgentRunner, overrides: Partial<FlowDeps> = {}): FlowDeps {
  return {
    runner,
    knowledge: noKnowledge(),
    readContent: async (path, side) => (path === 'src/pay.ts' && side === 'new' ? CONTENT : null),
    diff: { inline: '', inlined: [], files: [], removed: [], parts: [], excluded: [] },
    incrementalDiff: null,
    checkDiagram,
    signal: new AbortController().signal,
    remainingMs: () => Number.POSITIVE_INFINITY,
    log: () => {},
    redact: (text) => text,
    ...overrides,
  };
}

function reviewed(result: FlowResult) {
  assert.equal(result.kind, 'reviewed');
  if (result.kind !== 'reviewed') throw new Error('unreachable');
  return result;
}

const noteKinds = (result: FlowResult) => reviewed(result).outcome.notes.map((note) => note.kind);

/** 선별은 아무도 고르지 않고, 리뷰어는 지적 없이 끝나고, 마무리는 판정만 한다. */
function quiet(verdict: FinalizeOutput['verdict'] = 'approve') {
  const finalize = finalizer({ verdict });
  return (label: string, prompt: string): Reply | undefined => {
    if (label === 'orchestrator-select') return select();
    if (label === 'orchestrator-finalize') return finalize(prompt);
    return reviewer();
  };
}

// ── 전체 리뷰: 선별 ───────────────────────────────────────────────────────

describe('runFullReview 의 선별', () => {
  test('상시 리뷰어와 오케스트레이터가 고른 리뷰어가 돌고, 누가 왜 골랐는지 selection 에 남는다', async () => {
    const finalize = finalizer();
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select('security');
      if (label === 'orchestrator-finalize') return finalize(prompt);
      if (label === 'general') return reviewer([finding()], '일반 요약');
      if (label === 'security') return reviewer([], '보안 요약');
      return undefined;
    });
    const result = reviewed(await runFullReview(bundleWith(), deps(runner)));

    assert.deepEqual(labels(runner), [
      'general',
      'orchestrator-finalize',
      'orchestrator-select',
      'security',
    ]);
    assert.equal(result.reviewersRun, 2);
    assert.equal(result.reviewersSucceeded, 2);
    assert.deepEqual(result.outcome.selection, {
      selected: [
        { name: 'general', by: 'always', reason: '' },
        { name: 'security', by: 'orchestrator', reason: 'security 관점이 필요하다' },
      ],
      skipped: [{ name: 'perf', reason: 'not_selected' }],
    });
    assert.equal(result.outcome.overview, '오케스트레이터 요약');
    const [only] = result.outcome.findings;
    assert.equal(only?.anchor.kind === 'line' && only.anchor.startLine, 4);
    assert.equal(only?.disposition, 'inline');
    assert.equal(only?.verification.status, 'confirmed');
  });

  test('규칙으로 확정된 리뷰어는 경로나 라벨을 이유로 남기고, 선별에는 후보만 묻는다', async () => {
    const bundle = bundleWith({
      agents: [
        ...makeDefaultAgents(),
        makeAgent('database', {
          activation: { always: false, paths: ['src/**'], labels: [], when: '' },
        }),
        makeAgent('ui', {
          activation: { always: false, paths: [], labels: ['frontend'], when: '' },
        }),
        makeAgent('perf'),
        makeAgent('docs', { activation: { always: false, paths: [], labels: [], when: '' } }),
      ],
      pr: { ...makeContextBundle().pr, labels: ['Frontend'] },
    });
    const runner = fakeRunner(quiet());
    const result = reviewed(await runFullReview(bundle, deps(runner)));

    assert.deepEqual(result.outcome.selection, {
      selected: [
        { name: 'database', by: 'paths', reason: 'src/**' },
        { name: 'general', by: 'always', reason: '' },
        { name: 'ui', by: 'labels', reason: 'frontend' },
      ],
      skipped: [
        { name: 'docs', reason: 'no_rule_matched' },
        { name: 'perf', reason: 'not_selected' },
      ],
    });
    const prompt = invocation(runner, 'orchestrator-select')?.prompt ?? '';
    assert.match(prompt, /### `perf`/);
    assert.doesNotMatch(prompt, /### `database`/);
  });

  test('light 깊이에서는 선별을 돌리지 않고 상시 리뷰어만 돈다', async () => {
    const runner = fakeRunner(quiet());
    const result = reviewed(await runFullReview(bundleWith({ depth: 'light' }), deps(runner)));
    assert.deepEqual(labels(runner), ['general', 'orchestrator-finalize']);
    assert.deepEqual(result.outcome.selection.skipped, [
      { name: 'perf', reason: 'light_depth' },
      { name: 'security', reason: 'light_depth' },
    ]);
  });

  test('후보가 없으면 선별을 돌리지 않는다', async () => {
    const runner = fakeRunner(quiet());
    await runFullReview(bundleWith({ agents: makeDefaultAgents() }), deps(runner));
    assert.deepEqual(labels(runner), ['general', 'orchestrator-finalize']);
  });

  test('선별이 실패하면 후보를 모두 실행하고, 고른 방법은 fallback 이며 알림을 남긴다', async () => {
    const finalize = finalizer({ verdict: 'approve' });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-finalize') return finalize(prompt);
      if (label === 'orchestrator-select') return 'fail';
      return reviewer();
    });
    const result = reviewed(await runFullReview(bundleWith({}, APPROVING), deps(runner)));

    assert.deepEqual(labels(runner), [
      'general',
      'orchestrator-finalize',
      'orchestrator-select',
      'perf',
      'security',
    ]);
    assert.deepEqual(result.outcome.selection, {
      selected: [
        { name: 'general', by: 'always', reason: '' },
        { name: 'perf', by: 'fallback', reason: '' },
        { name: 'security', by: 'fallback', reason: '' },
      ],
      skipped: [],
    });
    assert.deepEqual(noteKinds(result), ['selection_fallback']);
    assert.equal(
      result.outcome.notes[0]?.message,
      '오케스트레이터가 리뷰어를 고르지 못해 후보를 모두 실행했습니다: perf, security.',
    );
    // 선별 실패는 partial 로 치지 않는다.
    assert.equal(result.outcome.status, 'complete');
    assert.equal(result.outcome.verdict, 'approve');
  });

  test('실행할 리뷰어가 없으면 nothing_to_do 다', async () => {
    const runner = fakeRunner(() => undefined);
    const bundle = bundleWith({
      agents: [makeAgent('general', { enabled: false }), makeAgent('orchestrator')],
    });
    const result = await runFullReview(bundle, deps(runner));
    assert.equal(result.kind, 'nothing_to_do');
    assert.deepEqual(runner.invocations, []);
  });

  test('오케스트레이터가 아무도 고르지 않고 상시 리뷰어도 없으면 nothing_to_do 다', async () => {
    const runner = fakeRunner((label) => (label === 'orchestrator-select' ? select() : undefined));
    const bundle = bundleWith({ agents: [makeAgent('security'), makeAgent('orchestrator')] });
    const result = await runFullReview(bundle, deps(runner));
    assert.equal(result.kind, 'nothing_to_do');
    assert.deepEqual(labels(runner), ['orchestrator-select']);
  });

  test('확정 리뷰어는 선별이 끝나기를 기다리지 않는다. 선별이 먼저 자리를 잡는다', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' ? select('security') : quiet()(label, prompt),
    );
    const started: string[] = [];
    const runner: AgentRunner = {
      async run(invocation) {
        started.push(invocation.label);
        if (invocation.label === 'orchestrator-select') await gate;
        return base.run(invocation);
      },
      records: base.records,
    };
    const lines: string[] = [];
    const pending = runFullReview(bundleWith(), deps(runner, { log: (line) => lines.push(line) }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['orchestrator-select', 'general']);
    release();
    const result = reviewed(await pending);
    assert.deepEqual(started.slice(0, 3), ['orchestrator-select', 'general', 'security']);
    assert.deepEqual(
      lines.filter((line) => line.startsWith('리뷰어 실행')),
      ['리뷰어 실행: general (선별을 기다리지 않음)', '리뷰어 실행: security'],
    );
    // 늦게 시작한 리뷰어도 이름 순서로 모인다.
    assert.deepEqual(
      result.outcome.selection.selected.map((item) => item.name),
      ['general', 'security'],
    );
  });

  test('선별을 기다리는 동안 확정 리뷰어가 예외를 던져도 처리되지 않은 거부가 되지 않고 리뷰가 그 예외로 끝난다', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' ? select('security') : quiet()(label, prompt),
    );
    const runner: AgentRunner = {
      async run(invocation) {
        if (invocation.label === 'orchestrator-select') await gate;
        if (invocation.label === 'general') throw new Error('계약 밖의 예외');
        return base.run(invocation);
      },
      records: base.records,
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = runFullReview(bundleWith(), deps(runner));
      // general 의 거부가 관찰되지 않은 채 한 바퀴 돈다.
      await new Promise((resolve) => setTimeout(resolve, 10));
      release();
      await assert.rejects(pending, /계약 밖의 예외/);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('고른 리뷰어는 확정 리뷰어의 지식 모으기를 기다리지 않는다', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' ? select('security') : quiet()(label, prompt),
    );
    const knowledge: KnowledgeProvider = {
      async forAgent(name) {
        if (name === 'general') await gate;
        return NO_KNOWLEDGE;
      },
      notes: () => [],
    };
    const pending = runFullReview(bundleWith(), deps(runner, { knowledge }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      runner.invocations.map((item) => item.label),
      ['orchestrator-select', 'security'],
    );
    release();
    reviewed(await pending);
  });

  test('고른 리뷰어의 필수 지식 소스가 실패하면, 돌던 확정 리뷰어가 끝난 뒤 멈춘다', async () => {
    const finished: string[] = [];
    const base = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' ? select('security') : quiet()(label, prompt),
    );
    const runner: AgentRunner = {
      async run(invocation) {
        const outcome = await base.run(invocation);
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished.push(invocation.label);
        return outcome;
      },
      records: base.records,
    };
    const knowledge: KnowledgeProvider = {
      async forAgent(name) {
        if (name === 'security') throw new UserError('E_EXTENSION_INVALID', '필수 소스 실패');
        return NO_KNOWLEDGE;
      },
      notes: () => [],
    };
    await assert.rejects(
      runFullReview(bundleWith(), deps(runner, { knowledge })),
      /필수 소스 실패/,
    );
    assert.deepEqual(finished.sort(), ['general', 'orchestrator-select']);
  });

  test('선별 결과를 로그에 남긴다', async () => {
    const lines: string[] = [];
    const picked = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' ? select('security', 'nobody') : quiet()(label, prompt),
    );
    await runFullReview(bundleWith(), deps(picked, { log: (line) => lines.push(line) }));
    assert.ok(
      lines.includes('  오케스트레이터 선택: security — security 관점이 필요하다'),
      lines.join('\n'),
    );
    assert.ok(
      lines.some((line) => line.startsWith('오케스트레이터: security 를 더함')),
      lines.join('\n'),
    );
    // 후보에 없는 이름은 버린다.
    assert.ok(!lines.some((line) => line.includes('nobody')));

    const none: string[] = [];
    await runFullReview(
      bundleWith(),
      deps(fakeRunner(quiet()), { log: (line) => none.push(line) }),
    );
    assert.ok(none.includes('오케스트레이터: 추가로 고른 리뷰어 없음'), none.join('\n'));
  });
});

// ── 전체 리뷰: 마무리와 판정 ─────────────────────────────────────────────

describe('runFullReview 의 마무리', () => {
  test('두 리뷰어의 지적을 마무리가 하나로 묶으면 하나만 게시되고 리뷰어가 합쳐진다', async () => {
    const finalize = finalizer({
      decide: (listed) => [
        makeFinalizeDecision({ ids: listed.map((item) => item.id), severity: 'should' }),
      ],
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select('security');
      if (label === 'orchestrator-finalize') return finalize(prompt);
      if (label === 'general') return reviewer([finding()]);
      if (label === 'security') {
        return reviewer([finding({ title: '루프가 끝나지 않음', category: 'security' })]);
      }
      return undefined;
    });
    const result = reviewed(await runFullReview(bundleWith(), deps(runner)));

    const kept = result.outcome.findings.filter((item) => item.disposition !== 'dropped');
    const dropped = result.outcome.findings.filter((item) => item.disposition === 'dropped');
    assert.equal(kept.length, 1);
    assert.deepEqual(kept[0]?.sources, [kept[0]?.reviewer, dropped[0]?.reviewer]);
    assert.equal(dropped[0]?.dispositionReason, 'duplicate');
    assert.equal(dropped[0]?.duplicateOf, kept[0]?.id);
  });

  test('체크리스트의 필수 항목이 거짓인 지적은 버려진다', async () => {
    const finalize = finalizer({
      decide: (listed) =>
        listed.map(({ id }) =>
          makeFinalizeDecision({
            ids: [id],
            severity: 'should',
            checks: makeChecks({ unguarded: false }),
            note: '호출하는 쪽에서 이미 막는다',
          }),
        ),
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select();
      if (label === 'orchestrator-finalize') return finalize(prompt);
      return reviewer(label === 'general' ? [finding()] : []);
    });
    const lines: string[] = [];
    const result = reviewed(
      await runFullReview(bundleWith(), deps(runner, { log: (line) => lines.push(line) })),
    );

    const [only] = result.outcome.findings;
    assert.equal(only?.disposition, 'dropped');
    assert.equal(only?.dispositionReason, 'check_failed');
    assert.deepEqual(only?.failedChecks, ['unguarded']);
    assert.equal(only?.verification.status, 'refuted');
    assert.equal(result.outcome.status, 'complete');
    assert.ok(
      lines.includes(
        '마무리: 성공 (claude), 지적 1건 → 게시 0건, 체크 실패 1건 (unguarded), 도구 호출 1회, 0초',
      ),
      lines.join('\n'),
    );
    assert.ok(
      lines.includes(`  ${only?.id} 버림: check_failed (unguarded) — 호출하는 쪽에서 이미 막는다`),
      lines.join('\n'),
    );
  });

  test('마무리가 실패하면 줄이 겹치는 지적만 합쳐 그대로 싣고, partial 이며 판정은 코드가 대신 정한다', async () => {
    const runner = fakeRunner((label) => {
      if (label === 'orchestrator-select') return select('security');
      if (label === 'orchestrator-finalize') return 'fail';
      if (label === 'general') return reviewer([finding()]);
      if (label === 'security') {
        return reviewer([
          finding({ title: '루프가 끝나지 않음' }),
          finding({
            title: 'import 가 쓰이지 않음',
            startLine: 1,
            endLine: 1,
            quote: "import { charge } from './gateway';",
          }),
        ]);
      }
      return undefined;
    });
    const result = reviewed(await runFullReview(bundleWith({}, APPROVING), deps(runner)));

    const kept = result.outcome.findings.filter((item) => item.disposition !== 'dropped');
    const dropped = result.outcome.findings.filter((item) => item.disposition === 'dropped');
    assert.equal(kept.length, 2);
    assert.deepEqual(
      dropped.map((item) => item.dispositionReason),
      ['duplicate'],
    );
    assert.ok(result.outcome.findings.every((item) => item.verification.status === 'skipped'));
    assert.equal(result.outcome.status, 'partial');
    assert.deepEqual(noteKinds(result), ['finalize_incomplete']);
    assert.equal(
      result.outcome.notes[0]?.message,
      '지적 재확인에 실패해 줄이 겹치는 지적만 하나로 합침.',
    );
    // 막는 지적(must)이 없으므로 수정 요청이 켜져 있어도 코멘트다.
    assert.equal(result.outcome.proposedVerdict, null);
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'no_decision');
    assert.equal(result.outcome.verdictReason, '');
    assert.equal(result.outcome.overview, '요약');
  });

  test('마무리가 지적 하나를 빠뜨리면 그 지적은 확인 없이 남고 partial 이다', async () => {
    const finalize = finalizer({
      verdict: 'approve',
      decide: (listed) =>
        listed
          .filter((item) => item.title !== '빠뜨린 지적')
          .map(({ id }) => makeFinalizeDecision({ ids: [id], severity: 'should' })),
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select();
      if (label === 'orchestrator-finalize') return finalize(prompt);
      if (label === 'general') {
        return reviewer([
          finding(),
          finding({
            title: '빠뜨린 지적',
            startLine: 1,
            endLine: 1,
            quote: "import { charge } from './gateway';",
          }),
        ]);
      }
      return reviewer();
    });
    const result = reviewed(await runFullReview(bundleWith({}, APPROVING), deps(runner)));

    const missed = result.outcome.findings.find((item) => item.title === '빠뜨린 지적');
    assert.equal(missed?.verification.status, 'skipped');
    assert.equal(missed?.disposition, 'inline');
    assert.equal(result.outcome.status, 'partial');
    assert.equal(
      result.outcome.notes.find((note) => note.kind === 'finalize_incomplete')?.message,
      '지적 1건은 재확인 없이 포함함.',
    );
    assert.equal(result.outcome.proposedVerdict, 'approve');
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'partial');
  });

  test('지적의 파일을 읽지 않고 답한 항목은 쓰지 않고, 그 지적은 다뤄지지 않은 채 남는다', async () => {
    const finalize = finalizer({
      toolInputs: ['{"pattern":"retries"}'],
      decide: (listed) =>
        listed.map(({ id }) =>
          makeFinalizeDecision({
            ids: [id],
            severity: 'should',
            checks: makeChecks({ codeMatches: false }),
          }),
        ),
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select();
      if (label === 'orchestrator-finalize') return finalize(prompt);
      return reviewer(label === 'general' ? [finding()] : []);
    });
    const lines: string[] = [];
    const result = reviewed(
      await runFullReview(bundleWith(), deps(runner, { log: (line) => lines.push(line) })),
    );

    const [only] = result.outcome.findings;
    assert.equal(only?.disposition, 'inline');
    assert.equal(only?.verification.status, 'skipped');
    assert.equal(only?.checks, null);
    assert.equal(result.outcome.status, 'partial');
    assert.ok(noteKinds(result).includes('finalize_incomplete'));
    assert.ok(
      lines.includes(`마무리: 파일을 읽지 않고 답한 항목 1건은 쓰지 않습니다 (${only?.id}).`),
      lines.join('\n'),
    );
  });

  test('성공한 리뷰어가 없으면 마무리를 돌리지 않는다', async () => {
    const runner = fakeRunner((label, prompt) =>
      label === 'orchestrator-select' || label === 'orchestrator-finalize'
        ? quiet()(label, prompt)
        : 'fail',
    );
    const result = reviewed(await runFullReview(bundleWith(), deps(runner)));
    assert.ok(!labels(runner).includes('orchestrator-finalize'));
    assert.equal(result.reviewersSucceeded, 0);
    assert.equal(result.outcome.status, 'partial');
    assert.deepEqual(noteKinds(result), ['partial_failure']);
    assert.equal(result.outcome.verdictCap, 'no_decision');
  });

  test('전체 제한 시간이 지났으면 마무리를 시작하지 않고 partial 이다', async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = fakeRunner((label, prompt) =>
      label === 'general' ? reviewer([finding()]) : quiet()(label, prompt),
    );
    const lines: string[] = [];
    const result = reviewed(
      await runFullReview(
        bundleWith(),
        deps(runner, { signal: controller.signal, log: (line) => lines.push(line) }),
      ),
    );
    assert.ok(!labels(runner).includes('orchestrator-finalize'));
    assert.equal(result.outcome.status, 'partial');
    assert.deepEqual(noteKinds(result), ['deadline', 'finalize_incomplete']);
    // 알림에는 사유를 적지 않는다. 사유는 로그에 남는다.
    assert.ok(!result.outcome.notes[1]?.message.includes('전체 제한 시간'));
    assert.ok(
      lines.some((line) => line.startsWith('마무리: 실패 (전체 제한 시간에 닿음)')),
      lines.join('\n'),
    );
    assert.equal(result.outcome.findings[0]?.disposition, 'inline');
  });

  test('마무리는 지적이 있을 때만 깊게 돈다. 선별과 리뷰어는 깊게 돌지 않는다', async () => {
    const withFinding = fakeRunner((label, prompt) =>
      label === 'general' ? reviewer([finding()]) : quiet()(label, prompt),
    );
    await runFullReview(bundleWith(), deps(withFinding));
    assert.deepEqual(withFinding.invocations.map((item) => [item.label, item.deep]).sort(), [
      ['general', false],
      ['orchestrator-finalize', true],
      ['orchestrator-select', false],
    ]);

    const empty = fakeRunner(quiet());
    await runFullReview(bundleWith(), deps(empty));
    assert.equal(invocation(empty, 'orchestrator-finalize')?.deep, false);
  });

  test('모든 리뷰어가 성공하고 오케스트레이터가 승인하면, 설정이 켜져 있을 때만 승인으로 나간다', async () => {
    const allowed = reviewed(
      await runFullReview(bundleWith({}, APPROVING), deps(fakeRunner(quiet()))),
    );
    assert.equal(allowed.outcome.status, 'complete');
    assert.equal(allowed.outcome.proposedVerdict, 'approve');
    assert.equal(allowed.outcome.verdict, 'approve');
    assert.equal(allowed.outcome.verdictCap, null);
    assert.equal(allowed.outcome.verdictReason, '판정 근거');

    const off = reviewed(await runFullReview(bundleWith(), deps(fakeRunner(quiet()))));
    assert.equal(off.outcome.proposedVerdict, 'approve');
    assert.equal(off.outcome.verdict, 'comment');
    assert.equal(off.outcome.verdictCap, 'not_allowed');
  });

  test('리뷰어가 버그로 낸 지적을 마무리가 버리면 승인하지 않고 사람 리뷰를 권한다', async () => {
    const finalize = finalizer({
      verdict: 'approve',
      decide: (listed) =>
        listed.map(({ id }) =>
          makeFinalizeDecision({
            ids: [id],
            severity: 'must',
            checks: makeChecks({ unintended: false }),
            note: '본문에 의도라고 적혀 있다',
          }),
        ),
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select();
      if (label === 'orchestrator-finalize') return finalize(prompt);
      return reviewer(label === 'general' ? [finding({ severity: 'must' })] : []);
    });
    const lines: string[] = [];
    const result = reviewed(
      await runFullReview(
        bundleWith({}, APPROVING),
        deps(runner, { log: (line) => lines.push(line) }),
      ),
    );

    assert.equal(result.outcome.findings[0]?.dispositionReason, 'check_failed');
    assert.equal(result.outcome.status, 'complete');
    assert.equal(result.outcome.proposedVerdict, 'approve');
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'must_overruled');
    assert.ok(
      result.outcome.humanReview.some((line) =>
        line.startsWith('리뷰어가 버그로 본 지적 1건이 확인 단계에서 빠지거나 낮아짐.'),
      ),
      result.outcome.humanReview.join('\n'),
    );
    assert.ok(
      lines.includes(
        '결론: complete, 오케스트레이터 판정 approve, 게시 판정 comment (must_overruled)',
      ),
      lines.join('\n'),
    );
  });

  test('리뷰어의 버그 지적을 닫힌 버그 스레드의 중복이라고 하면 게시하지 않지만 승인하지 않고 사람 리뷰를 권한다', async () => {
    // 작성자가 아닌 사람이 닫은 must 스레드. 끝난 것이라 아무것도 막지 않는다.
    const closed = makeThread({ isResolved: true, resolvedBy: 'bob' });
    const finalize = finalizer({
      verdict: 'approve',
      decide: (listed) =>
        listed.map(({ id }) =>
          makeFinalizeDecision({ ids: [id], severity: 'must', duplicateOf: closed.marker.id }),
        ),
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select();
      if (label === 'orchestrator-finalize') return finalize(prompt);
      return reviewer(
        label === 'general' ? [finding({ severity: 'must', title: '같은 문제라는 버그' })] : [],
      );
    });
    const bundle = bundleWith({}, APPROVING);
    bundle.previous.threads = [closed];
    const result = reviewed(await runFullReview(bundle, deps(runner)));

    assert.equal(result.outcome.findings[0]?.disposition, 'dropped');
    assert.equal(result.outcome.findings[0]?.dispositionReason, 'duplicate_existing');
    assert.equal(result.outcome.status, 'complete');
    assert.equal(result.outcome.proposedVerdict, 'approve');
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'must_overruled');
    assert.ok(
      result.outcome.humanReview.some(
        (line) =>
          line.startsWith('리뷰어가 버그로 본 지적 1건이') && line.includes('"같은 문제라는 버그"'),
      ),
      result.outcome.humanReview.join('\n'),
    );
  });

  test('오케스트레이터의 humanReview 는 사람 리뷰 권장에 그대로 들어간다', async () => {
    const finalize = finalizer({ humanReview: '결제 한도 정책은 사람이 정해야 한다.' });
    const runner = fakeRunner((label, prompt) =>
      label === 'orchestrator-finalize' ? finalize(prompt) : quiet()(label, prompt),
    );
    const result = reviewed(await runFullReview(bundleWith(), deps(runner)));
    assert.ok(
      result.outcome.humanReview.includes('결제 한도 정책은 사람이 정해야 한다.'),
      result.outcome.humanReview.join('\n'),
    );
  });

  test('리뷰어 둘 중 하나가 실패하면 partial 이고 알림을 남기며 승인하지 않는다', async () => {
    const runner = fakeRunner((label, prompt) =>
      label === 'security'
        ? 'fail'
        : label === 'orchestrator-select'
          ? select('security')
          : quiet()(label, prompt),
    );
    const lines: string[] = [];
    const result = reviewed(
      await runFullReview(
        bundleWith({}, APPROVING),
        deps(runner, { log: (line) => lines.push(line) }),
      ),
    );

    assert.equal(result.outcome.status, 'partial');
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'partial');
    assert.equal(result.reviewersSucceeded, 1);
    assert.deepEqual(noteKinds(result), ['partial_failure']);
    assert.equal(
      result.outcome.notes[0]?.message,
      '`security` 리뷰어 실행 실패로 해당 관점의 검토가 빠짐.',
    );
    // 실패 사유는 알림이 아니라 로그에 남는다.
    assert.ok(lines.includes('  security: 실패 (rate_limited: 한도 초과)'), lines.join('\n'));
    // 마무리 프롬프트에 리뷰어의 실패가 사실로 들어간다 (리뷰 구성의 실패 사유와 리뷰 상태의 알림).
    const finalizePrompt = invocation(runner, 'orchestrator-finalize')?.prompt ?? '';
    assert.match(finalizePrompt, /- `security`: [^\n]*, 실패 \(rate_limited\)/);
    assert.match(finalizePrompt, /- `security` 리뷰어 실행 실패로 해당 관점의 검토가 빠짐\./);
  });

  test('리뷰어의 출력은 시크릿을 지운 뒤 마무리 프롬프트에 넣는다', async () => {
    const runner = fakeRunner((label, prompt) =>
      label === 'general'
        ? reviewer([finding({ body: '토큰 ghp_secret 이 보인다' })])
        : quiet()(label, prompt),
    );
    await runFullReview(
      bundleWith(),
      deps(runner, { redact: (text) => text.replaceAll('ghp_secret', '***') }),
    );
    const prompt = invocation(runner, 'orchestrator-finalize')?.prompt ?? '';
    assert.ok(!prompt.includes('ghp_secret'));
    assert.ok(prompt.includes('토큰 *** 이 보인다'));
  });

  test('프롬프트에 넣지 못한 diff 를 아무도 읽지 않으면 partial 이고, 어느 파일인지 알리며 승인하지 않는다', async () => {
    // 실제 PR 에서 본 경우다. 리뷰어들이 넣지 못한 diff 를 읽지 않고 "지적 없음"으로 끝냈고, 결과는 complete 였다.
    const overflow = [
      { path: 'src/core.swift', file: '/t/diff/0002-src_core.swift.diff' },
      { path: 'docs/manual.md', file: '/t/diff/0003-docs_manual.md.diff' },
    ];
    // 통째로 지워진 파일은 읽어야 하는 목록이 아니다. 아무도 읽지 않아도 알리지 않는다.
    const removed = [{ path: 'src/gone.swift', file: '/t/diff/0004-src_gone.swift.diff' }];
    const diff = { inline: '', inlined: [], files: overflow, removed, parts: [], excluded: [] };
    const approving = bundleWith({}, APPROVING);

    const lazy = fakeRunner(quiet());
    const skipped = reviewed(await runFullReview(approving, deps(lazy, { diff })));
    assert.equal(skipped.outcome.status, 'partial');
    assert.equal(skipped.outcome.verdict, 'comment');
    const note = skipped.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.equal(
      note?.message,
      '리뷰하지 못한 파일이 2개 있음: `src/core.swift`, `docs/manual.md`. 사람이 따로 보는 것이 좋음.',
    );
    assert.ok(!note?.message.includes('gone.swift'));

    // 리뷰어 하나라도 그 diff 파일을 읽었으면 읽은 것이다. 오케스트레이터가 읽은 것은 치지 않는다.
    const diligent = fakeRunner((label, prompt) =>
      label === 'general'
        ? withTools(reviewer(), [
            '{"file_path":"/t/diff/0002-src_core.swift.diff"}',
            '{"file_path":"/t/diff/0003-docs_manual.md.diff"}',
          ])
        : quiet()(label, prompt),
    );
    const read = reviewed(await runFullReview(approving, deps(diligent, { diff })));
    assert.equal(read.outcome.status, 'complete');
    assert.equal(read.outcome.verdict, 'approve');
    assert.ok(!noteKinds(read).includes('diff_unread'));
  });

  test('모델이 낸 줄 번호가 틀려도 인용문이 맞는 줄에 단다', async () => {
    // 과거 사고: 모델이 몇 줄 어긋난 번호를 내 엉뚱한 줄에 코멘트가 달렸다.
    const runner = fakeRunner((label, prompt) =>
      label === 'general'
        ? reviewer([finding({ startLine: 2, endLine: 2, quote: 'retries += 1;' })])
        : quiet()(label, prompt),
    );
    const result = reviewed(await runFullReview(bundleWith(), deps(runner)));
    assert.deepEqual(result.outcome.findings[0]?.anchor, {
      kind: 'line',
      path: 'src/pay.ts',
      side: 'RIGHT',
      startLine: 5,
      line: 5,
      match: 'relocated',
    });
  });

  test('파일 내용을 읽을 수 없으면 파일 단위로 내린다', async () => {
    const runner = fakeRunner((label, prompt) =>
      label === 'general' ? reviewer([finding()]) : quiet()(label, prompt),
    );
    const result = reviewed(
      await runFullReview(bundleWith(), deps(runner, { readContent: async () => null })),
    );
    assert.deepEqual(result.outcome.findings[0]?.anchor, {
      kind: 'file',
      path: 'src/pay.ts',
      reason: 'quote_not_found',
    });
  });

  test('알림은 정해진 순서로 붙는다', async () => {
    const runner = fakeRunner((label, prompt) =>
      label === 'general' || label === 'orchestrator-finalize' ? quiet()(label, prompt) : 'fail',
    );
    const bundle = bundleWith({
      staleness: { behindBy: 3, overlappingFiles: ['a', 'b', 'c', 'd', 'e', 'f'] },
    });
    const knowledge = noKnowledge([{ kind: 'knowledge_unavailable', message: 'kb 실패' }]);
    const result = reviewed(await runFullReview(bundle, deps(runner, { knowledge })));
    assert.deepEqual(noteKinds(result), [
      'partial_failure',
      'selection_fallback',
      'behind_base',
      'knowledge_unavailable',
    ]);
    const behind = result.outcome.notes.find((note) => note.kind === 'behind_base');
    assert.match(behind?.message ?? '', /^base 브랜치가 3커밋 앞서 있고, /);
    assert.match(
      behind?.message ?? '',
      /`e` 외 1개\. 머지하기 전에 base 를 반영해서 함께 동작하는지 확인해야 함\.$/,
    );
    // 쓰지 못한 지식 소스가 있으면 partial 이다.
    assert.equal(result.outcome.status, 'partial');
  });

  test('base 와 겹친 파일이 문서와 데이터뿐이면 base 알림을 내지 않는다. 겹친 코드 파일만 적는다', async () => {
    // 실제 PR 에서 PR 마다 건드리는 번역 파일과 문서만 겹쳐 승인과 함께 알림이 나왔다 (2026-12-10).
    const notesFor = async (overlappingFiles: string[]) => {
      const bundle = bundleWith({ staleness: { behindBy: 2, overlappingFiles } });
      const result = reviewed(await runFullReview(bundle, deps(fakeRunner(quiet()))));
      return result.outcome.notes.filter((note) => note.kind === 'behind_base');
    };
    assert.deepEqual(
      await notesFor([
        'AGENTS.md',
        'Picky/Resources/Localizable.xcstrings',
        'docs/hub-guides.json',
      ]),
      [],
    );
    const [note] = await notesFor(['AGENTS.md', 'Picky/PickyApp.swift', 'src/a.test.ts']);
    assert.match(
      note?.message ?? '',
      /같은 코드 파일을 바꾼 것이 있음: `Picky\/PickyApp\.swift`, `src\/a\.test\.ts`\. /,
    );
  });

  test('오케스트레이터의 위험도를 결과에 싣고, approveMaxRisk 를 넘으면 승인을 코멘트로 내린다', async () => {
    const lines: string[] = [];
    const runner = fakeRunner((label, prompt) =>
      label === 'orchestrator-finalize'
        ? finalizer({ verdict: 'approve', risk: 'high', decide: acceptAll('nit') })(prompt)
        : quiet()(label, prompt),
    );
    const capped = reviewed(
      await runFullReview(
        bundleWith({}, { verdict: { approve: true, approveMaxRisk: 'medium' } }),
        deps(runner, { log: (line) => lines.push(line) }),
      ),
    );
    assert.equal(capped.outcome.risk?.level, 'high');
    assert.deepEqual(
      [capped.outcome.proposedVerdict, capped.outcome.verdict, capped.outcome.verdictCap],
      ['approve', 'comment', 'risk'],
    );
    assert.ok(lines.includes('위험도: high (영역 high)'), lines.join('\n'));

    const allowed = reviewed(
      await runFullReview(
        bundleWith({}, { verdict: { approve: true, approveMaxRisk: 'high' } }),
        deps(runner),
      ),
    );
    assert.deepEqual([allowed.outcome.verdict, allowed.outcome.verdictCap], ['approve', null]);
  });

  test('성공한 실행마다 도구 호출 수와 걸린 시간을 로그에 남긴다', async () => {
    // 리뷰어가 저장소를 읽지 않고 diff 만 보고 끝냈는지를 로그로 알아본다. 실행 기록은 아티팩트라 남지 않을 수 있다.
    const lines: string[] = [];
    const runner = fakeRunner((label, prompt) =>
      label === 'general'
        ? withTools(reviewer([finding()]), ['{"pattern":"a"}', '{"file_path":"b"}'])
        : quiet()(label, prompt),
    );
    await runFullReview(bundleWith(), deps(runner, { log: (line) => lines.push(line) }));

    assert.ok(
      lines.includes('  general: 성공 (claude), 지적 1건, 도구 호출 2회, 0초'),
      lines.join('\n'),
    );
    assert.ok(
      lines.includes('마무리: 성공 (claude), 지적 1건 → 게시 1건, 도구 호출 1회, 0초'),
      lines.join('\n'),
    );
  });
});

// ── 전체 리뷰: 보충 리뷰 ──────────────────────────────────────────────────

const UTIL_PATCH =
  '@@ -1,2 +1,2 @@\n export const limit = 3;\n-export const wait = 1;\n+export const wait = 0;';
const PAY_FILE = makeChangedFile('src/pay.ts', { status: 'added', patch: PATCH });
const UTIL_FILE = makeChangedFile('src/util.ts', { patch: UTIL_PATCH });

/** 변경 파일로 실제 프롬프트용 diff 를 만든다 (`/t/diff/0001-src_pay.ts.diff`, `/t/diff/0002-src_util.ts.diff`). */
function promptDiff(files: readonly ChangedFile[], maxBytes = 0, diffDir = '/t/diff'): PromptDiff {
  return buildPromptDiff(files, { maxBytes, diffDir }).diff;
}

/** 그 파일들의 diff 파일을 하나씩 읽은 도구 호출 입력. */
function reads(diff: PromptDiff, ...paths: string[]): string[] {
  return paths.map((path) => {
    const item = [...diff.files, ...diff.inlined].find((entry) => entry.path === path);
    assert.ok(item, `${path} 의 diff 파일이 없다`);
    return JSON.stringify({ file_path: item.file });
  });
}

/** 보충 리뷰 프롬프트의 '네가 리뷰할 변경' 절. */
function catchUpPart(prompt: string): string {
  return /\n## 네가 리뷰할 변경\n([\s\S]*?)(?=\n## |$)/.exec(prompt)?.[1] ?? '';
}

const UTIL_FINDING = finding({
  title: '대기 시간이 0 이 됨',
  path: 'src/util.ts',
  startLine: 2,
  endLine: 2,
  quote: 'export const wait = 0;',
});

/** 두 파일을 모두 읽고 확인하는 마무리. */
const READ_BOTH = [...READ_PAY, '{"file_path":"/repo/src/util.ts"}'];

describe('runFullReview 의 보충 리뷰', () => {
  const files = [PAY_FILE, UTIL_FILE];
  const diff = promptDiff(files);
  const bundle = (config: ConfigInput = {}, overrides: Partial<ContextBundle> = {}) =>
    bundleWith({ files, ...overrides }, { ...APPROVING, ...config });
  /** general 의 첫 실행, 보충 실행, security 의 답을 정한다. 선별은 security 를 고른다. */
  const run = (answers: {
    general?: Reply;
    catchUp?: Reply;
    security?: Reply;
    finalize?: (prompt: string) => Reply;
  }) =>
    fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select('security');
      if (label === 'orchestrator-finalize')
        return (answers.finalize ?? finalizer({ verdict: 'approve', toolInputs: READ_BOTH }))(
          prompt,
        );
      if (label === 'general') return answers.general ?? 'fail';
      if (label === 'general.catch-up-1') return answers.catchUp ?? 'fail';
      if (label === 'security') return answers.security ?? 'fail';
      return undefined;
    });

  test('F1. 주인이 모두 읽었으면 보충 실행이 없다', async () => {
    const runner = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts', 'src/util.ts')),
      security: reviewer(),
    });
    const result = reviewed(await runFullReview(bundle(), deps(runner, { diff })));
    assert.ok(!labels(runner).some((label) => label.includes('.catch-up-')), labels(runner).join());
    assert.equal(result.outcome.status, 'complete');
    assert.ok(!noteKinds(result).includes('diff_unread'));
  });

  test('F2. general 이 읽지 않은 파일은 다른 리뷰어가 읽었어도 general 의 보충 실행이 맡고, 그 지적이 마무리를 거친다', async () => {
    const lines: string[] = [];
    const runner = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts')),
      catchUp: reviewer([UTIL_FINDING]),
      security: withTools(reviewer(), reads(diff, 'src/util.ts')),
    });
    const result = reviewed(
      await runFullReview(bundle(), deps(runner, { diff, log: (line) => lines.push(line) })),
    );

    assert.deepEqual(labels(runner), [
      'general',
      'general.catch-up-1',
      'orchestrator-finalize',
      'orchestrator-select',
      'security',
    ]);
    const call = invocation(runner, 'general.catch-up-1');
    assert.equal(call?.agent.name, 'general');
    const mine = catchUpPart(call?.prompt ?? '');
    assert.ok(mine.includes(renderAnnotatedDiff(UTIL_FILE)), mine);
    assert.ok(!mine.includes(renderAnnotatedDiff(PAY_FILE)));
    assert.ok(!mine.includes('### src/pay.ts'));

    const caught = result.outcome.findings.find((item) => item.title === '대기 시간이 0 이 됨');
    assert.equal(caught?.reviewer, 'general');
    assert.equal(caught?.verification.status, 'confirmed');
    assert.ok(
      listedFindings(invocation(runner, 'orchestrator-finalize')?.prompt ?? '').some(
        (item) => item.title === '대기 시간이 0 이 됨',
      ),
    );
    assert.equal(result.outcome.status, 'complete');
    assert.equal(result.outcome.verdict, 'approve');
    assert.ok(!noteKinds(result).includes('diff_unread'));
    assert.ok(
      lines.includes('  general: 성공 (claude), 지적 0건, 도구 호출 1회, 0초, diff 1/2개 읽음'),
      lines.join('\n'),
    );
    assert.ok(lines.includes('diff 파일 2개 중 읽지 않은 것: 1개.'), lines.join('\n'));
    assert.ok(
      lines.includes('보충 리뷰 (general): 읽지 않은 파일 1개를 1번에 나눠 다시 리뷰합니다.'),
      lines.join('\n'),
    );
    assert.ok(lines.includes('  general.catch-up-1: 성공 (claude), 지적 1건, 도구 호출 0회, 0초'));
    assert.ok(lines.includes('보충 리뷰 뒤 리뷰하지 못한 파일: 0개.'), lines.join('\n'));
  });

  test('F3. general 의 첫 실행이 실패해도 보충 실행이 성공하면 실패가 아니다', async () => {
    const runner = run({ catchUp: reviewer(), security: reviewer() });
    const result = reviewed(await runFullReview(bundle(), deps(runner, { diff })));
    // 주인이 하나도 성공하지 못했으므로 리뷰 대상 파일 전부를 맡긴다.
    const mine = catchUpPart(invocation(runner, 'general.catch-up-1')?.prompt ?? '');
    assert.ok(mine.includes(renderAnnotatedDiff(PAY_FILE)));
    assert.ok(mine.includes(renderAnnotatedDiff(UTIL_FILE)));
    assert.ok(!noteKinds(result).includes('partial_failure'));
    assert.equal(result.outcome.status, 'complete');
    assert.equal(result.reviewersSucceeded, 2);
  });

  test('F4. general 의 첫 실행과 보충 실행이 모두 실패하면 리뷰어 실패로 알리고 파일은 늘어놓지 않는다', async () => {
    const runner = run({ security: withTools(reviewer(), reads(diff, 'src/pay.ts')) });
    const result = reviewed(await runFullReview(bundle(), deps(runner, { diff })));
    assert.ok(labels(runner).includes('general.catch-up-1'));
    assert.deepEqual(noteKinds(result), ['partial_failure']);
    assert.match(result.outcome.notes[0]?.message ?? '', /general/);
    assert.doesNotMatch(result.outcome.notes[0]?.message ?? '', /security/);
    assert.equal(result.outcome.status, 'partial');
    assert.equal(result.reviewersSucceeded, 1);
  });

  test('F5. 보충 실행이 실패하면 그 파일은 리뷰하지 못한 것으로 남는다', async () => {
    const runner = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts')),
      security: reviewer(),
    });
    const result = reviewed(await runFullReview(bundle(), deps(runner, { diff })));
    assert.ok(labels(runner).includes('general.catch-up-1'));
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`src\/util\.ts`/);
    assert.doesNotMatch(note?.message ?? '', /pay\.ts/);
    assert.ok(!noteKinds(result).includes('partial_failure'));
    assert.equal(result.outcome.status, 'partial');
    assert.equal(result.outcome.verdict, 'comment');
  });

  test('F6. 리뷰어가 모두 실패하고 보충도 실패하면 마무리를 돌리지 않는다', async () => {
    const runner = run({});
    const result = reviewed(await runFullReview(bundle(), deps(runner, { diff })));
    assert.ok(labels(runner).includes('general.catch-up-1'));
    assert.ok(!labels(runner).includes('orchestrator-finalize'));
    assert.equal(result.reviewersSucceeded, 0);
    assert.ok(!noteKinds(result).includes('diff_unread'));
  });

  test('F7. 주인이 없는 구성이면 보충하지 않고, 모든 리뷰어가 읽은 것을 합쳐 센다', async () => {
    const agents = [
      makeAgent('orchestrator'),
      makeAgent('rereview'),
      makeAgent('meta-review'),
      makeAgent('security'),
      makeAgent('perf'),
    ];
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-select') return select('security', 'perf');
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_BOTH })(prompt);
      if (label === 'security') return withTools(reviewer(), reads(diff, 'src/pay.ts'));
      if (label === 'perf') return reviewer();
      return undefined;
    });
    const result = reviewed(await runFullReview(bundle({}, { agents }), deps(runner, { diff })));
    assert.ok(!labels(runner).some((label) => label.includes('.catch-up-')));
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`src\/util\.ts`/);
    assert.doesNotMatch(note?.message ?? '', /pay\.ts/);
  });

  test('F8. 취소 신호가 켜져 있으면 보충 실행을 시작하지 않는다', async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts')),
      catchUp: reviewer(),
      security: reviewer(),
    });
    await runFullReview(bundle(), deps(runner, { diff, signal: controller.signal }));
    assert.ok(!labels(runner).includes('general.catch-up-1'));
  });

  test('F9. 남은 시간에서 마무리의 몫을 빼고 3분이 남지 않으면 보충하지 않고 알린다. 마무리는 돈다', async () => {
    const lines: string[] = [];
    const runner = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts')),
      catchUp: reviewer(),
      security: reviewer(),
    });
    // 오케스트레이터(마무리)의 제한 시간은 10분이다. 보충 리뷰에는 3분 이상이 남아야 한다.
    const result = reviewed(
      await runFullReview(
        bundle(),
        deps(runner, {
          diff,
          remainingMs: () => 13 * 60_000 - 1,
          log: (line) => lines.push(line),
        }),
      ),
    );
    assert.ok(!labels(runner).includes('general.catch-up-1'));
    assert.ok(labels(runner).includes('orchestrator-finalize'));
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`src\/util\.ts`/);
    assert.ok(
      lines.includes(
        '보충 리뷰를 돌릴 시간이 없습니다 (쓸 수 있는 시간 2분, 필요한 시간 3분). 읽지 않은 파일 1개는 보충하지 못합니다.',
      ),
      lines.join('\n'),
    );
    // 딱 맞게 남았으면 돌고, 쓸 수 있는 시간을 예산으로 받는다.
    const enough = run({
      general: withTools(reviewer(), reads(diff, 'src/pay.ts')),
      catchUp: reviewer(),
      security: reviewer(),
    });
    await runFullReview(bundle(), deps(enough, { diff, remainingMs: () => 13 * 60_000 }));
    assert.equal(invocation(enough, 'general.catch-up-1')?.budgetMs, 3 * 60_000);
    // 첫 실행은 예산 없이 에이전트의 제한 시간으로 돈다.
    assert.equal(invocation(enough, 'general')?.budgetMs, undefined);
  });

  test('F10. 빠진 파일이 실행 수 상한에 다 담기지 않으면 남은 파일을 알린다', async () => {
    // 줄 하나가 약 100바이트다. 두 파일은 한 실행(120KB)에 함께 담기지 않는다.
    const big = (path: string) =>
      makeChangedFile(path, {
        status: 'added',
        patch: `@@ -0,0 +1,700 @@\n${Array.from({ length: 700 }, (_, i) => `+${'x'.repeat(80)}${i}`).join('\n')}`,
      });
    const bigFiles = [PAY_FILE, big('src/a.ts'), big('src/b.ts')];
    const bigDiff = promptDiff(bigFiles);
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_PAY })(prompt);
      if (label === 'general') return withTools(reviewer(), reads(bigDiff, 'src/pay.ts'));
      if (label === 'general.catch-up-1') return reviewer();
      return undefined;
    });
    const result = reviewed(
      await runFullReview(
        bundleWith(
          { files: bigFiles, agents: makeDefaultAgents() },
          { limits: { concurrency: 1 } },
        ),
        deps(runner, { diff: bigDiff }),
      ),
    );
    assert.deepEqual(
      labels(runner).filter((label) => label.includes('.catch-up-')),
      ['general.catch-up-1'],
    );
    assert.ok(
      catchUpPart(invocation(runner, 'general.catch-up-1')?.prompt ?? '').includes('### src/a.ts'),
    );
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /^리뷰하지 못한 파일이 1개 있음: /);
    assert.match(note?.message ?? '', /`src\/b\.ts`/);
    assert.equal(result.outcome.status, 'partial');
  });

  test('F15. 혼자서 상한을 넘는 파일을 맡은 보충 실행은 그 diff 파일을 읽어야 리뷰한 것이다', async () => {
    // 줄 하나가 약 100바이트다. 한 실행(120KB)에 넣지 못해 diff 파일로 준다.
    const huge = makeChangedFile('src/huge.ts', {
      status: 'added',
      patch: `@@ -0,0 +1,1300 @@\n${Array.from({ length: 1300 }, (_, i) => `+${'x'.repeat(80)}${i}`).join('\n')}`,
    });
    const hugeFiles = [PAY_FILE, huge];
    const hugeDiff = promptDiff(hugeFiles);
    const review = async (catchUpReads: string[]) => {
      const runner = fakeRunner((label, prompt) => {
        if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_PAY })(prompt);
        if (label === 'general') return withTools(reviewer(), reads(hugeDiff, 'src/pay.ts'));
        if (label === 'general.catch-up-1') return withTools(reviewer(), catchUpReads);
        return undefined;
      });
      const result = reviewed(
        await runFullReview(
          bundleWith({ files: hugeFiles, agents: makeDefaultAgents() }),
          deps(runner, { diff: hugeDiff }),
        ),
      );
      assert.equal(
        catchUpPart(invocation(runner, 'general.catch-up-1')?.prompt ?? '').includes(
          '### src/huge.ts',
        ),
        false,
      );
      return result;
    };

    const skipped = await review([]);
    const note = skipped.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`src\/huge\.ts`/);
    assert.equal(skipped.outcome.status, 'partial');

    const read = await review(reads(hugeDiff, 'src/huge.ts'));
    assert.ok(!noteKinds(read).includes('diff_unread'), noteKinds(read).join());
    assert.equal(read.outcome.status, 'complete');
  });

  test('F11. 지식 리뷰어(always, requiresKnowledge)는 주인이 아니다', async () => {
    const knowledgeAgent = makeAgent('knowledge', {
      activation: { always: true, paths: [], labels: [], when: '' },
      requiresKnowledge: true,
    });
    const knowledgeBundle = bundle(
      { knowledge: { sources: [{ name: 'docs', type: 'files', paths: ['docs/**'] }] } },
      { agents: [...makeDefaultAgents(), knowledgeAgent] },
    );
    const answers = (general: string[], knowledge: string[]) =>
      fakeRunner((label, prompt) => {
        if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_BOTH })(prompt);
        if (label === 'general') return withTools(reviewer(), reads(diff, ...general));
        if (label === 'knowledge') return withTools(reviewer(), reads(diff, ...knowledge));
        if (label === 'general.catch-up-1') return reviewer();
        return undefined;
      });

    // 지식 리뷰어가 파일을 건너뛰어도 보충하지 않는다.
    const skippedByKnowledge = answers(['src/pay.ts', 'src/util.ts'], ['src/pay.ts']);
    const first = reviewed(
      await runFullReview(knowledgeBundle, deps(skippedByKnowledge, { diff })),
    );
    assert.ok(labels(skippedByKnowledge).includes('knowledge'));
    assert.ok(!labels(skippedByKnowledge).includes('general.catch-up-1'));
    assert.equal(first.outcome.status, 'complete');

    // general 이 건너뛴 파일을 지식 리뷰어가 읽었어도 보충한다.
    const skippedByGeneral = answers(['src/pay.ts'], ['src/pay.ts', 'src/util.ts']);
    await runFullReview(knowledgeBundle, deps(skippedByGeneral, { diff }));
    assert.ok(labels(skippedByGeneral).includes('general.catch-up-1'));
  });

  test('F12. 주인이 둘이고 하나가 모두 읽었으면, 다른 하나가 실패해도 보충하지 않는다', async () => {
    const style = makeAgent('style', {
      activation: { always: true, paths: [], labels: [], when: '' },
    });
    const runner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_BOTH })(prompt);
      if (label === 'style') return withTools(reviewer(), reads(diff, 'src/pay.ts', 'src/util.ts'));
      return undefined;
    });
    const result = reviewed(
      await runFullReview(
        bundle({}, { agents: [...makeDefaultAgents(), style] }),
        deps(runner, { diff }),
      ),
    );
    assert.ok(!labels(runner).some((label) => label.includes('.catch-up-')));
    assert.deepEqual(noteKinds(result), ['partial_failure']);
    assert.match(result.outcome.notes[0]?.message ?? '', /general/);
  });

  test('F13. 읽을 것이 없는 파일은 확인하지 않고, diff 를 받지 못한 큰 파일은 보충하지 못한 채 알린다', async () => {
    const binary = makeChangedFile('assets/logo.png', { patch: null });
    const tooBig = makeChangedFile('src/generated.ts', { patch: null, additions: 5000 });

    const onlyBinary = [PAY_FILE, binary];
    const binaryDiff = promptDiff(onlyBinary);
    const quietRunner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_PAY })(prompt);
      if (label === 'general') return withTools(reviewer(), reads(binaryDiff, 'src/pay.ts'));
      return reviewer();
    });
    const binaryResult = reviewed(
      await runFullReview(
        bundleWith({ files: onlyBinary, agents: makeDefaultAgents() }),
        deps(quietRunner, { diff: binaryDiff }),
      ),
    );
    assert.ok(!labels(quietRunner).some((label) => label.includes('.catch-up-')));
    assert.ok(!noteKinds(binaryResult).includes('diff_unread'));
    assert.equal(binaryResult.outcome.status, 'complete');

    const withBig = [PAY_FILE, tooBig];
    const bigDiff = promptDiff(withBig);
    const bigRunner = fakeRunner((label, prompt) => {
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_PAY })(prompt);
      if (label === 'general') return withTools(reviewer(), reads(bigDiff, 'src/pay.ts'));
      return reviewer();
    });
    const bigResult = reviewed(
      await runFullReview(
        bundleWith({ files: withBig, agents: makeDefaultAgents() }),
        deps(bigRunner, { diff: bigDiff }),
      ),
    );
    assert.ok(!labels(bigRunner).some((label) => label.includes('.catch-up-')));
    const note = bigResult.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`src\/generated\.ts`/);
  });

  test('F14. 프롬프트에 diff 를 넣었어도 주인이 실패했으면 그 파일도 보충 실행에 넣는다', async () => {
    const inlineDiff = promptDiff(files, 1_000_000);
    assert.deepEqual(inlineDiff.files, []);
    const runner = run({ catchUp: reviewer(), security: reviewer() });
    await runFullReview(
      bundle({ limits: { promptDiffBytes: 1_000_000 } }),
      deps(runner, { diff: inlineDiff }),
    );
    const mine = catchUpPart(invocation(runner, 'general.catch-up-1')?.prompt ?? '');
    assert.ok(mine.includes(renderAnnotatedDiff(PAY_FILE)));
    assert.ok(mine.includes(renderAnnotatedDiff(UTIL_FILE)));
  });

  test('F14. 통째로 지운 파일은 프롬프트에 넣었어도 보충 실행에 넣지 않고, 리뷰하지 못한 파일로 세지 않는다', async () => {
    const removed = makeChangedFile('src/old.ts', {
      status: 'removed',
      patch: '@@ -1,1 +0,0 @@\n-export const old = 1;',
    });
    const withRemoved = [PAY_FILE, UTIL_FILE, removed];
    const inlineDiff = promptDiff(withRemoved, 1_000_000);
    assert.ok(inlineDiff.inlined.some((item) => item.path === 'src/old.ts'));
    const config = { limits: { promptDiffBytes: 1_000_000 } };

    // 보충 실행이 성공하면 남는 파일이 없다.
    const caught = run({ catchUp: reviewer(), security: reviewer() });
    const done = reviewed(
      await runFullReview(
        bundle(config, { files: withRemoved }),
        deps(caught, { diff: inlineDiff }),
      ),
    );
    const mine = catchUpPart(invocation(caught, 'general.catch-up-1')?.prompt ?? '');
    assert.ok(mine.includes(renderAnnotatedDiff(PAY_FILE)));
    assert.ok(!mine.includes(renderAnnotatedDiff(removed)));
    assert.ok(!mine.includes('### src/old.ts'));
    assert.ok(!noteKinds(done).includes('diff_unread'), noteKinds(done).join());
    assert.equal(done.outcome.status, 'complete');

    // 보충 실행이 실패해도 지운 파일은 알림에 나오지 않는다.
    const failed = run({ security: reviewer() });
    const result = reviewed(
      await runFullReview(
        bundle(config, { files: withRemoved }),
        deps(failed, { diff: inlineDiff }),
      ),
    );
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.doesNotMatch(note?.message ?? '', /old\.ts/);
  });
});

// ── 재리뷰 ────────────────────────────────────────────────────────────────

function rereviewReply(previous: RereviewOutput['previous'], findings: RawFinding[] = []): Reply {
  const output: RereviewOutput = { summary: '재리뷰 요약', previous, findings, humanReview: null };
  return { output };
}

function metaReply(advice: string): Reply {
  const output: MetaReviewOutput = { advice };
  return { output };
}

function rereviewBundle(round: number, config: ConfigInput = {}) {
  return bundleWith(
    {
      mode: 'rereview',
      round,
      previous: {
        reviews: [],
        threads: [
          makeThread({ threadId: 'T1' }),
          makeThread({
            threadId: 'T2',
            marker: {
              id: 'f_0000000000bb',
              reviewer: 'general',
              sources: ['general'],
              severity: 'should',
              category: 'convention',
              verification: 'not_required',
            },
          }),
        ],
        incremental: { fromSha: 'd'.repeat(40), status: 'ok', files: [], truncated: false },
      },
    },
    config,
  );
}

/** 재리뷰 에이전트의 답과 마무리의 답. 그 밖의 실행은 실패한다. */
function rereviewRunner(
  agentReply: Reply,
  finalize: (prompt: string) => Reply = finalizer({ verdict: 'approve' }),
  extra: (label: string) => Reply | undefined = () => undefined,
) {
  return fakeRunner((label, prompt) => {
    if (label === 'rereview') return agentReply;
    if (label === 'orchestrator-finalize') return finalize(prompt);
    return extra(label);
  });
}

describe('runRereview', () => {
  test('재리뷰도 위험도를 결과에 싣고 approveMaxRisk 를 넘는 승인을 내린다', async () => {
    const runner = rereviewRunner(
      rereviewReply([{ findingId: 'f_0000000000bb', status: 'resolved', note: '고침' }]),
      finalizer({ verdict: 'approve', risk: 'very_high' }),
    );
    const bundle = rereviewBundle(2, { verdict: { approve: true, approveMaxRisk: 'high' } });
    // 버그 스레드는 뺀다. 남으면 그것이 먼저 승인을 막는다 (must_open).
    bundle.previous.threads = bundle.previous.threads.slice(1);
    const result = reviewed(await runRereview(bundle, deps(runner)));
    assert.equal(result.outcome.risk?.level, 'very_high');
    assert.deepEqual(
      [result.outcome.proposedVerdict, result.outcome.verdict, result.outcome.verdictCap],
      ['approve', 'comment', 'risk'],
    );
  });

  test('지난 리뷰가 본문 목록으로만 알린 지적은 다시 보지 않았다고 알린다', async () => {
    // 실제 PR 에서 상한으로 본문에 내린 지적 4건이 재리뷰 글에서 말없이 사라졌다 (2026-12-10).
    const bundle = rereviewBundle(2);
    bundle.previous.reviews = [
      makePreviousReview(1, 'full', {
        f_00000000000b: 'nit',
        f_00000000000c: 'nit',
        f_00000000000d: 'should',
        f_0000000000bb: 'should',
      }),
    ];
    const runner = rereviewRunner(rereviewReply([]));
    const result = reviewed(await runRereview(bundle, deps(runner)));
    const notes = result.outcome.notes.filter((note) => note.kind === 'previous_listed_unchecked');
    assert.deepEqual(
      notes.map((note) => note.message),
      [
        '지난 리뷰 본문에 목록으로만 적은 지적 3건(고쳐야 함 1건, 하면 좋음 2건)은 줄 코멘트가 없어 재리뷰 대상에서 빠짐. 반영 여부는 지난 리뷰 본문에서 직접 확인해야 함.',
      ],
    );

    const quietBundle = rereviewBundle(2);
    const quietResult = reviewed(
      await runRereview(quietBundle, deps(rereviewRunner(rereviewReply([])))),
    );
    assert.ok(!noteKinds(quietResult).includes('previous_listed_unchecked'));
  });

  test('판정을 PreviousOutcome 으로 바꾸고, must + accepted 는 끝나지 않아 오케스트레이터가 승인해도 승인하지 않는다', async () => {
    const runner = rereviewRunner(
      rereviewReply([
        { findingId: 'f_0000000000aa', status: 'accepted', note: '의도한 동작' },
        { findingId: 'f_0000000000bb', status: 'resolved', note: '고침' },
      ]),
    );
    const result = reviewed(await runRereview(rereviewBundle(2, APPROVING), deps(runner)));

    assert.deepEqual(labels(runner), ['orchestrator-finalize', 'rereview']);
    assert.deepEqual(
      result.outcome.previous.map((item) => [item.threadId, item.status, item.settled]),
      [
        ['T1', 'accepted', false],
        ['T2', 'resolved', true],
      ],
    );
    assert.equal(result.outcome.proposedVerdict, 'approve');
    assert.equal(result.outcome.verdict, 'comment');
    assert.equal(result.outcome.verdictCap, 'must_open');
    assert.deepEqual(result.outcome.selection, { selected: [], skipped: [] });
    assert.equal(result.outcome.overview, '오케스트레이터 요약');
    assert.equal(result.outcome.metaAdvice, null);
    assert.equal(result.reviewersSucceeded, 1);
    // 마무리는 이전 지적의 판정과 막는 이전 지적 수를 안다.
    assert.match(
      invocation(runner, 'orchestrator-finalize')?.prompt ?? '',
      /끝나지 않은 이전 버그\(`must`\) 지적: 1건/,
    );
  });

  test('재리뷰는 지난 리뷰 이후의 변경에서 넣지 못한 diff 를 읽었는지 본다', async () => {
    const incrementalDiff = {
      inline: '',
      inlined: [],
      files: [{ path: 'src/new.swift', file: '/t/diff/incremental/0001-src_new.swift.diff' }],
      removed: [],
      parts: [],
      excluded: [],
    };
    // PR 전체 diff 에서 넣지 못한 것은 회차마다 다시 읽지 않아도 된다.
    const diff = {
      inline: '',
      inlined: [],
      files: [{ path: 'src/old.swift', file: '/t/diff/0009-src_old.swift.diff' }],
      removed: [],
      parts: [],
      excluded: [],
    };
    const run = async (toolInputs: string[]) => {
      const runner = rereviewRunner(withTools(rereviewReply([]), toolInputs));
      return reviewed(
        await runRereview(rereviewBundle(2), deps(runner, { diff, incrementalDiff })),
      );
    };

    const skipped = await run([]);
    assert.equal(skipped.outcome.status, 'partial');
    assert.match(
      skipped.outcome.notes.find((item) => item.kind === 'diff_unread')?.message ?? '',
      /`src\/new\.swift`/,
    );

    const read = await run(['{"file_path":"/t/diff/incremental/0001-src_new.swift.diff"}']);
    assert.ok(!noteKinds(read).includes('diff_unread'));
  });

  test('이번 회차에 끝난 스레드는 마무리가 중복으로 가리킬 수 없다', async () => {
    // 줄이 바뀌어 위치를 잃은 must 스레드(line null, outdated). 마무리가 새 지적을 그 스레드의 중복이라고 답한다.
    const moved = makeThread({ threadId: 'T1', line: null, isOutdated: true });
    const duplicateOfMoved = finalizer({
      decide: (listed) =>
        listed.map(({ id }) =>
          makeFinalizeDecision({ ids: [id], severity: 'must', duplicateOf: moved.marker.id }),
        ),
    });
    const run = async (status: 'resolved' | 'unresolved') => {
      const bundle = rereviewBundle(2);
      bundle.previous.threads = [moved];
      const runner = rereviewRunner(
        rereviewReply(
          [{ findingId: moved.marker.id, status, note: '확인' }],
          [finding({ severity: 'must', title: '새 버그' })],
        ),
        duplicateOfMoved,
      );
      return reviewed(await runRereview(bundle, deps(runner)));
    };

    // 끝난 스레드는 게시 단계가 닫는다. 그 스레드의 중복이라며 새 지적을 버리지 않는다.
    const settled = await run('resolved');
    assert.equal(settled.outcome.previous[0]?.settled, true);
    assert.equal(settled.outcome.findings[0]?.disposition, 'inline');
    assert.equal(settled.outcome.findings[0]?.verification.status, 'confirmed');

    // 끝나지 않은 스레드는 가리킬 수 있다.
    const open = await run('unresolved');
    assert.equal(open.outcome.findings[0]?.dispositionReason, 'duplicate_existing');
    assert.equal(open.outcome.findings[0]?.duplicateOf, moved.marker.id);
  });

  test('회차가 metaReviewRounds 에 있으면 메타 리뷰어가 돌고 제안이 채워진다', async () => {
    const runner = rereviewRunner(rereviewReply([]), finalizer(), (label) =>
      label === 'meta-review' ? metaReply('  설계를 나눈다.  ') : undefined,
    );
    const result = reviewed(await runRereview(rereviewBundle(3), deps(runner)));
    assert.deepEqual(labels(runner), ['meta-review', 'orchestrator-finalize', 'rereview']);
    assert.equal(result.outcome.metaAdvice, '설계를 나눈다.');
  });

  test('새 지적은 전체 리뷰와 같이 줄 대조와 마무리를 거친다', async () => {
    const runner = rereviewRunner(
      rereviewReply([], [finding({ severity: 'nit' })]),
      finalizer({ decide: acceptAll('nit') }),
    );
    const result = reviewed(await runRereview(rereviewBundle(2), deps(runner)));
    const [only] = result.outcome.findings;
    assert.equal(only?.reviewer, 'rereview');
    assert.equal(only?.anchor.kind, 'line');
    assert.equal(only?.verification.status, 'confirmed');
    assert.equal(invocation(runner, 'orchestrator-finalize')?.deep, true);
  });

  test('재리뷰 에이전트가 실패하면 마무리를 돌리지 않고, 막는 이전 지적이 있으면 수정 요청을 유지한다', async () => {
    const runner = fakeRunner(() => undefined);
    const result = reviewed(await runRereview(rereviewBundle(2, APPROVING), deps(runner)));
    assert.deepEqual(labels(runner), ['rereview']);
    assert.equal(result.reviewersRun, 1);
    assert.equal(result.reviewersSucceeded, 0);
    assert.deepEqual(result.outcome.findings, []);
    assert.deepEqual(result.outcome.previous, []);
    assert.equal(result.outcome.status, 'partial');
    assert.deepEqual(noteKinds(result), ['partial_failure']);
    // T1 은 끝나지 않은 must 스레드다. 판정은 코드가 대신 정한다.
    assert.equal(result.outcome.proposedVerdict, null);
    assert.equal(result.outcome.verdict, 'request_changes');
    assert.equal(result.outcome.verdictCap, 'no_decision');
  });

  test('증분 diff 를 만들지 못했으면 알리고 프롬프트에 증분을 넣지 않는다', async () => {
    const runner = rereviewRunner(rereviewReply([]));
    const bundle = rereviewBundle(2);
    bundle.previous.incremental = {
      fromSha: 'd'.repeat(40),
      status: 'diverged',
      files: [],
      truncated: false,
    };
    const incrementalDiff = {
      inline: '증분-표식',
      inlined: [],
      files: [],
      removed: [],
      parts: [],
      excluded: [],
    };
    const result = await runRereview(bundle, deps(runner, { incrementalDiff }));
    assert.deepEqual(noteKinds(result), ['incremental_unavailable']);
    // 코드가 보장하는 것만 말한다. 새 지적을 버그로 거르는 것은 프롬프트의 지시일 뿐이다.
    assert.equal(
      reviewed(result).outcome.notes[0]?.message,
      'force-push 나 rebase 로 이력이 바뀌어서, 지난 리뷰 이후에 바뀐 것만 따로 보지 못함. PR 전체를 다시 봄.',
    );
    assert.ok(!invocation(runner, 'rereview')?.prompt.includes('증분-표식'));

    bundle.previous.incremental = { ...bundle.previous.incremental, status: 'unavailable' };
    const other = await runRereview(bundle, deps(rereviewRunner(rereviewReply([]))));
    assert.equal(
      reviewed(other).outcome.notes[0]?.message,
      '지난 리뷰의 커밋과 비교하지 못해서, 지난 리뷰 이후에 바뀐 것만 따로 보지 못함. PR 전체를 다시 봄.',
    );
  });
});

describe('runRereview 의 보충 리뷰', () => {
  const first = makeChangedFile('canary/first.ts');
  const page = makeChangedFile('canary/page.ts', {
    patch: '@@ -1,2 +1,2 @@\n const title = "a";\n-const limit = 3;\n+const limit = 0;',
  });
  // 지난 리뷰 이후에는 page.ts 만 바뀌었다. 증분의 diff 는 PR 전체의 것과 다르다.
  const pageSince = makeChangedFile('canary/page.ts', {
    patch: '@@ -2,1 +2,1 @@\n-const limit = 1;\n+const limit = 0;',
  });
  const diff = promptDiff([first, page]);
  const incrementalDiff = promptDiff([pageSince], 0, '/t/diff/incremental');
  const onPage = makeThread({
    threadId: 'T_PAGE',
    path: 'canary/page.ts',
    marker: { ...makeThread().marker, id: 'f_00000000aa01', severity: 'must' },
  });
  const onFirst = makeThread({
    threadId: 'T_FIRST',
    path: 'canary/first.ts',
    marker: { ...makeThread().marker, id: 'f_00000000aa02', severity: 'should' },
  });
  const bundle = () =>
    bundleWith({
      mode: 'rereview',
      round: 2,
      files: [first, page],
      previous: {
        reviews: [],
        threads: [onPage, onFirst],
        incremental: {
          fromSha: 'd'.repeat(40),
          status: 'ok',
          files: [pageSince],
          truncated: false,
        },
      },
    });
  const READ_PAGE = ['{"file_path":"/repo/canary/page.ts"}'];
  const both = (status: 'resolved' | 'unresolved'): RereviewOutput['previous'] => [
    { findingId: onPage.marker.id, status, note: status },
    { findingId: onFirst.marker.id, status, note: status },
  ];
  const run = (firstReply: Reply, catchUp: Reply | undefined) =>
    fakeRunner((label, prompt) => {
      if (label === 'rereview') return firstReply;
      if (label === 'rereview.catch-up-1') return catchUp;
      if (label === 'orchestrator-finalize') return finalizer({ toolInputs: READ_PAGE })(prompt);
      return undefined;
    });
  const pageFinding = finding({
    title: '상한이 0 이 됨',
    path: 'canary/page.ts',
    startLine: 2,
    endLine: 2,
    quote: 'const limit = 0;',
  });

  test('R1. 증분의 파일을 PR 전체 diff 쪽 파일로 읽었으면 읽은 것이다 (PR #14)', async () => {
    const runner = run(
      withTools(rereviewReply(both('resolved')), reads(diff, 'canary/page.ts')),
      rereviewReply([]),
    );
    const result = reviewed(await runRereview(bundle(), deps(runner, { diff, incrementalDiff })));
    assert.ok(!labels(runner).includes('rereview.catch-up-1'));
    assert.equal(result.outcome.status, 'complete');
    assert.ok(!noteKinds(result).includes('diff_unread'));
  });

  test('R2. 읽지 않은 증분의 파일은 보충 실행이 맡고, 그 지적이 결과에 들어간다', async () => {
    const runner = run(rereviewReply(both('resolved')), rereviewReply([], [pageFinding]));
    const result = reviewed(await runRereview(bundle(), deps(runner, { diff, incrementalDiff })));
    const call = invocation(runner, 'rereview.catch-up-1');
    assert.equal(call?.agent.name, 'rereview');
    const mine = catchUpPart(call?.prompt ?? '');
    assert.ok(mine.includes(renderAnnotatedDiff(pageSince)), mine);
    assert.ok(mine.includes('지난 리뷰 이후에 바뀐 것만 담은 diff 다.'));
    const caught = result.outcome.findings.find((item) => item.title === '상한이 0 이 됨');
    assert.equal(caught?.reviewer, 'rereview');
    assert.equal(caught?.verification.status, 'confirmed');
    assert.equal(result.outcome.status, 'complete');
    assert.ok(!noteKinds(result).includes('diff_unread'));
  });

  test('R3. 보충 실행이 받은 스레드의 판정은 첫 실행의 판정을 대신하고, 받지 않은 스레드의 판정은 버린다', async () => {
    const runner = run(rereviewReply(both('resolved')), rereviewReply(both('unresolved')));
    const result = reviewed(await runRereview(bundle(), deps(runner, { diff, incrementalDiff })));
    const prompt = invocation(runner, 'rereview.catch-up-1')?.prompt ?? '';
    assert.ok(prompt.includes(`### ${onPage.marker.id}`));
    assert.ok(!prompt.includes(onFirst.marker.id));
    assert.deepEqual(
      result.outcome.previous.map((item) => [item.threadId, item.status]),
      [
        ['T_PAGE', 'unresolved'],
        ['T_FIRST', 'resolved'],
      ],
    );

    // 보충 실행이 받은 스레드의 판정을 빠뜨렸으면 미해결로 남는다. 읽지 않고 낸 첫 실행의 "해결됨"을 쓰지 않는다.
    const silent = run(rereviewReply(both('resolved')), rereviewReply([]));
    const kept = reviewed(await runRereview(bundle(), deps(silent, { diff, incrementalDiff })));
    assert.deepEqual(
      kept.outcome.previous.map((item) => [item.threadId, item.status]),
      [
        ['T_PAGE', 'unresolved'],
        ['T_FIRST', 'resolved'],
      ],
    );
  });

  test('R4. 보충 실행이 실패하면 그 파일은 리뷰하지 못한 것으로 남고, 판정은 첫 실행의 것이다', async () => {
    const runner = run(rereviewReply(both('resolved')), 'fail');
    const result = reviewed(await runRereview(bundle(), deps(runner, { diff, incrementalDiff })));
    assert.ok(labels(runner).includes('rereview.catch-up-1'));
    const note = result.outcome.notes.find((item) => item.kind === 'diff_unread');
    assert.match(note?.message ?? '', /`canary\/page\.ts`/);
    assert.ok(!noteKinds(result).includes('partial_failure'));
    assert.equal(result.outcome.status, 'partial');
    assert.deepEqual(
      result.outcome.previous.map((item) => item.status),
      ['resolved', 'resolved'],
    );
  });
});
