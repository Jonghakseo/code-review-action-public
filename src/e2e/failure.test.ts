import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import type { AgentRunRecord } from '../core/schema/bundle.ts';
import { fail, finding, LINES, review, withHarness } from './harness.ts';

/** general 과 함께 security 도 항상 돈다. */
const TWO_REVIEWERS = { agents: { security: { activation: { always: true } } } };

const TWO_FINDINGS = review([
  finding({ title: '재시도에 상한이 없음' }),
  finding({
    title: 'charge 가 불리언을 돌려줌',
    category: 'correctness',
    startLine: LINES.charge.line,
    endLine: LINES.charge.line,
    quote: LINES.charge.quote,
  }),
]);

function attemptsOf(records: readonly AgentRunRecord[], label: string) {
  return records
    .find((record) => record.label === label)
    ?.attempts.map((a) => [a.profile, a.status, a.reason]);
}

describe('실패와 폴백', { concurrency: true }, () => {
  test('claude 가 구독 한도에 걸리면 codex 로 돌아 성공하고, 다음 리뷰어는 claude 를 건너뛴다', async () => {
    await withHarness(
      {
        config: { ...TWO_REVIEWERS, limits: { concurrency: 1 } },
        claude: { general: fail('rate_limited'), security: fail('rate_limited') },
        codex: { general: review([]), security: review([]) },
      },
      async (h) => {
        const round = await h.runRound();
        const { agents } = round.review.result;

        assert.deepEqual(attemptsOf(agents, 'general'), [
          ['claude', 'failed', 'rate_limited'],
          ['codex', 'ok', null],
        ]);
        assert.deepEqual(attemptsOf(agents, 'security'), [
          ['claude', 'skipped', 'rate_limited'],
          ['codex', 'ok', null],
        ]);
        assert.deepEqual(
          h.claude.calls.map((c) => c.label),
          ['general'],
        );
        assert.equal(h.submittedReviews().length, 1);
      },
    );
  });

  test('리뷰어 하나가 모든 프로필에서 실패하면 게시하되 일부 실패를 알리고 승인하지 않는다', async () => {
    await withHarness(
      {
        config: { ...TWO_REVIEWERS, verdict: { approve: true } },
        claude: { general: review([]), security: fail('error') },
        codex: { security: fail('error') },
      },
      async (h) => {
        const round = await h.runRound();
        assert.equal(round.review.result.status, 'partial');
        assert.notEqual(round.publish.verdict, 'approve');
        const [posted] = h.submittedReviews();
        assert.equal(posted?.state, 'COMMENTED');
        assert.doesNotMatch(posted?.body ?? '', /일부만 리뷰/);
        assert.match(
          posted?.body ?? '',
          /<code>security<\/code> 리뷰어 실행 실패로 해당 관점의 검토가 빠짐/,
        );
        assert.match(posted?.body ?? '', /다만 리뷰가 온전히 끝나지 않아 코멘트로 남김/);
      },
    );
  });

  test('보충 리뷰까지 실패하면 판정 근거 아래 알림에 리뷰하지 못한 파일을 적고, 승인 판정은 코멘트로 내린다', async () => {
    // general 이 diff 파일을 읽지 않고 답하고, 그 파일을 맡은 보충 리뷰도 실패한다.
    const unread = {
      output: { summary: '문제없다.', findings: [], humanReview: null },
      events: [],
    };
    await withHarness(
      {
        config: { verdict: { approve: true } },
        claude: { general: unread, 'general.catch-up': fail('error') },
        codex: { 'general.catch-up': fail('error') },
      },
      async (h) => {
        const round = await h.runRound();
        const { result } = round.review;
        assert.ok(result.agents.some((record) => record.label === 'general.catch-up-1'));
        assert.equal(result.status, 'partial');
        assert.equal(result.proposedVerdict, 'approve');
        assert.equal(round.publish.verdict, 'comment');
        const [posted] = h.submittedReviews();
        assert.equal(posted?.state, 'COMMENTED');
        const body = posted?.body ?? '';
        const capped = body.indexOf(
          '판정은 **승인**임. 다만 리뷰가 온전히 끝나지 않아 코멘트로 남김. 이유는 아래 알림에 있음.',
        );
        const unreadNote = body.indexOf('리뷰하지 못한 파일이 1개 있음');
        assert.ok(capped !== -1, body);
        assert.ok(unreadNote > capped, body);
        // general 은 첫 실행이 성공했으므로 끝내지 못한 리뷰어가 아니다.
        assert.doesNotMatch(body, /리뷰어 실행 실패로 해당 관점의 검토가 빠짐/);
      },
    );
  });

  test('리뷰어가 모두 실패하면 결과물을 쓰고 E_REVIEW_FAILED 로 멈추며 GitHub 에 쓰지 않는다', async () => {
    await withHarness(
      {
        // 첫 실행이 실패한 일반 리뷰어는 보충 리뷰로 한 번 더 맡긴다. 그것도 실패해야 모두 실패한 것이다.
        claude: { general: fail('error'), 'general.catch-up': fail('error') },
        codex: { general: fail('error'), 'general.catch-up': fail('error') },
      },
      async (h) => {
        const prepared = await h.prepare();
        assert.equal(prepared.run, true);
        await assert.rejects(
          h.review(),
          (error) => isUserError(error) && error.code === 'E_REVIEW_FAILED',
        );
        assert.ok(h.claude.calls.some((call) => call.label === 'general.catch-up-1'));
        const files = await h.resultFiles();
        assert.ok('result.json' in files);
        assert.ok('report.md' in files);
        assert.deepEqual(h.github.state.calls, []);
      },
    );
  });

  test('자격 증명이 하나도 없으면 E_BACKEND_UNAVAILABLE 로 멈춘다', async () => {
    await withHarness({ env: {} }, async (h) => {
      await h.prepare();
      await assert.rejects(
        h.review(),
        (error) => isUserError(error) && error.code === 'E_BACKEND_UNAVAILABLE',
      );
      assert.equal(h.claude.calls.length + h.codex.calls.length, 0);
    });
  });

  test('작성자가 dependabot 이면 prepare 가 건너뛴다', async () => {
    await withHarness({ author: 'dependabot[bot]' }, async (h) => {
      const prepared = await h.prepare();
      assert.equal(prepared.run, false);
      assert.equal(prepared.run === false && prepared.reason, 'author');
    });
  });

  test('잠금 파일만 바뀌면 리뷰 대상이 없어 prepare 가 건너뛴다', async () => {
    await withHarness(
      { headFiles: { 'package-lock.json': '{ "lockfileVersion": 3, "packages": {} }\n' } },
      async (h) => {
        const prepared = await h.prepare();
        assert.equal(prepared.run, false);
        assert.equal(prepared.run === false && prepared.reason, 'no_reviewable_files');
      },
    );
  });

  test('둘째 스레드를 붙이다 장애가 나면 보류 리뷰를 지우고 실패하며, 다시 돌리면 리뷰 하나로 게시된다', async () => {
    await withHarness({ claude: { general: TWO_FINDINGS } }, async (h) => {
      await h.prepare();
      await h.review();
      // createPendingReview, addThread(첫째), addThread(둘째) 순서다.
      h.github.state.failures.failOnWriteCall = h.github.state.calls.length + 3;

      await assert.rejects(h.publish(), /가짜 GitHub 장애/);
      assert.deepEqual(h.github.state.reviews, []);
      assert.deepEqual(await h.threads(), []);

      h.github.state.failures.failOnWriteCall = null;
      const again = await h.publish();
      assert.equal(again.status, 'published');
      assert.equal(h.submittedReviews().length, 1);
      assert.equal((await h.threads()).length, 2);
    });
  });

  test('GitHub 가 스레드 하나를 거부하면 나머지는 달리고 거부된 지적은 본문 목록에 들어간다', async () => {
    await withHarness({ claude: { general: TWO_FINDINGS } }, async (h) => {
      h.github.state.failures.rejectThreadsAt = [{ path: 'src/pay.ts', line: LINES.charge.line }];

      const round = await h.runRound();

      const threads = await h.threads();
      assert.equal(threads.length, 1);
      assert.equal(threads[0]?.line, LINES.loop.line);
      assert.equal(round.publish.listed, 1);
      assert.match(h.submittedReviews()[0]?.body ?? '', /charge 가 불리언을 돌려줌/);
    });
  });
});
