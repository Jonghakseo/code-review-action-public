import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseSkipMarker } from '../core/marker.ts';
import { SKIP_REASON_TEXT } from '../core/messages.ts';
import { PAY_HEAD, withHarness } from './harness.ts';

describe('건너뜀 알림', { concurrency: true }, () => {
  test('파일이 너무 많아 건너뛴 PR 에 알림 코멘트가 하나 달리고, 다시 알려도 늘지 않는다', async () => {
    await withHarness(
      {
        config: { gate: { maxChangedFiles: 1 } },
        headFiles: { 'src/pay.ts': PAY_HEAD, 'src/util.ts': 'export const one = 1;\n' },
      },
      async (h) => {
        const prepared = await h.prepare();
        assert.equal(prepared.run, false);
        if (prepared.run) return;
        assert.equal(prepared.reason, 'too_many_files');

        const first = await h.announceSkip(prepared.reason);
        const again = await h.announceSkip(prepared.reason);

        assert.equal(first.status, 'announced');
        assert.equal(again.status, 'already_announced');
        const comments = h.github.state.issueComments;
        assert.equal(comments.length, 1);
        assert.ok(comments[0]?.body.includes(SKIP_REASON_TEXT.too_many_files));
        assert.deepEqual(parseSkipMarker(comments[0]?.body ?? ''), {
          reason: 'too_many_files',
          head: h.headSha,
        });
        assert.equal(h.submittedReviews().length, 0);
      },
    );
  });
});
