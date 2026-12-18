import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { UserError } from '../core/errors.ts';
import type { ActionsContext } from '../host/context.ts';
import { createLocalHost } from '../host/local.ts';
import {
  makeContextBundle,
  makeFinding,
  makePullRequest,
  makeResultBundle,
  SHA_HEAD,
} from '../testing/builders.ts';
import { configDirInput } from './common.ts';
import { encodeResultData } from './handoff.ts';
import { prepareInvocation, prepareOutputs } from './prepare.ts';
import { publishInvocation, publishOutputs } from './publish.ts';
import { reviewOptions, reviewOutputs } from './review.ts';

const SILENT = { stdout: () => {}, stderr: () => {} };

function hostWith(inputs: Record<string, string>, env: Record<string, string> = {}) {
  return createLocalHost({ inputs, env }, SILENT);
}

const LOCAL: ActionsContext = {
  repo: null,
  prNumber: null,
  event: 'local',
  action: null,
  actor: '',
  runId: null,
  runUrl: null,
};

const ACTIONS: ActionsContext = {
  repo: { owner: 'acme', name: 'app' },
  prNumber: 7,
  event: 'pull_request',
  action: 'opened',
  actor: 'alice',
  runId: '1000-1',
  runUrl: 'https://github.com/acme/app/actions/runs/1000',
};

function assertInputError(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof UserError);
    assert.equal(error.code, 'E_INPUT_INVALID');
    assert.match(error.message, pattern);
    return true;
  });
}

describe('config-dir 입력', () => {
  test('비우면 기본 디렉터리다', () => {
    assert.equal(configDirInput(hostWith({})), '.github/code-review');
  });

  test('끝의 / 와 앞의 ./ 를 떼고 정규화한다', () => {
    for (const input of [
      '.github/code-review/',
      './.github/code-review',
      './.github//code-review/',
      '.github/x/../code-review',
    ]) {
      assert.equal(configDirInput(hostWith({ 'config-dir': input })), '.github/code-review', input);
    }
  });

  test('절대 경로, 저장소 밖, 빈 경로는 오류다', () => {
    for (const input of ['/etc/code-review', '../other', 'a/../../b', './', '.', 'a/..']) {
      assertInputError(() => configDirInput(hostWith({ 'config-dir': input })), /config-dir/);
    }
  });

  test('prepare 는 정규화한 설정 디렉터리를 쓴다', () => {
    const host = hostWith({ 'github-token': 't', 'config-dir': './.github/code-review/' });
    assert.equal(prepareInvocation(host, ACTIONS).options.configDir, '.github/code-review');
  });
});

describe('prepare 명령', () => {
  test('Actions 맥락과 기본값으로 옵션을 만든다', () => {
    const host = hostWith(
      { 'github-token': 'tok' },
      { RUNNER_TEMP: '/runner/tmp', GITHUB_WORKSPACE: '/work/app' },
    );
    assert.deepEqual(prepareInvocation(host, ACTIONS), {
      token: 'tok',
      repoPath: '/work/app',
      options: {
        repo: { owner: 'acme', name: 'app' },
        prNumber: 7,
        mode: 'auto',
        configDir: '.github/code-review',
        configRef: 'base',
        workDir: '/runner/tmp/code-review',
        token: 'tok',
        trigger: { event: 'pull_request', action: 'opened', actor: 'alice' },
      },
    });
  });

  test('로컬에서는 입력의 저장소와 PR 번호, 환경변수의 토큰을 쓴다', () => {
    const host = hostWith(
      { repo: 'acme/web', 'pr-number': '12', mode: 'full', 'config-ref': 'worktree' },
      { GH_TOKEN: 'gh-tok' },
    );
    const { options, token, repoPath } = prepareInvocation(host, LOCAL);
    assert.deepEqual(options.repo, { owner: 'acme', name: 'web' });
    assert.equal(options.prNumber, 12);
    assert.equal(options.mode, 'full');
    assert.equal(options.configRef, 'worktree');
    assert.equal(token, 'gh-tok');
    assert.equal(repoPath, resolve('.'));
  });

  test('모르는 mode 면 받을 수 있는 값을 알려 준다', () => {
    const host = hostWith({ 'github-token': 't', mode: 'fast' });
    assertInputError(() => prepareInvocation(host, ACTIONS), /auto, full, rereview/);
  });

  test('pr-number 가 숫자가 아니면 오류다', () => {
    const host = hostWith({ 'github-token': 't', 'pr-number': '7a' });
    assertInputError(() => prepareInvocation(host, ACTIONS), /양의 정수/);
  });

  test('PR 번호를 알 수 없으면 오류다', () => {
    const host = hostWith({ 'github-token': 't', repo: 'acme/app' });
    assertInputError(() => prepareInvocation(host, LOCAL), /pr-number/);
  });

  test('저장소를 알 수 없으면 오류다', () => {
    assertInputError(() => prepareInvocation(hostWith({}), LOCAL), /--repo/);
  });

  test('토큰이 없으면 오류다', () => {
    assertInputError(() => prepareInvocation(hostWith({}), ACTIONS), /GITHUB_TOKEN/);
  });

  const PR_EVENT = { event: 'pull_request', action: 'opened', actor: 'alice' };

  test('건너뛰면 run=false 와 이유를 낸다', () => {
    const outputs = prepareOutputs(
      { run: false, reason: 'label', message: '라벨' },
      { prNumber: 7, workDir: '/w', trigger: PR_EVENT },
    );
    assert.deepEqual(outputs, {
      run: 'false',
      'skip-reason': 'label',
      'announce-skip': 'false',
      'pr-number': '7',
    });
  });

  test('변경이 너무 크거나 /review 로 요청했는데 건너뛰면 알리라고 낸다', () => {
    const big = prepareOutputs(
      { run: false, reason: 'too_many_lines', message: '큼' },
      { prNumber: 7, workDir: '/w', trigger: PR_EVENT },
    );
    assert.equal(big['announce-skip'], 'true');
    const requested = prepareOutputs(
      { run: false, reason: 'label', message: '라벨' },
      { prNumber: 7, workDir: '/w', trigger: { ...PR_EVENT, event: 'issue_comment' } },
    );
    assert.equal(requested['announce-skip'], 'true');
  });

  test('돌리면 방식, 깊이, 커밋, 결과 디렉터리를 낸다', () => {
    const bundle = makeContextBundle({ mode: 'rereview', depth: 'light', pr: makePullRequest() });
    const outputs = prepareOutputs(
      { run: true, bundle, contextPath: '/w/context.json' },
      { prNumber: bundle.pr.number, workDir: '/w', trigger: PR_EVENT },
    );
    assert.deepEqual(outputs, {
      run: 'true',
      'announce-skip': 'false',
      mode: 'rereview',
      depth: 'light',
      'pr-number': String(bundle.pr.number),
      'head-sha': SHA_HEAD,
      'work-dir': '/w',
      'result-dir': join('/w', 'result'),
    });
  });
});

describe('review 명령', () => {
  test('Actions 에서는 실행 ID 를 맥락에서 얻는다', () => {
    const host = hostWith({ 'work-dir': '/w' });
    assert.deepEqual(reviewOptions(host, ACTIONS, new Date(5)), { workDir: '/w', runId: '1000-1' });
  });

  test('로컬에서는 실행 ID 를 시각으로 만든다', () => {
    const host = hostWith({}, { RUNNER_TEMP: '/t' });
    assert.deepEqual(reviewOptions(host, LOCAL, new Date(1234)), {
      workDir: '/t/code-review',
      runId: 'local-1234',
    });
  });

  test('할 일이 없으면 게시하지 않는다', () => {
    assert.deepEqual(reviewOutputs({ status: 'nothing_to_do', message: '없음' }), {
      publish: 'false',
    });
  });

  test('리뷰했으면 버리지 않은 지적 수를 낸다', () => {
    const result = makeResultBundle({
      status: 'partial',
      verdict: 'comment',
      findings: [
        makeFinding({ disposition: 'inline' }),
        makeFinding({ disposition: 'summary' }),
        makeFinding({ disposition: 'dropped', dispositionReason: 'check_failed' }),
      ],
    });
    const reviewed = { status: 'reviewed', result, resultDir: '/w/result' } as const;
    assert.deepEqual(reviewOutputs(reviewed, 'H4sIAAAA'), {
      publish: 'true',
      'result-dir': '/w/result',
      'result-data': 'H4sIAAAA',
      status: 'partial',
      verdict: 'comment',
      findings: '2',
    });
  });
});

describe('publish 명령', () => {
  test('입력과 맥락으로 옵션을 만든다', () => {
    const host = hostWith({
      'github-token': 'tok',
      'result-dir': '/r',
      'dry-run': 'true',
      'config-dir': '.github/code-review/',
    });
    assert.deepEqual(publishInvocation(host, ACTIONS), {
      kind: 'review',
      token: 'tok',
      options: {
        result: { from: 'dir', dir: '/r' },
        repo: { owner: 'acme', name: 'app' },
        prNumber: 7,
        configDir: '.github/code-review',
        runUrl: 'https://github.com/acme/app/actions/runs/1000',
        dryRun: true,
      },
    });
  });

  test('pr-number 입력이 이벤트의 PR 번호보다 앞선다', () => {
    const host = hostWith({ 'github-token': 't', 'result-dir': '/r', 'pr-number': '12' });
    assert.equal(publishInvocation(host, ACTIONS).options.prNumber, 12);
  });

  test('이벤트에 PR 이 없으면 pr-number 입력을 쓰고, 그것도 없으면 오류다', () => {
    const dispatch = { ...ACTIONS, prNumber: null, event: 'workflow_dispatch' };
    const given = hostWith({ 'github-token': 't', 'result-dir': '/r', 'pr-number': '9' });
    assert.equal(publishInvocation(given, dispatch).options.prNumber, 9);
    assertInputError(
      () => publishInvocation(hostWith({ 'github-token': 't', 'result-dir': '/r' }), dispatch),
      /pr-number/,
    );
  });

  test('pr-number 가 양의 정수가 아니면 오류다', () => {
    const host = hostWith({ 'github-token': 't', 'result-dir': '/r', 'pr-number': '0' });
    assertInputError(() => publishInvocation(host, ACTIONS), /양의 정수/);
  });

  test('dry-run 이 true, false 가 아니면 오류다', () => {
    for (const value of ['yes', 'TRUE', '1']) {
      const host = hostWith({ 'github-token': 't', 'result-dir': '/r', 'dry-run': value });
      assertInputError(() => publishInvocation(host, ACTIONS), /dry-run/);
    }
    const off = hostWith({ 'github-token': 't', 'result-dir': '/r' });
    assert.equal(publishInvocation(off, ACTIONS).options.dryRun, false);
  });

  test('result-data 도 result-dir 도 없으면 오류다', () => {
    assertInputError(
      () => publishInvocation(hostWith({ 'github-token': 't' }), ACTIONS),
      /result-data 나 result-dir/,
    );
  });

  test('result-data 가 있으면 그것을 풀어 쓰고 result-dir 는 보지 않는다', () => {
    const json = JSON.stringify({ schemaVersion: 1, note: '결과' });
    const data = encodeResultData(json);
    assert.ok(data !== null);
    const both = hostWith({ 'github-token': 't', 'result-data': data, 'result-dir': '/r' });
    const invocation = publishInvocation(both, ACTIONS);
    assert.equal(invocation.kind, 'review');
    assert.deepEqual(invocation.kind === 'review' && invocation.options.result, {
      from: 'data',
      json,
    });
  });

  test('result-data 가 깨져 있으면 E_BUNDLE_INVALID 다', () => {
    const host = hostWith({ 'github-token': 't', 'result-data': 'not base64 !!' });
    assert.throws(
      () => publishInvocation(host, ACTIONS),
      (error) => error instanceof UserError && error.code === 'E_BUNDLE_INVALID',
    );
  });

  test('skip-reason 을 주면 결과 없이 건너뜀 알림을 만든다', () => {
    const host = hostWith({ 'github-token': 'tok', 'skip-reason': 'too_many_files' });
    assert.deepEqual(publishInvocation(host, ACTIONS), {
      kind: 'announce',
      token: 'tok',
      options: {
        repo: { owner: 'acme', name: 'app' },
        prNumber: 7,
        reason: 'too_many_files',
        runUrl: 'https://github.com/acme/app/actions/runs/1000',
        dryRun: false,
      },
    });
  });

  test('모르는 skip-reason 이면 오류다', () => {
    const host = hostWith({ 'github-token': 't', 'skip-reason': 'whatever' });
    assertInputError(() => publishInvocation(host, ACTIONS), /skip-reason/);
  });

  test('결과를 출력으로 옮긴다', () => {
    assert.deepEqual(
      publishOutputs({
        status: 'published',
        reviewUrl: null,
        verdict: 'approve',
        inline: 1,
        file: 2,
        listed: 3,
        resolved: 4,
        dismissed: 5,
      }),
      {
        status: 'published',
        'review-url': '',
        verdict: 'approve',
        inline: '1',
        file: '2',
        listed: '3',
        resolved: '4',
        dismissed: '5',
      },
    );
  });
});
