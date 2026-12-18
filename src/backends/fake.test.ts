import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { z } from 'zod';
import { toPortableJsonSchema } from '../core/schema/agent-io.ts';
import { createScriptedBackendModule, minimalFakeBackendModule } from './fake.ts';
import type { AgentRequest, BackendContext } from './types.ts';

const context: BackendContext = {
  profile: 'fake',
  auth: 'subscription',
  model: null,
  effort: null,
  options: {},
  env: {},
  systemEnv: {},
  tempDir: '/tmp',
  log: () => {},
  maskSecret: () => {},
};

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    label: 'general',
    systemPrompt: '시스템',
    prompt: '프롬프트',
    cwd: '/repo',
    readableDirs: [],
    outputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    exec: 'none',
    network: false,
    mcpServers: [],
    maxTurns: 10,
    deep: false,
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

describe('createScriptedBackendModule', () => {
  test('handler 가 돌려준 값을 그대로 돌려주고 요청을 calls 에 쌓는다', async () => {
    const { module, calls } = createScriptedBackendModule({
      handler: (req) => ({ status: 'ok', output: { label: req.label }, usage: null }),
      family: 'scripted',
      credentialEnv: ['FAKE_TOKEN'],
    });
    const backend = await module.create(context);

    assert.equal(module.family, 'scripted');
    assert.deepEqual(module.credentialEnv?.('subscription'), ['FAKE_TOKEN']);
    assert.deepEqual(await backend.check(), { ok: true });
    assert.deepEqual(await backend.run(request()), {
      status: 'ok',
      output: { label: 'general' },
      usage: null,
    });
    assert.equal(calls.length, 1);
  });

  test('신호가 이미 켜져 있으면 handler 를 부르지 않고 aborted 로 답한다', async () => {
    let called = false;
    const { module } = createScriptedBackendModule({
      handler: () => {
        called = true;
        return { status: 'ok', output: {}, usage: null };
      },
    });
    const backend = await module.create(context);
    const result = await backend.run(request({ signal: AbortSignal.abort() }));

    assert.equal(result.status, 'failed');
    assert.equal(result.status === 'failed' && result.reason, 'aborted');
    assert.equal(called, false);
  });

  test('check 를 주면 그 값으로 점검에 답한다', async () => {
    const { module } = createScriptedBackendModule({
      handler: () => ({ status: 'ok', output: {}, usage: null }),
      check: { ok: false, reason: 'missing_credentials', message: '토큰 없음' },
    });
    const backend = await module.create(context);
    assert.deepEqual(await backend.check(), {
      ok: false,
      reason: 'missing_credentials',
      message: '토큰 없음',
    });
  });
});

describe('minimalFakeBackendModule', () => {
  test('출력 스키마를 따라 가장 작은 유효한 값을 만든다', async () => {
    const schema = z.object({
      overview: z.string(),
      count: z.int(),
      ratio: z.number(),
      done: z.boolean(),
      severity: z.enum(['must', 'should']),
      kind: z.literal('review'),
      findings: z.array(z.object({ title: z.string() })),
      note: z.string().nullable(),
      nested: z.object({ flag: z.boolean(), rule: z.string().nullable() }),
    });
    const backend = await minimalFakeBackendModule.create(context);
    const result = await backend.run(request({ outputSchema: toPortableJsonSchema(schema) }));

    assert.equal(result.status, 'ok');
    const output = result.status === 'ok' ? result.output : null;
    assert.deepEqual(output, {
      overview: '',
      count: 0,
      ratio: 0,
      done: false,
      severity: 'must',
      kind: 'review',
      findings: [],
      note: null,
      nested: { flag: false, rule: null },
    });
    assert.equal(schema.safeParse(output).success, true);
  });

  test('type 배열에 null 이 있으면 null 을 고른다', async () => {
    const backend = await minimalFakeBackendModule.create(context);
    const result = await backend.run(
      request({
        outputSchema: {
          type: 'object',
          properties: { a: { type: ['string', 'null'] } },
          required: ['a'],
          additionalProperties: false,
        },
      }),
    );
    assert.deepEqual(result.status === 'ok' && result.output, { a: null });
  });

  test('신호가 이미 켜져 있으면 aborted 로 답한다', async () => {
    const backend = await minimalFakeBackendModule.create(context);
    const result = await backend.run(request({ signal: AbortSignal.abort() }));
    assert.equal(result.status === 'failed' && result.reason, 'aborted');
  });
});
