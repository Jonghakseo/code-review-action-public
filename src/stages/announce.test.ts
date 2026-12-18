import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import { formatSkipMarker, parseSkipMarker } from '../core/marker.ts';
import { SKIP_ANNOUNCE_TITLE, SKIP_REASON_TEXT } from '../core/messages.ts';
import { createLocalHost } from '../host/local.ts';
import { SHA_HEAD } from '../testing/builders.ts';
import { createFakeGitHub, makeRemotePullRequest } from '../testing/fake-github.ts';
import { type AnnounceSkipOptions, runAnnounceSkip } from './announce.ts';

const REPO = { owner: 'acme', name: 'app' };
const BOT = 'github-actions';
const RUN_URL = 'https://github.com/acme/app/actions/runs/1000';

function setup(seed: Parameters<typeof createFakeGitHub>[0] = {}) {
  const github = createFakeGitHub({ viewer: BOT, pr: makeRemotePullRequest(), ...seed });
  const logs: string[] = [];
  const host = createLocalHost(
    { inputs: {}, env: {} },
    { stdout: () => {}, stderr: (text) => logs.push(text) },
  );
  const announce = (options: Partial<AnnounceSkipOptions> = {}) =>
    runAnnounceSkip(
      { host, reader: github.reader, writer: github.writer },
      {
        repo: REPO,
        prNumber: 7,
        reason: 'too_many_files',
        runUrl: RUN_URL,
        dryRun: false,
        ...options,
      },
    );
  return { github, logs, announce };
}

describe('runAnnounceSkip', () => {
  test('처음 알리면 제목, 사유 문구, 실행 링크, 끝 줄의 건너뜀 마커가 든 코멘트를 하나 단다', async () => {
    const { github, announce } = setup();
    const outcome = await announce();

    assert.equal(outcome.status, 'announced');
    assert.equal(github.state.issueComments.length, 1);
    const comment = github.state.issueComments[0];
    assert.equal(outcome.commentUrl, comment?.url);
    const body = comment?.body ?? '';
    assert.ok(body.startsWith(SKIP_ANNOUNCE_TITLE), body);
    assert.ok(body.includes(SKIP_REASON_TEXT.too_many_files), body);
    assert.ok(body.includes(RUN_URL), body);
    assert.equal(
      body.split('\n').at(-1),
      formatSkipMarker({ reason: 'too_many_files', head: SHA_HEAD }),
    );
  });

  test('같은 커밋에 같은 사유로 이미 알렸으면 다시 달지 않는다', async () => {
    const { github, announce } = setup();
    await announce();
    const again = await announce();

    assert.equal(again.status, 'already_announced');
    assert.equal(again.commentUrl, github.state.issueComments[0]?.url);
    assert.equal(github.state.issueComments.length, 1);
  });

  test('커밋이 바뀌거나 사유가 다르면 다시 단다', async () => {
    const { github, announce } = setup();
    await announce();
    await announce({ reason: 'too_many_lines' });
    github.state.pr = { ...github.state.pr, headSha: 'c'.repeat(40) };
    await announce();

    assert.deepEqual(
      github.state.issueComments.map((comment) => parseSkipMarker(comment.body)),
      [
        { reason: 'too_many_files', head: SHA_HEAD },
        { reason: 'too_many_lines', head: SHA_HEAD },
        { reason: 'too_many_files', head: 'c'.repeat(40) },
      ],
    );
  });

  test('다른 계정이 마커를 흉내 낸 코멘트는 세지 않는다', async () => {
    const { github, announce } = setup({
      issueComments: [
        {
          id: 'IC_fake',
          author: 'mallory',
          body: `건너뜀\n${formatSkipMarker({ reason: 'too_many_files', head: SHA_HEAD })}`,
          createdAt: '2025-01-01T00:00:00Z',
          url: 'https://github.com/acme/app/pull/7#issuecomment-1',
        },
      ],
    });
    const outcome = await announce();

    assert.equal(outcome.status, 'announced');
    assert.equal(github.state.issueComments.length, 2);
  });

  test('PR 이 닫혀 있어도 알린다', async () => {
    const { github, announce } = setup({ pr: makeRemotePullRequest({ state: 'closed' }) });
    const outcome = await announce({ reason: 'not_open' });

    assert.equal(outcome.status, 'announced');
    assert.ok(github.state.issueComments[0]?.body.includes(SKIP_REASON_TEXT.not_open));
  });

  test('실행 주소를 모르면 링크 없이 단다', async () => {
    const { github, announce } = setup();
    await announce({ runUrl: null });
    assert.ok(!github.state.issueComments[0]?.body.includes('http'));
  });

  test('dryRun 이면 쓰지 않고 쓸 내용을 로그로 보여 준다', async () => {
    const { github, logs, announce } = setup();
    const outcome = await announce({ dryRun: true });

    assert.deepEqual(outcome, { status: 'dry_run', commentUrl: null });
    assert.equal(github.state.calls.length, 0);
    assert.match(logs.join(''), /\[dry-run\][\s\S]*AI 코드 리뷰를 건너뜀/);
  });

  test('쓰기가 거부되면 E_PERMISSION 이다', async () => {
    const { announce } = setup({ failures: { rejectIssueComment: true } });
    await assert.rejects(announce(), (error: unknown) => {
      assert.ok(isUserError(error));
      assert.equal(error.code, 'E_PERMISSION');
      return true;
    });
  });
});
