import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagramFixOutput } from '../core/schema/agent-io.ts';
import type { AgentRunRecord, ContextBundle } from '../core/schema/bundle.ts';
import { createMermaidChecker } from '../diagram/mermaid.ts';
import {
  makeContextBundle,
  makeDefaultAgents,
  makeFinding,
  makeResultBundle,
} from '../testing/builders.ts';
import { settleDiagrams } from './diagrams.ts';
import type { FlowDeps, FlowOutcome } from './flow.ts';
import type { AgentInvocation, AgentOutcome, AgentRunner } from './types.ts';

// 실제 파서로 돈다. 가짜 파서로는 "고친 그림이 정말 그려지는가"를 확인할 수 없다.
const checkDiagram = createMermaidChecker();

const lines = (...parts: string[]) => parts.join('\n');
const fenced = (code: string) => `\`\`\`mermaid\n${code}\n\`\`\``;

/** 그릴 수 있는 다이어그램. */
const GOOD = lines('sequenceDiagram', '  A->>B: 요청', '  B-->>A: 응답');
/** 참여자 이름이 예약어다. 코드가 이름을 바꿔 고친다. */
const RESERVED = lines('sequenceDiagram', '  participant Loop as 조회 루프', '  A->>Loop: 요청');
const RESERVED_FIXED = lines(
  'sequenceDiagram',
  '  participant Loop_ as 조회 루프',
  '  A->>Loop_: 요청',
);
/** 라벨의 괄호 때문에 파서가 받지 않는다. 코드는 고치지 못한다. */
const PARENS = lines('flowchart LR', '  A[주문 (조회)] --> B');
const PARENS_FIXED = lines('flowchart LR', '  A["주문 (조회)"] --> B');
/** 안전 검사에 걸린다 (낱말 click). */
const CLICK = lines('sequenceDiagram', '  A->>B: click (capture_id)');
const CLICK_FIXED = lines('sequenceDiagram', '  A->>B: 누름 (capture_id)');

type FixReply = ((prompt: string) => DiagramFixOutput) | 'fail';

type FakeRunner = AgentRunner & { invocations: Array<AgentInvocation<unknown>> };

function fakeRunner(reply: FixReply = 'fail'): FakeRunner {
  const invocations: Array<AgentInvocation<unknown>> = [];
  const records: AgentRunRecord[] = [];
  return {
    invocations,
    async run<T>(invocation: AgentInvocation<T>): Promise<AgentOutcome<T>> {
      invocations.push(invocation as AgentInvocation<unknown>);
      const failed = reply === 'fail';
      const record: AgentRunRecord = {
        agent: invocation.agent.name,
        role: invocation.agent.role,
        label: invocation.label,
        status: failed ? 'failed' : 'ok',
        profile: failed ? null : 'claude',
        family: failed ? null : 'claude',
        attempts: [
          {
            profile: 'claude',
            family: 'claude',
            status: failed ? 'failed' : 'ok',
            reason: failed ? 'rate_limited' : null,
            message: failed ? '한도 초과' : null,
            durationMs: 0,
          },
        ],
        durationMs: 0,
        usage: null,
      };
      records.push(record);
      if (failed) return { status: 'failed', record };
      return {
        status: 'ok',
        output: invocation.schema.parse(reply(invocation.prompt)),
        profile: 'claude',
        family: 'claude',
        record,
        toolInputs: [],
      };
    },
    records: () => [...records],
  };
}

/** 프롬프트에 실린 다이어그램의 이름과 코드 (pipeline/prompt.ts 의 buildDiagramFixPrompt). */
function listed(prompt: string): Array<{ name: string; code: string }> {
  return prompt
    .split(/^### /m)
    .slice(1)
    .map((chunk) => ({
      name: /^(d\d+)/.exec(chunk)?.[1] ?? '',
      code: /<diagram id="[0-9a-f]+">\n([\s\S]*?)\n<\/diagram id=/.exec(chunk)?.[1] ?? '',
    }));
}

/** 받은 코드에서 고칠 줄만 바꿔 답하는 모델. */
const fixer =
  (fix: (code: string) => string): FixReply =>
  (prompt) => ({
    diagrams: listed(prompt).map(({ name, code }) => ({ name, code: fix(code) })),
  });

const knownFixes = fixer((code) =>
  code.replace('A[주문 (조회)]', 'A["주문 (조회)"]').replace('click (', '누름 ('),
);

function outcomeWith(overrides: Partial<FlowOutcome> = {}): FlowOutcome {
  const result = makeResultBundle();
  return {
    status: result.status,
    verdict: result.verdict,
    proposedVerdict: result.proposedVerdict,
    verdictCap: result.verdictCap,
    verdictReason: result.verdictReason,
    risk: result.risk,
    selection: result.selection,
    overview: '',
    notes: [],
    humanReview: [],
    findings: [],
    discarded: result.discarded,
    previous: [],
    metaAdvice: null,
    ...overrides,
  };
}

type Deps = Parameters<typeof settleDiagrams>[1];

function depsWith(runner: AgentRunner, overrides: Partial<Deps> = {}): Deps & { logs: string[] } {
  const logs: string[] = [];
  return {
    runner,
    checkDiagram,
    signal: new AbortController().signal,
    remainingMs: () => Number.POSITIVE_INFINITY,
    log: (message) => logs.push(message),
    redact: (text) => text,
    logs,
    ...overrides,
  };
}

const bundle = (overrides: Partial<ContextBundle> = {}) =>
  makeContextBundle({ agents: makeDefaultAgents(), ...overrides });

test('다이어그램이 없으면 아무것도 하지 않는다', async () => {
  const runner = fakeRunner();
  const deps = depsWith(runner);
  const outcome = outcomeWith({
    overview: '요약\n\n```ts\nconst a = 1;\n```',
    findings: [makeFinding({ body: '본문' })],
  });
  assert.equal(await settleDiagrams(bundle(), deps, outcome), outcome);
  assert.deepEqual(deps.logs, []);
  assert.equal(runner.invocations.length, 0);
});

test('그릴 수 있는 다이어그램은 그대로 두고 모델을 부르지 않는다', async () => {
  const runner = fakeRunner();
  const deps = depsWith(runner);
  const outcome = outcomeWith({
    overview: `요약\n\n${fenced(GOOD)}`,
    findings: [makeFinding({ body: `본문\n\n${fenced(GOOD)}\n\n끝` })],
  });
  assert.deepEqual(await settleDiagrams(bundle(), deps, outcome), outcome);
  assert.equal(runner.invocations.length, 0);
  assert.deepEqual(deps.logs, ['그림: 다이어그램 2개를 확인했습니다. 모두 그릴 수 있습니다.']);
});

test('예약어인 참여자 이름은 모델 없이 코드가 고친다', async () => {
  const runner = fakeRunner();
  const deps = depsWith(runner);
  const finding = makeFinding({ id: 'f_000000000001', body: `본문\n\n${fenced(RESERVED)}\n\n끝` });
  const settled = await settleDiagrams(bundle(), deps, outcomeWith({ findings: [finding] }));
  assert.equal(settled.findings[0]?.body, `본문\n\n${fenced(RESERVED_FIXED)}\n\n끝`);
  assert.equal(runner.invocations.length, 0);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램 1개를 확인했습니다. 참여자 이름을 바꿔 고침 1개.',
    '  f_000000000001 의 그림: 예약어인 참여자 이름을 바꿨습니다.',
  ]);
  // 받은 결과는 건드리지 않는다.
  assert.equal(finding.body, `본문\n\n${fenced(RESERVED)}\n\n끝`);
});

test('그릴 수 있는 다이어그램은 예약어처럼 보이는 줄이 있어도 건드리지 않는다', async () => {
  // `else -> 재시도: 다시` 는 else 문장이다. 이름 바꾸기를 먼저 하면 else 가 참여자가 되어 다른 그림이 된다.
  const code = lines(
    'sequenceDiagram',
    '  alt 성공',
    '    A->>B: 요청',
    '  else -> 재시도: 다시',
    '    B->>C: 전달',
    '  end',
  );
  const deps = depsWith(fakeRunner());
  const outcome = outcomeWith({ overview: fenced(code) });
  assert.equal(await settleDiagrams(bundle(), deps, outcome), outcome);
  assert.deepEqual(deps.logs, ['그림: 다이어그램 1개를 확인했습니다. 모두 그릴 수 있습니다.']);
});

test('이름을 바꿔도 그릴 수 없으면 모델에게는 처음 쓴 코드를 준다', async () => {
  const code = lines('sequenceDiagram', '  participant Loop as 루프', '  A->>Loop: 하나; 둘');
  const runner = fakeRunner(fixer((given) => given.replace('하나; 둘', '하나, 둘')));
  const settled = await settleDiagrams(
    bundle(),
    depsWith(runner),
    outcomeWith({ overview: fenced(code) }),
  );
  assert.deepEqual(
    listed(runner.invocations[0]?.prompt ?? '').map((item) => item.code),
    [code],
  );
  // 돌아온 코드에도 예약어 이름이 있다. 다시 이름을 바꿔 그릴 수 있게 한다.
  assert.equal(
    settled.overview,
    fenced(lines('sequenceDiagram', '  participant Loop_ as 루프', '  A->>Loop_: 하나, 둘')),
  );
});

test('파서가 이 환경에서 확인하지 못하는 다이어그램은 그대로 둔다', async () => {
  // box 는 DOM 이 없으면 파서가 예외를 낸다. GitHub 에서는 그려진다.
  const code = lines(
    'sequenceDiagram',
    '  box Aqua 묶음',
    '  participant A',
    '  end',
    '  A->>A: x',
  );
  const runner = fakeRunner(knownFixes);
  const deps = depsWith(runner);
  const outcome = outcomeWith({ overview: fenced(code) });
  assert.equal(await settleDiagrams(bundle(), deps, outcome), outcome);
  assert.equal(runner.invocations.length, 0);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램 1개를 확인했습니다. 확인하지 못함 1개.',
    '  변경 요약 의 그림: 이 환경의 파서로는 확인하지 못해 그대로 둡니다 (window is not defined).',
  ]);
});

test('모델의 답에 울타리 줄이 남아 있으면 쓰지 않는다', async () => {
  // 그 줄이 글에 들어가면 코드 블록을 먼저 닫아 뒤의 본문이 코드 블록에 갇힌다. 파서는 그 줄을 받는다.
  const runner = fakeRunner(
    fixer((given) => `${given.replace('A[주문 (조회)]', 'A["주문 (조회)"]')}\n\`\`\``),
  );
  const settled = await settleDiagrams(
    bundle(),
    depsWith(runner),
    outcomeWith({ overview: `${fenced(PARENS)}\n\n그래서 \`x\` 를 고쳐야 함.` }),
  );
  assert.equal(settled.overview, `\`\`\`text\n${PARENS}\n\`\`\`\n\n그래서 \`x\` 를 고쳐야 함.`);
});

test('지적의 확인 메모에 든 다이어그램도 본다', async () => {
  const finding = makeFinding({ id: 'f_000000000001', body: '본문' });
  const settled = await settleDiagrams(
    bundle(),
    depsWith(fakeRunner()),
    outcomeWith({
      findings: [
        { ...finding, verification: { ...finding.verification, reason: fenced(RESERVED) } },
      ],
    }),
  );
  assert.equal(settled.findings[0]?.verification.reason, fenced(RESERVED_FIXED));
});

test('코드가 고치지 못한 다이어그램은 오류와 함께 모델에게 맡기고, 고쳐 오면 바꾼다', async () => {
  const runner = fakeRunner(knownFixes);
  const deps = depsWith(runner);
  const settled = await settleDiagrams(
    bundle(),
    deps,
    outcomeWith({
      overview: `요약\n\n${fenced(PARENS)}`,
      findings: [
        makeFinding({ id: 'f_000000000001', body: fenced(GOOD) }),
        makeFinding({ id: 'f_000000000002', body: `글\n\n${fenced(CLICK)}` }),
      ],
    }),
  );
  assert.equal(settled.overview, `요약\n\n${fenced(PARENS_FIXED)}`);
  assert.equal(settled.findings[0]?.body, fenced(GOOD));
  assert.equal(settled.findings[1]?.body, `글\n\n${fenced(CLICK_FIXED)}`);

  // 한 번의 실행에 깨진 것만 싣는다. 이유는 파서의 오류 글이거나 안전 검사의 사유다.
  assert.equal(runner.invocations.length, 1);
  const [invocation] = runner.invocations;
  assert.equal(invocation?.label, 'orchestrator-diagrams');
  assert.equal(invocation?.agent.role, 'orchestrator');
  assert.equal(invocation?.deep, false);
  assert.deepEqual(
    listed(invocation?.prompt ?? '').map((item) => item.code),
    [PARENS, CLICK],
  );
  assert.match(invocation?.prompt ?? '', /Parse error on line 2:/);
  assert.match(invocation?.prompt ?? '', /2번째 줄에 쓸 수 없는 글자나 낱말이 있음: click/);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램 3개를 확인했습니다. 모델이 고침 2개.',
    '  변경 요약 의 그림: Parse error on line 2 → 모델이 고쳤습니다.',
    '  f_000000000002 의 그림: 2번째 줄에 쓸 수 없는 글자나 낱말이 있음: click → 모델이 고쳤습니다.',
  ]);
});

test('모델이 고쳐 온 것이 여전히 그릴 수 없으면 글자로 게시되게 내린다', async () => {
  // d1 은 고치지 않고 그대로, d2 는 다른 오류를 넣어 답한다.
  const runner = fakeRunner(fixer((code) => code.replace('click (', 'end; (')));
  const deps = depsWith(runner);
  const settled = await settleDiagrams(
    bundle(),
    deps,
    outcomeWith({
      overview: fenced(PARENS),
      findings: [makeFinding({ id: 'f_000000000002', body: fenced(CLICK) })],
    }),
  );
  // 내용은 모델이 처음 쓴 그대로다. 정보 문자열만 text 가 된다.
  assert.equal(settled.overview, `\`\`\`text\n${PARENS}\n\`\`\``);
  assert.equal(settled.findings[0]?.body, `\`\`\`text\n${CLICK}\n\`\`\``);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램 2개를 확인했습니다. 글자로 게시 2개.',
    '  변경 요약 의 그림: Parse error on line 2 → 고치지 못해 글자로 게시합니다.',
    '  f_000000000002 의 그림: 2번째 줄에 쓸 수 없는 글자나 낱말이 있음: click → 고치지 못해 글자로 게시합니다.',
  ]);
});

test('고치는 실행이 실패하면 깨진 다이어그램을 글자로 내리고, 코드가 고친 것은 남긴다', async () => {
  const runner = fakeRunner('fail');
  const deps = depsWith(runner);
  const settled = await settleDiagrams(
    bundle(),
    deps,
    outcomeWith({
      overview: `${fenced(RESERVED)}\n\n${fenced(PARENS)}`,
    }),
  );
  assert.equal(settled.overview, `${fenced(RESERVED_FIXED)}\n\n\`\`\`text\n${PARENS}\n\`\`\``);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램을 고치는 실행이 실패했습니다 (rate_limited: 한도 초과).',
    '그림: 다이어그램 2개를 확인했습니다. 참여자 이름을 바꿔 고침 1개, 글자로 게시 1개.',
    '  변경 요약 의 그림: 예약어인 참여자 이름을 바꿨습니다.',
    '  변경 요약 의 그림: Parse error on line 2 → 고치지 못해 글자로 게시합니다.',
  ]);
});

test('오케스트레이터가 꺼져 있거나 시간이 없으면 모델을 부르지 않고 글자로 내린다', async () => {
  const outcome = outcomeWith({ overview: fenced(PARENS) });
  const demoted = `\`\`\`text\n${PARENS}\n\`\`\``;

  const off = fakeRunner(knownFixes);
  const agents = makeDefaultAgents().map((agent) =>
    agent.role === 'orchestrator' ? { ...agent, enabled: false } : agent,
  );
  assert.equal(
    (await settleDiagrams(bundle({ agents }), depsWith(off), outcome)).overview,
    demoted,
  );
  assert.equal(off.invocations.length, 0);

  const late = fakeRunner(knownFixes);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    (await settleDiagrams(bundle(), depsWith(late, { signal: aborted.signal }), outcome)).overview,
    demoted,
  );
  assert.equal(
    (await settleDiagrams(bundle(), depsWith(late, { remainingMs: () => 0 }), outcome)).overview,
    demoted,
  );
  assert.equal(late.invocations.length, 0);
});

test('고치는 실행에는 남은 시간 안에서 3분까지만 준다', async () => {
  const runner = fakeRunner(knownFixes);
  await settleDiagrams(
    bundle(),
    depsWith(runner, { remainingMs: () => 60_000 }),
    outcomeWith({ overview: fenced(PARENS) }),
  );
  assert.equal(runner.invocations[0]?.budgetMs, 60_000);

  const plenty = fakeRunner(knownFixes);
  await settleDiagrams(bundle(), depsWith(plenty), outcomeWith({ overview: fenced(PARENS) }));
  assert.equal(plenty.invocations[0]?.budgetMs, 180_000);
});

test('모델이 울타리로 감싸 답해도 안의 코드를 쓴다. 모르는 이름의 답은 버린다', async () => {
  const runner = fakeRunner((prompt) => ({
    diagrams: [
      ...listed(prompt).map(({ name }) => ({ name, code: `${fenced(PARENS_FIXED)}\n` })),
      { name: 'd99', code: GOOD },
    ],
  }));
  const settled = await settleDiagrams(
    bundle(),
    depsWith(runner),
    outcomeWith({ overview: fenced(PARENS) }),
  );
  assert.equal(settled.overview, fenced(PARENS_FIXED));
});

test('버린 지적의 다이어그램은 보지 않는다. 설계 제안과 이전 지적의 판정 글은 본다', async () => {
  const runner = fakeRunner();
  const deps = depsWith(runner);
  const result = makeResultBundle();
  const previous = { ...(result.previous[0] ?? previousOutcome()), note: fenced(RESERVED) };
  const settled = await settleDiagrams(
    bundle(),
    deps,
    outcomeWith({
      findings: [makeFinding({ disposition: 'dropped', body: fenced(RESERVED) })],
      previous: [previous],
      metaAdvice: fenced(RESERVED),
    }),
  );
  assert.equal(settled.findings[0]?.body, fenced(RESERVED));
  assert.equal(settled.previous[0]?.note, fenced(RESERVED_FIXED));
  assert.equal(settled.metaAdvice, fenced(RESERVED_FIXED));
  assert.equal(deps.logs[0], '그림: 다이어그램 2개를 확인했습니다. 참여자 이름을 바꿔 고침 2개.');
});

function previousOutcome(): FlowOutcome['previous'][number] {
  return {
    findingId: 'f_0123456789ab',
    threadId: 'T_1',
    severity: 'should',
    title: '제목',
    url: 'https://example.com/t',
    status: 'unresolved',
    note: '',
    settled: false,
    fileChanged: true,
  };
}

test('닫히지 않은 다이어그램은 그릴 수 있으면 닫아서 그림으로 남긴다', async () => {
  const deps = depsWith(fakeRunner());
  const settled = await settleDiagrams(
    bundle(),
    deps,
    outcomeWith({ overview: `요약\n\n\`\`\`mermaid\n${GOOD}` }),
  );
  assert.equal(settled.overview, `요약\n\n${fenced(GOOD)}`);
  assert.deepEqual(deps.logs, [
    '그림: 다이어그램 1개를 확인했습니다. 닫는 울타리를 넣음 1개.',
    '  변경 요약 의 그림: 코드 블록이 닫히지 않아 닫았습니다.',
  ]);
});

test('상한을 넘는 다이어그램은 모델에게 맡기지 않고 글자로 내린다', async () => {
  const runner = fakeRunner(knownFixes);
  const long = lines('flowchart LR', ...Array.from({ length: 60 }, (_, i) => `  A${i} --> B${i}`));
  const settled = await settleDiagrams(
    bundle(),
    depsWith(runner),
    outcomeWith({ overview: fenced(long) }),
  );
  assert.equal(settled.overview, `\`\`\`text\n${long}\n\`\`\``);
  assert.equal(runner.invocations.length, 0);
});

test('파서를 쓸 수 없으면 글을 그대로 두고 그 사실을 로그에 남긴다', async () => {
  const runner = fakeRunner(knownFixes);
  const deps = depsWith(runner, {
    checkDiagram: async () => ({ status: 'unavailable', message: "Cannot find package 'mermaid'" }),
  });
  const outcome = outcomeWith({ overview: `${fenced(RESERVED)}\n\n${fenced(PARENS)}` });
  assert.equal(await settleDiagrams(bundle(), deps, outcome), outcome);
  assert.equal(runner.invocations.length, 0);
  assert.deepEqual(deps.logs, [
    "그림: mermaid 파서를 쓸 수 없어 다이어그램의 문법을 확인하지 않습니다 (Cannot find package 'mermaid').",
  ]);
});

test('모델에게 주는 글에서 시크릿을 지운다', async () => {
  const runner = fakeRunner(knownFixes);
  await settleDiagrams(
    bundle(),
    depsWith(runner, { redact: (text) => text.replaceAll('s3cr3t', '***') }),
    outcomeWith({ overview: fenced(lines('flowchart LR', '  A[키 (s3cr3t)] --> B')) }),
  );
  assert.doesNotMatch(runner.invocations[0]?.prompt ?? '', /s3cr3t/);
});

// FlowDeps 에서 이 단계가 쓰는 것만 받는다.
const _depsAreFlowDeps: (deps: FlowDeps) => Deps = (deps) => deps;
void _depsAreFlowDeps;
