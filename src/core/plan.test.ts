import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  makeAgent,
  makeChangedFile,
  makeConfig,
  makeContextBundle,
  makePullRequest,
  makeThread,
} from '../testing/builders.ts';
import {
  applySelection,
  classifyFiles,
  decideDepth,
  decideGate,
  decideMode,
  knowledgeSourcesFor,
  planReviewers,
  SKIP_REASONS,
  shouldAnnounceSkip,
  threadsToRecheck,
} from './plan.ts';
import type { AgentDefinition } from './schema/agent-def.ts';
import type { ChangedFile, PreviousReview } from './schema/bundle.ts';
import type { ConfigInput } from './schema/config.ts';

function file(path: string, additions = 1, deletions = 1, excludedBy: string | null = null) {
  return makeChangedFile(path, { additions, deletions, excludedBy });
}

function gate(
  pr: Parameters<typeof makePullRequest>[0] = {},
  files: ChangedFile[] = [file('src/a.ts')],
  config: ConfigInput = {},
) {
  return decideGate({ pr: makePullRequest(pr), files, config: makeConfig(config) });
}

function reviewer(name: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return makeAgent(name, overrides);
}

function activation(overrides: Partial<AgentDefinition['activation']>) {
  return { always: false, paths: [], labels: [], when: '', ...overrides };
}

function previousReview(): PreviousReview {
  return {
    reviewId: 'PRR_1',
    marker: { run: '1-1', head: 'a'.repeat(40), mode: 'full', round: 1, risk: null },
    listed: {},
    state: 'COMMENTED',
    submittedAt: '2026-12-07T00:00:00Z',
    url: 'https://github.com/acme/app/pull/7#pullrequestreview-1',
  };
}

describe('classifyFiles', () => {
  test('기본 무시 목록에 맞는 파일은 처음 맞은 glob 으로 빠진다', () => {
    const result = classifyFiles(
      [file('package-lock.json'), file('web/dist/app.js'), file('src/a.ts'), file('.github/x.yml')],
      makeConfig(),
    );
    assert.deepEqual(
      result.map((f) => [f.path, f.excludedBy]),
      [
        ['package-lock.json', '**/package-lock.json'],
        ['web/dist/app.js', '**/dist/**'],
        ['src/a.ts', null],
        ['.github/x.yml', null],
      ],
    );
  });

  test('useDefaultIgnores 를 끄면 기본 목록은 거르지 않지만 ignorePaths 는 거른다', () => {
    const result = classifyFiles(
      [file('package-lock.json'), file('.generated/x.ts')],
      makeConfig({ gate: { useDefaultIgnores: false, ignorePaths: ['.generated/**'] } }),
    );
    assert.deepEqual(
      result.map((f) => f.excludedBy),
      [null, '.generated/**'],
    );
  });

  test('기본 목록과 ignorePaths 가 모두 맞으면 기본 목록의 glob 이 들어간다', () => {
    const [result] = classifyFiles(
      [file('dist/a.js')],
      makeConfig({ gate: { ignorePaths: ['dist/**'] } }),
    );
    assert.equal(result?.excludedBy, '**/dist/**');
  });

  test('삭제된 파일도 리뷰 대상이고 입력을 바꾸지 않는다', () => {
    const input = [{ ...file('src/old.ts'), status: 'removed' as const }];
    const result = classifyFiles(input, makeConfig());
    assert.equal(result[0]?.excludedBy, null);
    assert.notEqual(result[0], input[0]);
  });
});

describe('decideGate', () => {
  test('아무 사유가 없으면 돈다', () => {
    assert.deepEqual(gate(), { run: true });
  });

  const cases: Array<[string, ReturnType<typeof gate>]> = [
    ['not_open', gate({ state: 'closed' })],
    ['fork', gate({ isFork: true })],
    ['author', gate({ author: 'renovate[bot]' })],
    ['label', gate({ labels: ['Skip-AI-Review'] })],
    ['missing_label', gate({}, undefined, { gate: { requireLabels: ['ai'] } })],
    ['no_reviewable_files', gate({}, [file('package-lock.json', 1, 1, '**/package-lock.json')])],
    ['too_many_files', gate({}, [file('a'), file('b')], { gate: { maxChangedFiles: 1 } })],
    ['too_many_lines', gate({}, [file('a', 5, 6)], { gate: { maxChangedLines: 10 } })],
  ];
  for (const [reason, decision] of cases) {
    test(`${reason} 사유면 건너뛰고 설명을 남긴다`, () => {
      assert.equal(decision.run, false);
      if (decision.run) return;
      assert.equal(decision.reason, reason);
      assert.ok(decision.message.length > 0);
    });
  }

  test('사유가 여러 개면 SKIP_REASONS 순서로 첫 사유가 나온다', () => {
    const decision = gate({ isFork: true, author: 'dependabot[bot]', labels: ['skip-ai-review'] });
    assert.equal(decision.run ? null : decision.reason, 'fork');
    const decision2 = gate({ labels: ['skip-ai-review'] }, [], {
      gate: { requireLabels: ['ai'] },
    });
    assert.equal(decision2.run ? null : decision2.reason, 'label');
  });

  test('dependabot[bot] 작성자가 Dependabot 설정과 맞는다', () => {
    const decision = gate({ author: 'dependabot[bot]' }, undefined, {
      gate: { skipAuthors: ['Dependabot'] },
    });
    assert.equal(decision.run ? null : decision.reason, 'author');
  });

  test('requireLabels 중 하나가 대소문자만 달라도 있으면 돈다', () => {
    assert.deepEqual(gate({ labels: ['AI'] }, undefined, { gate: { requireLabels: ['ai'] } }), {
      run: true,
    });
  });

  test('파일 수와 줄 수는 리뷰 대상 파일만 센다', () => {
    const files = [file('a.ts', 3, 3), file('dist/b.js', 100, 100, '**/dist/**')];
    assert.deepEqual(gate({}, files, { gate: { maxChangedFiles: 1, maxChangedLines: 6 } }), {
      run: true,
    });
  });
});

describe('decideDepth', () => {
  const config = makeConfig({ depth: { lightMaxChangedLines: 10, lightMaxChangedFiles: 2 } });

  test('줄 수와 파일 수가 정확히 상한과 같으면 light 다', () => {
    assert.equal(decideDepth([file('a', 5, 0), file('b', 0, 5)], config), 'light');
  });

  test('줄 수가 하나 넘으면 standard 다', () => {
    assert.equal(decideDepth([file('a', 6, 0), file('b', 0, 5)], config), 'standard');
  });

  test('파일 수가 하나 넘으면 standard 다', () => {
    assert.equal(
      decideDepth([file('a', 1, 0), file('b', 1, 0), file('c', 1, 0)], config),
      'standard',
    );
  });

  test('리뷰 대상이 아닌 파일은 세지 않는다', () => {
    assert.equal(decideDepth([file('a', 1, 0), file('x', 500, 0, '**/x')], config), 'light');
  });

  test('lightMaxChangedLines 가 0 이면 항상 standard 다', () => {
    const zero = makeConfig({ depth: { lightMaxChangedLines: 0 } });
    assert.equal(decideDepth([file('a', 0, 0)], zero), 'standard');
  });
});

describe('decideMode', () => {
  test('auto 는 이전 리뷰가 있으면 rereview, 없으면 full 이다', () => {
    assert.equal(decideMode('auto', [previousReview()], true), 'rereview');
    assert.equal(decideMode('auto', [], true), 'full');
  });

  test('full 을 요청하면 이전 리뷰가 있어도 full 이다', () => {
    assert.equal(decideMode('full', [previousReview()], true), 'full');
  });

  test('rereview 를 요청해도 이전 리뷰가 없으면 full 이다', () => {
    assert.equal(decideMode('rereview', [], true), 'full');
    assert.equal(decideMode('rereview', [previousReview()], true), 'rereview');
  });

  test('rereview 에이전트가 꺼져 있으면 이전 리뷰가 있어도 full 이다', () => {
    assert.equal(decideMode('auto', [previousReview()], false), 'full');
    assert.equal(decideMode('rereview', [previousReview()], false), 'full');
  });
});

describe('shouldAnnounceSkip', () => {
  const announcedOnPullRequest = new Set(['too_many_files', 'too_many_lines']);

  for (const reason of SKIP_REASONS) {
    const expected = announcedOnPullRequest.has(reason);
    test(`pull_request 이벤트에서 ${reason} 사유는 ${expected ? '알린다' : '알리지 않는다'}`, () => {
      assert.equal(shouldAnnounceSkip(reason, { event: 'pull_request' }), expected);
    });

    test(`issue_comment 이벤트에서 ${reason} 사유는 알린다`, () => {
      assert.equal(shouldAnnounceSkip(reason, { event: 'issue_comment' }), true);
    });
  }

  test('리뷰어로 요청했거나 손으로 실행했으면 사유가 무엇이든 알린다', () => {
    for (const reason of SKIP_REASONS) {
      assert.equal(
        shouldAnnounceSkip(reason, { event: 'pull_request', action: 'review_requested' }),
        true,
      );
      assert.equal(shouldAnnounceSkip(reason, { event: 'workflow_dispatch', action: null }), true);
    }
  });

  test('PR 이 열리거나 초안에서 벗어나 자동으로 돈 리뷰는 의도된 건너뜀을 알리지 않는다', () => {
    for (const action of ['opened', 'ready_for_review']) {
      assert.equal(shouldAnnounceSkip('label', { event: 'pull_request', action }), false);
      assert.equal(shouldAnnounceSkip('author', { event: 'pull_request', action }), false);
    }
  });
});

describe('planReviewers', () => {
  const orchestrator = makeAgent('orchestrator');

  function plan(
    agents: AgentDefinition[],
    overrides: { labels?: string[]; files?: ChangedFile[]; depth?: 'light' | 'standard' } = {},
    config: ConfigInput = {},
  ) {
    const result = planReviewers(
      makeContextBundle({
        agents,
        pr: makePullRequest({ labels: overrides.labels ?? [] }),
        files: overrides.files ?? [file('src/a.ts')],
        depth: overrides.depth ?? 'standard',
        config: makeConfig(config),
      }),
    );
    return {
      selected: result.selected.map((s) => `${s.agent.name}:${s.by}:${s.reason}`),
      candidates: result.candidates.map((a) => a.name),
      skipped: result.skipped.map((s) => `${s.name}:${s.reason}`),
    };
  }

  test('1. 꺼진 리뷰어는 always 여도 disabled 로 빠진다', () => {
    const r = plan([reviewer('a', { enabled: false, activation: activation({ always: true }) })]);
    assert.deepEqual(r.skipped, ['a:disabled']);
  });

  test('2. requiresKnowledge 인데 붙은 지식이 없으면 always 여도 no_knowledge 로 빠진다', () => {
    const r = plan(
      [reviewer('a', { requiresKnowledge: true, activation: activation({ always: true }) })],
      {},
      { knowledge: { sources: [{ name: 'kb', type: 'files', paths: ['d/**'], attachTo: ['b'] }] } },
    );
    assert.deepEqual(r.skipped, ['a:no_knowledge']);
  });

  test('requiresKnowledge 리뷰어는 attachTo: all 소스만 있어도 실행된다', () => {
    const r = plan(
      [reviewer('a', { requiresKnowledge: true, activation: activation({ always: true }) })],
      {},
      { knowledge: { sources: [{ name: 'kb', type: 'files', paths: ['d/**'], attachTo: 'all' }] } },
    );
    assert.deepEqual(r.selected, ['a:always:']);
  });

  test('3. always 리뷰어는 light 깊이에서도 실행되고 이유는 비어 있다', () => {
    const r = plan([reviewer('a', { activation: activation({ always: true }) })], {
      depth: 'light',
    });
    assert.deepEqual(r.selected, ['a:always:']);
  });

  test('4. light 깊이면 경로가 맞아도, 오케스트레이터에 맡겼어도 light_depth 로 빠진다', () => {
    const r = plan(
      [
        reviewer('a', { activation: activation({ paths: ['src/**'] }) }),
        reviewer('b', { activation: activation({ when: 'DB 가 바뀔 때' }) }),
      ],
      { depth: 'light' },
    );
    assert.deepEqual(r.skipped, ['a:light_depth', 'b:light_depth']);
    assert.deepEqual(r.candidates, []);
  });

  test('5. 리뷰 대상 파일이 경로 glob 에 맞으면 실행되고 이유는 처음 맞은 glob 이다', () => {
    const r = plan([
      reviewer('a', { activation: activation({ paths: ['docs/**', '**/*.ts', 'src/**'] }) }),
    ]);
    assert.deepEqual(r.selected, ['a:paths:**/*.ts']);
  });

  test('5. 리뷰 대상이 아닌 파일만 경로에 맞으면 실행되지 않는다', () => {
    const r = plan([reviewer('a', { activation: activation({ paths: ['dist/**'] }) })], {
      files: [file('src/a.ts'), file('dist/a.js', 1, 1, '**/dist/**')],
    });
    assert.deepEqual(r.skipped, ['a:no_rule_matched']);
  });

  test('6. PR 라벨이 대소문자만 달라도 맞으면 실행되고 이유는 설정에 적힌 라벨이다', () => {
    const r = plan([reviewer('a', { activation: activation({ labels: ['security'] }) })], {
      labels: ['Security'],
    });
    assert.deepEqual(r.selected, ['a:labels:security']);
  });

  test('경로 규칙이 라벨 규칙보다 먼저다', () => {
    const r = plan(
      [reviewer('a', { activation: activation({ paths: ['src/**'], labels: ['db'] }) })],
      { labels: ['db'] },
    );
    assert.deepEqual(r.selected, ['a:paths:src/**']);
  });

  test('7. 규칙에 걸리지 않고 when 이 있으면 오케스트레이터의 후보가 된다', () => {
    const r = plan([
      orchestrator,
      reviewer('a', { activation: activation({ paths: ['db/**'], when: 'DB 가 바뀔 때' }) }),
    ]);
    assert.deepEqual(r.candidates, ['a']);
    assert.deepEqual(r.selected, []);
  });

  test('7. 규칙에 맞으면 when 이 있어도 후보가 아니라 확정이다', () => {
    const r = plan([
      reviewer('a', { activation: activation({ paths: ['src/**'], when: 'DB 가 바뀔 때' }) }),
    ]);
    assert.deepEqual(r.selected, ['a:paths:src/**']);
    assert.deepEqual(r.candidates, []);
  });

  test('8. 어떤 규칙에도 걸리지 않고 when 이 비었거나 공백뿐이면 no_rule_matched 로 빠진다', () => {
    const r = plan([
      reviewer('a', { activation: activation({ paths: ['docs/**'] }) }),
      reviewer('b', { activation: activation({ when: '  \n' }) }),
    ]);
    assert.deepEqual(r.skipped, ['a:no_rule_matched', 'b:no_rule_matched']);
  });

  test('시스템 역할은 보지 않고 결과는 입력 순서와 상관없이 이름순이다', () => {
    const agents = [
      orchestrator,
      reviewer('zeta', { activation: activation({ always: true }) }),
      reviewer('beta', { activation: activation({ when: '성능' }) }),
      reviewer('alpha', { activation: activation({ always: true }) }),
      reviewer('delta', { enabled: false }),
      reviewer('gamma', { activation: activation({ when: '보안' }) }),
      reviewer('charlie', { enabled: false }),
      makeAgent('rereview'),
      makeAgent('meta-review'),
    ];
    const expected = {
      selected: ['alpha:always:', 'zeta:always:'],
      candidates: ['beta', 'gamma'],
      skipped: ['charlie:disabled', 'delta:disabled'],
    };
    assert.deepEqual(plan(agents), expected);
    assert.deepEqual(plan([...agents].reverse()), expected);
  });
});

describe('applySelection', () => {
  const candidates = [makeAgent('perf'), makeAgent('docs'), makeAgent('ui')];

  test('후보에 없는 이름은 버리고, 같은 이름은 처음 것만 쓰며, 둘 다 이름순이다', () => {
    const result = applySelection(candidates, [
      { name: 'perf', reason: '루프가 바뀜' },
      { name: 'general', reason: '이미 확정됨' },
      { name: 'orchestrator', reason: '시스템 역할' },
      { name: 'docs', reason: '문서가 바뀜' },
      { name: 'perf', reason: '두 번째 이유' },
    ]);
    assert.deepEqual(
      result.chosen.map((c) => `${c.agent.name}:${c.reason}`),
      ['docs:문서가 바뀜', 'perf:루프가 바뀜'],
    );
    assert.deepEqual(
      result.notChosen.map((a) => a.name),
      ['ui'],
    );
  });

  test('아무것도 고르지 않으면 후보가 모두 notChosen 이다', () => {
    const result = applySelection(candidates, []);
    assert.deepEqual(result.chosen, []);
    assert.deepEqual(
      result.notChosen.map((a) => a.name),
      ['docs', 'perf', 'ui'],
    );
  });
});

describe('knowledgeSourcesFor', () => {
  test('all 이거나 이름이 들어 있는 소스를 설정 순서대로 돌려준다', () => {
    const config = makeConfig({
      knowledge: {
        sources: [
          { name: 'b', type: 'files', paths: ['x'], attachTo: ['security'] },
          { name: 'a', type: 'files', paths: ['x'], attachTo: 'all' },
          { name: 'c', type: 'files', paths: ['x'], attachTo: ['perf'] },
        ],
      },
    });
    assert.deepEqual(
      knowledgeSourcesFor('security', config).map((s) => s.name),
      ['b', 'a'],
    );
  });
});

describe('threadsToRecheck', () => {
  function thread(
    id: string,
    severity: 'must' | 'should' | 'nit',
    path: string,
    line: number | null,
    isResolved = false,
  ) {
    const base = makeThread();
    return makeThread({
      threadId: id,
      path,
      line,
      isResolved,
      marker: { ...base.marker, severity },
    });
  }

  test('닫힌 스레드는 빼고 심각도, 경로, 줄 순으로 정렬한다', () => {
    const threads = [
      thread('t1', 'nit', 'a.ts', 1),
      thread('t2', 'must', 'b.ts', 10),
      thread('t3', 'must', 'b.ts', 2),
      thread('t4', 'must', 'a.ts', 50),
      thread('t5', 'must', 'a.ts', 1, true),
      thread('t6', 'should', 'a.ts', 3),
      thread('t7', 'must', 'b.ts', null),
    ];
    const expected = ['t4', 't7', 't3', 't2', 't6', 't1'];
    assert.deepEqual(
      threadsToRecheck(threads, 'alice').map((t) => t.threadId),
      expected,
    );
    assert.deepEqual(
      threadsToRecheck([...threads].reverse(), 'alice').map((t) => t.threadId),
      expected,
    );
  });

  test('작성자가 스스로 닫은 must 스레드는 그 줄이 바뀌었어도 판정을 맡긴다', () => {
    const closedBy = (id: string, severity: 'must' | 'should', resolvedBy: string | null) => ({
      ...thread(id, severity, 'a.ts', 1, true),
      resolvedBy,
    });
    const threads = [
      closedBy('self', 'must', 'Alice'),
      { ...closedBy('self-outdated', 'must', 'alice'), isOutdated: true, line: null },
      closedBy('other', 'must', 'bob'),
      closedBy('unknown', 'must', null),
      closedBy('self-should', 'should', 'alice'),
    ];
    assert.deepEqual(
      threadsToRecheck(threads, 'alice').map((t) => t.threadId),
      ['self-outdated', 'self'],
    );
  });
});
