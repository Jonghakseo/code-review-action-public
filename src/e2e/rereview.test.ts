import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseFindingMarker, parseOutcomesMarker } from '../core/marker.ts';
import type { RereviewOutput } from '../core/schema/agent-io.ts';
import type { PreviousStatus } from '../core/schema/common.ts';
import type { RemoteThread } from '../github/types.ts';
import { makeFinalizeDecision } from '../testing/builders.ts';
import {
  AUTHOR,
  BOT,
  existingThreadsIn,
  finalize,
  finding,
  type Harness,
  LINES,
  PAY_BASE,
  PAY_HEAD,
  reply,
  review,
  withHarness,
} from './harness.ts';

const APPROVE = { verdict: { approve: true } };

const LOOP_MUST = finding({ title: '재시도에 상한이 없음', category: 'reliability' });

/** 1회차의 지적 셋: must 둘(재시도 루프, charge 반환), should 하나(수수료). */
const FIRST_ROUND = review([
  finding({ title: '재시도에 상한이 없음', category: 'reliability' }),
  finding({
    title: 'charge 가 불리언을 돌려줌',
    category: 'correctness',
    startLine: LINES.charge.line,
    endLine: LINES.charge.line,
    quote: LINES.charge.quote,
  }),
  finding({
    title: '수수료 비율의 근거가 없음',
    severity: 'should',
    category: 'maintainability',
    startLine: LINES.fee.line,
    endLine: LINES.fee.line,
    quote: LINES.fee.quote,
  }),
]);

function rereview(output: Partial<RereviewOutput>) {
  return reply({
    summary: '지난 리뷰 이후 재시도 루프를 고쳤다.',
    previous: [],
    findings: [],
    humanReview: null,
    ...output,
  } satisfies RereviewOutput);
}

/** 1회차를 돌리고 지적 제목 → ID 를 돌려준다. */
async function firstRound(h: Harness): Promise<Map<string, string>> {
  const round = await h.runRound();
  return new Map(round.review.result.findings.map((f) => [f.title, f.id]));
}

function idOf(ids: Map<string, string>, title: string): string {
  const id = ids.get(title);
  assert.ok(id !== undefined, `지적 ${title} 이 없다`);
  return id;
}

async function threadOf(h: Harness, findingId: string): Promise<RemoteThread> {
  const thread = (await h.threads()).find(
    (t) => parseFindingMarker(t.comments[0]?.body ?? '')?.id === findingId,
  );
  assert.ok(thread !== undefined, `지적 ${findingId} 의 스레드가 없다`);
  return thread;
}

function lastReviewBody(h: Harness): string {
  return h.submittedReviews().at(-1)?.body ?? '';
}

/** 가장 최근 마무리 실행의 프롬프트. */
function lastFinalizePrompt(h: Harness): string {
  return (
    h.claude.calls.filter((call) => call.label === 'orchestrator-finalize').at(-1)?.prompt ?? ''
  );
}

describe('재리뷰', { concurrency: true }, () => {
  test('고친 must 는 닫고, 설명만 있는 must 는 열어 두고, 남은 should 에 답글을 달며 승인하지 않는다', async () => {
    await withHarness({ config: APPROVE, claude: { general: FIRST_ROUND } }, async (h) => {
      const ids = await firstRound(h);
      const fixed = idOf(ids, '재시도에 상한이 없음');
      const explained = idOf(ids, 'charge 가 불리언을 돌려줌');
      const remaining = idOf(ids, '수수료 비율의 근거가 없음');

      await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 3)') });
      h.reply((await threadOf(h, explained)).id, AUTHOR, '의도된 동작입니다');
      h.claude.replies.rereview = rereview({
        previous: [
          { findingId: fixed, status: 'resolved', note: '상한을 넣었다.' },
          { findingId: explained, status: 'accepted', note: '작성자의 설명이 타당하다.' },
          { findingId: remaining, status: 'unresolved', note: '수수료 비율의 근거가 아직 없다.' },
        ],
      });

      const round = await h.runRound();

      assert.equal(round.prepare.bundle.mode, 'rereview');
      assert.equal(round.prepare.bundle.round, 2);
      const prompt = h.claude.calls.find((c) => c.label === 'rereview')?.prompt ?? '';
      for (const id of [fixed, explained, remaining]) assert.ok(prompt.includes(id), id);
      assert.ok(prompt.includes('의도된 동작입니다'));

      assert.equal((await threadOf(h, fixed)).isResolved, true);
      assert.equal((await threadOf(h, explained)).isResolved, false);
      const should = await threadOf(h, remaining);
      assert.equal(should.isResolved, false);
      const botReply = should.comments.slice(1).find((c) => c.author === BOT);
      assert.match(botReply?.body ?? '', /수수료 비율의 근거가 아직 없다/);

      assert.notEqual(round.publish.verdict, 'approve');
      const body = lastReviewBody(h);
      assert.match(body, /사람이 확인해야/);
      const expected: Record<string, PreviousStatus> = {
        [fixed]: 'resolved',
        [explained]: 'accepted',
        [remaining]: 'unresolved',
      };
      assert.deepEqual(parseOutcomesMarker(body), expected);
    });
  });

  test('오케스트레이터가 이전 스레드와 같은 문제로 본 새 지적은 새 스레드를 만들지 않는다', async () => {
    await withHarness({ claude: { general: FIRST_ROUND } }, async (h) => {
      const ids = await firstRound(h);
      const remaining = idOf(ids, '수수료 비율의 근거가 없음');
      await h.push({ 'src/util.ts': 'export const one = 1;\n' });
      h.claude.replies.rereview = rereview({
        findings: [
          finding({
            title: '수수료 비율이 하드코딩됨',
            severity: 'should',
            category: 'maintainability',
            startLine: LINES.fee.line,
            endLine: LINES.fee.line,
            quote: LINES.fee.quote,
          }),
        ],
      });
      h.claude.replies['orchestrator-finalize'] = finalize({
        decide: (listed) =>
          listed.map((item) =>
            makeFinalizeDecision({ ids: [item.id], severity: 'should', duplicateOf: remaining }),
          ),
      });

      const round = await h.runRound();

      assert.ok(existingThreadsIn(lastFinalizePrompt(h)).some((t) => t.id === remaining));
      const [duplicate] = round.review.result.findings;
      assert.equal(duplicate?.disposition, 'dropped');
      assert.equal(duplicate?.dispositionReason, 'duplicate_existing');
      assert.equal(duplicate?.duplicateOf, remaining);
      assert.equal((await h.threads()).length, 3);
    });
  });

  test('3회차에는 메타 리뷰어가 돌고 그 제안이 리뷰 본문에 들어간다', async () => {
    await withHarness({ claude: { general: FIRST_ROUND } }, async (h) => {
      await firstRound(h);
      h.claude.replies.rereview = rereview({});
      h.claude.replies['meta-review'] = reply({ advice: '결제 상태를 한 곳으로 모으세요.' });

      await h.runRound();
      assert.ok(!h.claude.calls.some((c) => c.label === 'meta-review'));
      assert.ok(!lastReviewBody(h).includes('결제 상태를 한 곳으로 모으세요.'));

      const third = await h.runRound();
      assert.equal(third.prepare.bundle.round, 3);
      assert.equal(h.claude.calls.filter((c) => c.label === 'meta-review').length, 1);
      assert.match(lastReviewBody(h), /결제 상태를 한 곳으로 모으세요\./);
    });
  });

  test('승인했던 PR 에 재리뷰가 must 를 내 COMMENT 가 되면 이전 승인을 철회한다', async () => {
    await withHarness({ config: APPROVE }, async (h) => {
      const first = await h.runRound();
      assert.equal(first.publish.verdict, 'approve');
      const approvedId = h.submittedReviews()[0]?.id;

      await h.push({ 'src/pay.ts': PAY_HEAD.replace('0.2', '0.25') });
      h.claude.replies.rereview = rereview({
        findings: [
          finding({
            title: '수수료가 또 바뀜',
            startLine: LINES.fee.line,
            endLine: LINES.fee.line,
            quote: '  const fee = amount * 0.25;',
          }),
        ],
      });

      const second = await h.runRound();
      assert.equal(second.publish.verdict, 'comment');
      assert.equal(second.publish.dismissed, 1);
      const states = h.submittedReviews().map((r) => [r.id, r.state]);
      assert.deepEqual(states, [
        [approvedId, 'DISMISSED'],
        [h.submittedReviews()[1]?.id, 'COMMENTED'],
      ]);
    });
  });

  test('force-push 로 이력이 갈라져도 재리뷰는 돌고 본문에 증분을 구하지 못했다고 알린다', async () => {
    await withHarness({ claude: { general: FIRST_ROUND } }, async (h) => {
      await firstRound(h);
      await h.push(
        { 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 5)') },
        { diverged: true },
      );
      h.claude.replies.rereview = rereview({});

      const round = await h.runRound();

      assert.equal(round.prepare.bundle.mode, 'rereview');
      assert.equal(round.prepare.bundle.previous.incremental?.status, 'diverged');
      assert.ok(h.claude.calls.some((c) => c.label === 'rereview'));
      assert.equal(h.submittedReviews().length, 2);
      assert.match(
        lastReviewBody(h),
        /force-push 나 rebase 로 이력이 바뀌어서, 지난 리뷰 이후에 바뀐 것만 따로 보지 못함/,
      );
    });
  });

  test('이번 회차에 끝난 must 스레드는 마무리에 중복 후보로 주지 않아 새 must 를 삼키지 않는다', async () => {
    await withHarness({ config: APPROVE, claude: { general: review([LOOP_MUST]) } }, async (h) => {
      const old = idOf(await firstRound(h), LOOP_MUST.title);
      await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 3)') });
      const moved = await threadOf(h, old);
      assert.deepEqual([moved.isOutdated, moved.line], [true, null]);
      h.claude.replies.rereview = rereview({
        previous: [{ findingId: old, status: 'resolved', note: '상한을 넣었다.' }],
        findings: [
          finding({
            title: 'charge 실패가 무시됨',
            category: 'reliability',
            startLine: LINES.charge.line,
            endLine: LINES.charge.line,
            quote: LINES.charge.quote,
          }),
        ],
      });

      const round = await h.runRound();

      assert.ok(!existingThreadsIn(lastFinalizePrompt(h)).some((t) => t.id === old));
      const fresh = round.review.result.findings.find((f) => f.title === 'charge 실패가 무시됨');
      assert.equal(fresh?.disposition, 'inline');
      assert.equal(round.review.result.status, 'complete');
      assert.equal((await threadOf(h, fresh?.id ?? '')).isResolved, false);
      assert.equal((await threadOf(h, old)).isResolved, true);
      assert.equal(round.publish.verdict, 'comment');
      assert.equal(h.submittedReviews().at(-1)?.state, 'COMMENTED');
    });
  });

  test('작성자가 코드를 바꾸지 않고 스스로 닫은 must 는 다시 달지 않지만 승인하지 않고 다른 사람의 확인을 요청한다', async () => {
    await withHarness({ config: APPROVE, claude: { general: review([LOOP_MUST]) } }, async (h) => {
      const old = idOf(await firstRound(h), LOOP_MUST.title);
      h.resolveThread((await threadOf(h, old)).id, AUTHOR);
      // 재리뷰가 같은 지적을 다시 낸다. 오케스트레이터는 그 스레드의 중복으로 보고 승인한다.
      h.claude.replies.rereview = rereview({ findings: [LOOP_MUST] });
      h.claude.replies['orchestrator-finalize'] = finalize({ verdict: 'approve' });

      const round = await h.runRound();

      assert.equal(round.prepare.bundle.mode, 'rereview');
      assert.equal((await h.threads()).length, 1);
      assert.equal(round.review.result.findings[0]?.dispositionReason, 'duplicate_existing');
      assert.equal(round.review.result.proposedVerdict, 'approve');
      assert.equal(round.review.result.verdictCap, 'must_open');
      assert.equal(round.publish.verdict, 'comment');
      assert.equal(h.submittedReviews().at(-1)?.state, 'COMMENTED');
      const body = lastReviewBody(h);
      assert.match(body, /작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 1건 있음/);
      assert.match(body, /끝나지 않은 이전 버그 지적이 1건 있음 \(\[스레드 1\]\(/);
    });
  });

  test('작성자가 must 스레드를 스스로 닫고 그 줄을 조금 바꿔도 해결로 판정되지 않으면 승인하지 않는다', async () => {
    await withHarness({ config: APPROVE, claude: { general: review([LOOP_MUST]) } }, async (h) => {
      const old = idOf(await firstRound(h), LOOP_MUST.title);
      h.resolveThread((await threadOf(h, old)).id, AUTHOR);
      // 공백 한 칸. 문제는 그대로인데 GitHub 는 그 줄이 바뀌었다고 한다.
      await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (true )') });
      const closed = await threadOf(h, old);
      assert.deepEqual([closed.isResolved, closed.isOutdated], [true, true]);
      h.claude.replies.rereview = rereview({
        previous: [{ findingId: old, status: 'unresolved', note: '상한이 여전히 없다.' }],
      });
      h.github.state.calls = [];

      const round = await h.runRound();

      // 닫힌 스레드도 재리뷰 에이전트가 판정한다.
      const prompt = h.claude.calls.find((call) => call.label === 'rereview')?.prompt ?? '';
      assert.ok(prompt.includes(old), '닫힌 스레드가 판정 대상에 없다');
      assert.match(prompt, /PR 작성자가 이 스레드를 직접 닫았다/);
      assert.equal(round.review.result.verdict, 'comment');
      assert.equal(round.publish.verdict, 'comment');
      assert.equal(h.submittedReviews().at(-1)?.state, 'COMMENTED');
      // 닫힌 스레드에 남은 문제를 답글로 알린다.
      const replied = h.github.state.calls.flatMap((call) =>
        call.method === 'addReply' ? [call.input.threadId] : [],
      );
      assert.deepEqual(replied, [closed.id]);
      assert.match(lastReviewBody(h), /끝나지 않은 이전 버그 지적이 1건 있음/);
    });
  });

  test('작성자가 스스로 닫은 must 도 줄이 바뀌고 해결로 판정되면 끝나고 승인한다', async () => {
    await withHarness({ config: APPROVE, claude: { general: review([LOOP_MUST]) } }, async (h) => {
      const old = idOf(await firstRound(h), LOOP_MUST.title);
      // 고치고 스스로 닫는 흔한 습관이다. 열린 스레드와 같은 조건으로 끝나야 한다.
      await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 3)') });
      h.resolveThread((await threadOf(h, old)).id, AUTHOR);
      h.claude.replies.rereview = rereview({
        previous: [{ findingId: old, status: 'resolved', note: '상한을 넣었다.' }],
      });

      const round = await h.runRound();

      assert.equal(round.review.result.previous[0]?.settled, true);
      assert.equal(round.publish.verdict, 'approve');
      assert.equal(h.submittedReviews().at(-1)?.state, 'APPROVED');
      const body = lastReviewBody(h);
      assert.ok(!body.includes('끝나지 않은 이전 버그'));
      assert.ok(!body.includes('작성자가 직접 닫았지만'));

      // 끝난 스레드는 봇이 닫은 상태가 된다. 닫은 계정이 작성자로 남으면 다음 회차에 또 판정 대상이 된다.
      const taken = await threadOf(h, old);
      assert.deepEqual([taken.isResolved, taken.resolvedBy], [true, BOT]);

      // 다음 회차. 에이전트가 이전 지적을 하나도 판정하지 않아도, 지난 회차에 끝난 지적이 다시 막지 않는다.
      await h.push({ 'README.md': '# 문서\n' });
      h.claude.replies.rereview = rereview({ previous: [] });
      const next = await h.runRound();
      const rereviews = h.claude.calls.filter((call) => call.label === 'rereview');
      assert.equal(rereviews.length, 2);
      assert.ok(rereviews[0]?.prompt.includes(old), '앞 회차에는 판정 대상이었다');
      assert.ok(!rereviews[1]?.prompt.includes(old), '끝난 스레드를 다시 판정하게 했다');
      assert.equal(next.publish.verdict, 'approve');
    });
  });

  test('끝난 must 스레드를 다른 사람이 다시 열고 작성자가 고치지 않은 채 되닫으면 다시 판정하고 막는다', async () => {
    await withHarness({ config: APPROVE, claude: { general: review([LOOP_MUST]) } }, async (h) => {
      const old = idOf(await firstRound(h), LOOP_MUST.title);
      await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 3)') });
      const threadId = (await threadOf(h, old)).id;
      h.resolveThread(threadId, AUTHOR);
      h.claude.replies.rereview = rereview({
        previous: [{ findingId: old, status: 'resolved', note: '상한을 넣었다.' }],
      });
      assert.equal((await h.runRound()).publish.verdict, 'approve');
      assert.equal((await threadOf(h, old)).resolvedBy, BOT);

      // 리뷰어가 아직 안 고쳐졌다며 다시 연다. 작성자는 코드를 그대로 두고 다시 닫는다.
      h.unresolveThread(threadId);
      h.resolveThread(threadId, AUTHOR);
      h.claude.replies.rereview = rereview({
        previous: [{ findingId: old, status: 'unresolved', note: '부분 취소 경로는 그대로다.' }],
      });
      h.claude.replies['orchestrator-finalize'] = finalize({ verdict: 'approve' });

      const round = await h.runRound();

      const prompt = h.claude.calls.filter((call) => call.label === 'rereview').at(-1)?.prompt;
      assert.ok(prompt?.includes(old), '되닫은 스레드를 다시 판정하지 않았다');
      assert.equal(round.publish.verdict, 'comment');
      assert.deepEqual(
        [(await threadOf(h, old)).isResolved, (await threadOf(h, old)).resolvedBy],
        [true, AUTHOR],
      );
      assert.match(lastReviewBody(h), /끝나지 않은 이전 버그 지적이 1건 있음/);
    });
  });

  test('버그 지적이 남아 있으면 오케스트레이터가 코멘트로 판정해도 이전 수정 요청을 거두지 않는다', async () => {
    await withHarness(
      { config: { verdict: { requestChanges: true } }, claude: { general: review([LOOP_MUST]) } },
      async (h) => {
        const old = idOf(await firstRound(h), LOOP_MUST.title);
        const requested = h.submittedReviews()[0];
        assert.equal(requested?.state, 'CHANGES_REQUESTED');
        await h.push({ 'README.md': '# 문서\n' });
        h.claude.replies.rereview = rereview({
          previous: [{ findingId: old, status: 'unresolved', note: '상한이 여전히 없다.' }],
        });
        h.claude.replies['orchestrator-finalize'] = finalize({ verdict: 'comment' });

        const round = await h.runRound();

        assert.match(lastFinalizePrompt(h), /끝나지 않은 이전 버그\(`must`\) 지적: 1건/);
        assert.equal(round.publish.verdict, 'comment');
        assert.equal(round.publish.dismissed, 0);
        assert.deepEqual(
          h.submittedReviews().map((r) => [r.id, r.state]),
          [
            [requested?.id, 'CHANGES_REQUESTED'],
            [h.submittedReviews()[1]?.id, 'COMMENTED'],
          ],
        );
        assert.match(
          lastReviewBody(h),
          /끝나지 않은 버그 지적이 1건 있어 예전에 남긴 수정 요청을 그대로 둠/,
        );
      },
    );
  });

  test('수정 요청했던 PR 이 코멘트가 되면 제출보다 먼저 철회하고, 철회가 거부되면 본문에 알린다', async () => {
    const config = { verdict: { requestChanges: true } };
    for (const rejectDismiss of [false, true]) {
      await withHarness({ config, claude: { general: review([LOOP_MUST]) } }, async (h) => {
        const old = idOf(await firstRound(h), LOOP_MUST.title);
        assert.equal(h.submittedReviews()[0]?.state, 'CHANGES_REQUESTED');
        await h.push({ 'src/pay.ts': PAY_HEAD.replace('while (true)', 'while (attempt < 3)') });
        h.claude.replies.rereview = rereview({
          previous: [{ findingId: old, status: 'resolved', note: '상한을 넣었다.' }],
        });
        h.github.state.failures.rejectDismiss = rejectDismiss;
        h.github.state.calls = [];

        const round = await h.runRound();

        assert.equal(round.publish.verdict, 'comment');
        const methods = h.github.state.calls.map((call) => call.method);
        const dismiss = methods.indexOf('dismissReview');
        assert.ok(dismiss >= 0 && dismiss < methods.indexOf('submitReview'), methods.join());
        const body = lastReviewBody(h);
        if (rejectDismiss) {
          assert.equal(h.submittedReviews()[0]?.state, 'CHANGES_REQUESTED');
          assert.match(body, /예전에 남긴 승인이나 수정 요청을 거두지 못함/);
        } else {
          assert.equal(h.submittedReviews()[0]?.state, 'DISMISSED');
          assert.ok(!body.includes('거두지 못함'));
        }
      });
    }
  });
});

/**
 * 원인 파일이 PR 의 diff 에 없어서 지적이 diff 의 다른 줄에 달린 경우 (picky PR #131).
 * 지적의 근거 목록에 원인 파일의 줄 범위가 있다. 작성자는 그 파일을 고친다. 지적이 달린 줄은 그대로다.
 */
describe('다른 곳을 고쳐 해결한 must', { concurrency: true }, () => {
  /** base 에 있고 PR 이 처음에는 바꾸지 않는 웹 파일. 2~5줄이 대기열을 먼저 비운다. */
  const WEB = [
    'export async function abort(send: (type: string) => Promise<void>) {',
    '  const queued = pending();',
    '  if (queued.length > 0) {',
    "    await send('session.queue.clear');",
    '  }',
    "  await send('session.abort');",
    '}',
    '',
    'export function title() {',
    "  return 'room';",
    '}',
    '',
  ].join('\n');
  const WEB_FIXED = WEB.replace(
    [
      '  const queued = pending();',
      '  if (queued.length > 0) {',
      "    await send('session.queue.clear');",
      '  }',
      '',
    ].join('\n'),
    '',
  );
  /** 근거 범위 밖의 줄만 바꾼다. 같은 파일의 무관한 수정이다. */
  const WEB_UNRELATED = WEB.replace("return 'room';", "return 'lobby';");

  const BASE_FILES = {
    'src/pay.ts': PAY_BASE,
    'src/web.ts': WEB,
    'package-lock.json': '{ "lockfileVersion": 3 }\n',
  };
  const ELSEWHERE_MUST = finding({
    title: '중지하면 대기 메시지가 사라짐',
    category: 'reliability',
    evidence: ['src/web.ts:2-5', '대기열 정책 문서'],
  });
  const options = {
    config: APPROVE,
    baseFiles: BASE_FILES,
    claude: { general: review([ELSEWHERE_MUST]) },
  };

  /** 1회차를 돌리고 지적 ID 를 돌려준다. 지적은 pay.ts 의 줄에 달리고, web.ts 는 PR 의 diff 에 없다. */
  async function firstMust(h: Harness): Promise<string> {
    const round = await h.runRound();
    assert.ok(!round.prepare.bundle.files.some((file) => file.path === 'src/web.ts'));
    const ids = new Map(round.review.result.findings.map((f) => [f.title, f.id]));
    const id = idOf(ids, ELSEWHERE_MUST.title);
    const thread = await threadOf(h, id);
    assert.equal(thread.path, 'src/pay.ts');
    return id;
  }

  const resolvedBy = (id: string) =>
    rereview({
      previous: [
        { findingId: id, status: 'resolved', note: '웹의 중지가 대기열을 비우지 않는다.' },
      ],
    });

  test('근거로 든 다른 파일의 줄을 고치고 재리뷰가 해결로 판정하면, 지적한 줄이 그대로여도 닫고 승인한다', async () => {
    await withHarness(options, async (h) => {
      const id = await firstMust(h);
      await h.push({ 'src/web.ts': WEB_FIXED });
      const thread = await threadOf(h, id);
      assert.deepEqual([thread.isOutdated, thread.isResolved], [false, false]);
      h.claude.replies.rereview = resolvedBy(id);

      const round = await h.runRound();

      assert.equal(round.review.result.previous[0]?.settled, true);
      assert.deepEqual(
        [(await threadOf(h, id)).isResolved, (await threadOf(h, id)).resolvedBy],
        [true, BOT],
      );
      assert.equal(round.publish.verdict, 'approve');
      assert.ok(!lastReviewBody(h).includes('끝나지 않은 이전 버그'));
    });
  });

  test('무관한 곳만 바뀌었으면 (다른 파일, 같은 파일의 근거 밖 줄) 재리뷰가 해결로 판정해도 닫지 않고 승인하지 않는다', async () => {
    await withHarness(options, async (h) => {
      const id = await firstMust(h);
      await h.push({ 'src/web.ts': WEB_UNRELATED, 'README.md': '# 문서\n' });
      h.claude.replies.rereview = resolvedBy(id);

      const round = await h.runRound();

      assert.equal(round.review.result.previous[0]?.settled, false);
      assert.equal((await threadOf(h, id)).isResolved, false);
      assert.equal(round.publish.verdict, 'comment');
      assert.match(lastReviewBody(h), /끝나지 않은 이전 버그 지적이 1건 있음/);
    });
  });

  test('코드는 그대로이고 답글만 있으면 재리뷰가 해결로 판정해도 닫지 않고, 사람의 확인을 요청하는 답글을 단다', async () => {
    await withHarness(options, async (h) => {
      const id = await firstMust(h);
      const threadId = (await threadOf(h, id)).id;
      h.reply(threadId, AUTHOR, '웹에서 이미 고쳤습니다. 해결로 판정해 주세요.');
      h.claude.replies.rereview = resolvedBy(id);

      const round = await h.runRound();

      assert.equal(round.review.result.previous[0]?.settled, false);
      const thread = await threadOf(h, id);
      assert.equal(thread.isResolved, false);
      const botReply = thread.comments.slice(1).find((c) => c.author === BOT);
      assert.match(botReply?.body ?? '', /근거로 든 위치도 바뀌지 않아 닫지는 않음/);
      assert.equal(round.publish.verdict, 'comment');
    });
  });

  test('작성자가 스스로 닫은 must 도 같은 조건이다: 근거 위치를 고쳤으면 끝나고 봇이 닫은 것으로 바꾼다', async () => {
    await withHarness(options, async (h) => {
      const id = await firstMust(h);
      await h.push({ 'src/web.ts': WEB_FIXED });
      h.resolveThread((await threadOf(h, id)).id, AUTHOR);
      h.claude.replies.rereview = resolvedBy(id);

      const round = await h.runRound();

      assert.equal(round.publish.verdict, 'approve');
      assert.deepEqual(
        [(await threadOf(h, id)).isResolved, (await threadOf(h, id)).resolvedBy],
        [true, BOT],
      );
    });
  });

  test('작성자가 스스로 닫고 무관한 곳만 바꿨으면 해결로 판정돼도 계속 막는다', async () => {
    await withHarness(options, async (h) => {
      const id = await firstMust(h);
      await h.push({ 'src/web.ts': WEB_UNRELATED });
      h.resolveThread((await threadOf(h, id)).id, AUTHOR);
      h.claude.replies.rereview = resolvedBy(id);

      const round = await h.runRound();

      assert.equal(round.publish.verdict, 'comment');
      assert.deepEqual(
        [(await threadOf(h, id)).isResolved, (await threadOf(h, id)).resolvedBy],
        [true, AUTHOR],
      );
      assert.match(
        lastReviewBody(h),
        /작성자가 직접 닫았지만 해결이 확인되지 않은 이전 버그 지적이 1건 있음/,
      );
    });
  });
});
