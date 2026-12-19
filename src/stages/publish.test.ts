import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import { formatReviewMarker } from '../core/marker.ts';
import { renderFindingComment } from '../core/render.ts';
import type {
  AgentRunRecord,
  FinalFinding,
  PreviousOutcome,
  ResultBundle,
} from '../core/schema/bundle.ts';
import type { RemoteReview, RemoteThread } from '../github/types.ts';
import { createLocalHost } from '../host/local.ts';
import {
  makeChangedFile,
  makeFinding,
  makeResultBundle,
  makeRisk,
  SHA_BASE,
  SHA_HEAD,
} from '../testing/builders.ts';
import {
  createFakeGitHub,
  type FakeGitHubSeed,
  makeRemotePullRequest,
} from '../testing/fake-github.ts';
import { type PublishOptions, runPublish } from './publish.ts';

const REPO = { owner: 'acme', name: 'app' };
const CONFIG_PATH = '.github/code-review/config.yml';
const BOT = 'github-actions';

let temp: string;
let counter = 0;

before(async () => {
  temp = await mkdtemp(path.join(tmpdir(), 'cra-publish-'));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// ── 보조 ──────────────────────────────────────────────────────────────────

function recordingHost() {
  const logs: string[] = [];
  const summary: string[] = [];
  const host = createLocalHost(
    { inputs: {}, env: {} },
    { stdout: (text) => summary.push(text), stderr: (text) => logs.push(text) },
  );
  return {
    host,
    logs,
    summary,
    warnings: () => logs.filter((line) => line.startsWith('[warn]')),
  };
}

function agentRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    agent: 'general',
    role: 'reviewer',
    label: 'general',
    status: 'ok',
    profile: 'claude',
    family: 'claude',
    attempts: [],
    durationMs: 1000,
    usage: null,
    ...overrides,
  };
}

function lineFinding(overrides: Partial<FinalFinding> = {}): FinalFinding {
  return makeFinding({ severity: 'should', originalSeverity: 'should', ...overrides });
}

function fileFinding(overrides: Partial<FinalFinding> = {}): FinalFinding {
  return makeFinding({
    severity: 'should',
    originalSeverity: 'should',
    title: '파일 단위 지적',
    disposition: 'file',
    anchor: { kind: 'file', path: 'src/pay.ts', reason: 'quote_not_found' },
    ...overrides,
  });
}

function summaryFinding(overrides: Partial<FinalFinding> = {}): FinalFinding {
  return makeFinding({
    severity: 'nit',
    originalSeverity: 'nit',
    title: '목록에 들어갈 지적',
    disposition: 'summary',
    dispositionReason: 'cap',
    ...overrides,
  });
}

function result(overrides: Partial<ResultBundle> = {}): ResultBundle {
  return makeResultBundle({ agents: [agentRun()], ...overrides });
}

async function writeResult(content: unknown): Promise<string> {
  counter += 1;
  const dir = path.join(temp, `result-${counter}`);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'result.json'),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return dir;
}

function seed(config: string | null, overrides: FakeGitHubSeed = {}): FakeGitHubSeed {
  return {
    viewer: BOT,
    pr: makeRemotePullRequest(),
    files: [withoutExcluded(makeChangedFile('src/pay.ts'))],
    repoFiles: config === null ? {} : { [SHA_BASE]: { [CONFIG_PATH]: config } },
    ...overrides,
  };
}

function withoutExcluded(file: ReturnType<typeof makeChangedFile>) {
  const { excludedBy: _, ...rest } = file;
  return rest;
}

async function publish(
  github: ReturnType<typeof createFakeGitHub>,
  bundle: unknown,
  options: Partial<PublishOptions> = {},
) {
  const recorder = recordingHost();
  const resultDir = await writeResult(bundle);
  const outcome = await runPublish(
    { host: recorder.host, reader: github.reader, writer: github.writer },
    {
      result: { from: 'dir', dir: resultDir },
      repo: REPO,
      prNumber: 7,
      configDir: '.github/code-review',
      runUrl: 'https://github.com/acme/app/actions/runs/1000',
      dryRun: false,
      ...options,
    },
  );
  return { outcome, ...recorder };
}

function submitted(github: ReturnType<typeof createFakeGitHub>) {
  return github.state.reviews.filter((review) => review.state !== 'PENDING');
}

function submitEvents(github: ReturnType<typeof createFakeGitHub>) {
  return github.state.calls.flatMap((call) =>
    call.method === 'submitReview' ? [call.input.event] : [],
  );
}

function botReview(id: string, overrides: Partial<RemoteReview> & { run?: string } = {}) {
  const { run = 'old-run', ...rest } = overrides;
  return {
    id,
    author: BOT,
    body: `이전 리뷰\n\n${formatReviewMarker({ run, head: SHA_BASE, mode: 'full', round: 1 })}`,
    state: 'COMMENTED',
    commitSha: SHA_BASE,
    submittedAt: '2025-01-01T00:00:00Z',
    url: `https://github.com/acme/app/pull/7#${id}`,
    ...rest,
  } satisfies RemoteReview;
}

function remoteThread(
  id: string,
  finding: FinalFinding,
  overrides: Partial<RemoteThread> & { author?: string } = {},
): RemoteThread {
  const { author = BOT, ...rest } = overrides;
  return {
    id,
    path: 'src/pay.ts',
    side: 'RIGHT',
    line: 2,
    startLine: null,
    subject: 'line',
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    comments: [
      {
        id: `${id}-c1`,
        reviewId: 'R_old',
        author,
        body: renderFindingComment(finding),
        createdAt: '2025-01-01T00:00:00Z',
        url: `https://github.com/acme/app/pull/7#discussion_${id}`,
        thumbsUpBy: [],
        thumbsDownBy: [],
      },
    ],
    ...rest,
  };
}

function outcome(
  threadId: string,
  findingId: string,
  overrides: Partial<PreviousOutcome> = {},
): PreviousOutcome {
  return {
    findingId,
    threadId,
    severity: 'should',
    title: '이전 지적',
    url: `https://github.com/acme/app/pull/7#discussion_${threadId}`,
    status: 'resolved',
    note: '고쳐졌다.',
    settled: true,
    fileChanged: true,
    ...overrides,
  };
}

async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isUserError(error), `UserError 가 아니다: ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

const APPROVE_CONFIG = 'verdict:\n  approve: true\n';

// ── 테스트 ────────────────────────────────────────────────────────────────

describe('runPublish 게시', () => {
  test('줄, 파일 단위, 목록 지적이 리뷰 한 건으로 게시되고 제출은 한 번이다', async () => {
    const github = createFakeGitHub(seed(null));
    const inline = lineFinding({ title: '줄 지적' });
    const file = fileFinding();
    const listed = summaryFinding();
    const { outcome: out } = await publish(github, result({ findings: [inline, file, listed] }));

    assert.equal(out.status, 'published');
    assert.deepEqual(
      { inline: out.inline, file: out.file, listed: out.listed, verdict: out.verdict },
      { inline: 1, file: 1, listed: 1, verdict: 'comment' },
    );
    assert.equal(submitEvents(github).length, 1);
    const reviews = submitted(github);
    assert.equal(reviews.length, 1);
    assert.match(reviews[0]?.body ?? '', /<!-- cra:review v=1 run=1000-1 /);
    assert.match(reviews[0]?.body ?? '', /목록에 들어갈 지적/);
    assert.equal(out.reviewUrl, reviews[0]?.url);

    const threads = await github.reader.listThreads({ ...REPO, number: 7 });
    assert.deepEqual(
      threads.map((t) => ({ subject: t.subject, line: t.line })),
      [
        { subject: 'line', line: 2 },
        { subject: 'file', line: null },
      ],
    );
    assert.match(threads[0]?.comments[0]?.body ?? '', /cra:finding v=1 id=/);
  });

  test('지적 코멘트에 그 지적에 묶인 지적을 함께 적는다', async () => {
    const github = createFakeGitHub(seed(null));
    const lead = lineFinding({ id: 'f_0000000000a1', title: '대표 지적' });
    const twin = lineFinding({
      id: 'f_0000000000a2',
      title: '묶인 지적',
      reviewer: 'security',
      disposition: 'dropped',
      dispositionReason: 'duplicate',
      duplicateOf: lead.id,
    });
    const other = lineFinding({
      id: 'f_0000000000a3',
      title: '다른 이유로 버린 지적',
      disposition: 'dropped',
      dispositionReason: 'check_failed',
      duplicateOf: null,
    });
    const { outcome: out } = await publish(github, result({ findings: [lead, twin, other] }));

    assert.equal(out.inline, 1);
    const [thread] = await github.reader.listThreads({ ...REPO, number: 7 });
    const comment = thread?.comments[0]?.body ?? '';
    assert.match(comment, /함께 묶은 지적/);
    assert.match(comment, /묶인 지적/);
    assert.doesNotMatch(comment, /다른 이유로 버린 지적/);
  });

  test('같은 결과를 두 번 게시하면 두 번째는 already_published 이고 리뷰가 늘지 않는다', async () => {
    const github = createFakeGitHub(seed(null));
    const bundle = result({ findings: [lineFinding()] });
    await publish(github, bundle);
    const { outcome: second } = await publish(github, bundle);

    assert.equal(second.status, 'already_published');
    assert.equal(submitted(github).length, 1);
    assert.equal(github.state.calls.filter((c) => c.method === 'createPendingReview').length, 1);
  });

  test('남아 있던 이 계정의 보류 리뷰를 지우고 시작한다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        reviews: [botReview('R_pending', { state: 'PENDING', submittedAt: null, body: '' })],
      }),
    );
    await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(github.state.calls[0]?.method, 'deleteReview');
    assert.equal(github.state.calls[0]?.input, 'R_pending');
    assert.equal(submitted(github).length, 1);
  });

  test('PR 이 닫혀 있으면 skipped_closed 이고 아무것도 쓰지 않는다', async () => {
    const github = createFakeGitHub(seed(null, { pr: makeRemotePullRequest({ state: 'closed' }) }));
    const { outcome: out } = await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(out.status, 'skipped_closed');
    assert.equal(github.state.calls.length, 0);
  });

  test('dryRun 이면 쓰기 호출이 하나도 없고 쓸 내용을 로그로 보여 준다', async () => {
    const old = lineFinding({ id: 'f_00000000aaaa' });
    const github = createFakeGitHub(
      seed(null, {
        reviews: [botReview('R_old', { state: 'APPROVED' })],
        threads: [remoteThread('T1', old)],
      }),
    );
    const { outcome: out, logs } = await publish(
      github,
      result({
        findings: [lineFinding({ title: '줄 지적' })],
        previous: [outcome('T1', old.id)],
      }),
      { dryRun: true },
    );

    assert.equal(out.status, 'dry_run');
    assert.equal(github.state.calls.length, 0);
    const text = logs.join('');
    assert.match(text, /\[dry-run\] 스레드/);
    assert.match(text, /\[dry-run\] 리뷰 COMMENT/);
    assert.match(text, /\[dry-run\] 스레드 닫기 T1/);
    assert.match(text, /\[dry-run\] 리뷰 철회 R_old/);
  });
});

describe('runPublish 입력 검증', () => {
  test('결과의 저장소가 다르면 E_BUNDLE_INVALID 이다', async () => {
    const github = createFakeGitHub(seed(null));
    await rejectsWithCode(
      publish(github, result({ repo: { owner: 'acme', name: 'other' } })),
      'E_BUNDLE_INVALID',
    );
    assert.equal(github.state.calls.length, 0);
  });

  test('결과의 PR 번호가 다르면 E_BUNDLE_INVALID 이다', async () => {
    const github = createFakeGitHub(seed(null));
    await rejectsWithCode(publish(github, result(), { prNumber: 8 }), 'E_BUNDLE_INVALID');
  });

  test('스키마에 맞지 않는 result.json 은 E_BUNDLE_INVALID 이다', async () => {
    const github = createFakeGitHub(seed(null));
    await rejectsWithCode(publish(github, { ...result(), verdict: 'merge' }), 'E_BUNDLE_INVALID');
    await rejectsWithCode(publish(github, '{ 깨진 JSON'), 'E_BUNDLE_INVALID');
  });

  test('result.json 이 없으면 E_BUNDLE_INVALID 이다', async () => {
    const github = createFakeGitHub(seed(null));
    const recorder = recordingHost();
    await rejectsWithCode(
      runPublish(
        { host: recorder.host, reader: github.reader, writer: github.writer },
        {
          result: { from: 'dir', dir: path.join(temp, 'missing') },
          repo: REPO,
          prNumber: 7,
          configDir: '.github/code-review',
          runUrl: null,
          dryRun: false,
        },
      ),
      'E_BUNDLE_INVALID',
    );
  });
});

describe('runPublish 결과를 글로 받을 때 (잡 출력)', () => {
  const options = (json: string): PublishOptions => ({
    result: { from: 'data', json },
    repo: REPO,
    prNumber: 7,
    configDir: '.github/code-review',
    runUrl: 'https://github.com/acme/app/actions/runs/1000',
    dryRun: false,
  });

  test('결과 디렉터리 없이 게시하고, 파일로 받았을 때와 같은 리뷰를 만든다', async () => {
    const bundle = result({ findings: [lineFinding()] });
    const fromFile = createFakeGitHub(seed(null));
    await publish(fromFile, bundle);

    const fromData = createFakeGitHub(seed(null));
    const out = await runPublish(
      { host: recordingHost().host, reader: fromData.reader, writer: fromData.writer },
      options(JSON.stringify(bundle)),
    );
    assert.equal(out.status, 'published');
    assert.equal(out.inline, 1);
    assert.deepEqual(submitted(fromData), submitted(fromFile));
  });

  test('글이 JSON 이 아니거나 형식에 맞지 않으면 어느 입력인지 알려 준다', async () => {
    const github = createFakeGitHub(seed(null));
    const deps = { host: recordingHost().host, reader: github.reader, writer: github.writer };
    await assert.rejects(
      runPublish(deps, options('{ 깨진 JSON')),
      /result-data 입력 이 JSON 이 아닙니다/,
    );
    await assert.rejects(
      runPublish(deps, options(JSON.stringify({ ...result(), verdict: 'merge' }))),
      /result-data 입력 이 형식에 맞지 않습니다/,
    );
    assert.equal(submitted(github).length, 0);
  });

  test('다른 PR 의 결과면 게시하지 않는다', async () => {
    const github = createFakeGitHub(seed(null));
    const other = result();
    await rejectsWithCode(
      runPublish(
        { host: recordingHost().host, reader: github.reader, writer: github.writer },
        { ...options(JSON.stringify(other)), prNumber: other.pr.number + 1 },
      ),
      'E_BUNDLE_INVALID',
    );
  });
});

describe('runPublish 판정', () => {
  const must = (overrides: Partial<FinalFinding> = {}) =>
    makeFinding({ severity: 'must', title: '버그 지적', ...overrides });
  const body = (github: ReturnType<typeof createFakeGitHub>) => submitted(github)[0]?.body ?? '';

  test('코드는 판정을 올리지 않는다: 오케스트레이터가 코멘트라고 했으면 must 가 있고 설정이 다 켜져 있어도 COMMENT 다', async () => {
    const github = createFakeGitHub(seed('verdict:\n  approve: true\n  requestChanges: true\n'));
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'comment', findings: [must()] }),
    );
    assert.equal(out.verdict, 'comment');
    assert.deepEqual(submitEvents(github), ['COMMENT']);

    const clean = createFakeGitHub(seed(APPROVE_CONFIG));
    const { outcome: quiet } = await publish(clean, result({ proposedVerdict: 'comment' }));
    assert.equal(quiet.verdict, 'comment');
  });

  test('결과 파일의 verdict 를 approve 로 고쳐 써도 오케스트레이터의 판정이 코멘트면 승인하지 않는다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG));
    const { outcome: out, logs } = await publish(
      github,
      result({ proposedVerdict: 'comment', verdict: 'approve', findings: [lineFinding()] }),
    );
    assert.equal(out.verdict, 'comment');
    assert.deepEqual(submitEvents(github), ['COMMENT']);
    assert.ok(logs.some((line) => /결과 파일 approve → comment/.test(line)));
  });

  test('위험도가 없던 때의 결과 파일(risk 키 없음)은 approveMaxRisk 가 있으면 승인하지 않는다', async () => {
    const github = createFakeGitHub(
      seed('verdict:\n  approve: true\n  approveMaxRisk: very_high\n'),
    );
    const { risk: _risk, ...old } = result({ proposedVerdict: 'approve', findings: [] });
    const { outcome: out } = await publish(github, old);
    assert.equal(out.verdict, 'comment');
    assert.deepEqual(submitEvents(github), ['COMMENT']);
    assert.match(body(github), /위험도를 정하지 못해 코멘트로 남김/);

    // 한계를 정하지 않은 저장소에서는 예전 결과도 전처럼 승인된다.
    const plain = createFakeGitHub(seed(APPROVE_CONFIG));
    await publish(plain, old);
    assert.deepEqual(submitEvents(plain), ['APPROVE']);
  });

  test('위험도가 approveMaxRisk 이하면 APPROVE 이고 본문에 위험도가 보인다', async () => {
    const github = createFakeGitHub(seed('verdict:\n  approve: true\n  approveMaxRisk: medium\n'));
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [], risk: makeRisk('medium') }),
    );
    assert.equal(out.verdict, 'approve');
    assert.deepEqual(submitEvents(github), ['APPROVE']);
    assert.match(body(github), /!\[위험도: 보통\]/);
    assert.match(body(github), /^> \*\*위험도\*\* 보통 · 결제 재시도<br>결제가 두 번 청구됨\.$/m);
  });

  test('오케스트레이터가 승인했고 모든 조건을 만족하면 APPROVE 다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG));
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [lineFinding()] }),
    );
    assert.equal(out.verdict, 'approve');
    assert.deepEqual(submitEvents(github), ['APPROVE']);
  });

  const lowered: Array<{
    name: string;
    config: string;
    bundle: Partial<ResultBundle>;
    seed?: FakeGitHubSeed;
    reason: RegExp;
  }> = [
    {
      name: 'base 설정이 승인을 켜지 않았다',
      config: '',
      bundle: {},
      reason: /저장소 설정상 이 판정은 코멘트로만 남김/,
    },
    {
      name: '일부만 리뷰했다',
      config: APPROVE_CONFIG,
      bundle: { status: 'partial' },
      reason: /다만 리뷰가 온전히 끝나지 않아 코멘트로 남김\. 이유는 아래 알림에 있음\./,
    },
    {
      name: '성공한 리뷰어가 없다',
      config: APPROVE_CONFIG,
      bundle: { agents: [agentRun({ status: 'failed' })] },
      reason: /리뷰를 끝낸 리뷰어가 없어 코멘트로 남김/,
    },
    {
      name: '버려지지 않은 must 지적이 있다',
      config: APPROVE_CONFIG,
      bundle: { findings: [must()] },
      reason: /다만 끝나지 않은 버그 지적이 있어 코멘트로 남김/,
    },
    {
      name: '막는 이전 must 스레드가 있다',
      config: APPROVE_CONFIG,
      bundle: {},
      seed: { threads: [remoteThread('T_must', must({ id: 'f_0000000000f1' }))] },
      reason: /다만 끝나지 않은 버그 지적이 있어 코멘트로 남김/,
    },
    {
      name: '리뷰어가 must 로 낸 지적을 오케스트레이터가 체크리스트로 버렸다',
      config: APPROVE_CONFIG,
      bundle: {
        findings: [
          must({
            disposition: 'dropped',
            dispositionReason: 'check_failed',
            failedChecks: ['unintended'],
            verification: { status: 'refuted', reason: '의도라고 적혀 있다.', profile: 'claude' },
          }),
        ],
      },
      reason: /리뷰어가 버그로 본 지적 중에 확인 단계에서 빠지거나 낮아진 것이 있어 코멘트로 남김/,
    },
    {
      name: '위험도가 base 설정의 approveMaxRisk 를 넘는다',
      config: 'verdict:\n  approve: true\n  approveMaxRisk: medium\n',
      bundle: { risk: makeRisk('high') },
      reason: /위험도가 AI 승인 한도를 넘어 코멘트로 남김/,
    },
    {
      name: 'approveMaxRisk 가 있는데 결과에 위험도가 없다',
      config: 'verdict:\n  approve: true\n  approveMaxRisk: very_high\n',
      bundle: { risk: null },
      reason: /위험도를 정하지 못해 코멘트로 남김/,
    },
  ];
  for (const entry of lowered) {
    test(`오케스트레이터가 승인해도 ${entry.name}면 COMMENT 이고 본문에 이유가 나온다`, async () => {
      const github = createFakeGitHub(seed(entry.config, entry.seed));
      const { outcome: out, logs } = await publish(
        github,
        result({ proposedVerdict: 'approve', findings: [], ...entry.bundle }),
      );
      assert.equal(out.verdict, 'comment');
      assert.deepEqual(submitEvents(github), ['COMMENT']);
      assert.match(body(github), entry.reason);
      assert.ok(
        logs.some((line) => /오케스트레이터의 판정 approve 을 comment 로 게시합니다/.test(line)),
      );
    });
  }

  test('head 가 바뀌었으면 승인을 코멘트로 낮추고 알리며, 줄을 다시 대조하지 않는다', async () => {
    const moved = 'd'.repeat(40);
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, {
        pr: makeRemotePullRequest({ headSha: moved }),
        // 지금 diff 에는 이 줄이 없지만 리뷰한 커밋 기준으로 단다.
        files: [withoutExcluded(makeChangedFile('src/other.ts'))],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [lineFinding()] }),
    );

    assert.equal(out.verdict, 'comment');
    assert.equal(out.inline, 1);
    const create = github.state.calls.find((call) => call.method === 'createPendingReview');
    assert.equal(create?.method === 'createPendingReview' && create.input.commitSha, SHA_HEAD);
    assert.match(body(github), /새 커밋 ddddddd/);
    assert.match(body(github), /리뷰한 뒤에 새 커밋이 올라와 코멘트로 남김/);
  });

  test('head 가 바뀌어도 승인이 아니던 판정에는 낮춘 이유를 붙이지 않는다', async () => {
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, { pr: makeRemotePullRequest({ headSha: 'd'.repeat(40) }) }),
    );
    await publish(github, result({ proposedVerdict: 'comment' }));
    assert.match(body(github), /새 커밋 ddddddd/);
    assert.doesNotMatch(body(github), /리뷰한 뒤에 새 커밋이 올라와 코멘트로 남김/);
  });

  test('수정 요청은 오케스트레이터가 수정 요청이라고 했고 설정이 켜져 있을 때만 나간다', async () => {
    const on = createFakeGitHub(seed('verdict:\n  requestChanges: true\n'));
    const { outcome: posted } = await publish(
      on,
      result({ proposedVerdict: 'request_changes', findings: [must()] }),
    );
    assert.equal(posted.verdict, 'request_changes');
    assert.deepEqual(submitEvents(on), ['REQUEST_CHANGES']);

    const off = createFakeGitHub(seed(null));
    const { outcome: capped } = await publish(
      off,
      result({ proposedVerdict: 'request_changes', findings: [must()] }),
    );
    assert.equal(capped.verdict, 'comment');
    assert.match(body(off), /저장소 설정상 이 판정은 코멘트로만 남김/);
  });

  test('오케스트레이터가 판정하지 못했으면 승인하지 않는다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG));
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: null, verdictReason: '', findings: [lineFinding()] }),
    );
    assert.equal(out.verdict, 'comment');
    assert.match(body(github), /판정을 내리지 못해 코멘트로 남김/);
  });

  test('오케스트레이터가 판정하지 못했고 막는 지적이 있으면 설정이 켜져 있을 때 수정 요청을 낸다', async () => {
    const github = createFakeGitHub(
      seed('verdict:\n  requestChanges: true\n', {
        threads: [remoteThread('T_must', must({ id: 'f_0000000000f2' }))],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ mode: 'rereview', proposedVerdict: null, verdictReason: '', findings: [] }),
    );
    assert.equal(out.verdict, 'request_changes');
    assert.match(body(github), /끝나지 않은 버그 지적이 있어 수정 요청으로 남김/);
  });

  test('잡 요약에 오케스트레이터의 판정과 낮춘 이유를 적는다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG));
    const { summary } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [must()] }),
    );
    const text = summary.join('');
    assert.match(text, /- 판정: 💬 코멘트 \(낮춘 이유: `must_open`\)/);
    assert.match(text, /- 오케스트레이터 판정: ✅ 승인/);
  });
});

describe('runPublish 버그 지적이 남아 있을 때의 예전 수정 요청', () => {
  const must = makeFinding({ id: 'f_0000000000f3', severity: 'must', title: '이전 버그' });
  const REQUEST_CONFIG = 'verdict:\n  requestChanges: true\n';
  const states = (github: ReturnType<typeof createFakeGitHub>) =>
    Object.fromEntries(github.state.reviews.map((review) => [review.id, review.state]));

  test('막는 지적이 있으면 판정이 코멘트여도 예전 수정 요청을 거두지 않고 알린다. 예전 승인은 철회한다', async () => {
    const github = createFakeGitHub(
      seed(REQUEST_CONFIG, {
        reviews: [
          botReview('R_changes', { state: 'CHANGES_REQUESTED' }),
          botReview('R_approved', { state: 'APPROVED' }),
        ],
        threads: [remoteThread('T_must', must)],
      }),
    );
    const { outcome: out, summary } = await publish(
      github,
      result({ mode: 'rereview', proposedVerdict: 'comment', findings: [] }),
    );

    assert.equal(out.verdict, 'comment');
    assert.equal(out.dismissed, 1);
    assert.equal(states(github).R_changes, 'CHANGES_REQUESTED');
    assert.equal(states(github).R_approved, 'DISMISSED');
    const text =
      submitted(github).find((review) => review.id !== 'R_changes' && review.id !== 'R_approved')
        ?.body ?? '';
    assert.match(text, /끝나지 않은 버그 지적이 1건 있어 예전에 남긴 수정 요청을 그대로 둠/);
    assert.match(summary.join(''), /철회한 리뷰 1건/);
  });

  test('막는 지적이 없으면 예전 수정 요청을 철회한다', async () => {
    const github = createFakeGitHub(
      seed(REQUEST_CONFIG, { reviews: [botReview('R_changes', { state: 'CHANGES_REQUESTED' })] }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'comment', findings: [lineFinding()] }),
    );
    assert.equal(out.dismissed, 1);
    assert.equal(states(github).R_changes, 'DISMISSED');
    assert.doesNotMatch(submitted(github).at(-1)?.body ?? '', /예전에 남긴 수정 요청을 그대로 둠/);
  });

  test('이번 리뷰의 버그 지적도 막는 지적으로 센다', async () => {
    const github = createFakeGitHub(
      seed(null, { reviews: [botReview('R_changes', { state: 'CHANGES_REQUESTED' })] }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'comment', findings: [makeFinding({ severity: 'must' })] }),
    );
    assert.equal(out.dismissed, 0);
    assert.equal(states(github).R_changes, 'CHANGES_REQUESTED');
  });

  test('이미 게시된 리뷰를 다시 만났을 때도 막는 지적이 있으면 예전 수정 요청을 거두지 않는다', async () => {
    const github = createFakeGitHub(
      seed(REQUEST_CONFIG, {
        reviews: [
          botReview('R_changes', {
            state: 'CHANGES_REQUESTED',
            submittedAt: '2025-01-01T00:00:00Z',
          }),
          botReview('R_this', { run: '1000-1', submittedAt: '2025-01-02T00:00:00Z' }),
        ],
        threads: [remoteThread('T_must', must)],
      }),
    );
    const { outcome: out, logs } = await publish(
      github,
      result({ mode: 'rereview', proposedVerdict: 'comment', findings: [] }),
    );
    assert.equal(out.status, 'already_published');
    assert.equal(out.dismissed, 0);
    assert.equal(states(github).R_changes, 'CHANGES_REQUESTED');
    assert.ok(logs.some((line) => /예전 수정 요청을 거두지 않았습니다/.test(line)));
  });

  test('dry-run 이면 거두지 않을 수정 요청을 철회 목록에 넣지 않고 오케스트레이터의 판정을 보여 준다', async () => {
    const github = createFakeGitHub(
      seed(REQUEST_CONFIG, {
        reviews: [botReview('R_changes', { state: 'CHANGES_REQUESTED' })],
        threads: [remoteThread('T_must', must)],
      }),
    );
    const { logs } = await publish(
      github,
      result({ mode: 'rereview', proposedVerdict: 'comment', findings: [] }),
      { dryRun: true },
    );
    const text = logs.join('');
    assert.doesNotMatch(text, /\[dry-run\] 리뷰 철회 R_changes/);
    assert.match(text, /\[dry-run\] 오케스트레이터 판정 COMMENT, 게시 판정 COMMENT/);
    assert.match(text, /예전 수정 요청을 거두지 않았습니다/);
  });
});

describe('runPublish 거부와 장애', () => {
  test('GitHub 가 스레드 하나를 거부하면 나머지는 달리고 그 지적은 본문 목록으로 간다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        files: [
          withoutExcluded(makeChangedFile('src/pay.ts')),
          withoutExcluded(makeChangedFile('src/b.ts')),
        ],
        failures: { rejectThreadsAt: [{ path: 'src/b.ts' }] },
      }),
    );
    const ok = lineFinding({ title: '살아남는 지적' });
    const blocked = lineFinding({
      title: '거부되는 지적',
      anchor: {
        kind: 'line',
        path: 'src/b.ts',
        side: 'RIGHT',
        startLine: 2,
        line: 2,
        match: 'exact',
      },
    });
    const { outcome: out } = await publish(github, result({ findings: [ok, blocked] }));

    assert.deepEqual({ inline: out.inline, listed: out.listed }, { inline: 1, listed: 1 });
    const body = submitted(github)[0]?.body ?? '';
    assert.match(body, /거부되는 지적/);
    assert.match(body, /GitHub 가 받지 않은 코멘트 1건/);
  });

  test('지금 diff 에 없는 줄의 지적은 달지 않고 본문 목록으로 내린다', async () => {
    const github = createFakeGitHub(seed(null));
    const outside = lineFinding({
      title: 'hunk 밖 지적',
      anchor: {
        kind: 'line',
        path: 'src/pay.ts',
        side: 'RIGHT',
        startLine: 2,
        line: 9,
        match: 'exact',
      },
    });
    const missing = lineFinding({
      title: '없는 파일 지적',
      anchor: {
        kind: 'line',
        path: 'src/gone.ts',
        side: 'RIGHT',
        startLine: 2,
        line: 2,
        match: 'exact',
      },
    });
    const { outcome: out, summary } = await publish(
      github,
      result({ findings: [outside, missing] }),
    );

    assert.deepEqual({ inline: out.inline, listed: out.listed }, { inline: 0, listed: 2 });
    assert.equal(github.state.calls.filter((call) => call.method === 'addThread').length, 0);
    const body = submitted(github)[0]?.body ?? '';
    assert.match(body, /hunk 밖 지적/);
    assert.match(body, /없는 파일 지적/);
    assert.match(summary.join(''), new RegExp(`${outside.id}.*게시할 때의 diff 에 그 줄이 없음`));
  });

  test('지금 diff 밖이라 본문으로 내린 지적에도 그 지적에 묶인 지적을 적는다', async () => {
    const github = createFakeGitHub(seed(null));
    const lead = lineFinding({
      id: 'f_0000000000b1',
      title: 'hunk 밖 대표',
      anchor: {
        kind: 'line',
        path: 'src/pay.ts',
        side: 'RIGHT',
        startLine: 2,
        line: 9,
        match: 'exact',
      },
    });
    const twin = lineFinding({
      id: 'f_0000000000b2',
      title: '묶인 지적',
      reviewer: 'security',
      disposition: 'dropped',
      dispositionReason: 'duplicate',
      duplicateOf: lead.id,
    });
    const { outcome: out } = await publish(github, result({ findings: [lead, twin] }));

    assert.deepEqual({ inline: out.inline, listed: out.listed }, { inline: 0, listed: 1 });
    const body = submitted(github)[0]?.body ?? '';
    assert.match(body, /hunk 밖 대표/);
    assert.match(body, /함께 묶은 지적: 묶인 지적 \(security\)/);
  });

  for (const kind of ['validation', 'forbidden'] as const) {
    test(`APPROVE 가 ${kind} 로 거부되면 COMMENT 로 다시 제출하고 알린다`, async () => {
      const github = createFakeGitHub(
        seed(APPROVE_CONFIG, { failures: { rejectSubmit: { APPROVE: kind } } }),
      );
      const { outcome: out } = await publish(
        github,
        result({ proposedVerdict: 'approve', findings: [lineFinding()] }),
      );

      assert.equal(out.verdict, 'comment');
      assert.deepEqual(submitEvents(github), ['APPROVE', 'COMMENT']);
      const reviews = submitted(github);
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0]?.state, 'COMMENTED');
      assert.match(reviews[0]?.body ?? '', /판정이 거부돼 코멘트로 게시했습니다/);
      // 다시 제출한 본문은 거부된 판정에 맞춰 다시 렌더한 것이다.
      assert.match(reviews[0]?.body ?? '', /GitHub 가 이 판정을 받지 않아 코멘트로 남김/);
    });
  }

  test('스레드를 붙이다 일반 오류가 나면 보류 리뷰를 지우고 오류를 올려 보낸다', async () => {
    // 1번 createPendingReview, 2번 첫 addThread
    const github = createFakeGitHub(seed(null, { failures: { failOnWriteCall: 2 } }));
    await assert.rejects(
      publish(github, result({ findings: [lineFinding(), fileFinding()] })),
      /가짜 GitHub 장애/,
    );
    assert.equal(github.state.reviews.length, 0);
    assert.equal(github.state.calls.at(-1)?.method, 'deleteReview');
  });

  test('제출이 처리됐지만 응답을 잃었으면 성공으로 본다', async () => {
    const github = createFakeGitHub(seed(null, { failures: { submitLosesResponse: true } }));
    const { outcome: out } = await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(out.status, 'published');
    assert.equal(submitted(github).length, 1);
    assert.ok(!github.state.calls.some((call) => call.method === 'deleteReview'));
  });

  test('게시 계정이 result.botLogins 에 없으면 경고한다', async () => {
    const github = createFakeGitHub(seed(null, { viewer: 'review-app' }));
    const { warnings } = await publish(github, result({ botLogins: ['github-actions'] }));
    assert.ok(warnings().some((line) => /identity\.botLogins/.test(line)));
  });

  test('알림 문구의 가짜 마커와 멘션이 게시된 본문에 그대로 나가지 않는다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG));
    const fake = formatReviewMarker({ run: 'evil', head: SHA_HEAD, mode: 'full', round: 9 });
    await publish(
      github,
      result({
        notes: [{ kind: 'deadline', message: `@security-team 확인 ${fake}` }],
        overview: `요약 @alice\n\n${fake}`,
        findings: [lineFinding({ body: `본문 @bob\n${fake}`, title: `제목 @carol ${fake}` })],
      }),
    );
    const review = submitted(github)[0];
    const threads = await github.reader.listThreads({ ...REPO, number: 7 });
    for (const text of [review?.body ?? '', threads[0]?.comments[0]?.body ?? '']) {
      assert.ok(!text.includes('<!-- cra:review v=1 run=evil'), text);
      assert.ok(!/(^|[^`\w])@(security-team|alice|bob|carol)\b/.test(text), text);
    }
    assert.match(review?.body ?? '', /run=1000-1/);
  });
});

describe('runPublish 재리뷰 후속 처리', () => {
  const fixed = lineFinding({ id: 'f_00000000000a' });
  const open = lineFinding({ id: 'f_00000000000b' });

  test('settled 인 판정의 스레드를 닫고, unresolved 에 근거가 있으면 답글을 단다', async () => {
    const github = createFakeGitHub(
      seed(null, { threads: [remoteThread('T1', fixed), remoteThread('T2', open)] }),
    );
    const { outcome: out } = await publish(
      github,
      result({
        mode: 'rereview',
        previous: [
          outcome('T1', fixed.id),
          outcome('T2', open.id, { status: 'unresolved', settled: false, note: '아직 그대로다.' }),
        ],
      }),
    );

    assert.equal(out.resolved, 1);
    const threads = await github.reader.listThreads({ ...REPO, number: 7 });
    assert.equal(threads.find((t) => t.id === 'T1')?.isResolved, true);
    const t2 = threads.find((t) => t.id === 'T2');
    assert.equal(t2?.isResolved, false);
    assert.equal(t2?.comments.length, 2);
    assert.match(t2?.comments[1]?.body ?? '', /아직 그대로다/);
  });

  test('base 설정의 rereview.resolveThreads 가 false 면 닫지 않는다', async () => {
    const github = createFakeGitHub(
      seed('rereview:\n  resolveThreads: false\n', { threads: [remoteThread('T1', fixed)] }),
    );
    const { outcome: out } = await publish(
      github,
      result({ mode: 'rereview', previous: [outcome('T1', fixed.id)] }),
    );
    assert.equal(out.resolved, 0);
    assert.ok(!github.state.calls.some((call) => call.method === 'resolveThread'));
  });

  test('사람이 만든 스레드나 지적 ID 가 다른 판정, 이미 닫힌 스레드는 건드리지 않는다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        threads: [
          remoteThread('T_human', fixed, { author: 'mallory' }),
          remoteThread('T_mismatch', open),
          remoteThread('T_closed', fixed, { isResolved: true }),
        ],
      }),
    );
    const note = { status: 'unresolved', settled: false, note: '답글' } as const;
    await publish(
      github,
      result({
        mode: 'rereview',
        previous: [
          outcome('T_human', fixed.id),
          outcome('T_human', fixed.id, note),
          outcome('T_mismatch', fixed.id),
          outcome('T_mismatch', fixed.id, note),
          outcome('T_closed', fixed.id),
          outcome('T_closed', fixed.id, note),
        ],
      }),
    );
    assert.ok(
      !github.state.calls.some(
        (call) => call.method === 'resolveThread' || call.method === 'addReply',
      ),
    );
  });

  test('스레드 닫기가 거부되면 경고하고 계속하며 닫은 수에 세지 않는다', async () => {
    const github = createFakeGitHub(
      seed(null, { threads: [remoteThread('T1', fixed)], failures: { rejectResolve: true } }),
    );
    const { outcome: out, warnings } = await publish(
      github,
      result({ mode: 'rereview', previous: [outcome('T1', fixed.id)] }),
    );
    assert.equal(out.status, 'published');
    assert.equal(out.resolved, 0);
    assert.ok(warnings().some((line) => /contents: write/.test(line)));
  });

  test('이번 판정이 comment 면 이 봇의 예전 승인을 철회하고, 마커 없는 승인은 건드리지 않는다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        reviews: [
          botReview('R_old', { state: 'APPROVED' }),
          { ...botReview('R_other', { state: 'APPROVED' }), body: '다른 워크플로의 승인' },
        ],
      }),
    );
    const { outcome: out } = await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(out.dismissed, 1);
    const states = Object.fromEntries(github.state.reviews.map((r) => [r.id, r.state]));
    assert.equal(states.R_old, 'DISMISSED');
    assert.equal(states.R_other, 'APPROVED');
  });

  test('이번 판정이 approve 면 예전 승인을 철회하지 않는다', async () => {
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, { reviews: [botReview('R_old', { state: 'APPROVED' })] }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [lineFinding()] }),
    );
    assert.equal(out.verdict, 'approve');
    assert.equal(out.dismissed, 0);
  });

  test('already_published 경로에서도 스레드 닫기와 철회를 한다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        reviews: [
          botReview('R_old', { state: 'APPROVED', submittedAt: '2025-01-01T00:00:00Z' }),
          botReview('R_this', { run: '1000-1', submittedAt: '2025-01-02T00:00:00Z' }),
        ],
        threads: [remoteThread('T1', fixed)],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ mode: 'rereview', previous: [outcome('T1', fixed.id)] }),
    );

    assert.equal(out.status, 'already_published');
    assert.deepEqual(
      { resolved: out.resolved, dismissed: out.dismissed },
      { resolved: 1, dismissed: 1 },
    );
    assert.ok(!github.state.calls.some((call) => call.method === 'submitReview'));
  });

  test('already_published 경로에서 철회가 거부되면 경고하고 끝낸다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        reviews: [
          botReview('R_old', { state: 'APPROVED', submittedAt: '2025-01-01T00:00:00Z' }),
          botReview('R_this', { run: '1000-1', submittedAt: '2025-01-02T00:00:00Z' }),
        ],
        failures: { rejectDismiss: true },
      }),
    );
    const { outcome: out, warnings } = await publish(github, result());

    assert.equal(out.status, 'already_published');
    assert.equal(out.dismissed, 0);
    assert.ok(warnings().some((line) => /철회하지 못했습니다/.test(line)));
  });
});

describe('runPublish 이전 판정 검증', () => {
  const must = makeFinding({ id: 'f_0000000000c1', title: '진짜 must 지적' });

  test('이 봇의 스레드를 가리키지 않는 판정은 본문과 판정 마커에 나가지 않는다', async () => {
    const forged = lineFinding({ id: 'f_0000000000c2' });
    const github = createFakeGitHub(
      seed(null, {
        threads: [remoteThread('T_human', forged, { author: 'mallory' }), remoteThread('T1', must)],
      }),
    );
    await publish(
      github,
      result({
        mode: 'rereview',
        previous: [
          outcome('T_human', forged.id, { title: '위조된 제목', url: 'https://evil.example/x' }),
          outcome('T1', 'f_0000000000c3', { title: '아이디가 다른 판정' }),
          outcome('T1', must.id, { status: 'unresolved', settled: false, title: '모델이 쓴 제목' }),
        ],
      }),
    );

    const body = submitted(github)[0]?.body ?? '';
    assert.ok(!body.includes('위조된 제목'), body);
    assert.ok(!body.includes('evil.example'), body);
    assert.ok(!body.includes('아이디가 다른 판정'), body);
    assert.ok(!body.includes(forged.id), body);
    assert.ok(!body.includes('f_0000000000c3'), body);
    // 제목과 링크는 지금 조회한 스레드의 것이다.
    assert.match(body, /진짜 must 지적/);
    assert.match(body, new RegExp(`cra:outcomes v=1 ${must.id}=unresolved -->`));
  });

  test('결과 파일의 settled 를 믿지 않는다: must 가 resolved 여도 줄이 그대로면 닫지 않고 막는 지적으로 센다', async () => {
    const github = createFakeGitHub(seed(APPROVE_CONFIG, { threads: [remoteThread('T1', must)] }));
    const { outcome: out } = await publish(
      github,
      result({
        mode: 'rereview',
        proposedVerdict: 'approve',
        agents: [agentRun({ agent: 'rereview', role: 'rereview', label: 'rereview' })],
        // 결과 파일은 끝났다고, should 라고 주장한다.
        previous: [outcome('T1', must.id, { severity: 'should', settled: true })],
      }),
    );

    assert.equal(out.resolved, 0);
    assert.ok(!github.state.calls.some((call) => call.method === 'resolveThread'));
    assert.equal(out.verdict, 'comment');
    assert.match(submitted(github)[0]?.body ?? '', /사람 확인 필요/);
  });

  test('결과 파일이 settled 가 아니라고 해도 줄이 바뀐 must 의 resolved 판정이면 닫는다', async () => {
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, {
        threads: [remoteThread('T1', must, { isOutdated: true, line: null })],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({
        mode: 'rereview',
        proposedVerdict: 'approve',
        previous: [outcome('T1', must.id, { settled: false })],
      }),
    );

    assert.equal(out.resolved, 1);
    assert.equal(out.verdict, 'approve');
  });

  describe('줄은 그대로이고 근거 위치를 고친 must', () => {
    const elsewhere = makeFinding({
      id: 'f_0000000000c4',
      title: '웹의 중지가 대기열을 비움',
      evidence: ['src/web.ts:3-4'],
    });
    const webPatch = (patch: string) => ({
      status: 'ahead' as const,
      aheadBy: 1,
      behindBy: 0,
      files: [{ ...withoutExcluded(makeChangedFile('src/web.ts')), patch }],
      truncated: false,
    });
    // 지적을 단 리뷰(R_old)의 head 는 SHA_BASE, 지금 PR head 는 SHA_HEAD 다.
    const compareKey = `${SHA_BASE}...${SHA_HEAD}`;
    const fixed = webPatch(['@@ -2,4 +2,2 @@', ' a', '-b', '-c', ' d'].join('\n'));
    const unrelated = webPatch(['@@ -9,3 +9,3 @@', ' x', '-y', '+z', ' w'].join('\n'));
    const run = (compare: FakeGitHubSeed['compare']) => {
      const github = createFakeGitHub(
        seed(APPROVE_CONFIG, {
          reviews: [botReview('R_old')],
          threads: [remoteThread('T1', elsewhere)],
          ...(compare === undefined ? {} : { compare }),
        }),
      );
      return publish(
        github,
        result({
          mode: 'rereview',
          proposedVerdict: 'approve',
          // 결과 파일은 끝났다고 주장한다. 게시 단계는 믿지 않고 GitHub 에서 다시 확인한다.
          previous: [outcome('T1', elsewhere.id, { severity: 'must', settled: true })],
        }),
      );
    };

    test('지적을 단 뒤에 근거 범위의 줄이 바뀌었으면 resolved 판정으로 닫고 승인한다', async () => {
      const { outcome: out } = await run({ [compareKey]: fixed });
      assert.equal(out.resolved, 1);
      assert.equal(out.verdict, 'approve');
    });

    test('근거 범위 밖의 줄만 바뀌었거나, 비교할 수 없거나, 이력이 갈라졌으면 닫지 않는다', async () => {
      for (const compare of [
        { [compareKey]: unrelated },
        undefined,
        { [compareKey]: { ...fixed, status: 'diverged' as const } },
      ]) {
        const { outcome: out } = await run(compare);
        assert.equal(out.resolved, 0);
        assert.equal(out.verdict, 'comment');
      }
    });
  });

  test('identity.botLogins 의 예전 계정이 남긴 열린 must 스레드도 막는 지적으로 세지만 닫지는 않는다', async () => {
    const github = createFakeGitHub(
      seed('verdict:\n  approve: true\nidentity:\n  botLogins: [old-bot]\n', {
        threads: [remoteThread('T_old', must, { author: 'old-bot', isOutdated: true })],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({
        mode: 'rereview',
        proposedVerdict: 'approve',
        previous: [outcome('T_old', must.id)],
      }),
    );
    // 판정은 끝났다(줄이 바뀌었다). 하지만 예전 계정의 스레드라 닫기는 이 계정이 하지 않는다.
    assert.equal(out.resolved, 0);
    assert.equal(out.verdict, 'approve');

    const unjudged = createFakeGitHub(
      seed('verdict:\n  approve: true\nidentity:\n  botLogins: [old-bot]\n', {
        threads: [remoteThread('T_old', must, { author: 'old-bot' })],
      }),
    );
    const { outcome: blocked } = await publish(
      unjudged,
      result({ proposedVerdict: 'approve', findings: [] }),
    );
    assert.equal(blocked.verdict, 'comment');
  });

  test('작성자가 스스로 닫은 must 스레드는 지금 조회한 스레드로 세어 승인하지 않는다', async () => {
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, {
        pr: makeRemotePullRequest({ author: 'alice' }),
        threads: [remoteThread('T1', must, { isResolved: true, resolvedBy: 'alice' })],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [] }),
    );
    assert.equal(out.verdict, 'comment');
  });

  test('막고 있던 must 스레드의 중복으로 버린 버그 지적은 게시할 때 그 스레드가 끝나 있으면 승인을 막는다', async () => {
    const thread = makeFinding({ id: 'f_0000000000f2', severity: 'must' });
    const duplicate = makeFinding({
      severity: 'must',
      title: '같은 문제라는 버그',
      disposition: 'dropped',
      dispositionReason: 'duplicate_existing',
      duplicateOf: thread.id,
      verification: { status: 'not_required', reason: null, profile: 'claude' },
    });
    // 리뷰와 게시 사이에 작성자가 아닌 사람이 그 스레드를 닫았다. 이제 아무것도 막지 않는다.
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, {
        pr: makeRemotePullRequest({ author: 'alice' }),
        threads: [remoteThread('T_dup', thread, { isResolved: true, resolvedBy: 'bob' })],
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [duplicate] }),
    );
    assert.equal(out.verdict, 'comment');
    assert.deepEqual(submitEvents(github), ['COMMENT']);
    assert.match(
      submitted(github)[0]?.body ?? '',
      /리뷰어가 버그로 본 지적 중에 확인 단계에서 빠지거나 낮아진 것이 있어 코멘트로 남김/,
    );
  });

  test('작성자가 스스로 닫은 must 는 그 줄이 바뀌었어도 해결 판정이 없으면 승인하지 않는다', async () => {
    // 닫은 뒤 그 줄을 조금 바꾸는 것만으로 끝나면 안 된다.
    const selfClosed = () =>
      remoteThread('T1', must, { isResolved: true, isOutdated: true, resolvedBy: 'alice' });
    const run = async (previous: PreviousOutcome[]) => {
      const github = createFakeGitHub(
        seed(APPROVE_CONFIG, {
          pr: makeRemotePullRequest({ author: 'alice' }),
          threads: [selfClosed()],
        }),
      );
      const published = await publish(
        github,
        result({ mode: 'rereview', proposedVerdict: 'approve', findings: [], previous }),
      );
      return { github, verdict: published.outcome.verdict };
    };

    assert.equal((await run([])).verdict, 'comment');
    assert.equal(
      (await run([outcome('T1', must.id, { status: 'unresolved', note: '', settled: true })]))
        .verdict,
      'comment',
    );
    assert.equal(
      (await run([outcome('T1', must.id, { status: 'accepted', settled: true })])).verdict,
      'comment',
    );
    // 에이전트가 해결됐다고 봤고 그 줄이 바뀌었다. 열린 스레드와 같은 조건으로 끝난다.
    const settled = await run([outcome('T1', must.id, { status: 'resolved' })]);
    assert.equal(settled.verdict, 'approve');
  });

  describe('작성자가 스스로 닫은 must 가 끝난 것으로 판정됐을 때', () => {
    const SETTLED = () => [outcome('T1', must.id, { status: 'resolved', note: '상한을 넣었다.' })];
    const selfClosed = (overrides: Partial<RemoteThread> & { author?: string } = {}) =>
      remoteThread('T1', must, {
        isResolved: true,
        isOutdated: true,
        resolvedBy: 'alice',
        ...overrides,
      });
    const run = async (
      config: string,
      thread: RemoteThread,
      setup: (github: ReturnType<typeof createFakeGitHub>) => void = () => {},
      options: Partial<PublishOptions> = {},
    ) => {
      const github = createFakeGitHub(
        seed(config, { pr: makeRemotePullRequest({ author: 'alice' }), threads: [thread] }),
      );
      setup(github);
      const published = await publish(
        github,
        result({ mode: 'rereview', proposedVerdict: 'approve', findings: [], previous: SETTLED() }),
        options,
      );
      const [after] = await github.reader.listThreads({ ...REPO, number: 7 });
      const threadCalls = github.state.calls
        .filter((call) => call.method === 'unresolveThread' || call.method === 'resolveThread')
        .map((call) => call.method);
      return { ...published, github, after, threadCalls };
    };

    test('다시 열었다가 닫아 닫은 계정을 이 계정으로 바꾼다', async () => {
      const { outcome: out, after, threadCalls, github } = await run(APPROVE_CONFIG, selfClosed());
      assert.equal(out.verdict, 'approve');
      assert.deepEqual(threadCalls, ['unresolveThread', 'resolveThread']);
      assert.deepEqual([after?.isResolved, after?.resolvedBy], [true, BOT]);
      assert.equal(out.resolved, 1);
      // 답글은 달지 않는다. 상태만 바꾼다.
      assert.ok(!github.state.calls.some((call) => call.method === 'addReply'));
    });

    test('다시 여는 요청이 거부되면 스레드를 그대로 두고 경고한다', async () => {
      const {
        outcome: out,
        after,
        threadCalls,
        warnings,
      } = await run(APPROVE_CONFIG, selfClosed(), (github) => {
        github.state.failures.rejectUnresolve = true;
      });
      assert.equal(out.verdict, 'approve');
      assert.deepEqual(threadCalls, ['unresolveThread']);
      assert.deepEqual([after?.isResolved, after?.resolvedBy], [true, 'alice']);
      assert.equal(out.resolved, 0);
      assert.ok(warnings().some((line) => /이 계정이 닫은 것으로 바꾸지 못했습니다/.test(line)));
    });

    test('연 뒤 닫는 요청이 거부되면 열린 채 남았다고 경고한다', async () => {
      const { after, threadCalls, warnings } = await run(APPROVE_CONFIG, selfClosed(), (github) => {
        github.state.failures.rejectResolve = true;
      });
      assert.deepEqual(threadCalls, ['unresolveThread', 'resolveThread']);
      assert.equal(after?.isResolved, false);
      assert.ok(warnings().some((line) => /다시 연 상태로 남았습니다/.test(line)));
    });

    test('연 뒤 닫기 전에 장애가 나면 잡은 실패하고, 다시 돌리면 이 계정이 닫은 상태로 끝난다', async () => {
      const github = createFakeGitHub(
        seed(APPROVE_CONFIG, {
          pr: makeRemotePullRequest({ author: 'alice' }),
          threads: [selfClosed()],
        }),
      );
      const bundle = result({
        mode: 'rereview',
        proposedVerdict: 'approve',
        findings: [],
        previous: SETTLED(),
      });
      // 쓰기 호출 순서: 보류 리뷰 만들기, 제출, 다시 열기, 닫기. 넷째(닫기)에서 장애가 난다.
      github.state.failures.failOnWriteCall = 4;
      await assert.rejects(
        publish(github, bundle),
        /가짜 GitHub 장애: 4번째 쓰기 호출 \(resolveThread\)/,
      );
      const stateOf = async () => {
        const [thread] = await github.reader.listThreads({ ...REPO, number: 7 });
        return [thread?.isResolved, thread?.resolvedBy];
      };
      // 작성자가 닫아 둔 스레드가 열린 채 남았다. 리뷰는 이미 올라가 있다.
      assert.deepEqual(await stateOf(), [false, null]);
      assert.equal(submitted(github).length, 1);

      github.state.failures.failOnWriteCall = null;
      const again = await publish(github, bundle);
      assert.equal(again.outcome.status, 'already_published');
      assert.equal(again.outcome.resolved, 1);
      assert.deepEqual(await stateOf(), [true, BOT]);
      assert.equal(submitted(github).length, 1);
    });

    test('rereview.resolveThreads 가 꺼져 있으면 스레드를 건드리지 않는다', async () => {
      const {
        outcome: out,
        after,
        threadCalls,
      } = await run(`${APPROVE_CONFIG}rereview:\n  resolveThreads: false\n`, selfClosed());
      assert.equal(out.verdict, 'approve');
      assert.deepEqual(threadCalls, []);
      assert.deepEqual([after?.isResolved, after?.resolvedBy], [true, 'alice']);
    });

    test('다른 봇 계정이 단 스레드는 건드리지 않는다', async () => {
      const { outcome: out, threadCalls } = await run(
        `${APPROVE_CONFIG}identity:\n  botLogins: [old-bot]\n`,
        selfClosed({ author: 'old-bot' }),
      );
      // 판정은 끝났다. 쓰기는 이 계정의 스레드에만 한다.
      assert.equal(out.verdict, 'approve');
      assert.deepEqual(threadCalls, []);
    });

    test('작성자가 아닌 사람이 닫은 스레드는 건드리지 않는다', async () => {
      const { threadCalls } = await run(APPROVE_CONFIG, selfClosed({ resolvedBy: 'bob' }));
      assert.deepEqual(threadCalls, []);
    });

    test('이 계정이 PR 작성자면 자기가 닫은 스레드를 회차마다 다시 열지 않는다', async () => {
      // 자동화가 같은 계정으로 연 PR 이다. 닫은 계정을 바꿔도 여전히 작성자라 얻는 것이 없다.
      const github = createFakeGitHub(
        seed(APPROVE_CONFIG, {
          pr: makeRemotePullRequest({ author: `${BOT}[bot]` }),
          threads: [selfClosed({ resolvedBy: BOT })],
        }),
      );
      await publish(github, result({ mode: 'rereview', findings: [], previous: SETTLED() }));
      assert.ok(!github.state.calls.some((call) => call.method === 'unresolveThread'));
    });

    test('게시하는 사이에 스레드가 다시 열렸으면 닫기만 한다', async () => {
      const { after, threadCalls } = await run(
        APPROVE_CONFIG,
        selfClosed({ isResolved: false, resolvedBy: null }),
      );
      assert.deepEqual(threadCalls, ['resolveThread']);
      assert.deepEqual([after?.isResolved, after?.resolvedBy], [true, BOT]);
    });

    test('dry-run 이면 쓰지 않고 무엇을 할지 보여 준다', async () => {
      const {
        outcome: out,
        threadCalls,
        logs,
        github,
      } = await run(APPROVE_CONFIG, selfClosed(), () => {}, { dryRun: true });
      assert.equal(out.status, 'dry_run');
      assert.deepEqual(threadCalls, []);
      assert.deepEqual(github.state.calls, []);
      assert.ok(logs.some((line) => /\[dry-run\] 스레드 다시 열고 닫기 T1/.test(line)));
    });

    test('같은 결과를 다시 게시해도 한 번 바꾼 스레드를 또 열지 않는다', async () => {
      const first = await run(APPROVE_CONFIG, selfClosed());
      first.github.state.calls = [];
      // 같은 실행 ID 의 리뷰가 이미 있다. 스레드는 이미 이 계정이 닫은 상태다.
      const again = await publish(
        first.github,
        result({ mode: 'rereview', findings: [], previous: SETTLED() }),
      );
      assert.equal(again.outcome.status, 'already_published');
      assert.deepEqual(
        first.github.state.calls.map((call) => call.method),
        [],
      );
    });
  });

  test('작성자가 스스로 닫은 must 가 해결되지 않았으면 그 스레드에 답글을 단다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        pr: makeRemotePullRequest({ author: 'alice' }),
        threads: [
          remoteThread('T_self', must, { isResolved: true, resolvedBy: 'alice' }),
          remoteThread('T_other', must, { isResolved: true, resolvedBy: 'bob' }),
        ],
      }),
    );
    await publish(
      github,
      result({
        mode: 'rereview',
        findings: [],
        previous: [
          outcome('T_self', must.id, { status: 'unresolved', note: '상한이 여전히 없다.' }),
          outcome('T_other', must.id, { status: 'unresolved', note: '다른 사람이 닫았다.' }),
        ],
      }),
    );
    const replied = github.state.calls.flatMap((call) =>
      call.method === 'addReply' ? [call.input.threadId] : [],
    );
    assert.deepEqual(replied, ['T_self']);
  });
});

describe('runPublish 재리뷰 답글은 새로 할 말이 있을 때만 단다', () => {
  const open = lineFinding({ id: 'f_0000000000d1' });
  const must = makeFinding({ id: 'f_0000000000d2', severity: 'must' });
  /** 스레드에 답글을 덧붙인다. 첫 코멘트는 이 봇의 지적이다. */
  const withReplies = (thread: RemoteThread, authors: readonly string[]): RemoteThread => ({
    ...thread,
    comments: [
      ...thread.comments,
      ...authors.map((author, index) => ({
        id: `${thread.id}-r${index + 1}`,
        reviewId: `R_reply_${index + 1}`,
        author,
        body: author === BOT ? '아직 그대로다.' : '의도한 동작입니다.',
        createdAt: `2025-01-0${index + 2}T00:00:00Z`,
        url: `https://github.com/acme/app/pull/7#discussion_${thread.id}_r${index + 1}`,
        thumbsUpBy: [],
        thumbsDownBy: [],
      })),
    ],
  });
  const unchanged = {
    status: 'unresolved',
    settled: false,
    note: '아직 그대로다.',
    fileChanged: false,
  } as const;
  const repliedThreads = (github: ReturnType<typeof createFakeGitHub>) =>
    github.state.calls.flatMap((call) => (call.method === 'addReply' ? [call.input.threadId] : []));

  test('파일이 그대로이고 아무도 답하지 않은 스레드에는 답글을 달지 않는다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        threads: [
          remoteThread('T_quiet', open),
          // 지난 회차에 이 봇이 이미 답했고 그 뒤로 조용하다.
          withReplies(remoteThread('T_answered', open), ['alice', BOT]),
        ],
      }),
    );
    await publish(
      github,
      result({
        mode: 'rereview',
        findings: [],
        previous: [
          outcome('T_quiet', open.id, unchanged),
          outcome('T_answered', open.id, unchanged),
        ],
      }),
    );
    assert.deepEqual(repliedThreads(github), []);
    // 답글을 달지 않아도 본문의 이전 지적 목록에는 남는다.
    assert.match(submitted(github)[0]?.body ?? '', /미해결/);
  });

  test('다른 사람이 답글을 달았거나 그 파일이 바뀌었으면 단다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        threads: [
          withReplies(remoteThread('T_replied', open), [BOT, 'alice']),
          remoteThread('T_changed', open),
        ],
      }),
    );
    await publish(
      github,
      result({
        mode: 'rereview',
        findings: [],
        previous: [
          outcome('T_replied', open.id, unchanged),
          outcome('T_changed', open.id, { ...unchanged, fileChanged: true }),
        ],
      }),
    );
    assert.deepEqual(repliedThreads(github), ['T_replied', 'T_changed']);
  });

  test('작성자가 스스로 닫은 must 에는 한 번만 단다', async () => {
    const selfClosed = (id: string) =>
      remoteThread(id, must, { isResolved: true, resolvedBy: 'alice' });
    const github = createFakeGitHub(
      seed(null, {
        pr: makeRemotePullRequest({ author: 'alice' }),
        threads: [selfClosed('T_first'), withReplies(selfClosed('T_again'), [BOT])],
      }),
    );
    await publish(
      github,
      result({
        mode: 'rereview',
        findings: [],
        previous: [outcome('T_first', must.id, unchanged), outcome('T_again', must.id, unchanged)],
      }),
    );
    assert.deepEqual(repliedThreads(github), ['T_first']);
  });
});

describe('runPublish 답글의 설명을 받아들였을 때', () => {
  const must = makeFinding({
    id: 'f_0000000000e1',
    severity: 'must',
    title: '서명을 검증하지 않는다',
  });
  const should = lineFinding({ id: 'f_0000000000e2' });
  const accepted = {
    status: 'accepted',
    settled: true,
    note: '게이트웨이가 서명을 검증한다.',
  } as const;
  const repliesOf = (github: ReturnType<typeof createFakeGitHub>) =>
    github.state.calls.flatMap((call) =>
      call.method === 'addReply' ? [[call.input.threadId, call.input.body] as const] : [],
    );
  const isResolved = async (github: ReturnType<typeof createFakeGitHub>, id: string) =>
    (await github.reader.listThreads({ ...REPO, number: 7 })).find((t) => t.id === id)?.isResolved;

  test('받아들인 이유를 답글로 남기고 스레드를 닫는다 (must 가 아닌 지적)', async () => {
    const github = createFakeGitHub(seed(null, { threads: [remoteThread('T1', should)] }));
    const { outcome: out } = await publish(
      github,
      result({ mode: 'rereview', findings: [], previous: [outcome('T1', should.id, accepted)] }),
    );
    assert.equal(out.resolved, 1);
    assert.equal(await isResolved(github, 'T1'), true);
    const [[threadId, body] = []] = repliesOf(github);
    assert.equal(threadId, 'T1');
    assert.match(body ?? '', /게이트웨이가 서명을 검증한다/);
    assert.match(body ?? '', /설명을 받아들임/);
  });

  test('판정이 코멘트뿐이면(기본 설정) must 지적도 설명을 받아들여 닫고, 막는 지적으로 세지 않는다', async () => {
    const github = createFakeGitHub(seed(null, { threads: [remoteThread('T1', must)] }));
    const { outcome: out } = await publish(
      github,
      // 결과 파일의 settled 는 믿지 않는다. 게시 단계가 base 의 설정으로 다시 계산한다.
      result({
        mode: 'rereview',
        findings: [],
        previous: [outcome('T1', must.id, { ...accepted, settled: false })],
      }),
    );
    assert.equal(out.resolved, 1);
    assert.equal(await isResolved(github, 'T1'), true);
    assert.match(repliesOf(github)[0]?.[1] ?? '', /설명을 받아들임/);
    assert.doesNotMatch(submitted(github)[0]?.body ?? '', /끝나지 않은 이전 버그/);
  });

  test('코드가 고쳐졌다고 본 must 는 그 줄이 바뀌지 않았어도 닫는다 (기본 설정). 답글은 달지 않는다', async () => {
    const github = createFakeGitHub(seed(null, { threads: [remoteThread('T1', must)] }));
    const { outcome: out } = await publish(
      github,
      result({
        mode: 'rereview',
        findings: [],
        previous: [outcome('T1', must.id, { status: 'resolved', note: '호출하는 쪽에서 막는다.' })],
      }),
    );
    assert.equal(out.resolved, 1);
    assert.deepEqual(repliesOf(github), []);
  });

  for (const config of [
    'rereview:\n  mustSettlement: strict\n',
    'verdict:\n  requestChanges: true\n',
    'verdict:\n  approve: true\n',
  ]) {
    test(`must 를 엄격하게 보면 설명을 받아들여도 닫지 않고, 사람의 확인을 청하는 답글을 단다 (${config.replace(/\s+/g, ' ').trim()})`, async () => {
      const replied = (thread: RemoteThread): RemoteThread => ({
        ...thread,
        comments: [
          ...thread.comments,
          {
            id: 'T1-r1',
            reviewId: 'R_reply',
            author: 'alice',
            body: '게이트웨이에서 검증합니다.',
            createdAt: '2025-01-02T00:00:00Z',
            url: 'https://github.com/acme/app/pull/7#discussion_T1_r1',
            thumbsUpBy: [],
            thumbsDownBy: [],
          },
        ],
      });
      const github = createFakeGitHub(
        seed(config, {
          pr: makeRemotePullRequest({ author: 'alice' }),
          threads: [replied(remoteThread('T1', must))],
        }),
      );
      const { outcome: out } = await publish(
        github,
        result({ mode: 'rereview', findings: [], previous: [outcome('T1', must.id, accepted)] }),
      );
      assert.equal(out.resolved, 0);
      assert.equal(await isResolved(github, 'T1'), false);
      const [[, body] = []] = repliesOf(github);
      assert.match(body ?? '', /게이트웨이가 서명을 검증한다/);
      assert.match(body ?? '', /작성자가 아닌 사람이 확인/);
      assert.match(submitted(github)[0]?.body ?? '', /끝나지 않은 이전 버그/);
    });
  }
});

describe('runPublish 끝나지 않은 이전 must 알림', () => {
  const must = makeFinding({ id: 'f_0000000000c1', title: '진짜 must 지적' });
  const body = (github: ReturnType<typeof createFakeGitHub>) =>
    submitted(github).at(-1)?.body ?? '';

  test('이전 must 가 판정을 막으면 본문에 건수와 스레드 링크, 끝내는 방법을 알린다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        pr: makeRemotePullRequest({ author: 'alice' }),
        threads: [
          remoteThread('T_open', must),
          remoteThread('T_self', must, { isResolved: true, resolvedBy: 'alice' }),
          remoteThread('T_done', must, { isResolved: true, resolvedBy: 'bob' }),
        ],
      }),
    );
    // 전체 리뷰라 이전 지적의 판정이 없다. 지적이 없는데 왜 막혔는지 본문이 말해야 한다.
    await publish(github, result({ findings: [] }));

    const text = body(github);
    assert.match(text, /끝나지 않은 이전 버그 지적이 2건 있음/);
    assert.match(
      text,
      /\[스레드 1\]\(https:\/\/github\.com\/acme\/app\/pull\/7#discussion_T_open\)/,
    );
    assert.match(
      text,
      /\[스레드 2\]\(https:\/\/github\.com\/acme\/app\/pull\/7#discussion_T_self\)/,
    );
    assert.ok(!text.includes('discussion_T_done'));
    assert.match(text, /작성자가 아닌 사람이 스레드를 닫거나/);
  });

  test('막는 이전 must 가 없으면 알리지 않는다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        threads: [remoteThread('T_done', must, { isResolved: true, resolvedBy: 'bob' })],
      }),
    );
    await publish(github, result({ findings: [lineFinding()] }));
    assert.ok(!body(github).includes('끝나지 않은 이전 버그'));
  });

  test('스레드가 많으면 링크는 한 줄에 들어가는 만큼만 넣고 나머지는 건수로 적는다', async () => {
    const threads = Array.from({ length: 40 }, (_, index) =>
      remoteThread(`T_${String(index).padStart(2, '0')}`, must),
    );
    const github = createFakeGitHub(seed(null, { threads }));
    await publish(github, result({ findings: [] }));

    const note = body(github)
      .split('\n')
      .find((line) => line.includes('끝나지 않은 이전 버그'));
    assert.ok(note !== undefined);
    assert.match(note, /끝나지 않은 이전 버그 지적이 40건 있음/);
    assert.match(note, /외 \d+건\)/);
    // 잘린 링크가 없다: 여는 대괄호마다 닫는 괄호까지 온전하다.
    assert.equal(note.match(/\[스레드 \d+\]/g)?.length, note.match(/\]\(https:[^)\s]+\)/g)?.length);
    assert.match(note, /끝남\.$/);
  });
});

describe('runPublish 이전 판정 철회 순서', () => {
  test('이번 판정이 comment 면 철회를 제출보다 먼저 한다', async () => {
    const github = createFakeGitHub(
      seed(null, { reviews: [botReview('R_old', { state: 'CHANGES_REQUESTED' })] }),
    );
    const { outcome: out } = await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(out.dismissed, 1);
    const methods = github.state.calls.map((call) => call.method);
    assert.ok(methods.indexOf('dismissReview') < methods.indexOf('submitReview'), methods.join());
  });

  test('철회가 거부되면 본문에 알리고 게시는 계속한다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        reviews: [botReview('R_old', { state: 'CHANGES_REQUESTED' })],
        failures: { rejectDismiss: true },
      }),
    );
    const { outcome: out } = await publish(github, result({ findings: [lineFinding()] }));

    assert.equal(out.status, 'published');
    assert.equal(out.dismissed, 0);
    assert.match(
      submitted(github).at(-1)?.body ?? '',
      /예전에 남긴 승인이나 수정 요청을 거두지 못함\. 그 리뷰는 아직 유효함\. 저장소 관리자가 직접 철회해야 함\./,
    );
  });

  test('승인이 거부돼 코멘트로 다시 제출할 때도 그 전에 예전 판정을 철회한다', async () => {
    const github = createFakeGitHub(
      seed(APPROVE_CONFIG, {
        reviews: [botReview('R_old', { state: 'CHANGES_REQUESTED' })],
        failures: { rejectSubmit: { APPROVE: 'forbidden' } },
      }),
    );
    const { outcome: out } = await publish(
      github,
      result({ proposedVerdict: 'approve', findings: [lineFinding()] }),
    );

    assert.equal(out.verdict, 'comment');
    assert.equal(out.dismissed, 1);
    const methods = github.state.calls.map((call) => call.method);
    assert.deepEqual(
      methods.filter((m) => m === 'submitReview' || m === 'dismissReview'),
      ['submitReview', 'dismissReview', 'submitReview'],
    );
  });
});

describe('runPublish 본문 알림', () => {
  test('게시 계정이 result.botLogins 에 없으면 본문에도 알린다', async () => {
    const github = createFakeGitHub(seed(null, { viewer: 'review-app' }));
    await publish(github, result({ botLogins: ['github-actions'] }));
    const body = submitted(github)[0]?.body ?? '';
    // 본문의 인라인 코드는 렌더가 엔티티로 바꾼다.
    assert.match(
      body,
      /게시 계정 <code>review&#45;app<\/code> 가 리뷰를 준비할 때 본 봇 계정에 없습니다/,
    );
    assert.match(body, /identity&#46;botLogins/);
  });

  test('base 가 기본 브랜치가 아닌 PR 이면 계정 알림에 어느 브랜치의 설정을 고칠지 적는다', async () => {
    // 실제 스택 PR 에서 본 경우다. 기본 브랜치의 설정에는 게시 계정이 있었지만, 그 PR 은 base 브랜치의 설정으로 돌았다.
    // "설정에 넣으세요"만으로는 이미 넣은 사람이 무엇을 할지 알 수 없다.
    const github = createFakeGitHub(
      seed(null, {
        viewer: 'review-app',
        pr: makeRemotePullRequest({ baseRef: 'feat/parent', defaultBranch: 'main' }),
      }),
    );
    const { warnings } = await publish(github, result({ botLogins: ['github-actions'] }));
    const body = submitted(github)[0]?.body ?? '';
    assert.match(body, /이 PR 은 base 브랜치 <code>feat&#47;parent<\/code> 의 설정을 씁니다/);
    assert.match(
      body,
      /<code>feat&#47;parent<\/code> 에 기본 브랜치\(<code>main<\/code>\)를 머지하세요/,
    );
    assert.ok(
      warnings().some((line) => line.includes('feat/parent 에 기본 브랜치(main)를 머지하세요')),
      warnings().join(''),
    );
  });

  test('게시 단계가 내린 지적에는 내린 이유가 본문에 붙는다', async () => {
    const github = createFakeGitHub(
      seed(null, {
        files: [
          withoutExcluded(makeChangedFile('src/pay.ts')),
          withoutExcluded(makeChangedFile('src/b.ts')),
        ],
        failures: { rejectThreadsAt: [{ path: 'src/b.ts' }] },
      }),
    );
    const outside = lineFinding({
      title: 'hunk 밖 지적',
      anchor: {
        kind: 'line',
        path: 'src/pay.ts',
        side: 'RIGHT',
        startLine: 9,
        line: 9,
        match: 'exact',
      },
    });
    const blocked = lineFinding({
      title: '거부되는 지적',
      anchor: {
        kind: 'line',
        path: 'src/b.ts',
        side: 'RIGHT',
        startLine: 2,
        line: 2,
        match: 'exact',
      },
    });
    await publish(github, result({ findings: [outside, blocked] }));

    const body = submitted(github)[0]?.body ?? '';
    assert.match(body, /hunk 밖 지적\*\*\n[^\n]*게시할 때의 diff 에 그 줄이 없음/);
    assert.match(body, /거부되는 지적\*\*\n[^\n]*GitHub 가 코멘트를 받지 않음/);
  });

  test('제출 뒤 확인 조회까지 실패하면 보류 리뷰를 지우고 오류를 올려 보낸다', async () => {
    // 1번 createPendingReview, 2번 addThread, 3번 submitReview
    const github = createFakeGitHub(seed(null, { failures: { failOnWriteCall: 3 } }));
    const reader = {
      ...github.reader,
      listReviews: async (ref: Parameters<typeof github.reader.listReviews>[0]) => {
        if (github.state.calls.some((call) => call.method === 'submitReview')) {
          throw new Error('조회 장애');
        }
        return github.reader.listReviews(ref);
      },
    };
    const recorder = recordingHost();
    await assert.rejects(
      runPublish(
        { host: recorder.host, reader, writer: github.writer },
        {
          result: { from: 'dir', dir: await writeResult(result({ findings: [lineFinding()] })) },
          repo: REPO,
          prNumber: 7,
          configDir: '.github/code-review',
          runUrl: null,
          dryRun: false,
        },
      ),
    );
    assert.equal(github.state.calls.at(-1)?.method, 'deleteReview');
    assert.equal(github.state.reviews.length, 0);
  });
});
