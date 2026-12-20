import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { makePreviousReview, makeThread } from '../testing/builders.ts';
import {
  isPending,
  isSettled,
  isStrictMust,
  outcomesNeedingHuman,
  selfResolvedMust,
  settlePrevious,
  shouldReply,
  uncheckedListed,
  unresolvedPreviousMust,
} from './previous.ts';
import type { RereviewOutput } from './schema/agent-io.ts';
import type { PreviousOutcome, PreviousThread } from './schema/bundle.ts';
import type { PreviousStatus, Severity } from './schema/common.ts';

function thread(
  id: string,
  severity: Severity,
  overrides: Partial<PreviousThread> = {},
): PreviousThread {
  const base = makeThread();
  return makeThread({
    threadId: `PRRT_${id}`,
    marker: { ...base.marker, id: `f_${id.padStart(12, '0')}`, severity },
    ...overrides,
  });
}

function judge(
  t: PreviousThread,
  status: PreviousStatus,
  note = '근거',
): RereviewOutput['previous'][number] {
  return { findingId: t.marker.id, status, note };
}

function settle(t: PreviousThread, status: PreviousStatus, strictMust = true) {
  const [outcome] = settlePrevious({
    threads: [t],
    judgements: [judge(t, status)],
    changedPaths: null,
    strictMust,
  });
  return outcome?.settled;
}

describe('settlePrevious 짝짓기', () => {
  test('스레드 순서로 판정을 짝짓고, 빠진 스레드는 unresolved, 모르는 ID 는 버리고, 같은 ID 는 첫 것만 쓴다', () => {
    const a = thread('a', 'should');
    const b = thread('b', 'should');
    const outcomes = settlePrevious({
      threads: [a, b],
      judgements: [
        { findingId: 'f_00000000ffff', status: 'resolved', note: '모름' },
        judge(a, 'accepted', '첫 판정'),
        judge(a, 'unresolved', '둘째 판정'),
      ],
      changedPaths: null,
      strictMust: true,
    });
    assert.deepEqual(outcomes, [
      {
        findingId: a.marker.id,
        threadId: a.threadId,
        severity: 'should',
        title: a.title,
        url: a.url,
        status: 'accepted',
        note: '첫 판정',
        settled: true,
        fileChanged: true,
      },
      {
        findingId: b.marker.id,
        threadId: b.threadId,
        severity: 'should',
        title: b.title,
        url: b.url,
        status: 'unresolved',
        note: '',
        settled: false,
        fileChanged: true,
      },
    ]);
  });
});

describe('isSettled 표 (must 를 엄격하게 볼 때)', () => {
  const statuses: PreviousStatus[] = ['resolved', 'accepted', 'unresolved'];
  const severities: Severity[] = ['must', 'should'];
  for (const status of statuses) {
    for (const severity of severities) {
      for (const isOutdated of [true, false]) {
        for (const evidenceChanged of [true, false]) {
          const expected =
            status !== 'unresolved' &&
            (severity !== 'must' || (status === 'resolved' && (isOutdated || evidenceChanged)));
          test(`${severity} 지적이 ${status} 이고 outdated=${isOutdated}, 근거 변경=${evidenceChanged} 면 settled=${expected} 다`, () => {
            assert.equal(
              isSettled({ status, severity, isOutdated, evidenceChanged, strictMust: true }),
              expected,
            );
          });
        }
      }
    }
  }

  test('must 가 아닌 심각도는 모두 같게 다룬다', () => {
    for (const severity of ['should', 'nit'] as const) {
      for (const strictMust of [true, false]) {
        const input = { severity, strictMust, evidenceChanged: false };
        assert.equal(isSettled({ ...input, status: 'accepted', isOutdated: false }), true);
        assert.equal(isSettled({ ...input, status: 'unresolved', isOutdated: true }), false);
      }
    }
  });
});

describe('isSettled (must 를 에이전트의 판정에 맡길 때)', () => {
  const must = { severity: 'must', strictMust: false, evidenceChanged: false } as const;

  test('설명을 받아들였으면 코드가 그대로여도 끝난다', () => {
    assert.equal(isSettled({ ...must, status: 'accepted', isOutdated: false }), true);
  });

  test('해결됐다고 봤으면 그 줄이 바뀌지 않았어도 끝난다 (다른 곳을 고쳐 해결한 경우)', () => {
    assert.equal(isSettled({ ...must, status: 'resolved', isOutdated: false }), true);
  });

  test('남았다고 봤으면 끝나지 않는다', () => {
    assert.equal(isSettled({ ...must, status: 'unresolved', isOutdated: true }), false);
  });
});

describe('isStrictMust', () => {
  const policy = (
    mustSettlement: 'auto' | 'agent' | 'strict',
    verdict: { approve: boolean; requestChanges: boolean },
  ) => isStrictMust({ rereview: { mustSettlement }, verdict });
  const advisory = { approve: false, requestChanges: false };

  test('auto 는 판정이 코멘트뿐일 때 에이전트에 맡긴다', () => {
    assert.equal(policy('auto', advisory), false);
  });

  test('auto 는 승인이나 수정 요청이 켜져 있으면 엄격하게 본다', () => {
    assert.equal(policy('auto', { approve: true, requestChanges: false }), true);
    assert.equal(policy('auto', { approve: false, requestChanges: true }), true);
  });

  test('agent 와 strict 는 판정 설정과 상관없이 적힌 대로다', () => {
    assert.equal(policy('agent', { approve: true, requestChanges: true }), false);
    assert.equal(policy('strict', advisory), true);
  });
});

describe('settlePrevious settled', () => {
  test('must 가 아닌 지적: resolved 와 accepted 는 끝나고 unresolved 는 남는다', () => {
    const t = thread('a', 'should');
    assert.equal(settle(t, 'resolved'), true);
    assert.equal(settle(t, 'accepted'), true);
    assert.equal(settle(t, 'unresolved'), false);
  });

  test('must 지적: accepted 와 unresolved 는 스레드가 outdated 여도 끝나지 않는다', () => {
    const t = thread('a', 'must', { isOutdated: true });
    assert.equal(settle(t, 'accepted'), false);
    assert.equal(settle(t, 'unresolved'), false);
  });

  test('must 를 에이전트에 맡기면 accepted 도, outdated 가 아닌 resolved 도 끝난다', () => {
    const t = thread('a', 'must', { isOutdated: false });
    assert.equal(settle(t, 'accepted', false), true);
    assert.equal(settle(t, 'resolved', false), true);
    assert.equal(settle(t, 'unresolved', false), false);
  });

  test('must + resolved: 스레드가 outdated 면 끝난다', () => {
    assert.equal(settle(thread('a', 'must', { isOutdated: true }), 'resolved'), true);
  });

  test('must + resolved: 스레드가 outdated 가 아니고 근거 위치도 바뀌지 않았으면 끝나지 않는다', () => {
    assert.equal(settle(thread('a', 'must', { isOutdated: false }), 'resolved'), false);
  });

  test('must + resolved: 지적한 줄은 그대로지만 근거 위치가 바뀌었으면 끝난다 (다른 곳을 고쳐 해결)', () => {
    const t = thread('a', 'must', { isOutdated: false, evidenceChanged: true });
    assert.equal(settle(t, 'resolved'), true);
    // 설명을 받아들인 것이나 남았다는 판정은 근거 위치가 바뀌었어도 끝나지 않는다.
    assert.equal(settle(t, 'accepted'), false);
    assert.equal(settle(t, 'unresolved'), false);
  });
});

function outcome(t: PreviousThread, status: PreviousStatus, settled: boolean): PreviousOutcome {
  return {
    findingId: t.marker.id,
    threadId: t.threadId,
    severity: t.marker.severity,
    title: t.title,
    url: t.url,
    status,
    note: '',
    settled,
    fileChanged: true,
  };
}

describe('isPending', () => {
  const closedBy = (resolvedBy: string | null, severity: Severity = 'must') =>
    thread('a', severity, { isResolved: true, resolvedBy });

  test('열린 스레드는 심각도와 상관없이 끝나지 않은 것이다', () => {
    assert.equal(isPending(thread('a', 'must'), 'alice'), true);
    assert.equal(isPending(thread('a', 'nit'), 'alice'), true);
  });

  test('작성자가 스스로 닫은 must 스레드는 끝나지 않은 것이다', () => {
    assert.equal(isPending(closedBy('alice'), 'alice'), true);
    // 그 줄이 바뀌었어도(outdated) 마찬가지다. 닫은 뒤 줄을 조금 바꾸는 것으로 끝낼 수 없다.
    assert.equal(isPending({ ...closedBy('alice'), isOutdated: true }, 'alice'), true);
  });

  test('닫은 계정은 대소문자와 [bot] 표기를 무시하고 작성자와 비교한다', () => {
    assert.equal(isPending(closedBy('ALICE'), 'alice'), true);
    assert.equal(isPending(closedBy('deploy-bot'), 'deploy-bot[bot]'), true);
    assert.equal(isPending(closedBy('deploy-bot[bot]'), 'Deploy-Bot'), true);
  });

  test('작성자가 아닌 계정이 닫았거나 닫은 계정을 모르면 끝난 것이다', () => {
    assert.equal(isPending(closedBy('bob'), 'alice'), false);
    assert.equal(isPending(closedBy('github-actions[bot]'), 'alice'), false);
    assert.equal(isPending(closedBy(null), 'alice'), false);
  });

  test('must 가 아닌 스레드는 작성자가 닫아도 끝난 것이다', () => {
    assert.equal(isPending(closedBy('alice', 'should'), 'alice'), false);
    assert.equal(isPending(closedBy('alice', 'nit'), 'alice'), false);
  });
});

describe('unresolvedPreviousMust', () => {
  test('열린 must 중 settled 판정이 없는 것을 돌려준다', () => {
    const closed = thread('a', 'must', { isResolved: true, resolvedBy: 'bob' });
    const settled = thread('b', 'must');
    const unsettled = thread('c', 'must');
    const noJudgement = thread('d', 'must');
    const should = thread('e', 'should');
    const blocking = unresolvedPreviousMust(
      [closed, settled, unsettled, noJudgement, should],
      [
        outcome(settled, 'resolved', true),
        outcome(unsettled, 'accepted', false),
        outcome(should, 'unresolved', false),
      ],
      'alice',
    );
    assert.deepEqual(blocking, [unsettled, noJudgement]);
  });

  test('작성자가 스스로 닫은 must 는 열린 것과 똑같이 센다. 그 줄이 바뀌었어도 그렇다', () => {
    const open = thread('a', 'must');
    const self = thread('b', 'must', { isResolved: true, resolvedBy: 'Alice[bot]' });
    const selfOutdated = thread('c', 'must', {
      isResolved: true,
      isOutdated: true,
      resolvedBy: 'alice',
    });
    assert.deepEqual(unresolvedPreviousMust([open, self, selfOutdated], [], 'alice'), [
      open,
      self,
      selfOutdated,
    ]);
  });

  test('작성자가 스스로 닫은 must 도 settled 판정이 있으면 뺀다', () => {
    const self = thread('a', 'must', { isResolved: true, isOutdated: true, resolvedBy: 'alice' });
    assert.deepEqual(
      unresolvedPreviousMust([self], [outcome(self, 'resolved', true)], 'alice'),
      [],
    );
    assert.deepEqual(unresolvedPreviousMust([self], [outcome(self, 'resolved', false)], 'alice'), [
      self,
    ]);
  });

  test('작성자가 아닌 사람이 닫은 must 는 돌려주지 않는다', () => {
    const byOther = thread('a', 'must', { isResolved: true, resolvedBy: 'bob' });
    const unknown = thread('b', 'must', { isResolved: true, resolvedBy: null });
    assert.deepEqual(unresolvedPreviousMust([byOther, unknown], [], 'alice'), []);
  });
});

describe('selfResolvedMust', () => {
  test('막는 이전 must 중 작성자가 스스로 닫은 것만 돌려준다', () => {
    const open = thread('a', 'must');
    const self = thread('b', 'must', { isResolved: true, resolvedBy: 'alice' });
    const selfSettled = thread('c', 'must', {
      isResolved: true,
      isOutdated: true,
      resolvedBy: 'alice',
    });
    const byOther = thread('d', 'must', { isResolved: true, resolvedBy: 'bob' });
    const selfShould = thread('e', 'should', { isResolved: true, resolvedBy: 'alice' });
    assert.deepEqual(
      selfResolvedMust(
        [open, self, selfSettled, byOther, selfShould],
        [outcome(selfSettled, 'resolved', true)],
        'alice',
      ),
      [self],
    );
  });
});

describe('outcomesNeedingHuman', () => {
  test('에이전트는 끝났다고 봤지만 settled 가 아닌 판정만 돌려준다', () => {
    const a = thread('a', 'must');
    const b = thread('b', 'must');
    const c = thread('c', 'must');
    const d = thread('d', 'should');
    const result = outcomesNeedingHuman([
      outcome(a, 'resolved', false),
      outcome(b, 'accepted', false),
      outcome(c, 'unresolved', false),
      outcome(d, 'resolved', true),
    ]);
    assert.deepEqual(
      result.map((o) => o.threadId),
      [a.threadId, b.threadId],
    );
  });
});

describe('settlePrevious 의 fileChanged', () => {
  const a = thread('a', 'should', { path: 'src/a.ts' });
  const b = thread('b', 'should', { path: 'src/b.ts' });
  const changedOf = (changedPaths: ReadonlySet<string> | null) =>
    settlePrevious({ threads: [a, b], judgements: [], changedPaths, strictMust: true }).map(
      (o) => o.fileChanged,
    );

  test('지난 리뷰 이후 바뀐 파일의 스레드만 true 다', () => {
    assert.deepEqual(changedOf(new Set(['src/b.ts'])), [false, true]);
    assert.deepEqual(changedOf(new Set()), [false, false]);
  });

  test('무엇이 바뀌었는지 모르면 모두 true 다', () => {
    assert.deepEqual(changedOf(null), [true, true]);
  });
});

describe('shouldReply', () => {
  const reply = (isBot: boolean) => ({
    author: isBot ? 'github-actions[bot]' : 'alice',
    isBot,
    body: '답글',
    createdAt: '2025-01-02T00:00:00Z',
    url: 'https://github.com/acme/app/pull/7#discussion_r2',
  });
  const quiet = { fileChanged: false, prAuthor: 'alice' };

  test('아무 일도 없던 스레드에는 달지 않는다 (같은 답글이 회차마다 쌓이지 않게)', () => {
    assert.equal(shouldReply(thread('a', 'should'), quiet), false);
    // 이 봇의 답글이 마지막이면 그 뒤로 아무도 말하지 않은 것이다.
    assert.equal(
      shouldReply(thread('a', 'should', { replies: [reply(false), reply(true)] }), quiet),
      false,
    );
  });

  test('이 봇의 마지막 코멘트 뒤에 다른 사람이 답글을 달았으면 단다', () => {
    assert.equal(shouldReply(thread('a', 'should', { replies: [reply(false)] }), quiet), true);
    assert.equal(
      shouldReply(thread('a', 'nit', { replies: [reply(true), reply(false)] }), quiet),
      true,
    );
  });

  test('지난 리뷰 이후 그 파일이 바뀌었으면 단다', () => {
    assert.equal(shouldReply(thread('a', 'should'), { ...quiet, fileChanged: true }), true);
  });

  test('작성자가 스스로 닫은 must 에는 이 봇이 답글을 단 적이 없을 때 한 번 단다', () => {
    const selfClosed = (replies: PreviousThread['replies']) =>
      thread('a', 'must', { isResolved: true, resolvedBy: 'alice', replies });
    assert.equal(shouldReply(selfClosed([]), quiet), true);
    assert.equal(shouldReply(selfClosed([reply(true)]), quiet), false);
    // 다른 사람이 닫은 스레드나 must 가 아닌 스레드는 해당하지 않는다.
    const byOther = thread('a', 'must', { isResolved: true, resolvedBy: 'bob' });
    assert.equal(shouldReply(byOther, quiet), false);
  });
});

describe('uncheckedListed', () => {
  test('마지막 전체 리뷰부터의 목록에서 스레드가 없는 지적만 모은다', () => {
    const reviews = [
      makePreviousReview(1, 'full', { f_00000000000a: 'must' }),
      makePreviousReview(2, 'full', { f_00000000000b: 'nit', f_0000000000aa: 'should' }),
      makePreviousReview(3, 'rereview', { f_00000000000c: 'should' }),
    ];
    // f_0000000000aa 는 뒤에 스레드로 달렸다. f_00000000000a 는 2회차 전체 리뷰가 다시 봤다.
    const result = uncheckedListed(reviews, [makeThread()]);
    assert.deepEqual(
      [...result],
      [
        ['f_00000000000b', 'nit'],
        ['f_00000000000c', 'should'],
      ],
    );
  });

  test('목록 마커가 없는 예전 리뷰뿐이면 비어 있다', () => {
    assert.equal(uncheckedListed([makePreviousReview(1, 'full')], []).size, 0);
    assert.equal(uncheckedListed([], []).size, 0);
  });
});
