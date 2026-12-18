import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  createScriptedBackendModule,
  type FakeHandler,
  readListedDiffs,
} from '../backends/fake.ts';
import type { AgentRequest, BackendCheck } from '../backends/types.ts';
import { isUserError } from '../core/errors.ts';
import type { FinalizeOutput, ReviewerOutput, SelectionOutput } from '../core/schema/agent-io.ts';
import { type ContextBundle, ResultBundleSchema, WORK_FILES } from '../core/schema/bundle.ts';
import type { GitRepo } from '../git/types.ts';
import { createLocalHost } from '../host/local.ts';
import {
  makeAgent,
  makeChangedFile,
  makeChecks,
  makeConfig,
  makeContextBundle,
  makeDefaultAgents,
  makeNormalizedFinding,
  makeRisk,
  SHA_HEAD,
} from '../testing/builders.ts';
import { runReview } from './review.ts';

const TOKEN = 'ghp_review-stage-secret-0123456789';
const CONTENT = 'const a = 1;\nconst b = 3;\nconst c = 4;\n';

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'cra-review-'));
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function writeContext(overrides: Partial<ContextBundle> = {}): Promise<ContextBundle> {
  const repoDir = join(workDir, 'repo');
  await mkdir(repoDir, { recursive: true });
  const bundle = makeContextBundle({
    config: makeConfig({ backends: { fake: { use: 'fake' } }, chains: { default: ['fake'] } }),
    files: [makeChangedFile('src/pay.ts')],
    agents: makeDefaultAgents().map((agent) => ({ ...agent, profiles: ['fake'] })),
    repoDir,
    ...overrides,
  });
  await writeFile(join(workDir, WORK_FILES.context), JSON.stringify(bundle), 'utf8');
  return bundle;
}

/** readFileAt 만 쓰인다. 다른 메서드는 부르면 실패한다. */
function fakeGit(): GitRepo & { reads: Array<[string, string]> } {
  const reads: Array<[string, string]> = [];
  const unused = () => {
    throw new Error('쓰이지 않아야 한다');
  };
  return {
    reads,
    dir: '/repo',
    headSha: unused,
    hasCommit: unused,
    mergeBase: unused,
    fetchCommits: unused,
    checkoutDetached: unused,
    prefetchFilesAt: unused,
    hasPersistedCredentials: unused,
    async readFileAt(sha, path) {
      reads.push([sha, path]);
      return sha === SHA_HEAD && path === 'src/pay.ts' ? CONTENT : null;
    },
    listFilesAt: unused,
    exportDirAt: unused,
    diff: unused,
    commitMessage: unused,
    resolveRef: unused,
  };
}

function reviewerOutput(body: string): ReviewerOutput {
  return {
    summary: `요약 ${body}`,
    findings: [
      makeNormalizedFinding({
        title: `제목 ${body}`,
        severity: 'nit',
        body,
        quote: 'const b = 3;',
      }),
    ],
    humanReview: null,
  };
}

/**
 * 오케스트레이터의 마무리 답. 프롬프트의 지적 절에서 지적 ID 를 읽어 모두 그대로 받아들인다.
 * 지적 절은 `## 지적` 으로 시작하고 지적마다 `### <ID>` 제목이 있다 (pipeline/prompt.ts 의 findingsSection).
 */
function confirmAll(prompt: string): FinalizeOutput {
  const section = /\n## 지적[^\n]*\n([\s\S]*?)(?=\n## |$)/.exec(prompt)?.[1] ?? '';
  const ids = [...section.matchAll(/^### (f_[0-9a-f]{12})$/gm)].map((match) => match[1] ?? '');
  return {
    summary: '오케스트레이터 요약',
    findings: ids.map((id) => ({
      ids: [id],
      duplicateOf: null,
      checks: makeChecks(),
      severity: 'nit',
      title: null,
      body: null,
      suggestionOk: true,
      note: '읽어 확인함',
    })),
    verdict: 'comment',
    verdictReason: '하면 좋은 것만 있다.',
    risk: makeRisk(),
    humanReview: null,
  };
}

/** label 로 응답을 고르는 핸들러. 모든 실행에서 토큰이 든 사건을 남긴다. */
function handler(reviewer: (request: AgentRequest) => ReviewerOutput | null): FakeHandler {
  return (request) => {
    request.onEvent({ type: 'text', text: `읽은 값 ${TOKEN}` });
    // 변경을 다 읽은 에이전트로 둔다. 기본 설정에서는 diff 가 프롬프트에 없어 diff 파일을 읽어야 한다.
    for (const event of readListedDiffs(request.prompt)) request.onEvent(event);
    if (request.label === 'orchestrator-select') {
      const output: SelectionOutput = { selected: [] };
      return { status: 'ok', output, usage: null };
    }
    if (request.label === 'orchestrator-finalize') {
      return { status: 'ok', output: confirmAll(request.prompt), usage: null };
    }
    const output = reviewer(request);
    return output === null
      ? { status: 'failed', reason: 'error', message: `실패 ${TOKEN}`, usage: null }
      : { status: 'ok', output, usage: null };
  };
}

function setup(options: {
  handler: FakeHandler;
  check?: BackendCheck;
  env?: Record<string, string>;
}) {
  const scripted = createScriptedBackendModule({
    handler: options.handler,
    ...(options.check === undefined ? {} : { check: options.check }),
  });
  const out: string[] = [];
  const host = createLocalHost(
    { inputs: {}, env: { GITHUB_TOKEN: TOKEN, PATH: '/bin', ...options.env } },
    { stdout: (text) => out.push(text), stderr: (text) => out.push(text) },
  );
  const git = fakeGit();
  const deps = {
    host,
    git,
    now: () => new Date('2026-12-07T00:10:00.000Z'),
    builtins: { fake: async () => scripted.module },
  };
  return { deps, calls: scripted.calls, out, git };
}

async function readTranscripts(resultDir: string): Promise<string> {
  const dir = join(resultDir, WORK_FILES.transcriptsDir);
  const names = await readdir(dir);
  const contents = await Promise.all(names.map((name) => readFile(join(dir, name), 'utf8')));
  return contents.join('\n');
}

async function rejectsWithCode(promise: Promise<unknown>, code: string, pattern?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isUserError(error), String(error));
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

describe('runReview', () => {
  test('처음부터 끝까지 돌면 result.json, report.md, 트랜스크립트를 쓴다', async () => {
    await writeContext();
    const { deps, calls, git } = setup({ handler: handler(() => reviewerOutput('본문')) });

    const result = await runReview(deps, { workDir, runId: '1000-1' });

    assert.equal(result.status, 'reviewed');
    if (result.status !== 'reviewed') return;
    const resultDir = join(workDir, WORK_FILES.resultDir);
    assert.equal(result.resultDir, resultDir);
    const written = ResultBundleSchema.parse(
      JSON.parse(await readFile(join(resultDir, WORK_FILES.result), 'utf8')),
    );
    assert.deepEqual(written, result.result);
    assert.equal(written.runId, '1000-1');
    assert.equal(written.createdAt, '2026-12-07T00:10:00.000Z');
    assert.equal(written.status, 'complete');
    assert.equal(written.findings[0]?.anchor.kind, 'line');
    assert.equal(written.findings[0]?.verification.status, 'confirmed');
    assert.deepEqual(
      written.agents.map((record) => record.label),
      ['general', 'orchestrator-finalize'],
    );
    // 오케스트레이터의 판정과 리뷰 구성이 결과에 들어간다.
    assert.equal(written.proposedVerdict, 'comment');
    assert.equal(written.verdict, 'comment');
    assert.equal(written.verdictCap, null);
    assert.equal(written.verdictReason, '하면 좋은 것만 있다.');
    assert.equal(written.overview, '오케스트레이터 요약');
    assert.deepEqual(written.selection, {
      selected: [{ name: 'general', by: 'always', reason: '' }],
      skipped: [],
    });
    assert.match(await readFile(join(resultDir, WORK_FILES.report), 'utf8'), /#7/);
    assert.ok((await readTranscripts(resultDir)).includes('"type":"text"'));
    // 줄 대조는 작업 트리가 아니라 head 커밋에서 읽는다.
    assert.deepEqual(git.reads, [[SHA_HEAD, 'src/pay.ts']]);
    // 프롬프트용 diff 파일을 작업 디렉터리에 쓰고, 에이전트가 읽을 수 있게 한다.
    const diffDir = join(workDir, WORK_FILES.diffDir);
    assert.deepEqual(await readdir(diffDir), ['0001-src_pay.ts.diff']);
    assert.deepEqual(calls[0]?.readableDirs, [diffDir]);
  });

  test('결과물과 트랜스크립트에서 시크릿을 지우고, 에이전트 요청에도 넣지 않는다', async () => {
    await writeContext();
    const { deps, calls } = setup({
      handler: handler(() => reviewerOutput(`토큰은 ${TOKEN} 이다`)),
    });

    const result = await runReview(deps, { workDir, runId: '1000-1' });
    assert.equal(result.status, 'reviewed');

    const resultDir = join(workDir, WORK_FILES.resultDir);
    const json = await readFile(join(resultDir, WORK_FILES.result), 'utf8');
    const report = await readFile(join(resultDir, WORK_FILES.report), 'utf8');
    const transcripts = await readTranscripts(resultDir);
    for (const text of [json, report, transcripts]) {
      assert.ok(!text.includes(TOKEN));
      assert.ok(text.includes('***'));
    }
    for (const call of calls) {
      assert.ok(!call.systemPrompt.includes(TOKEN));
      assert.ok(!call.prompt.includes(TOKEN));
    }
  });

  test('시크릿을 지우다 결과의 식별자가 깨지면 값을 보이지 않고 E_BUNDLE_INVALID 로 실패한다', async () => {
    await writeContext();
    const { deps, out } = setup({
      handler: handler(() => reviewerOutput('본문')),
      env: { DEPLOY_TOKEN: '1000-12345' },
    });

    await rejectsWithCode(
      runReview(deps, { workDir, runId: '1000-12345' }),
      'E_BUNDLE_INVALID',
      /환경변수/,
    );
    await assert.rejects(readFile(join(workDir, WORK_FILES.resultDir, WORK_FILES.result)));
    assert.ok(!out.join('').includes('1000-12345'));
  });

  test('모든 리뷰어가 실패하면 결과물을 쓴 뒤 E_REVIEW_FAILED 로 실패한다', async () => {
    await writeContext();
    const { deps, out } = setup({ handler: handler(() => null) });

    await rejectsWithCode(
      runReview(deps, { workDir, runId: '1000-1' }),
      'E_REVIEW_FAILED',
      /general/,
    );

    const json = await readFile(join(workDir, WORK_FILES.resultDir, WORK_FILES.result), 'utf8');
    const written = ResultBundleSchema.parse(JSON.parse(json));
    assert.equal(written.status, 'partial');
    assert.ok(!json.includes(TOKEN));
    assert.ok(!out.join('').includes(TOKEN));
  });

  test('첫 실행과 보충 실행이 모두 실패하면 오류에 실행마다의 사유가 나온다', async () => {
    // 에이전트마다 마지막 기록의 사유만 적으면 첫 실행이 왜 실패했는지가 오류에서 빠진다.
    await writeContext();
    const failing: FakeHandler = (request) =>
      request.label === 'general'
        ? { status: 'failed', reason: 'max_turns', message: '턴 수 상한', usage: null }
        : { status: 'failed', reason: 'error', message: '보충 실패', usage: null };
    const { deps } = setup({ handler: failing });

    await rejectsWithCode(
      runReview(deps, { workDir, runId: '1000-1' }),
      'E_REVIEW_FAILED',
      /general: max_turns: 턴 수 상한; general\.catch-up-1: error: 보충 실패/,
    );
  });

  test('상시 리뷰어가 읽지 않은 diff 는 남은 시간이 넉넉할 때만 보충 리뷰가 맡는다', async () => {
    // general 의 첫 실행은 diff 파일을 읽지 않는다. 보충 실행은 diff 를 프롬프트로 받는다.
    const lazy: FakeHandler = (request) => {
      if (request.label === 'orchestrator-finalize') {
        request.onEvent({ type: 'tool_call', tool: 'Read', input: '{"file_path":"src/pay.ts"}' });
        return { status: 'ok', output: confirmAll(request.prompt), usage: null };
      }
      return { status: 'ok', output: reviewerOutput('본문'), usage: null };
    };
    const run = async (totalTimeoutMinutes: number) => {
      await writeContext({
        config: makeConfig({
          backends: { fake: { use: 'fake' } },
          chains: { default: ['fake'] },
          limits: { totalTimeoutMinutes },
        }),
      });
      const { deps } = setup({ handler: lazy });
      const result = await runReview(deps, { workDir, runId: '1000-1' });
      assert.equal(result.status, 'reviewed');
      if (result.status !== 'reviewed') throw new Error('unreachable');
      return result.result;
    };

    // 마무리(오케스트레이터)의 제한 시간 10분을 빼고 보충 리뷰에 3분 이상이 남는다.
    const enough = await run(13);
    assert.deepEqual(
      enough.agents.map((record) => record.label),
      ['general', 'general.catch-up-1', 'orchestrator-finalize'],
    );
    assert.equal(enough.status, 'complete');
    assert.ok(!enough.notes.some((note) => note.kind === 'diff_unread'));

    // 마무리의 몫을 빼면 2분이라 보충하지 않는다.
    const short = await run(12);
    assert.deepEqual(
      short.agents.map((record) => record.label),
      ['general', 'orchestrator-finalize'],
    );
    assert.equal(short.status, 'partial');
    assert.ok(short.notes.some((note) => note.kind === 'diff_unread'));
  });

  test('쓸 수 있는 백엔드가 없으면 프로필별 사유와 함께 E_BACKEND_UNAVAILABLE 이다', async () => {
    await writeContext();
    const { deps } = setup({
      handler: handler(() => reviewerOutput('본문')),
      check: { ok: false, reason: 'missing_credentials', message: 'FAKE_TOKEN 이 없습니다' },
    });
    await rejectsWithCode(
      runReview(deps, { workDir, runId: '1000-1' }),
      'E_BACKEND_UNAVAILABLE',
      /fake: auth: FAKE_TOKEN 이 없습니다\n자격 증명\(CLAUDE_CODE_OAUTH_TOKEN/,
    );
  });

  test('런타임이 없어서 막힌 것이면 자격 증명이 아니라 설치를 확인하라고 한다', async () => {
    await writeContext();
    const { deps } = setup({
      handler: handler(() => reviewerOutput('본문')),
      check: { ok: false, reason: 'unavailable', message: '바이너리를 찾지 못했습니다' },
    });
    await assert.rejects(runReview(deps, { workDir, runId: '1000-1' }), (error) => {
      assert.ok(isUserError(error));
      assert.equal(error.code, 'E_BACKEND_UNAVAILABLE');
      assert.match(error.message, /fake: unavailable: 바이너리를 찾지 못했습니다/);
      assert.match(error.message, /런타임이 설치됐는지/);
      assert.doesNotMatch(error.message, /CLAUDE_CODE_OAUTH_TOKEN/);
      return true;
    });
  });

  test('실행할 리뷰어가 없으면 nothing_to_do 이고 결과를 쓰지 않는다', async () => {
    // 규칙에 걸리지 않고 오케스트레이터에도 맡기지 않은 리뷰어 하나뿐이다.
    await writeContext({
      agents: [
        makeAgent('general', {
          activation: { always: false, paths: [], labels: [], when: '' },
          profiles: ['fake'],
        }),
        makeAgent('orchestrator', { profiles: ['fake'] }),
      ],
    });
    const { deps, calls } = setup({ handler: handler(() => reviewerOutput('본문')) });
    const result = await runReview(deps, { workDir, runId: '1000-1' });
    assert.equal(result.status, 'nothing_to_do');
    assert.deepEqual(calls, []);
    await assert.rejects(readFile(join(workDir, WORK_FILES.resultDir, WORK_FILES.result)));
  });

  test('context.json 이 없으면 E_BUNDLE_INVALID 다', async () => {
    const { deps } = setup({ handler: handler(() => null) });
    await rejectsWithCode(runReview(deps, { workDir, runId: '1000-1' }), 'E_BUNDLE_INVALID');
  });

  test('context.json 이 스키마에 맞지 않으면 E_BUNDLE_INVALID 다', async () => {
    await writeFile(join(workDir, WORK_FILES.context), JSON.stringify({ schemaVersion: 99 }));
    const { deps } = setup({ handler: handler(() => null) });
    await rejectsWithCode(
      runReview(deps, { workDir, runId: '1000-1' }),
      'E_BUNDLE_INVALID',
      /schemaVersion/,
    );
  });
});
