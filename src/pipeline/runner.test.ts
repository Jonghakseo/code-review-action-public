import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, mock, test } from 'node:test';
import { z } from 'zod';
import { createScriptedBackendModule, type FakeHandler } from '../backends/fake.ts';
import { createBackendRegistry } from '../backends/registry.ts';
import type { AgentRequest } from '../backends/types.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import { AgentRunRecordSchema } from '../core/schema/bundle.ts';
import type { ConfigInput } from '../core/schema/config.ts';
import { makeAgent, makeConfig } from '../testing/builders.ts';
import { createAgentRunner } from './runner.ts';
import type { AgentInvocation, AgentRunner } from './types.ts';

const SECRET = 'super-secret-token-value';

let workDir: string;
before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'cra-runner-'));
});
after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const OutputSchema = z.object({ summary: z.string().min(1) });

const ok =
  (summary = '요약'): FakeHandler =>
  () => ({ status: 'ok', output: { summary }, usage: usage(10) });

function usage(inputTokens: number) {
  return { inputTokens, outputTokens: 1, cachedInputTokens: 0, costUsd: null, turns: 1 };
}

type ProfileSpec = { handler: FakeHandler; family?: string };

/** 가장 최근 setup 의 프로필 이름. 적힌 순서다. 테스트가 정한 에이전트가 없으면 이 순서로 시도한다. */
let setupProfiles: string[] = [];

/** setup 의 프로필을 차례로 시도하는 에이전트. */
function agentFor(name: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return makeAgent(name, { profiles: setupProfiles, ...overrides });
}

/** 프로필마다 스크립트 백엔드를 하나씩 둔 실제 레지스트리와 실행기. */
async function setup(
  profiles: Record<string, ProfileSpec>,
  options: { config?: ConfigInput; signal?: AbortSignal; now?: () => number } = {},
) {
  const names = Object.keys(profiles);
  setupProfiles = names;
  const scripted = new Map(
    Object.entries(profiles).map(([name, spec]) => [
      name,
      createScriptedBackendModule({ handler: spec.handler, family: spec.family }),
    ]),
  );
  const config = makeConfig({
    ...options.config,
    backends: Object.fromEntries(names.map((name) => [name, { use: name }])),
  });
  const registry = await createBackendRegistry({
    config,
    profiles: names,
    env: {},
    trustedConfigDir: null,
    tempDir: join(workDir, 'tmp'),
    log: () => {},
    maskSecret: () => {},
    builtins: Object.fromEntries(
      [...scripted].map(([name, { module }]) => [name, async () => module]),
    ),
  });
  const transcriptsDir = await mkdtemp(join(workDir, 'transcripts-'));
  const logs: string[] = [];
  const runner = createAgentRunner({
    registry,
    config,
    repoDir: '/repo',
    readableDirs: ['/diff'],
    transcriptsDir,
    signal: options.signal ?? new AbortController().signal,
    log: (message) => logs.push(message),
    redact: (text) => text.replaceAll(SECRET, '***'),
    now: options.now ?? (() => Date.now()),
  });
  const calls = (name: string): AgentRequest[] => scripted.get(name)?.calls ?? [];
  return { runner, registry, calls, transcriptsDir, logs };
}

function invocation(
  overrides: Partial<AgentInvocation<z.infer<typeof OutputSchema>>> = {},
  agent: AgentDefinition = agentFor('general'),
): AgentInvocation<z.infer<typeof OutputSchema>> {
  return {
    agent,
    label: 'general',
    systemPrompt: '시스템',
    prompt: '프롬프트',
    schema: OutputSchema,
    mcpServers: [],
    deep: false,
    ...overrides,
  };
}

function assertRecordsValid(runner: AgentRunner) {
  for (const record of runner.records()) AgentRunRecordSchema.parse(record);
}

describe('createAgentRunner', () => {
  test('첫 프로필이 한도에 걸리면 다음 프로필로 성공하고, 다음 실행은 막힌 프로필을 건너뛴다', async () => {
    const { runner, calls } = await setup({
      first: {
        handler: () => ({ status: 'failed', reason: 'rate_limited', message: '한도', usage: null }),
      },
      second: { handler: ok() },
    });

    const outcome = await runner.run(invocation({ label: 'one' }));
    assert.equal(outcome.status, 'ok');
    assert.equal(outcome.status === 'ok' && outcome.profile, 'second');
    assert.deepEqual(outcome.status === 'ok' && outcome.output, { summary: '요약' });
    assert.deepEqual(
      outcome.record.attempts.map((a) => [a.profile, a.status, a.reason]),
      [
        ['first', 'failed', 'rate_limited'],
        ['second', 'ok', null],
      ],
    );
    assert.deepEqual(outcome.record.usage, usage(10));

    const next = await runner.run(invocation({ label: 'two' }));
    assert.deepEqual(
      next.record.attempts.map((a) => [a.profile, a.status, a.reason]),
      [
        ['first', 'skipped', 'rate_limited'],
        ['second', 'ok', null],
      ],
    );
    assert.equal(calls('first').length, 1);
    assert.deepEqual(
      runner.records().map((r) => r.label),
      ['one', 'two'],
    );
    assertRecordsValid(runner);
  });

  test('출력이 스키마에 맞지 않으면 invalid_output 으로 기록하고 다음 프로필로 넘어간다', async () => {
    const { runner, registry } = await setup({
      first: { handler: () => ({ status: 'ok', output: { summary: '' }, usage: usage(5) }) },
      second: { handler: ok() },
    });

    const outcome = await runner.run(invocation());
    assert.equal(outcome.status === 'ok' && outcome.profile, 'second');
    const [first] = outcome.record.attempts;
    assert.equal(first?.reason, 'invalid_output');
    assert.match(first?.message ?? '', /summary/);
    assert.deepEqual(outcome.record.usage, usage(10));
    // 출력 오류는 계정의 문제가 아니므로 막지 않는다.
    assert.equal(registry.blocked('first'), null);
    assertRecordsValid(runner);
  });

  test('모든 프로필이 실패하면 failed 로 끝나고 시도를 전부 기록한다', async () => {
    const { runner } = await setup({
      first: {
        handler: () => ({ status: 'failed', reason: 'overloaded', message: '과부하', usage: null }),
      },
      second: {
        handler: () => {
          throw new Error('계약 위반');
        },
      },
    });

    const outcome = await runner.run(invocation());
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.record.status, 'failed');
    assert.equal(outcome.record.profile, null);
    assert.equal(outcome.record.usage, null);
    assert.deepEqual(
      outcome.record.attempts.map((a) => [a.profile, a.reason]),
      [
        ['first', 'overloaded'],
        ['second', 'error'],
      ],
    );
    assertRecordsValid(runner);
  });

  test('전체 신호가 켜지면 그 시도는 aborted 이고 다음 프로필을 시도하지 않는다', async () => {
    const controller = new AbortController();
    const { runner, calls } = await setup(
      {
        first: {
          handler: () => {
            controller.abort();
            return { status: 'failed', reason: 'error', message: '중단됨', usage: null };
          },
        },
        second: { handler: ok() },
      },
      { signal: controller.signal },
    );

    const outcome = await runner.run(invocation());
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(
      outcome.record.attempts.map((a) => [a.profile, a.reason]),
      [['first', 'aborted']],
    );
    assert.equal(calls('second').length, 0);

    const later = await runner.run(invocation({ label: 'later' }));
    assert.equal(later.status, 'failed');
    assert.equal(calls('first').length, 1);
    assertRecordsValid(runner);
  });

  test('백엔드가 신호를 무시하고 끝나지 않으면 제한 시간 + 30초 뒤 timeout 으로 끝낸다', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let received: AgentRequest | undefined;
      const { runner } = await setup({
        stuck: {
          handler: (request) => {
            received = request;
            return new Promise(() => {});
          },
        },
        second: { handler: ok() },
      });

      const running = runner.run(invocation({}, agentFor('general', { timeoutMinutes: 1 })));
      while (received === undefined) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(received.timeoutMs, 60_000);
      mock.timers.tick(60_000 + 29_999);
      assert.equal(received.signal.aborted, false);
      mock.timers.tick(1);

      const outcome = await running;
      assert.equal(received.signal.aborted, true);
      assert.equal(outcome.status === 'ok' && outcome.profile, 'second');
      assert.equal(outcome.record.attempts[0]?.reason, 'timeout');
      assertRecordsValid(runner);
    } finally {
      mock.timers.reset();
    }
  });

  test('동시에 도는 실행은 limits.concurrency 개를 넘지 않는다', async () => {
    let active = 0;
    let peak = 0;
    const { runner } = await setup(
      {
        slow: {
          handler: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active -= 1;
            return { status: 'ok', output: { summary: '요약' }, usage: null };
          },
        },
      },
      { config: { limits: { concurrency: 2 } } },
    );

    const outcomes = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => runner.run(invocation({ label: `run-${n}` }))),
    );
    assert.ok(outcomes.every((outcome) => outcome.status === 'ok'));
    assert.equal(peak, 2);
    assert.deepEqual(
      runner.records().map((r) => r.label),
      ['run-1', 'run-2', 'run-3', 'run-4', 'run-5'],
    );
  });

  test('트랜스크립트 파일에 이벤트를 JSON 줄로 쓰고 시크릿을 가린다', async () => {
    const { runner, transcriptsDir } = await setup({
      only: {
        handler: (request) => {
          request.onEvent({ type: 'text', text: `토큰은 ${SECRET} 이다` });
          request.onEvent({ type: 'tool_call', tool: 'Read', input: '{"path":"a.ts"}' });
          return { status: 'ok', output: { summary: '요약' }, usage: null };
        },
      },
    });

    await runner.run(invocation({ label: 'security' }));
    const text = await readFile(join(transcriptsDir, 'security.jsonl'), 'utf8');
    assert.ok(!text.includes(SECRET));
    const lines = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].profile, 'only');
    assert.equal(lines[0].type, 'text');
    assert.equal(lines[0].text, '토큰은 *** 이다');
    assert.equal(typeof lines[0].at, 'number');
    assert.equal(lines[1].tool, 'Read');
  });

  test('어댑터가 알린 정보(어느 모델로 돌았는지 등)를 로그에도 남긴다. 시크릿은 가린다', async () => {
    // 실행 기록은 아티팩트라 저장 한도가 차면 남지 않는다. 그때는 어느 모델로 돌았는지 알 길이 없었다.
    const { runner, logs } = await setup({
      only: {
        handler: (request) => {
          request.onEvent({ type: 'info', message: `세션 시작: model=opus key=${SECRET}` });
          request.onEvent({ type: 'text', text: '글은 로그에 남기지 않는다' });
          return { status: 'ok', output: { summary: '요약' }, usage: null };
        },
      },
    });

    await runner.run(invocation({ label: 'security' }));
    assert.deepEqual(logs, ['  security (only): 세션 시작: model=opus key=***']);
  });

  test('출력 스키마가 글을 고쳐 쓰면 고친 자리를 로그에 남긴다', async () => {
    // 한 번 더 인코딩된 글을 되돌렸는지 로그만으로 세려고 남긴다. 아티팩트는 저장 한도로 남지 않을 때가 있다.
    const Restoring = z.object({
      summary: z.string().overwrite((text) => text.replaceAll('\\n', '\n')),
    });
    const { runner, logs } = await setup({
      only: { handler: () => ({ status: 'ok', output: { summary: 'a\\nb' }, usage: null }) },
    });

    const outcome = await runner.run({
      ...invocation({ label: 'orchestrator' }),
      schema: Restoring,
    });
    assert.equal(outcome.status === 'ok' ? outcome.output.summary : null, 'a\nb');
    assert.deepEqual(logs, ['orchestrator: 한 번 더 인코딩된 글 1개를 되돌렸습니다 (summary)']);

    logs.length = 0;
    await runner.run(invocation());
    assert.deepEqual(logs, [], '고친 글이 없으면 남기지 않는다');
  });

  test('성공한 시도의 도구 호출 입력만 돌려준다. 답과 실패한 시도의 호출은 넣지 않는다', async () => {
    const { runner } = await setup({
      first: {
        handler: (request) => {
          request.onEvent({ type: 'tool_call', tool: 'Read', input: '{"file_path":"old.ts"}' });
          return { status: 'failed', reason: 'error', message: '끊김', usage: null };
        },
      },
      second: {
        handler: (request) => {
          request.onEvent({ type: 'tool_call', tool: 'Read', input: '{"file_path":"a.ts"}' });
          request.onEvent({ type: 'answer', text: '{"summary":"b.ts 는 읽지 못했다"}' });
          return { status: 'ok', output: { summary: '요약' }, usage: null };
        },
      },
    });

    const outcome = await runner.run(invocation());
    assert.equal(outcome.status, 'ok');
    if (outcome.status === 'ok') assert.deepEqual(outcome.toolInputs, ['{"file_path":"a.ts"}']);
  });

  test('백엔드가 예외를 던지면 error 로 기록하고 다음 프로필로 넘어간다', async () => {
    const { runner, registry } = await setup({
      first: {
        handler: () => {
          throw new Error('계약 위반');
        },
      },
      second: { handler: ok() },
    });

    const outcome = await runner.run(invocation());
    assert.equal(outcome.status === 'ok' && outcome.profile, 'second');
    const [first] = outcome.record.attempts;
    assert.equal(first?.reason, 'error');
    assert.match(first?.message ?? '', /계약 위반/);
    assert.equal(registry.blocked('first'), null);
    assertRecordsValid(runner);
  });

  test('함께 도는 실행이 막은 프로필은 시도 직전에 다시 확인해 건너뛴다', async () => {
    // A 가 p1 을 도는 동안 B 가 p2 를 rate_limited 로 막는다. A 는 p1 이 실패해도 p2 를 부르지 않는다.
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let p1Calls = 0;
    let notifyAStarted: () => void = () => {};
    const aStarted = new Promise<void>((resolve) => {
      notifyAStarted = resolve;
    });
    const { runner, calls } = await setup({
      p1: {
        family: 'one',
        handler: async () => {
          p1Calls += 1;
          if (p1Calls === 1) {
            notifyAStarted();
            await gate;
          }
          return { status: 'failed', reason: 'error', message: '실패', usage: null };
        },
      },
      p2: {
        family: 'two',
        handler: () => ({ status: 'failed', reason: 'rate_limited', message: '한도', usage: null }),
      },
    });

    const a = runner.run(invocation({ label: 'a' }));
    await aStarted;
    const b = await runner.run(
      invocation({ label: 'b' }, agentFor('general', { profiles: ['p2', 'p1'] })),
    );
    assert.deepEqual(
      b.record.attempts.map((attempt) => [attempt.profile, attempt.status, attempt.reason]),
      [
        ['p2', 'failed', 'rate_limited'],
        ['p1', 'failed', 'error'],
      ],
    );
    releaseA();

    const outcome = await a;
    assert.deepEqual(
      outcome.record.attempts.map((attempt) => [attempt.profile, attempt.status, attempt.reason]),
      [
        ['p1', 'failed', 'error'],
        ['p2', 'skipped', 'rate_limited'],
      ],
    );
    assert.equal(calls('p2').length, 1);
    assertRecordsValid(runner);
  });

  test('긴 이벤트와 실패 메시지는 가린 뒤 잘라서 경계에 걸친 시크릿이 한 글자도 남지 않는다', async () => {
    // 시크릿이 4,000자 경계에 걸친다. 먼저 자르면 앞 조각이 남아 가리개가 찾지 못한다.
    const eventText = `${'.'.repeat(3990)}${SECRET}${'.'.repeat(100)}`;
    const messageText = `${'.'.repeat(990)}${SECRET}${'.'.repeat(100)}`;
    const { runner, transcriptsDir, logs } = await setup({
      only: {
        handler: (request) => {
          request.onEvent({
            type: 'tool_result',
            tool: 'shell',
            output: eventText,
            isError: false,
          });
          return { status: 'failed', reason: 'error', message: messageText, usage: null };
        },
      },
    });

    const outcome = await runner.run(invocation({ label: 'boundary' }));
    const text = await readFile(join(transcriptsDir, 'boundary.jsonl'), 'utf8');
    const [event, failure] = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(event.output.length <= 4001, `이벤트 길이 ${event.output.length}`);
    const message = outcome.record.attempts[0]?.message ?? '';
    assert.ok(message.length <= 1003, `메시지 길이 ${message.length}`);
    // 'su' 는 'result' 에도 있으므로 세 글자로 본다.
    const fragment = SECRET.slice(0, 3);
    for (const written of [text, message, failure.message, ...logs]) {
      assert.ok(!written.includes(fragment), `시크릿 조각이 남았다: ${written.slice(-200)}`);
    }
  });

  test('워치독이 포기한 시도가 뒤늦게 낸 이벤트는 트랜스크립트에 쓰지 않는다', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let received: AgentRequest | undefined;
      const { runner, transcriptsDir } = await setup({
        stuck: {
          handler: (request) => {
            received = request;
            request.onEvent({ type: 'info', message: '시작' });
            return new Promise(() => {});
          },
        },
      });

      const running = runner.run(
        invocation({ label: 'late' }, agentFor('general', { timeoutMinutes: 1 })),
      );
      while (received === undefined) await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(60_000 + 30_000);
      await running;

      mock.timers.reset();
      received.onEvent({ type: 'info', message: '늦은 이벤트' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const text = await readFile(join(transcriptsDir, 'late.jsonl'), 'utf8');
      assert.match(text, /시작/);
      assert.doesNotMatch(text, /늦은 이벤트/);
    } finally {
      mock.timers.reset();
    }
  });

  test('에이전트의 profiles 순서대로 시도한다', async () => {
    const { runner, calls } = await setup({
      cl: { handler: ok('claude'), family: 'claude' },
      cx: { handler: ok('codex'), family: 'codex' },
    });

    const outcome = await runner.run(
      invocation({}, agentFor('orchestrator', { profiles: ['cx', 'cl'] })),
    );
    assert.equal(outcome.status === 'ok' && outcome.family, 'codex');
    assert.equal(outcome.record.role, 'orchestrator');
    assert.equal(calls('cl').length, 0);
  });

  test('요청에 에이전트 정의의 정책과 portable 출력 스키마를 담는다', async () => {
    const { runner, calls } = await setup({ only: { handler: ok() } });
    await runner.run(
      invocation({}, agentFor('general', { exec: 'sandboxed', network: true, maxTurns: 7 })),
    );
    const [request] = calls('only');
    assert.equal(request?.exec, 'sandboxed');
    assert.equal(request?.network, true);
    assert.equal(request?.maxTurns, 7);
    assert.equal(request?.cwd, '/repo');
    assert.deepEqual(request?.readableDirs, ['/diff']);
    assert.equal(request?.outputSchema.additionalProperties, false);
  });

  test('부르는 쪽이 정한 deep 을 역할과 관계없이 요청에 그대로 넘긴다', async () => {
    const { runner, calls } = await setup({ only: { handler: ok() } });
    await runner.run(invocation({ label: 'general', deep: true }));
    await runner.run(invocation({ label: 'orchestrator-select' }, agentFor('orchestrator')));
    await runner.run(
      invocation({ label: 'orchestrator-finalize', deep: true }, agentFor('orchestrator')),
    );
    assert.deepEqual(
      calls('only').map((request) => [request.label, request.deep]),
      [
        ['general', true],
        ['orchestrator-select', false],
        ['orchestrator-finalize', true],
      ],
    );
  });

  describe('시간 예산 (budgetMs)', () => {
    const MINUTE = 60_000;

    test('시도의 제한 시간은 남은 예산을 넘지 않는다', async () => {
      let clock = 0;
      const { runner, calls } = await setup(
        {
          first: {
            handler: () => {
              clock += 4 * MINUTE;
              return { status: 'failed', reason: 'overloaded', message: '과부하', usage: null };
            },
          },
          second: { handler: ok() },
        },
        { now: () => clock },
      );
      const outcome = await runner.run(
        invocation({ budgetMs: 6 * MINUTE }, agentFor('general', { timeoutMinutes: 10 })),
      );
      assert.equal(outcome.status, 'ok');
      // 첫 시도는 예산 6분, 둘째 시도는 첫 시도가 4분을 쓰고 남은 2분.
      assert.equal(calls('first')[0]?.timeoutMs, 6 * MINUTE);
      assert.equal(calls('second')[0]?.timeoutMs, 2 * MINUTE);
      // 예산이 에이전트의 제한 시간보다 크면 에이전트의 제한 시간이다.
      await runner.run(
        invocation(
          { label: 'roomy', budgetMs: 60 * MINUTE },
          agentFor('general', { timeoutMinutes: 10 }),
        ),
      );
      assert.equal(calls('second').at(-1)?.timeoutMs, 10 * MINUTE);
    });

    test('첫 프로필이 예산을 다 쓰고 실패하면 다음 프로필을 시도하지 않고 timeout 으로 끝난다', async () => {
      let clock = 0;
      const { runner, calls } = await setup(
        {
          first: {
            handler: () => {
              clock += 5 * MINUTE;
              return { status: 'failed', reason: 'timeout', message: '시간 초과', usage: null };
            },
          },
          second: { handler: ok() },
          third: { handler: ok() },
        },
        { now: () => clock },
      );
      const outcome = await runner.run(
        invocation({ budgetMs: 5 * MINUTE }, agentFor('general', { timeoutMinutes: 10 })),
      );
      assert.equal(outcome.status, 'failed');
      assert.equal(calls('second').length, 0);
      assert.equal(calls('third').length, 0);
      assert.deepEqual(
        outcome.record.attempts.map((a) => [a.profile, a.status, a.reason]),
        [
          ['first', 'failed', 'timeout'],
          ['second', 'failed', 'timeout'],
        ],
      );
      assert.equal(outcome.record.attempts[1]?.message, '이 실행에 준 시간이 다 됐습니다');
      assertRecordsValid(runner);
    });

    test('budgetMs 가 없으면 시도마다 에이전트의 제한 시간을 새로 준다', async () => {
      let clock = 0;
      const { runner, calls } = await setup(
        {
          first: {
            handler: () => {
              clock += 30 * MINUTE;
              return { status: 'failed', reason: 'overloaded', message: '과부하', usage: null };
            },
          },
          second: { handler: ok() },
        },
        { now: () => clock },
      );
      const outcome = await runner.run(invocation({}, agentFor('general', { timeoutMinutes: 10 })));
      assert.equal(outcome.status, 'ok');
      assert.equal(calls('first')[0]?.timeoutMs, 10 * MINUTE);
      assert.equal(calls('second')[0]?.timeoutMs, 10 * MINUTE);
    });
  });
});
