import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  makeChangedFile,
  makeChecks,
  makeConfig,
  makeFinalizeDecision,
  makeFinding,
  makeThread,
} from '../testing/builders.ts';
import type {
  AgentRunRecord,
  FinalFinding,
  PreviousOutcome,
  PreviousThread,
} from './schema/bundle.ts';
import type { AgentRole } from './schema/common.ts';
import type { ConfigInput } from './schema/config.ts';
import {
  type AgentSummary,
  composeSummary,
  decideStatus,
  failedReviewAgents,
  overruledMust,
  settleVerdict,
  succeededReviewAgents,
} from './summary.ts';
import { applyFinalize } from './synth.ts';

function record(agent: string, role: AgentRole, status: 'ok' | 'failed'): AgentRunRecord {
  return {
    agent,
    role,
    label: agent,
    status,
    profile: status === 'ok' ? 'claude' : null,
    family: status === 'ok' ? 'claude' : null,
    attempts: [],
    durationMs: 0,
    usage: null,
  };
}

/** 오케스트레이터가 다룬 지적. 리뷰어는 must 로 냈다. */
function handledMust(overrides: Partial<FinalFinding> = {}): FinalFinding {
  return makeFinding({
    originalSeverity: 'must',
    severity: 'must',
    verification: { status: 'confirmed', reason: '읽었다.', profile: 'claude' },
    ...overrides,
  });
}

/** 리뷰어가 must 로 냈는데 오케스트레이터가 unintended 가 거짓이라며 버린 지적. */
function refutedMust(overrides: Partial<FinalFinding> = {}): FinalFinding {
  return handledMust({
    disposition: 'dropped',
    dispositionReason: 'check_failed',
    verification: { status: 'refuted', reason: '의도라고 적혀 있다.', profile: 'claude' },
    failedChecks: ['unintended'],
    ...overrides,
  });
}

function outcome(id: string, status: PreviousOutcome['status'], settled: boolean): PreviousOutcome {
  return {
    findingId: `f_${id.padStart(12, '0')}`,
    threadId: `PRRT_${id}`,
    severity: 'must',
    title: '제목',
    url: 'https://example.test',
    status,
    note: '',
    settled,
    fileChanged: true,
  };
}

describe('실행 기록을 리뷰어 단위로 본다', () => {
  // 보충 리뷰가 있으면 한 리뷰어의 실행 기록이 둘 이상이다. 리뷰어의 실패는 성공한 실행이 하나도 없다는 뜻이다.
  const run = (agent: string, role: AgentRole, status: 'ok' | 'failed', label: string) => ({
    ...record(agent, role, status),
    label,
  });
  const records = [
    run('general', 'reviewer', 'failed', 'general'),
    run('security', 'reviewer', 'failed', 'security'),
    run('orchestrator', 'orchestrator', 'failed', 'orchestrator-select'),
    run('perf', 'reviewer', 'ok', 'perf'),
    run('general', 'reviewer', 'ok', 'general.catch-up-1'),
    run('security', 'reviewer', 'failed', 'security.catch-up-1'),
    run('rereview', 'rereview', 'failed', 'rereview'),
  ];

  test('failedReviewAgents 는 성공한 실행이 없는 리뷰어마다 마지막 기록을, 처음 나온 순서로 돌려준다', () => {
    assert.deepEqual(
      failedReviewAgents(records).map((item) => item.label),
      ['security.catch-up-1', 'rereview'],
    );
  });

  test('succeededReviewAgents 는 성공한 실행이 하나라도 있는 리뷰어의 이름이다 (처음 나온 순서)', () => {
    assert.deepEqual(succeededReviewAgents(records), ['general', 'perf']);
  });
});

describe('decideStatus', () => {
  const base = {
    deadlineReached: false,
    knowledgeUnavailable: false,
    finalizeIncomplete: false,
    diffUnread: false,
  };

  test('모두 성공하면 complete 다', () => {
    const records = [
      record('general', 'reviewer', 'ok'),
      record('orchestrator', 'orchestrator', 'ok'),
    ];
    assert.equal(decideStatus({ ...base, records }), 'complete');
  });

  test('reviewer 나 rereview 가 하나라도 실패하면 partial 이다', () => {
    for (const role of ['reviewer', 'rereview'] as const) {
      const records = [record('general', 'reviewer', 'ok'), record('x', role, 'failed')];
      assert.equal(decideStatus({ ...base, records }), 'partial');
    }
  });

  test('한 리뷰어의 실패한 기록과 성공한 기록이 함께 있으면 실패가 아니다 (보충 리뷰가 메웠다)', () => {
    const records = [
      record('general', 'reviewer', 'failed'),
      { ...record('general', 'reviewer', 'ok'), label: 'general.catch-up-1' },
    ];
    assert.equal(decideStatus({ ...base, records }), 'complete');
    assert.equal(decideStatus({ ...base, records: records.slice(0, 1) }), 'partial');
  });

  test('오케스트레이터의 선별 실패와 meta-review 의 실패만 있으면 complete 다', () => {
    const records = [
      record('general', 'reviewer', 'ok'),
      record('orchestrator', 'orchestrator', 'failed'),
      record('meta-review', 'meta-review', 'failed'),
    ];
    assert.equal(decideStatus({ ...base, records }), 'complete');
  });

  test('전체 제한 시간에 닿으면 partial 이다', () => {
    assert.equal(decideStatus({ ...base, records: [], deadlineReached: true }), 'partial');
  });

  test('쓰지 못한 지식 소스가 있으면 partial 이다', () => {
    assert.equal(decideStatus({ ...base, records: [], knowledgeUnavailable: true }), 'partial');
  });

  test('마무리가 온전하지 않으면 리뷰어가 모두 성공해도 partial 이다', () => {
    const records = [record('general', 'reviewer', 'ok')];
    assert.equal(decideStatus({ ...base, records, finalizeIncomplete: true }), 'partial');
  });

  test('아무도 읽지 않은 diff 가 있으면 리뷰어가 모두 성공해도 partial 이다', () => {
    const records = [record('general', 'reviewer', 'ok')];
    assert.equal(decideStatus({ ...base, records, diffUnread: true }), 'partial');
  });
});

/** 판정을 막고 있는 이전 must 스레드의 지적 ID. */
const PREV_MUST = 'f_0000000000aa';

describe('settleVerdict', () => {
  type Input = Parameters<typeof settleVerdict>[0];
  /** 승인을 막을 것이 하나도 없는 입력. */
  function settle(overrides: Partial<Input> = {}, config: ConfigInput = {}) {
    return settleVerdict({
      proposed: 'approve',
      findings: [makeFinding({ severity: 'should' })],
      blockingPrevious: [],
      status: 'complete',
      reviewersSucceeded: 1,
      risk: 'medium',
      config: makeConfig({ verdict: { approve: true, requestChanges: true }, ...config }),
      ...overrides,
    });
  }

  test('판정이 없고 막는 지적이 없으면 comment 이고 cap 은 no_decision 이다', () => {
    assert.deepEqual(settle({ proposed: null }), { verdict: 'comment', cap: 'no_decision' });
  });

  test('판정이 없어도 끝나지 않은 이전 버그 지적이 있고 수정 요청이 켜져 있으면 request_changes 다', () => {
    // 재리뷰 에이전트가 실패해 마무리가 돌지 않아도 예전 수정 요청이 풀리지 않게 한다.
    assert.deepEqual(settle({ proposed: null, blockingPrevious: [PREV_MUST] }), {
      verdict: 'request_changes',
      cap: 'no_decision',
    });
    assert.deepEqual(settle({ proposed: null, findings: [makeFinding({ severity: 'must' })] }), {
      verdict: 'request_changes',
      cap: 'no_decision',
    });
  });

  test('판정이 없고 수정 요청이 꺼져 있으면 막는 지적이 있어도 comment 다', () => {
    assert.deepEqual(
      settle(
        { proposed: null, blockingPrevious: [PREV_MUST] },
        { verdict: { approve: true, requestChanges: false } },
      ),
      { verdict: 'comment', cap: 'no_decision' },
    );
  });

  test('판정이 없으면 어떤 경우에도 승인하지 않는다', () => {
    for (const findings of [[], [makeFinding({ severity: 'should' })]]) {
      for (const status of ['complete', 'partial'] as const) {
        const result = settle({ proposed: null, findings, status });
        assert.notEqual(result.verdict, 'approve');
        assert.equal(result.cap, 'no_decision');
      }
    }
  });

  test('리뷰어가 버그로 낸 지적을 오케스트레이터가 버렸으면 승인하지 않는다 (must_overruled)', () => {
    assert.deepEqual(settle({ findings: [refutedMust()] }), {
      verdict: 'comment',
      cap: 'must_overruled',
    });
  });

  test('승인은 막을 것이 없고 설정이 켜져 있으면 그대로 나간다', () => {
    assert.deepEqual(settle(), { verdict: 'approve', cap: null });
  });

  test('승인은 처음 어긴 조건으로 낮춘다', () => {
    const cases: Array<[string, Partial<Input>, ConfigInput, string]> = [
      ['성공한 리뷰어 없음', { reviewersSucceeded: 0 }, {}, 'no_reviewer'],
      ['리뷰가 온전하지 않음', { status: 'partial' }, {}, 'partial'],
      ['새 버그 지적', { findings: [makeFinding({ severity: 'must' })] }, {}, 'must_open'],
      [
        '요약에만 실린 버그 지적',
        {
          findings: [
            makeFinding({ severity: 'must', disposition: 'summary', dispositionReason: 'cap' }),
          ],
        },
        {},
        'must_open',
      ],
      ['끝나지 않은 이전 버그 지적', { blockingPrevious: [PREV_MUST] }, {}, 'must_open'],
      [
        '오케스트레이터가 낮춘 버그 지적',
        { findings: [handledMust({ severity: 'should' })] },
        {},
        'must_overruled',
      ],
      [
        '승인 게시가 꺼짐',
        {},
        { verdict: { approve: false, requestChanges: true } },
        'not_allowed',
      ],
    ];
    for (const [label, overrides, config, cap] of cases) {
      assert.deepEqual(settle(overrides, config), { verdict: 'comment', cap }, label);
    }
  });

  test('여러 조건을 어기면 cap 은 no_reviewer, partial, must_open, must_overruled, not_allowed 순으로 처음 것이다', () => {
    const off = { verdict: { approve: false, requestChanges: false } };
    const must = [makeFinding({ severity: 'must' }), refutedMust()];
    assert.equal(
      settle({ reviewersSucceeded: 0, status: 'partial', findings: must }, off).cap,
      'no_reviewer',
    );
    assert.equal(settle({ status: 'partial', findings: must }, off).cap, 'partial');
    assert.equal(settle({ findings: must }, off).cap, 'must_open');
    assert.equal(settle({ findings: [refutedMust()] }, off).cap, 'must_overruled');
    assert.equal(settle({}, off).cap, 'not_allowed');
  });

  test('승인은 위험도가 approveMaxRisk 이하일 때만 나간다. 위험도를 모르면 나가지 않는다', () => {
    // 실제 저장소에서 승인이 곧 머지의 신호로 쓰였다. 인증을 바꾸는 변경까지 AI 승인만으로 넘어가지 않게 하는 한계다.
    const upTo = (level: 'low' | 'medium' | 'high' | 'very_high') => ({
      verdict: { approve: true, requestChanges: true, approveMaxRisk: level },
    });
    assert.deepEqual(settle({ risk: 'medium' }, upTo('medium')), { verdict: 'approve', cap: null });
    assert.deepEqual(settle({ risk: 'low' }, upTo('high')), { verdict: 'approve', cap: null });
    assert.deepEqual(settle({ risk: 'high' }, upTo('medium')), { verdict: 'comment', cap: 'risk' });
    assert.deepEqual(settle({ risk: 'very_high' }, upTo('high')), {
      verdict: 'comment',
      cap: 'risk',
    });
    assert.deepEqual(settle({ risk: null }, upTo('very_high')), {
      verdict: 'comment',
      cap: 'risk_unknown',
    });
    // 설정이 없으면 위험도로 막지 않는다. 위험도를 몰라도 그렇다.
    assert.deepEqual(settle({ risk: 'very_high' }), { verdict: 'approve', cap: null });
    assert.deepEqual(settle({ risk: null }), { verdict: 'approve', cap: null });
    // 승인이 아닌 판정은 위험도와 상관없다. 다른 한계가 먼저다.
    assert.deepEqual(settle({ proposed: 'comment', risk: 'very_high' }, upTo('low')), {
      verdict: 'comment',
      cap: null,
    });
    assert.equal(settle({ status: 'partial', risk: 'very_high' }, upTo('low')).cap, 'partial');
    assert.equal(
      settle({ risk: 'very_high' }, { verdict: { approve: false, approveMaxRisk: 'low' } }).cap,
      'not_allowed',
    );
  });

  describe('기존 스레드의 중복으로 돌린 지적', () => {
    const ID = 'f_000000000d01';
    const MUST_THREAD = 'f_0000000000e1';
    const SHOULD_THREAD = 'f_0000000000e2';
    const NIT_THREAD = 'f_0000000000e3';
    const existing = new Map([
      [MUST_THREAD, 'must'],
      [SHOULD_THREAD, 'should'],
      [NIT_THREAD, 'nit'],
    ] as const);

    /** 리뷰어가 낸 지적 하나에 마무리 항목 하나를 적용한다. */
    function finalized(
      decision: Parameters<typeof makeFinalizeDecision>[0],
      severity: FinalFinding['severity'] = 'must',
    ): FinalFinding[] {
      return applyFinalize({
        findings: [makeFinding({ id: ID, severity })],
        decisions: [makeFinalizeDecision({ ids: [ID], ...decision })],
        existing,
        profile: 'claude',
      });
    }

    test('리뷰어의 버그 지적을 nit 으로 낮춰 nit 스레드의 중복이라고 하면 승인하지 않는다', () => {
      const findings = finalized({ severity: 'nit', duplicateOf: NIT_THREAD });
      assert.equal(findings[0]?.dispositionReason, 'duplicate_existing');
      assert.deepEqual(settle({ findings }), { verdict: 'comment', cap: 'must_overruled' });
      assert.deepEqual(
        overruledMust(findings, new Set()).map((finding) => finding.id),
        [ID],
      );
    });

    test('경로를 확인하지 않아 should 로 내린 버그 지적을 should 스레드의 중복이라고 하면 승인하지 않는다', () => {
      const findings = finalized({
        severity: 'must',
        checks: makeChecks({ pathTraced: false }),
        duplicateOf: SHOULD_THREAD,
      });
      assert.equal(findings[0]?.dispositionReason, 'duplicate_existing');
      assert.deepEqual(settle({ findings }), { verdict: 'comment', cap: 'must_overruled' });
    });

    test('리뷰어의 버그 지적을 끝난 버그 스레드의 중복이라고 하면 승인하지 않는다', () => {
      const findings = finalized({ severity: 'must', duplicateOf: MUST_THREAD });
      assert.equal(findings[0]?.dispositionReason, 'duplicate_existing');
      assert.deepEqual(settle({ findings, blockingPrevious: [] }), {
        verdict: 'comment',
        cap: 'must_overruled',
      });
    });

    test('리뷰어의 버그 지적을 판정을 막고 있는 버그 스레드의 중복이라고 하면 그 스레드가 막는다', () => {
      const findings = finalized({ severity: 'must', duplicateOf: MUST_THREAD });
      assert.deepEqual(overruledMust(findings, new Set([MUST_THREAD])), []);
      assert.deepEqual(settle({ findings, blockingPrevious: [MUST_THREAD] }), {
        verdict: 'comment',
        cap: 'must_open',
      });
    });

    test('리뷰어의 should 지적을 닫힌 should 스레드의 중복이라고 하면 승인을 막지 않는다', () => {
      const findings = finalized({ severity: 'should', duplicateOf: SHOULD_THREAD }, 'should');
      assert.equal(findings[0]?.dispositionReason, 'duplicate_existing');
      assert.deepEqual(settle({ findings }), { verdict: 'approve', cap: null });
    });
  });

  test('수정 요청은 설정이 켜져 있으면 그대로, 아니면 comment(not_allowed) 다', () => {
    assert.deepEqual(settle({ proposed: 'request_changes' }), {
      verdict: 'request_changes',
      cap: null,
    });
    assert.deepEqual(
      settle(
        { proposed: 'request_changes' },
        { verdict: { approve: true, requestChanges: false } },
      ),
      { verdict: 'comment', cap: 'not_allowed' },
    );
  });

  test('수정 요청은 리뷰가 일부여도, 리뷰어가 없어도 낮추지 않는다 (승인만 사실로 막는다)', () => {
    assert.deepEqual(
      settle({ proposed: 'request_changes', status: 'partial', reviewersSucceeded: 0 }),
      { verdict: 'request_changes', cap: null },
    );
  });

  test('절대 올리지 않는다: 코멘트 판정은 무엇이든 comment 다', () => {
    for (const findings of [[], [makeFinding({ severity: 'must' })]]) {
      for (const blockingPrevious of [[], [PREV_MUST]]) {
        assert.deepEqual(settle({ proposed: 'comment', findings, blockingPrevious }), {
          verdict: 'comment',
          cap: null,
        });
      }
    }
    // 버그 지적이 남아 있어도 수정 요청으로 올리지 않는다. 판정은 오케스트레이터가 한다.
    assert.equal(settle({ findings: [makeFinding({ severity: 'must' })] }).verdict, 'comment');
  });
});

describe('overruledMust', () => {
  const REP = 'f_000000000b01';

  function ids(findings: FinalFinding[]): string[] {
    return overruledMust(findings, new Set()).map((finding) => finding.id);
  }

  test('낮춘 버그 지적과 check_failed 로 버린 버그 지적이 해당한다', () => {
    const lowered = handledMust({ id: 'f_000000000b02', severity: 'should' });
    const refuted = refutedMust({ id: 'f_000000000b03' });
    assert.deepEqual(ids([lowered, refuted]), [lowered.id, refuted.id]);
  });

  test('버그가 아닌 대표 아래에 묶인 버그 지적은 해당한다', () => {
    const rep = handledMust({ id: REP, originalSeverity: 'should', severity: 'should' });
    const merged = handledMust({
      id: 'f_000000000b04',
      disposition: 'dropped',
      dispositionReason: 'duplicate',
      duplicateOf: REP,
      verification: { status: 'not_required', reason: null, profile: null },
    });
    assert.deepEqual(ids([rep, merged]), [merged.id]);
    // 대표가 버려졌으면 대표가 버그여도 해당한다.
    const droppedRep = refutedMust({ id: REP, originalSeverity: 'should' });
    assert.deepEqual(ids([droppedRep, merged]), [merged.id]);
  });

  test('버그 대표 아래에 묶인 버그 지적은 해당하지 않는다', () => {
    const rep = handledMust({ id: REP, originalSeverity: 'should', severity: 'must' });
    const merged = handledMust({
      id: 'f_000000000b05',
      disposition: 'dropped',
      dispositionReason: 'duplicate',
      duplicateOf: REP,
      verification: { status: 'not_required', reason: null, profile: null },
    });
    assert.deepEqual(ids([rep, merged]), []);
  });

  test('기존 스레드의 중복은 그 스레드가 판정을 막고 있을 때만 해당하지 않는다', () => {
    const existing = handledMust({
      disposition: 'dropped',
      dispositionReason: 'duplicate_existing',
      duplicateOf: 'f_0000000000ee',
      verification: { status: 'not_required', reason: null, profile: 'claude' },
    });
    assert.deepEqual(overruledMust([existing], new Set(['f_0000000000ee'])), []);
    assert.deepEqual(ids([existing]), [existing.id]);
  });

  test('대표가 판정을 막고 있는 버그 스레드의 중복으로 넘어갔으면 그 아래에 묶인 버그 지적도 해당하지 않는다', () => {
    // 전체 리뷰를 다시 돌리면 리뷰어 여럿이 같은 버그를 다시 낸다. 오케스트레이터는 하나로 묶고 이미 달린 스레드의 중복으로 본다.
    const rep = handledMust({
      id: REP,
      disposition: 'dropped',
      dispositionReason: 'duplicate_existing',
      duplicateOf: 'f_0000000000ee',
      verification: { status: 'not_required', reason: null, profile: 'claude' },
    });
    const merged = handledMust({
      id: 'f_000000000b06',
      disposition: 'dropped',
      dispositionReason: 'duplicate',
      duplicateOf: REP,
      verification: { status: 'not_required', reason: null, profile: null },
    });
    assert.deepEqual(overruledMust([rep, merged], new Set(['f_0000000000ee'])), []);
    // 그 스레드가 막고 있지 않으면 대표도, 묶인 지적도 뒤집힌 것이다.
    assert.deepEqual(ids([rep, merged]), [rep.id, merged.id]);
  });

  test('다루지 않은 지적, 원래 버그가 아니던 지적은 해당하지 않는다', () => {
    const skipped = makeFinding({ originalSeverity: 'must', severity: 'must' });
    const skippedDropped = refutedMust({
      verification: { status: 'skipped', reason: null, profile: null },
    });
    const wasShould = refutedMust({ originalSeverity: 'should', severity: 'should' });
    const kept = handledMust();
    assert.deepEqual(ids([skipped, skippedDropped, wasShould, kept]), []);
  });
});

describe('composeSummary', () => {
  function compose(
    input: {
      mode?: 'full' | 'rereview';
      finalSummary?: string | null;
      summaries?: AgentSummary[];
      files?: ReturnType<typeof makeChangedFile>[];
      findings?: FinalFinding[];
      outcomes?: PreviousOutcome[];
      selfResolvedMust?: PreviousThread[];
      blockingPrevious?: string[];
    },
    config: ConfigInput = {},
  ) {
    return composeSummary({
      mode: input.mode ?? 'full',
      finalSummary: input.finalSummary ?? null,
      summaries: input.summaries ?? [],
      files: input.files ?? [],
      findings: input.findings ?? [],
      outcomes: input.outcomes ?? [],
      selfResolvedMust: input.selfResolvedMust ?? [],
      blockingPrevious: input.blockingPrevious ?? [],
      config: makeConfig(config),
    });
  }

  /** 작성자가 스스로 닫은 must 스레드. outcome(id, ...) 과 같은 스레드 ID 를 쓴다. */
  function selfResolved(...ids: string[]): PreviousThread[] {
    return ids.map((id) =>
      makeThread({ threadId: `PRRT_${id}`, isResolved: true, resolvedBy: 'alice' }),
    );
  }

  function summary(agent: string, text: string, humanReview: string | null = null): AgentSummary {
    return { agent, summary: text, humanReview };
  }

  test('글 끝에 모델이 이어 쓴 JSON 꼬리를 뗀다', () => {
    // 실제 리뷰에서 humanReview 가 이렇게 끝났고 그대로 게시됐다. 구조화 출력의 마지막 문자열 안에 JSON 을 이어 쓴 것이다.
    const { overview, humanReview } = compose({
      summaries: [
        summary(
          'general',
          '요약이다.","humanReview":null}',
          '재렌더링한 가이드 미디어 56개는 diff로 볼 수 없어 읽지 못했다.","extra":null}]',
        ),
      ],
    });
    assert.equal(overview, '요약이다.');
    assert.deepEqual(humanReview, [
      'general: 재렌더링한 가이드 미디어 56개는 diff로 볼 수 없어 읽지 못했다.',
    ]);
  });

  test('글이 JSON 예시로 끝나면 건드리지 않는다. 글 안에서 연 괄호를 닫는 것이기 때문이다', () => {
    const texts = [
      '응답이 {"status":"ok","data":null} 로 바뀐다.',
      '응답의 기본값은 {"status":"ok","data":null}',
      '목록의 끝은 [{"name":"a","extra":null}]',
      '따옴표로 끝나는 "문장"',
    ];
    for (const text of texts) {
      const { overview, humanReview } = compose({ summaries: [summary('general', text, text)] });
      assert.equal(overview, text);
      assert.deepEqual(humanReview, [`general: ${text}`]);
    }
  });

  test('오케스트레이터가 쓴 요약이 있으면 모드와 상관없이 그것을 쓴다', () => {
    const summaries = [summary('general', '일반 요약'), summary('rereview', '재리뷰 요약')];
    for (const mode of ['full', 'rereview'] as const) {
      const result = compose({ mode, finalSummary: '  취합한 요약\n', summaries });
      assert.equal(result.overview, '취합한 요약');
    }
  });

  test('오케스트레이터의 요약이 없거나 비어 있으면 리뷰어의 요약을 쓴다', () => {
    const summaries = [summary('general', '일반 요약')];
    assert.equal(compose({ finalSummary: null, summaries }).overview, '일반 요약');
    assert.equal(compose({ finalSummary: '   ', summaries }).overview, '일반 요약');
    // 끝에 이어 쓴 JSON 꼬리만 있는 글도 빈 것으로 본다.
    assert.equal(compose({ finalSummary: '","x":null}', summaries }).overview, '일반 요약');
  });

  test('오케스트레이터가 사람 리뷰 사유를 썼으면 그것만 싣는다 (리뷰어의 것을 모아 쓴 글이다)', () => {
    const result = compose({
      summaries: [
        summary('database', '', 'DB 엔진을 확인하지 못했다.'),
        summary('general', '', 'DB 엔진과 버전을 모른다.'),
        summary('orchestrator', '', '배포 순서를 사람이 정해야 한다'),
      ],
    });
    assert.deepEqual(result.humanReview, ['배포 순서를 사람이 정해야 한다']);
  });

  test('오케스트레이터가 목록으로 쓴 사람 리뷰 사유는 항목마다 나눈다', () => {
    const text = [
      '저장소에서 확인하지 못한 것이 있다.',
      '- DB 엔진과 버전.',
      '- `orders` 테이블의 크기.',
      '  인덱스 잠금의 영향이 달라진다.',
      '1. 결제 대행사가 멱등 키를 받는지.',
      '* 배포 방식.',
    ].join('\n');
    const result = compose({ summaries: [summary('orchestrator', '', text)] });
    assert.deepEqual(result.humanReview, [
      '저장소에서 확인하지 못한 것이 있다.',
      'DB 엔진과 버전.',
      '`orders` 테이블의 크기. 인덱스 잠금의 영향이 달라진다.',
      '결제 대행사가 멱등 키를 받는지.',
      '배포 방식.',
    ]);
    // 목록 줄이 하나뿐이면 나누지 않는다. 문장 안의 `-` 를 목록으로 보지 않는다.
    const single = compose({ summaries: [summary('orchestrator', '', '한 가지다.\n- 배포 순서')] });
    assert.deepEqual(single.humanReview, ['한 가지다.\n- 배포 순서']);
  });

  test('항목이 하나뿐인 목록은 목록 표시만 뗀다', () => {
    // 그대로 실으면 본문에 `- - 한 가지…` 로 게시된다.
    for (const text of [
      '- 배포 순서를 사람이 정해야 해요.',
      '1. 배포 순서를 사람이 정해야 해요.',
    ]) {
      const result = compose({ summaries: [summary('orchestrator', '', text)] });
      assert.deepEqual(result.humanReview, ['배포 순서를 사람이 정해야 해요.']);
    }
    // 이어지는 줄은 그대로 남는다.
    const continued = compose({
      summaries: [summary('orchestrator', '', '- 배포 순서.\n  마이그레이션이 먼저다.')],
    });
    assert.deepEqual(continued.humanReview, ['배포 순서.\n  마이그레이션이 먼저다.']);
  });

  test('목록 사이의 줄바꿈이 글자 `\\n` 으로 와도 항목마다 나눈다', () => {
    // 실제 리뷰에서 오케스트레이터가 줄바꿈을 한 번 더 이스케이프해 냈다. 본문에 `- - 첫째…\n- 둘째…` 한 줄로 게시됐다.
    const escaped = compose({
      summaries: [
        summary(
          'orchestrator',
          '',
          '- 밖의 도구가 본문을 읽는지 확인해요.\\n- 재리뷰의 차이를 문서에 적어요.',
        ),
      ],
    });
    assert.deepEqual(escaped.humanReview, [
      '밖의 도구가 본문을 읽는지 확인해요.',
      '재리뷰의 차이를 문서에 적어요.',
    ]);
    // 진짜 줄바꿈과 섞여 와도 같다. 번호 목록도 같다.
    const mixed = compose({
      summaries: [summary('orchestrator', '', '확인할 것:\\n1. 하나.\n2. 둘.\\n  3. 셋.')],
    });
    assert.deepEqual(mixed.humanReview, ['확인할 것:', '하나.', '둘.', '셋.']);
    // 목록 표시가 뒤따르지 않는 `\\n` 은 글이다 (코드를 말하는 문장). 건드리지 않는다.
    const prose = compose({
      summaries: [
        summary('orchestrator', '', "- `split('\\n')` 으로 나누는 곳.\n- 줄 끝의 `\\n` 처리."),
      ],
    });
    assert.deepEqual(prose.humanReview, ["`split('\\n')` 으로 나누는 곳.", '줄 끝의 `\\n` 처리.']);
  });

  test('오케스트레이터의 사람 리뷰 사유가 없거나 비어 있으면 리뷰어의 것을 이름과 함께 싣는다', () => {
    for (const text of [null, '   ']) {
      const result = compose({
        summaries: [
          summary('general', '', '한도 정책을 묻는다.'),
          summary('orchestrator', '', text),
        ],
      });
      assert.deepEqual(result.humanReview, ['general: 한도 정책을 묻는다.']);
    }
  });

  test('full 은 general 의 요약을 쓴다', () => {
    const result = compose({
      summaries: [summary('alpha', '알파 요약'), summary('general', '일반 요약')],
    });
    assert.equal(result.overview, '일반 요약');
  });

  test('general 이 없거나 비어 있으면 이름순 첫 비어 있지 않은 요약을 쓴다', () => {
    const summaries = [
      summary('zeta', '제타 요약'),
      summary('general', '  '),
      summary('beta', '베타 요약'),
      summary('alpha', ''),
    ];
    assert.equal(compose({ summaries }).overview, '베타 요약');
    assert.equal(compose({ summaries: [...summaries].reverse() }).overview, '베타 요약');
  });

  test('rereview 는 재리뷰 에이전트의 요약을 쓴다', () => {
    const result = compose({
      mode: 'rereview',
      summaries: [summary('general', '일반 요약'), summary('rereview', '재리뷰 요약')],
    });
    assert.equal(result.overview, '재리뷰 요약');
  });

  test('쓸 요약이 없으면 빈 문자열이고 사람 리뷰 사유도 없다', () => {
    assert.deepEqual(compose({}), { overview: '', humanReview: [] });
    assert.equal(
      compose({ mode: 'rereview', summaries: [summary('general', '요약')] }).overview,
      '',
    );
  });

  test('사람 리뷰 사유는 must, 이전 must, 작성자가 닫은 must, 경로, 에이전트 순으로 나온다', () => {
    const result = compose(
      {
        summaries: [
          summary('security', '요약', '인증 흐름 변경'),
          summary('general', '요약', '데이터 이전'),
        ],
        files: [makeChangedFile('db/migrate/1.sql')],
        findings: [
          makeFinding({ severity: 'must' }),
          makeFinding({ severity: 'must', disposition: 'summary' }),
          makeFinding({ severity: 'must', disposition: 'dropped' }),
          makeFinding({ severity: 'should' }),
        ],
        outcomes: [
          outcome('a', 'resolved', false),
          outcome('b', 'accepted', false),
          outcome('c', 'unresolved', false),
          outcome('d', 'resolved', true),
        ],
        selfResolvedMust: selfResolved('x', 'y', 'z'),
      },
      { humanReview: { paths: ['db/**'] } },
    );
    assert.deepEqual(result.humanReview, [
      '버그 지적이 2건 있음.',
      '작성자의 설명이나 수정을 사람이 확인해야 하는 이전 버그 지적이 2건 있음.',
      '작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 3건 있음. 다른 사람이 확인한 뒤 스레드를 다시 닫아야 함.',
      '사람 리뷰가 필요한 경로가 바뀜: `db/migrate/1.sql`',
      'general: 데이터 이전',
      'security: 인증 흐름 변경',
    ]);
  });

  test('오케스트레이터가 버리거나 낮춘 버그 지적은 버그 지적 수 다음에 제목과 함께 나온다', () => {
    const result = compose({
      findings: [
        makeFinding({ severity: 'must' }),
        refutedMust({ title: '첫째' }),
        handledMust({ title: '둘째', severity: 'nit' }),
      ],
      outcomes: [outcome('a', 'accepted', false)],
    });
    assert.deepEqual(result.humanReview, [
      '버그 지적이 1건 있음.',
      '리뷰어가 버그로 본 지적 2건이 확인 단계에서 빠지거나 낮아짐. 사람이 확인해야 함: "첫째", "둘째"',
      '작성자의 설명이나 수정을 사람이 확인해야 하는 이전 버그 지적이 1건 있음.',
    ]);
  });

  test('막고 있지 않은 스레드의 중복으로 돌린 버그 지적은 사람 리뷰 권장에 나온다', () => {
    const duplicate = handledMust({
      title: '중복이라고 한 버그',
      disposition: 'dropped',
      dispositionReason: 'duplicate_existing',
      duplicateOf: PREV_MUST,
      verification: { status: 'not_required', reason: null, profile: 'claude' },
    });
    assert.deepEqual(compose({ findings: [duplicate] }).humanReview, [
      '리뷰어가 버그로 본 지적 1건이 확인 단계에서 빠지거나 낮아짐. 사람이 확인해야 함: "중복이라고 한 버그"',
    ]);
    assert.deepEqual(
      compose({ findings: [duplicate], blockingPrevious: [PREV_MUST] }).humanReview,
      [],
    );
  });

  test('버리거나 낮춘 버그 지적의 제목은 3개까지 적고 나머지는 수만 적는다', () => {
    const findings = ['가', '나', '다', '라', '마'].map((title) => refutedMust({ title }));
    assert.deepEqual(compose({ findings }).humanReview, [
      '리뷰어가 버그로 본 지적 5건이 확인 단계에서 빠지거나 낮아짐. 사람이 확인해야 함: "가", "나", "다" 외 2건',
    ]);
  });

  test('작성자가 직접 닫은 must 가 0건이면 그 사유를 넣지 않는다', () => {
    assert.deepEqual(compose({ selfResolvedMust: [] }).humanReview, []);
    assert.deepEqual(compose({ selfResolvedMust: selfResolved('x') }).humanReview, [
      '작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 1건 있음. 다른 사람이 확인한 뒤 스레드를 다시 닫아야 함.',
    ]);
  });

  test('작성자가 직접 닫은 스레드의 판정은 사람 확인이 필요한 이전 지적으로 한 번 더 세지 않는다', () => {
    // 같은 스레드를 두 문장이 따로 세면 읽는 사람은 두 건으로 안다.
    const result = compose({
      outcomes: [outcome('a', 'resolved', false), outcome('b', 'accepted', false)],
      selfResolvedMust: selfResolved('a'),
    });
    assert.deepEqual(result.humanReview, [
      '작성자의 설명이나 수정을 사람이 확인해야 하는 이전 버그 지적이 1건 있음.',
      '작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 1건 있음. 다른 사람이 확인한 뒤 스레드를 다시 닫아야 함.',
    ]);
  });

  test('맞는 경로가 5개를 넘으면 경로순 5개와 나머지 수를 적고, 리뷰 대상이 아닌 파일은 뺀다', () => {
    const files = ['f', 'b', 'g', 'a', 'e', 'c', 'd'].map((name) =>
      makeChangedFile(`db/${name}.sql`),
    );
    files.push(makeChangedFile('db/0.sql', { excludedBy: 'db/0.sql' }));
    files.push(makeChangedFile('src/a.ts'));
    const result = compose({ files }, { humanReview: { paths: ['db/**'] } });
    assert.deepEqual(result.humanReview, [
      '사람 리뷰가 필요한 경로가 바뀜: `db/a.sql`, `db/b.sql`, `db/c.sql`, `db/d.sql`, `db/e.sql` 외 2개',
    ]);
  });

  test('에이전트의 사람 리뷰 사유는 같은 문장을 한 번만 넣고 비어 있으면 뺀다', () => {
    const summaries = [
      summary('perf', '요약', '배포 순서 확인 필요'),
      summary('general', '요약', '배포 순서 확인 필요'),
      summary('docs', '요약', '   '),
      summary('alpha', '요약', null),
    ];
    assert.deepEqual(compose({ summaries }).humanReview, ['general: 배포 순서 확인 필요']);
    assert.deepEqual(compose({ summaries: [...summaries].reverse() }).humanReview, [
      'general: 배포 순서 확인 필요',
    ]);
  });
});
