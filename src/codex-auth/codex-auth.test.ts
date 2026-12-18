import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { runCodexAuthCommand } from '../commands/codex-auth.ts';
import { UserError } from '../core/errors.ts';
import type { Host } from '../host/types.ts';
import type { CodexSession, RunCodex } from './process.ts';

// ── 보조 ──────────────────────────────────────────────────────────────────

const tempDirs: string[] = [];
after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-auth-test-'));
  tempDirs.push(dir);
  return dir;
}

const NOW = new Date('2026-03-01T00:00:00Z');
const HOUR = 3600;
const nowSeconds = NOW.getTime() / 1000;

function jwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

/** 마지막 갱신은 기본으로 이틀 전이다 (7일 기준보다 최근). */
function authFile(
  validHours: number,
  refreshToken = 'refresh-old',
  lastRefresh = '2026-02-27T00:00:00Z',
) {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ email: 'dev@example.com' }),
      access_token: jwt({ exp: nowSeconds + validHours * HOUR }),
      refresh_token: refreshToken,
      account_id: 'account-1',
    },
    last_refresh: lastRefresh,
  };
}

function makeHost(inputs: Record<string, string>, env: Record<string, string | undefined>) {
  const outputs: Record<string, string> = {};
  const masked: string[] = [];
  const logs: string[] = [];
  const host: Host = {
    kind: 'local',
    env,
    input: (name) => inputs[name] ?? '',
    output: (name, value) => {
      outputs[name] = value;
    },
    debug: (message) => logs.push(message),
    info: (message) => logs.push(message),
    notice: (message) => logs.push(message),
    warning: (message) => logs.push(message),
    error: (message) => logs.push(message),
    group: (_title, run) => run(),
    maskSecret: (value) => masked.push(value),
    appendSummary: async () => {},
  };
  return { host, outputs, masked, logs };
}

type FakeCodexCall = {
  args: readonly string[];
  env: Record<string, string>;
  session: CodexSession;
};

/** app-server 흉내. onRefresh 가 auth.json 을 바꾸고 account/read 응답을 정한다. */
function fakeCodex(
  onRefresh: (authPath: string) => Promise<{ account: unknown; stderr?: string }>,
) {
  const calls: FakeCodexCall[] = [];
  const runCodex: RunCodex = async (args, env, session) => {
    calls.push({ args, env: { ...env }, session });
    const { account, stderr } = await onRefresh(join(env.CODEX_HOME ?? '', 'auth.json'));
    const response = JSON.stringify({ id: 2, result: { account, requiresOpenaiAuth: true } });
    assert.equal(session.closeWhen(response), true);
    return {
      code: 0,
      stdout: [JSON.stringify({ id: 1, result: {} }), response].join('\n'),
      stderr: stderr ?? '',
    };
  };
  return { runCodex, calls };
}

async function run(options: {
  auth: unknown;
  inputs?: Record<string, string>;
  runCodex: RunCodex;
}) {
  const outputDir = await tempDir();
  const env = {
    CODEX_AUTH_JSON_FULL: options.auth === undefined ? undefined : JSON.stringify(options.auth),
    PATH: '/usr/bin',
    RUNNER_TEMP: await tempDir(),
    OPENAI_API_KEY: 'should-not-leak',
  };
  const harness = makeHost({ 'output-dir': outputDir, ...options.inputs }, env);
  await runCodexAuthCommand(harness.host, { runCodex: options.runCodex, now: () => NOW });
  const full = JSON.parse(await readFile(join(outputDir, 'auth.full.json'), 'utf8'));
  const review = JSON.parse(await readFile(join(outputDir, 'auth.review.json'), 'utf8'));
  return { ...harness, outputDir, full, review, runnerTemp: env.RUNNER_TEMP };
}

async function assertCodexAuthError(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof UserError);
    assert.equal(error.code, 'E_CODEX_AUTH');
    assert.match(error.message, pattern);
    return true;
  });
}

// ── 테스트 ────────────────────────────────────────────────────────────────

describe('codex-auth 명령', () => {
  test('남은 시간이 충분하면 codex 를 부르지 않고 파일 두 개를 쓴다', async () => {
    const { runCodex, calls } = fakeCodex(async () => ({ account: { type: 'chatgpt' } }));
    const auth = authFile(100);
    const result = await run({ auth, runCodex });

    assert.equal(calls.length, 0);
    assert.deepEqual(result.full, auth);
    assert.deepEqual(result.review, { ...auth, tokens: { ...auth.tokens, refresh_token: '' } });
    assert.equal(result.outputs.changed, 'false');
    assert.equal(result.outputs['valid-hours'], '100');
    assert.equal(
      result.outputs['expires-at'],
      new Date(NOW.getTime() + 100 * HOUR * 1000).toISOString(),
    );
    assert.equal(result.outputs['last-refresh'], '2026-02-27T00:00:00Z');
    for (const name of ['auth.full.json', 'auth.review.json']) {
      assert.equal((await stat(join(result.outputDir, name))).mode & 0o777, 0o600);
    }
    assert.ok(result.masked.includes('refresh-old'));
    assert.ok(!result.logs.join('\n').includes('refresh-old'));
    assert.deepEqual(await readdir(result.runnerTemp), []);
  });

  test('남은 시간이 모자라면 app-server 로 갱신하고 changed=true, 리뷰 파일의 refresh 토큰은 비어 있다', async () => {
    const renewed = authFile(240, 'refresh-new');
    const { runCodex, calls } = fakeCodex(async (authPath) => {
      await writeFile(
        authPath,
        JSON.stringify({ ...renewed, last_refresh: '2026-03-01T00:00:00Z' }),
      );
      return { account: { type: 'chatgpt' } };
    });
    const result = await run({ auth: authFile(10), runCodex });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args[0], 'app-server');
    const request = calls[0]?.session.lines.map((line) => JSON.parse(line));
    assert.deepEqual(request?.at(-1), {
      id: 2,
      method: 'account/read',
      params: { refreshToken: true },
    });
    assert.deepEqual(Object.keys(calls[0]?.env ?? {}).sort(), [
      'CODEX_HOME',
      'PATH',
      'RUNNER_TEMP',
    ]);

    assert.equal(result.outputs.changed, 'true');
    assert.equal(result.outputs['valid-hours'], '240');
    assert.equal(result.outputs['last-refresh'], '2026-03-01T00:00:00Z');
    assert.equal(result.full.tokens.refresh_token, 'refresh-new');
    assert.equal(result.review.tokens.refresh_token, '');
    assert.equal(result.review.tokens.access_token, renewed.tokens.access_token);
    assert.ok(result.masked.includes('refresh-new'));
  });

  test('마지막 갱신이 7일을 넘었으면 남은 시간이 충분해도 갱신한다', async () => {
    // Codex 는 만료 시각을 읽지 못하면 last_refresh 가 8일을 넘었을 때 갱신한다. 리뷰 잡에는 refresh 토큰이 없다.
    const { runCodex, calls } = fakeCodex(async () => ({ account: { type: 'chatgpt' } }));
    await run({ auth: authFile(100, 'refresh-old', '2026-02-21T23:00:00Z'), runCodex });
    assert.equal(calls.length, 1);
  });

  test('갱신된 파일의 모양을 이해하지 못해도 완전한 파일을 먼저 쓰고 changed=true 를 낸 뒤 E_CODEX_AUTH 로 끝난다', async () => {
    // 리뷰어 재현: 갱신 뒤 파일의 id_token 이 객체다. 회전된 refresh 토큰을 잃으면 안 된다.
    const renewed = authFile(240, 'refresh-new');
    const { runCodex } = fakeCodex(async (authPath) => {
      await writeFile(
        authPath,
        JSON.stringify({ ...renewed, tokens: { ...renewed.tokens, id_token: { raw: 'x' } } }),
      );
      return { account: { type: 'chatgpt' } };
    });
    const outputDir = join(await tempDir(), 'out');
    const harness = makeHost(
      { 'output-dir': outputDir },
      {
        CODEX_AUTH_JSON_FULL: JSON.stringify(authFile(10)),
        PATH: '/usr/bin',
        RUNNER_TEMP: await tempDir(),
      },
    );

    await assertCodexAuthError(
      runCodexAuthCommand(harness.host, { runCodex, now: () => NOW }),
      /완전한 파일은 저장했다/,
    );
    const full = JSON.parse(await readFile(join(outputDir, 'auth.full.json'), 'utf8'));
    assert.equal(full.tokens.refresh_token, 'refresh-new');
    assert.equal(harness.outputs.changed, 'true');
    assert.deepEqual(await readdir(outputDir), ['auth.full.json']);
  });

  test('refresh=never 면 남은 시간이 모자라도 갱신하지 않는다', async () => {
    const { runCodex, calls } = fakeCodex(async () => ({ account: { type: 'chatgpt' } }));
    const result = await run({ auth: authFile(1), inputs: { refresh: 'never' }, runCodex });
    assert.equal(calls.length, 0);
    assert.equal(result.outputs.changed, 'false');
  });

  test('갱신이 거부되면(refresh_token_reused) 다시 로그인하라는 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({ account: null }));
    await assertCodexAuthError(run({ auth: authFile(10), runCodex }), /codex login/);
  });

  test('stderr 에 refresh_token_reused 가 있으면 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({
      account: { type: 'chatgpt' },
      stderr: 'ERROR refresh_token_reused',
    }));
    await assertCodexAuthError(run({ auth: authFile(10), runCodex }), /다른 곳/);
  });

  test('갱신 뒤에도 access 토큰이 만료돼 있으면 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({ account: { type: 'chatgpt' } }));
    await assertCodexAuthError(run({ auth: authFile(-1), runCodex }), /만료/);
  });

  test('CODEX_AUTH_JSON_FULL 이 없으면 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({ account: null }));
    await assertCodexAuthError(run({ auth: undefined, runCodex }), /CODEX_AUTH_JSON_FULL/);
  });

  test('refresh 토큰이 비어 있는 파일(리뷰용)을 주면 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({ account: null }));
    await assertCodexAuthError(run({ auth: authFile(100, ''), runCodex }), /refresh 토큰이 없다/);
  });

  test('API 키 파일을 주면 E_CODEX_AUTH 다', async () => {
    const { runCodex } = fakeCodex(async () => ({ account: null }));
    await assertCodexAuthError(
      run({ auth: { OPENAI_API_KEY: 'sk-x', tokens: null }, runCodex }),
      /ChatGPT 로그인 파일이 아니다/,
    );
  });
});
