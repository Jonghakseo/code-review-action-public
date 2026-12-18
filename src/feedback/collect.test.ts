import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  type FindingMarker,
  formatFindingMarker,
  formatOutcomesMarker,
  formatReviewMarker,
  type OutcomesMarker,
} from '../core/marker.ts';
import type { RepoRef } from '../core/schema/bundle.ts';
import type { FindingRecord } from '../core/schema/feedback.ts';
import type {
  GitHubReader,
  PullSummary,
  RemotePullRequest,
  RemoteReview,
  RemoteThread,
  RemoteThreadComment,
} from '../github/types.ts';
import { makePullRequest, SHA_HEAD } from '../testing/builders.ts';
import { classifyOutcome, collectFeedback, collectPullFeedback } from './collect.ts';

const REPO: RepoRef = { owner: 'acme', name: 'web' };
const BOT = 'review-bot';
const NOW = new Date('2026-05-01T00:00:00Z');
const ID_A = 'f_aaaaaaaaaaaa';
const ID_B = 'f_bbbbbbbbbbbb';

// ── 보조 함수 ─────────────────────────────────────────────────────────────

function signals(overrides: Partial<FindingRecord['signals']> = {}): FindingRecord['signals'] {
  return {
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    resolvedByBot: false,
    thumbsUp: 0,
    thumbsDown: 0,
    humanReplies: 0,
    rereviewStatus: null,
    ...overrides,
  };
}

function findingMarker(id: string): FindingMarker {
  return {
    id,
    reviewer: 'security',
    sources: ['security'],
    severity: 'should',
    category: 'security',
    verification: 'confirmed',
  };
}

function botReview(
  id: string,
  round: number,
  submittedAt: string,
  outcomes: OutcomesMarker = {},
  overrides: Partial<RemoteReview> = {},
): RemoteReview {
  const markers = [
    formatReviewMarker({ run: `run-${round}`, head: SHA_HEAD, mode: 'full', round }),
    formatOutcomesMarker(outcomes),
  ].filter((line) => line !== '');
  return {
    id,
    author: `${BOT}[bot]`,
    body: ['리뷰 본문', '', ...markers].join('\n'),
    state: 'COMMENTED',
    commitSha: SHA_HEAD,
    submittedAt,
    url: `https://github.com/acme/web/pull/1#review-${id}`,
    ...overrides,
  };
}

function comment(overrides: Partial<RemoteThreadComment> = {}): RemoteThreadComment {
  return {
    id: 'c1',
    reviewId: null,
    author: 'alice',
    body: '답글',
    createdAt: '2026-04-02T00:00:00Z',
    url: 'https://github.com/acme/web/pull/1#discussion_r1',
    thumbsUpBy: [],
    thumbsDownBy: [],
    ...overrides,
  };
}

function botComment(id: string, overrides: Partial<RemoteThreadComment> = {}): RemoteThreadComment {
  return comment({
    author: BOT,
    reviewId: 'r1',
    body: `지적 본문\n\n${formatFindingMarker(findingMarker(id))}`,
    ...overrides,
  });
}

function thread(
  comments: RemoteThreadComment[],
  overrides: Partial<RemoteThread> = {},
): RemoteThread {
  return {
    id: 't1',
    path: 'src/a.ts',
    side: 'RIGHT',
    line: 10,
    startLine: null,
    subject: 'line',
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    comments,
    ...overrides,
  };
}

function remotePull(number: number, overrides: Partial<RemotePullRequest> = {}): RemotePullRequest {
  const { mergeBaseSha: _, ...pull } = makePullRequest({
    number,
    url: `https://github.com/acme/web/pull/${number}`,
  });
  return {
    ...pull,
    createdAt: '2026-04-01T00:00:00Z',
    closedAt: null,
    defaultBranch: 'main',
    ...overrides,
  };
}

type FakePull = {
  pull: RemotePullRequest;
  reviews: RemoteReview[];
  threads: RemoteThread[];
  fail?: boolean;
};

function fakeReader(pulls: FakePull[]): GitHubReader {
  const find = (number: number): FakePull => {
    const found = pulls.find((entry) => entry.pull.number === number);
    if (found === undefined) throw new Error(`없는 PR: ${number}`);
    if (found.fail === true) throw new Error('API 오류');
    return found;
  };
  const unused = () => Promise.reject(new Error('쓰지 않는 메서드'));
  return {
    viewerLogin: () => Promise.resolve(BOT),
    getPullRequest: async (ref) => find(ref.number).pull,
    listReviews: async (ref) => find(ref.number).reviews,
    listThreads: async (ref) => find(ref.number).threads,
    listPullsUpdatedSince: async (): Promise<PullSummary[]> =>
      pulls.map((entry) => ({
        number: entry.pull.number,
        state: entry.pull.state,
        updatedAt: '2026-04-30T00:00:00Z',
      })),
    listFiles: unused,
    listIssueComments: unused,
    compare: unused,
    readFile: unused,
  };
}

function collectOne(entry: FakePull) {
  return collectPullFeedback({
    reader: fakeReader([entry]),
    repo: REPO,
    prNumber: entry.pull.number,
    botLogins: [BOT],
    now: NOW,
  });
}

// ── classifyOutcome ───────────────────────────────────────────────────────

describe('classifyOutcome', () => {
  const cases: Array<{
    name: string;
    signals: FindingRecord['signals'];
    state: 'open' | 'closed' | 'merged';
    expected: ReturnType<typeof classifyOutcome>;
  }> = [
    {
      name: '사람의 👎 가 👍 보다 많으면 rejected 다',
      signals: signals({ thumbsUp: 1, thumbsDown: 2 }),
      state: 'open',
      expected: { outcome: 'rejected', basis: 'thumbs_down' },
    },
    {
      name: '재리뷰가 resolved 로 판정하면 addressed 다',
      signals: signals({ rereviewStatus: 'resolved' }),
      state: 'open',
      expected: { outcome: 'addressed', basis: 'rereview' },
    },
    {
      name: '재리뷰가 accepted 로 판정하면 dismissed 다',
      signals: signals({ rereviewStatus: 'accepted' }),
      state: 'open',
      expected: { outcome: 'dismissed', basis: 'rereview' },
    },
    {
      name: '스레드가 닫혔고 줄이 바뀌었으면 addressed 다',
      signals: signals({ isResolved: true, isOutdated: true }),
      state: 'open',
      expected: { outcome: 'addressed', basis: 'resolved_outdated' },
    },
    {
      name: '스레드가 닫혔고 줄이 그대로면 dismissed 다',
      signals: signals({ isResolved: true }),
      state: 'open',
      expected: { outcome: 'dismissed', basis: 'resolved' },
    },
    {
      name: '스레드가 열려 있고 줄이 바뀌었으면 addressed 다',
      signals: signals({ isOutdated: true }),
      state: 'open',
      expected: { outcome: 'addressed', basis: 'outdated' },
    },
    {
      name: 'PR 이 닫혔고 사람의 답글이 있으면 dismissed 다',
      signals: signals({ humanReplies: 1 }),
      state: 'closed',
      expected: { outcome: 'dismissed', basis: 'replied' },
    },
    {
      name: 'PR 이 머지됐고 아무 신호가 없으면 ignored 다',
      signals: signals(),
      state: 'merged',
      expected: { outcome: 'ignored', basis: 'none' },
    },
    {
      name: 'PR 이 열려 있고 아무 신호가 없으면 pending 이다',
      signals: signals({ humanReplies: 2, thumbsUp: 1 }),
      state: 'open',
      expected: { outcome: 'pending', basis: 'none' },
    },
    {
      name: '👎 가 더 많으면 스레드가 닫히고 줄이 바뀌었어도 rejected 다',
      signals: signals({ thumbsDown: 1, isResolved: true, isOutdated: true }),
      state: 'merged',
      expected: { outcome: 'rejected', basis: 'thumbs_down' },
    },
    {
      name: '👎 가 더 많으면 재리뷰가 resolved 여도 rejected 다',
      signals: signals({ thumbsDown: 1, rereviewStatus: 'resolved' }),
      state: 'open',
      expected: { outcome: 'rejected', basis: 'thumbs_down' },
    },
    {
      name: '재리뷰 판정이 스레드 상태보다 먼저다',
      signals: signals({ rereviewStatus: 'accepted', isResolved: true, isOutdated: true }),
      state: 'merged',
      expected: { outcome: 'dismissed', basis: 'rereview' },
    },
    {
      name: '👍 와 👎 가 같으면 rejected 가 아니다',
      signals: signals({ thumbsUp: 1, thumbsDown: 1 }),
      state: 'closed',
      expected: { outcome: 'ignored', basis: 'none' },
    },
    {
      name: '재리뷰가 unresolved 면 스레드 상태로 판정한다',
      signals: signals({ rereviewStatus: 'unresolved', isOutdated: true }),
      state: 'open',
      expected: { outcome: 'addressed', basis: 'outdated' },
    },
  ];
  for (const { name, signals: input, state, expected } of cases) {
    test(name, () => {
      assert.deepEqual(classifyOutcome(input, state), expected);
    });
  }
});

// ── collectPullFeedback ───────────────────────────────────────────────────

describe('collectPullFeedback', () => {
  test('이 봇의 리뷰가 없으면 null 을 돌려준다', async () => {
    const humanReview = botReview('r1', 1, '2026-04-02T00:00:00Z', {}, { author: 'alice' });
    const unmarked = botReview('r2', 1, '2026-04-02T00:00:00Z', {}, { body: '마커 없음' });
    const pending = botReview(
      'r3',
      1,
      '2026-04-02T00:00:00Z',
      {},
      {
        state: 'PENDING',
        submittedAt: null,
      },
    );
    const result = await collectOne({
      pull: remotePull(1),
      reviews: [humanReview, unmarked, pending],
      threads: [thread([botComment(ID_A)])],
    });
    assert.equal(result, null);
  });

  test('사람이 연 스레드와 마커 없는 스레드는 빠진다', async () => {
    const result = await collectOne({
      pull: remotePull(1),
      reviews: [botReview('r1', 1, '2026-04-02T00:00:00Z')],
      threads: [
        thread([botComment(ID_A)]),
        thread([comment({ body: `사람 글\n\n${formatFindingMarker(findingMarker(ID_B))}` })]),
        thread([botComment(ID_B, { body: '마커 없는 봇 글' })]),
      ],
    });
    assert.deepEqual(
      result?.findings.map((finding) => finding.marker.id),
      [ID_A],
    );
  });

  test('반응과 답글은 사람의 것만 세고 봇이 닫았는지 표시한다', async () => {
    const result = await collectOne({
      pull: remotePull(1),
      reviews: [botReview('r1', 1, '2026-04-02T00:00:00Z')],
      threads: [
        thread(
          [
            botComment(ID_A, {
              thumbsUpBy: ['alice', `${BOT}[bot]`, BOT],
              thumbsDownBy: ['bob'],
            }),
            comment({ author: 'alice' }),
            comment({ author: `${BOT}[bot]` }),
            comment({ author: 'bob' }),
          ],
          { isResolved: true, resolvedBy: `${BOT}[bot]` },
        ),
      ],
    });
    assert.deepEqual(result?.findings[0]?.signals, {
      isResolved: true,
      isOutdated: false,
      resolvedBy: `${BOT}[bot]`,
      resolvedByBot: true,
      thumbsUp: 1,
      thumbsDown: 1,
      humanReplies: 2,
      rereviewStatus: null,
    });
  });

  test('판정 마커가 두 리뷰에 있으면 나중에 제출된 리뷰의 것을 쓴다', async () => {
    // 목록 순서와 제출 순서를 다르게 둔다.
    const later = botReview('r3', 3, '2026-04-04T00:00:00Z', { [ID_A]: 'resolved' });
    const earlier = botReview('r2', 2, '2026-04-03T00:00:00Z', {
      [ID_A]: 'unresolved',
      [ID_B]: 'accepted',
    });
    const result = await collectOne({
      pull: remotePull(1),
      reviews: [botReview('r1', 1, '2026-04-02T00:00:00Z'), later, earlier],
      threads: [thread([botComment(ID_A)]), thread([botComment(ID_B)])],
    });
    assert.deepEqual(
      result?.findings.map((finding) => [finding.signals.rereviewStatus, finding.outcome]),
      [
        ['resolved', 'addressed'],
        ['accepted', 'dismissed'],
      ],
    );
  });

  test('지적의 회차는 첫 코멘트가 속한 리뷰의 마커에서 온다', async () => {
    const result = await collectOne({
      pull: remotePull(1),
      reviews: [
        botReview('r1', 1, '2026-04-02T00:00:00Z'),
        botReview('r2', 2, '2026-04-03T00:00:00Z'),
      ],
      threads: [
        thread([botComment(ID_A, { reviewId: 'r2' })]),
        thread([botComment(ID_B, { reviewId: 'unknown' })]),
      ],
    });
    assert.deepEqual(
      result?.findings.map((finding) => finding.round),
      [2, null],
    );
  });

  test('PR 정보와 이 봇의 리뷰를 제출 순서대로 담는다', async () => {
    const result = await collectOne({
      pull: remotePull(7, { state: 'merged', closedAt: '2026-04-10T00:00:00Z' }),
      reviews: [
        botReview('r2', 2, '2026-04-03T00:00:00Z'),
        botReview('r1', 1, '2026-04-02T00:00:00Z'),
        botReview('h1', 1, '2026-04-02T00:00:00Z', {}, { author: 'alice' }),
      ],
      threads: [thread([botComment(ID_A)])],
    });
    assert.equal(result?.collectedAt, NOW.toISOString());
    assert.deepEqual(result?.pr, {
      number: 7,
      url: 'https://github.com/acme/web/pull/7',
      author: makePullRequest().author,
      state: 'merged',
      createdAt: '2026-04-01T00:00:00Z',
      closedAt: '2026-04-10T00:00:00Z',
    });
    assert.deepEqual(
      result?.reviews.map((review) => review.marker.round),
      [1, 2],
    );
    assert.deepEqual(
      [result?.findings[0]?.outcome, result?.findings[0]?.basis],
      ['ignored', 'none'],
    );
  });
});

// ── collectFeedback ───────────────────────────────────────────────────────

describe('collectFeedback', () => {
  let dataDir = '';
  const warnings: string[] = [];
  const host = { info: () => {}, warning: (message: string) => warnings.push(message) };

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'feedback-'));
    warnings.length = 0;
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  const withReview = (number: number): FakePull => ({
    pull: remotePull(number),
    reviews: [botReview('r1', 1, '2026-04-02T00:00:00Z')],
    threads: [thread([botComment(ID_A)])],
  });
  const run = (pulls: FakePull[], now = NOW) =>
    collectFeedback(
      { reader: fakeReader(pulls), host },
      { repo: REPO, botLogins: [BOT], since: new Date(0), now, dataDir },
    );
  const filePath = (number: number) => join(dataDir, 'acme', 'web', `pr-${number}.json`);

  test('봇이 리뷰한 PR 마다 파일을 쓰고 나머지는 건너뛴다', async () => {
    const result = await run([withReview(1), { pull: remotePull(2), reviews: [], threads: [] }]);
    assert.deepEqual(result, { collected: 1, skipped: 1 });

    const text = await readFile(filePath(1), 'utf8');
    assert.ok(text.endsWith('}\n'));
    assert.ok(text.includes('\n  "schemaVersion": 1,'));
    const saved = JSON.parse(text);
    assert.equal(saved.pr.number, 1);
    assert.equal(saved.collectedAt, NOW.toISOString());
    await assert.rejects(stat(filePath(2)));
  });

  test('같은 PR 을 다시 모으면 덮어쓴다', async () => {
    await run([withReview(1)]);
    const changed = withReview(1);
    changed.threads = [thread([botComment(ID_A)], { isOutdated: true })];
    await run([changed], new Date('2026-05-02T00:00:00Z'));

    const saved = JSON.parse(await readFile(filePath(1), 'utf8'));
    assert.equal(saved.findings[0].outcome, 'addressed');
    assert.equal(saved.collectedAt, '2026-05-02T00:00:00.000Z');
  });

  test('collectedAt 만 다르면 파일을 다시 쓰지 않는다', async () => {
    await run([withReview(1)]);
    const before = await readFile(filePath(1), 'utf8');
    await run([withReview(1)], new Date('2026-05-02T00:00:00Z'));
    assert.equal(await readFile(filePath(1), 'utf8'), before);
  });

  test('깨진 파일이 있으면 덮어쓴다', async () => {
    await run([withReview(1)]);
    await writeFile(filePath(1), '{ 깨짐');
    await run([withReview(1)]);
    assert.equal(JSON.parse(await readFile(filePath(1), 'utf8')).pr.number, 1);
  });

  test('PR 하나가 실패해도 나머지를 모으고 경고한다', async () => {
    const result = await run([{ ...withReview(1), fail: true }, withReview(2)]);
    assert.deepEqual(result, { collected: 1, skipped: 0 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /#1/);
    await stat(filePath(2));
  });

  test('모든 PR 이 실패하면 예외를 던진다', async () => {
    await assert.rejects(run([{ ...withReview(1), fail: true }]), /모두 실패/);
  });

  test('갱신된 PR 이 없으면 아무것도 쓰지 않는다', async () => {
    assert.deepEqual(await run([]), { collected: 0, skipped: 0 });
  });
});
