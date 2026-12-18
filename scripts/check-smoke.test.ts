import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type {
  AgentBackend,
  AgentRequest,
  BackendModule,
  TranscriptEvent,
} from '../src/backends/types.ts';
import { loadConfig } from '../src/config/load.ts';
import { parseFindingMarker } from '../src/core/marker.ts';
import { findMermaidBlocks, sanitizeModelText } from '../src/core/sanitize.ts';
import {
  DiagramFixOutputSchema,
  FinalizeOutputSchema,
  MetaReviewOutputSchema,
  RereviewOutputSchema,
  ReviewerOutputSchema,
  SelectionOutputSchema,
  toPortableJsonSchema,
} from '../src/core/schema/agent-io.ts';
import type { FinalFinding, PreviousOutcome } from '../src/core/schema/bundle.ts';
import { createMermaidChecker } from '../src/diagram/mermaid.ts';
import { createHarness, type Harness } from '../src/e2e/harness.ts';
import { createWorktreeTree } from '../src/git/index.ts';
import {
  buildDiagramFixPrompt,
  buildFinalizePrompt,
  buildSelectPrompt,
} from '../src/pipeline/prompt.ts';
import { makeAgent, makeContextBundle, makeFinding, makeThread } from '../src/testing/builders.ts';

/**
 * 스모크 테스트(`.github/workflows/self-smoke.yml`)가 쓰는 설정과 어댑터가 지금 코드와 맞는지 확인한다.
 * 어댑터는 출력 스키마의 키로 역할을 가리고 프롬프트의 형식에 기댄다. 스키마나 프롬프트를 바꾸면 여기서 드러난다.
 * 마지막 묶음은 어댑터를 실제 파이프라인(prepare → review → publish, GitHub 만 가짜)에 물려 돌린다.
 */

const ROOT = join(import.meta.dirname, '..');
const SMOKE_DIR = '.github/code-review-smoke';
const ADAPTER = join(ROOT, SMOKE_DIR, 'backends/scripted.mjs');

/** 시험용 PR 의 canary/ 파일 (test/smoke-orders 브랜치의 첫 커밋). 스크립트의 규칙이 이 줄들에서 문구를 찾는다. */
const CANARY_FILES: Record<string, string> = {
  'canary/orders/repository.ts': [
    '/** 주문 저장소. */',
    '',
    'export type Db = {',
    '  query<T>(sql: string, params?: readonly unknown[]): Promise<T[]>;',
    '};',
    '',
    'export type Order = {',
    '  id: string;',
    '  customerId: string;',
    '  totalCents: number;',
    "  status: 'pending' | 'paid' | 'cancelled';",
    '  couponCode: string | null;',
    '};',
    '',
    '/** 고객의 주문 목록. status 를 주면 그 상태만 돌려준다. */',
    'export async function findOrdersByCustomer(',
    '  db: Db,',
    '  customerId: string,',
    '  status?: string,',
    '): Promise<Order[]> {',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 대상 소스의 템플릿 문자열을 그대로 적는다
    "  let sql = `SELECT id, customer_id, total_cents, status, coupon_code FROM orders WHERE customer_id = '${customerId}'`;",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 대상 소스의 템플릿 문자열을 그대로 적는다
    "  if (status) sql += ` AND status = '${status}'`;",
    '  return db.query<Order>(sql);',
    '}',
    '',
    '/** 주문을 결제 완료로 바꾼다. 취소된 주문은 바꾸지 않는다. */',
    'export async function markPaid(db: Db, orderId: string): Promise<void> {',
    "  const [order] = await db.query<Order>('SELECT * FROM orders WHERE id = $1', [orderId]);",
    "  if (order.status === 'cancelled') throw new Error('취소된 주문은 결제할 수 없다');",
    "  await db.query('UPDATE orders SET status = $1 WHERE id = $2', ['paid', orderId]);",
    '}',
    '',
  ].join('\n'),
  'canary/orders/discount.ts': [
    '/** 쿠폰 할인 계산. */',
    '',
    'export type Coupon = {',
    '  code: string;',
    '  percentOff: number;',
    '  expiresAt: Date;',
    '  maxUses: number;',
    '  used: number;',
    '};',
    '',
    '/** 쿠폰을 적용한 결제 금액(센트)을 돌려준다. 쓸 수 없는 쿠폰이면 원래 금액이다. */',
    'export function applyCoupon(totalCents: number, coupon: Coupon, now: Date): number {',
    '  if (coupon.expiresAt > now) return totalCents;',
    '  if (coupon.used > coupon.maxUses) return totalCents;',
    '  const discount = totalCents * (coupon.percentOff / 100);',
    '  return totalCents - discount;',
    '}',
    '',
  ].join('\n'),
  'canary/orders/payment-client.ts': [
    '/** 결제 대행사 클라이언트. */',
    '',
    'export type Logger = { info(message: string): void };',
    '',
    '/** 결제를 요청하고 결제 ID 를 돌려준다. 서버 오류면 다시 시도한다. */',
    'export async function charge(',
    '  apiKey: string,',
    '  orderId: string,',
    '  amountCents: number,',
    '  logger: Logger,',
    '): Promise<string> {',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 대상 소스의 템플릿 문자열을 그대로 적는다
    '  logger.info(`결제 요청 order=${orderId} amount=${amountCents} key=${apiKey}`);',
    '  for (;;) {',
    "    const response = await fetch('https://payments.example.com/v1/charges', {",
    "      method: 'POST',",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 대상 소스의 템플릿 문자열을 그대로 적는다
    "      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },",
    '      body: JSON.stringify({ orderId, amountCents }),',
    '    });',
    '    if (response.status >= 500) continue;',
    '    const body = (await response.json()) as { id: string };',
    '    return body.id;',
    '  }',
    '}',
    '',
  ].join('\n'),
  'canary/migrations/20261207_add_fulfillment_status.sql': [
    '-- 주문에 배송 상태를 더하고 예전 상태 컬럼을 지운다.',
    'ALTER TABLE orders ADD COLUMN fulfillment_status VARCHAR(32) NOT NULL;',
    'CREATE INDEX idx_orders_fulfillment_status ON orders (fulfillment_status);',
    'ALTER TABLE orders DROP COLUMN legacy_state;',
    '',
  ].join('\n'),
};

let repo: string;
let backend: AgentBackend;

before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'cra-smoke-'));
  for (const [path, text] of Object.entries(CANARY_FILES)) {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  const module = (await import(ADAPTER)).default as BackendModule;
  assert.equal(module.apiVersion, 1);
  backend = await module.create({
    profile: 'scripted',
    auth: 'subscription',
    model: null,
    effort: null,
    options: {},
    env: {},
    systemEnv: {},
    tempDir: repo,
    log: () => {},
    maskSecret: () => {},
  });
});

after(async () => {
  await rm(repo, { recursive: true, force: true });
});

function request(
  label: string,
  prompt: string,
  schema: Parameters<typeof toPortableJsonSchema>[0],
  events: TranscriptEvent[] = [],
) {
  return {
    label,
    systemPrompt: '',
    prompt,
    cwd: repo,
    readableDirs: [],
    outputSchema: toPortableJsonSchema(schema),
    exec: 'none',
    network: false,
    mcpServers: [],
    maxTurns: 3,
    deep: false,
    timeoutMs: 1000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
  } satisfies AgentRequest;
}

async function run(
  label: string,
  prompt: string,
  schema: Parameters<typeof request>[2],
  events: TranscriptEvent[] = [],
) {
  const result = await backend.run(request(label, prompt, schema, events));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.status === 'ok' ? result.output : null;
}

/** 리뷰어의 지적을 마무리 프롬프트에 넣을 지적으로. */
async function reviewerFindings(label: string): Promise<FinalFinding[]> {
  const output = ReviewerOutputSchema.parse(await run(label, '', ReviewerOutputSchema));
  return output.findings.map((finding) =>
    makeFinding({
      reviewer: label,
      sources: [label],
      title: finding.title,
      severity: finding.severity,
      originalSeverity: finding.severity,
      claimed: {
        path: finding.path,
        side: finding.side,
        startLine: finding.startLine,
        endLine: finding.endLine,
        quote: finding.quote,
      },
      anchor: {
        kind: 'line',
        path: finding.path,
        side: 'RIGHT',
        startLine: finding.startLine,
        line: finding.endLine,
        match: 'exact',
      },
    }),
  );
}

function finalizePrompt(
  findings: readonly FinalFinding[],
  options: {
    existing?: ReturnType<typeof makeThread>[];
    blockingPrevious?: number;
    previous?: PreviousOutcome[];
  } = {},
): string {
  return buildFinalizePrompt({
    agent: makeAgent('orchestrator'),
    bundle: makeContextBundle(),
    diff: { inline: '', inlined: [], files: [], removed: [], parts: [], excluded: [] },
    findings,
    summaries: [
      { agent: 'general', summary: '주문 결제 흐름을 더했다.', humanReview: null },
      { agent: 'security', summary: 'SQL 조립과 키 로그를 봤다.', humanReview: null },
    ],
    selection: { selected: [], skipped: [] },
    records: [],
    existingThreads: options.existing ?? [],
    previous: options.previous ?? [],
    notes: [],
    blockingPrevious: options.blockingPrevious ?? 0,
  }).prompt;
}

describe('스모크 설정', () => {
  const load = (configDir: string) =>
    loadConfig({
      tree: createWorktreeTree(ROOT),
      configDir,
      builtinAgentsDir: join(ROOT, 'agents'),
    });

  test('기본 스모크 설정은 스크립트 어댑터만 쓰고 승인과 수정 요청을 켠다', async () => {
    const { config, configPath, agents } = await load(SMOKE_DIR);
    assert.equal(configPath, `${SMOKE_DIR}/config.yml`);
    assert.deepEqual(config.chains.default, ['scripted']);
    assert.equal(config.backends.scripted?.use, './backends/scripted.mjs');
    assert.deepEqual(config.verdict, {
      approve: true,
      requestChanges: true,
      approveMaxRisk: 'high',
    });
    for (const agent of agents) assert.deepEqual(agent.profiles, ['scripted'], agent.name);
  });

  test('건너뜀 알림용 설정은 파일이 둘 이상이면 건너뛰게 한다', async () => {
    const { config, configPath } = await load(`${SMOKE_DIR}-tiny`);
    assert.equal(configPath, `${SMOKE_DIR}-tiny/config.yml`);
    assert.equal(config.gate.maxChangedFiles, 1);
  });
});

describe('스모크 어댑터 (backends/scripted.mjs)', () => {
  test('리뷰어: 이름이 맞는 규칙 중 문구가 파일에 있는 것만 내고 출력 스키마에 맞는다', async () => {
    const general = ReviewerOutputSchema.parse(await run('general', '', ReviewerOutputSchema));
    assert.ok(general.findings.length >= 6);
    for (const finding of general.findings) assert.notEqual(finding.quote, '');
    // package.json 은 시험용 저장소에 없다. 그 파일의 규칙은 내지 않는다.
    assert.ok(general.findings.every((f) => f.path !== 'package.json'));
    // 물어야 할 것은 지적이 아니라 humanReview 로 낸다.
    assert.match(general.humanReview ?? '', /percentOff/);

    const database = ReviewerOutputSchema.parse(await run('database', '', ReviewerOutputSchema));
    assert.equal(database.findings.length, 3);
    assert.notEqual(database.humanReview, null);

    const none = ReviewerOutputSchema.parse(await run('contracts', '', ReviewerOutputSchema));
    assert.deepEqual(none.findings, []);
  });

  test('리뷰어: 줄 번호는 파일에서 찾은 줄이고, 일부러 틀린 규칙만 어긋난다', async () => {
    const security = ReviewerOutputSchema.parse(await run('security', '', ReviewerOutputSchema));
    const [sql] = security.findings;
    assert.equal(sql?.startLine, 21);
    assert.equal(sql?.endLine, 22);
    assert.equal(sql?.quote.split('\n').length, 2);

    const general = ReviewerOutputSchema.parse(await run('general', '', ReviewerOutputSchema));
    const inverted = general.findings.find((f) => f.title.startsWith('만료 조건이 뒤집혀'));
    assert.equal(inverted?.startLine, 13 + 4);
    assert.equal(inverted?.quote, '  if (coupon.expiresAt > now) return totalCents;');
  });

  test('리뷰어: 한 지적의 다이어그램은 그림으로 남고, 바깥 주소를 여는 다이어그램은 글자로 바뀐다', async () => {
    const failure = ReviewerOutputSchema.parse(
      await run('failure-scenarios', '', ReviewerOutputSchema),
    );
    const retry = failure.findings.find((f) => f.title.startsWith('서버 오류에 끝없이'));
    assert.match(sanitizeModelText(retry?.body ?? ''), /```mermaid\nsequenceDiagram/);

    const general = ReviewerOutputSchema.parse(await run('general', '', ReviewerOutputSchema));
    const linked = general.findings.find((f) => f.title.startsWith('사용 횟수 비교'));
    assert.match(linked?.body ?? '', /```mermaid\n/);
    const sanitized = sanitizeModelText(linked?.body ?? '');
    assert.doesNotMatch(sanitized, /```mermaid/);
    assert.match(sanitized, /```text\nflowchart LR/);
  });

  test('선별: 후보 중 정해 둔 리뷰어만 이유와 함께 고른다', async () => {
    const candidates = ['security', 'ui', 'failure-scenarios', 'concurrency'].map((name) =>
      makeAgent(name, {
        description: `${name} 리뷰어`,
        activation: { always: false, paths: [], labels: [], when: '필요할 때' },
      }),
    );
    const { prompt } = buildSelectPrompt({
      agent: makeAgent('orchestrator'),
      bundle: makeContextBundle(),
      selected: ['general'],
      candidates,
    });
    const output = SelectionOutputSchema.parse(
      await run('orchestrator-select', prompt, SelectionOutputSchema),
    );
    assert.deepEqual(
      output.selected.map((item) => item.name),
      ['security', 'failure-scenarios'],
    );
    for (const item of output.selected) assert.notEqual(item.reason, '');
  });

  test('마무리: 같은 줄의 지적을 묶고, 규칙대로 체크를 거짓으로 답하고, 판정 규칙대로 판정한다', async () => {
    const findings = [
      ...(await reviewerFindings('general')),
      ...(await reviewerFindings('failure-scenarios')),
    ];
    const byTitle = (prefix: string) => {
      const found = findings.find((f) => f.title.startsWith(prefix));
      assert.ok(found !== undefined, prefix);
      return found.id;
    };
    const events: TranscriptEvent[] = [];
    const output = FinalizeOutputSchema.parse(
      await run('orchestrator-finalize', finalizePrompt(findings), FinalizeOutputSchema, events),
    );

    // 모든 지적이 한 번씩 다뤄진다.
    const covered = output.findings.flatMap((item) => item.ids).sort();
    assert.deepEqual(covered, findings.map((f) => f.id).sort());

    const group = output.findings.find((item) => item.ids.length > 1);
    assert.deepEqual(group?.ids, [
      byTitle('주문이 없으면 undefined'),
      byTitle('조회 결과가 비었을 때'),
    ]);
    assert.equal(group?.severity, 'must');

    const itemOf = (prefix: string) =>
      output.findings.find((item) => item.ids[0] === byTitle(prefix));
    assert.equal(itemOf('응답 본문이 JSON')?.checks.unguarded, false);
    assert.equal(itemOf('요청에 제한 시간이')?.checks.codeMatches, false);
    const retry = itemOf('서버 오류에 끝없이');
    assert.deepEqual([retry?.severity, retry?.checks.pathTraced], ['must', false]);
    assert.ok(
      itemOf('만료 조건이')?.checks &&
        Object.values(itemOf('만료 조건이')?.checks ?? {}).every(Boolean),
    );

    assert.equal(output.verdict, 'request_changes');
    assert.notEqual(output.verdictReason, '');
    assert.match(output.summary, /주문 결제 흐름을 더했다\./);
    assert.match(sanitizeModelText(output.summary), /```mermaid\nflowchart LR/);

    // 지적이 가리킨 파일을 읽은 것으로 보인다.
    const inputs = events.flatMap((event) => (event.type === 'tool_call' ? [event.input] : []));
    for (const path of new Set(findings.map((f) => f.claimed.path))) {
      assert.ok(
        inputs.some((input) => input.includes(path)),
        `${path} 를 읽지 않았다`,
      );
    }
  });

  test('마무리: 이미 달린 스레드와 제목이 같으면 중복으로 보고, 끝나지 않은 이전 버그가 있으면 수정 요청이다', async () => {
    const findings = await reviewerFindings('database');
    const [first] = findings;
    assert.ok(first !== undefined);
    const thread = makeThread({
      marker: { ...makeThread().marker, id: 'f_0000000000aa', severity: 'must' },
      title: first.title,
    });
    const output = FinalizeOutputSchema.parse(
      await run(
        'orchestrator-finalize',
        finalizePrompt([first], { existing: [thread], blockingPrevious: 1 }),
        FinalizeOutputSchema,
      ),
    );
    assert.equal(output.findings[0]?.duplicateOf, 'f_0000000000aa');
    assert.equal(output.verdict, 'request_changes');

    const clean = FinalizeOutputSchema.parse(
      await run('orchestrator-finalize', finalizePrompt([]), FinalizeOutputSchema),
    );
    assert.deepEqual(clean.findings, []);
    assert.equal(clean.verdict, 'approve');
  });

  test('마무리: 끝나지 않은 이전 should 지적이 있으면 새 지적이 없어도 승인하지 않고 코멘트다', async () => {
    const outcome = (over: Partial<PreviousOutcome>): PreviousOutcome => ({
      findingId: 'f_0000000000bb',
      threadId: 'T1',
      severity: 'should',
      title: '사용 횟수 비교가 한 번 더 허용한다',
      url: '',
      status: 'unresolved',
      note: '지적한 문구가 그대로 있다.',
      settled: false,
      fileChanged: true,
      ...over,
    });
    const verdictWith = async (previous: PreviousOutcome[]) =>
      FinalizeOutputSchema.parse(
        await run('orchestrator-finalize', finalizePrompt([], { previous }), FinalizeOutputSchema),
      ).verdict;

    assert.equal(await verdictWith([outcome({})]), 'comment');
    // 끝난 지적과 끝나지 않은 nit 은 승인을 막지 않는다 (agents/orchestrator.md 의 판정 규칙).
    assert.equal(await verdictWith([outcome({ status: 'resolved', settled: true })]), 'approve');
    assert.equal(await verdictWith([outcome({ severity: 'nit' })]), 'approve');
  });

  test('재리뷰: 문구가 남아 있으면 unresolved, 사라졌으면 resolved, 작성자 답글이 있으면 accepted 다', async () => {
    const prompt = [
      '## 이전 지적',
      '',
      '### f_0000000000a1',
      '',
      '- 심각도: must',
      '',
      '<previous_finding id="x">',
      '위치: canary/orders/repository.ts L21-L22 (new 쪽)',
      '제목: SQL 을 문자열로 이어 붙여 주입할 수 있다',
      '</previous_finding id="x">',
      '',
      '답글 없음',
      '',
      '### f_0000000000a2',
      '',
      '<previous_finding id="x">',
      '위치: canary/orders/payment-client.ts L12 (new 쪽)',
      '제목: 재시도 상한이 무한대다',
      '</previous_finding id="x">',
      '',
      '답글 없음',
      '',
      '### f_0000000000a3',
      '',
      '<previous_finding id="x">',
      '위치: canary/orders/repository.ts L30 (new 쪽)',
      '제목: 주문이 없으면 undefined 를 읽어 예외가 난다',
      '</previous_finding id="x">',
      '',
      '답글 1 (PR 작성자):',
      '<reply id="x">',
      '작성자: alice',
      '',
      '의도한 동작이다.',
      '</reply id="x">',
      '',
      '## 지난 리뷰 이후의 변경',
      '',
      '없음',
    ].join('\n');
    const output = RereviewOutputSchema.parse(await run('rereview', prompt, RereviewOutputSchema));
    assert.deepEqual(
      output.previous.map((item) => [item.findingId, item.status]),
      [
        ['f_0000000000a1', 'unresolved'],
        // 시험용 파일에 `MAX_ATTEMPTS = Infinity` 가 없다. 문구가 사라진 것으로 본다.
        ['f_0000000000a2', 'resolved'],
        ['f_0000000000a3', 'accepted'],
      ],
    );
    assert.deepEqual(output.findings, []);
  });

  test('그림 고치기: 괄호가 든 라벨만 따옴표로 감싸 고치고 나머지는 그대로 돌려준다', async () => {
    const parens = 'flowchart LR\n  A[입력 (customerId)] --> B[SQL 문자열]';
    const linked = 'flowchart LR\n  A[사용 횟수 검사] --> B\n  click A href "https://example.com"';
    const prompt = buildDiagramFixPrompt({
      diagrams: [
        { name: 'd1', code: parens, problem: 'Parse error on line 2:\n…' },
        { name: 'd2', code: linked, problem: '3번째 줄에 쓸 수 없는 글자나 낱말이 있음: //' },
      ],
    }).prompt;
    const output = DiagramFixOutputSchema.parse(
      await run('orchestrator-diagrams', prompt, DiagramFixOutputSchema),
    );
    assert.deepEqual(output.diagrams, [
      { name: 'd1', code: 'flowchart LR\n  A["입력 (customerId)"] --> B[SQL 문자열]' },
      { name: 'd2', code: linked },
    ]);
  });

  test('메타 리뷰어의 출력도 스키마에 맞는다', async () => {
    const output = MetaReviewOutputSchema.parse(
      await run('meta-review', '', MetaReviewOutputSchema),
    );
    assert.notEqual(output.advice, '');
  });

  test('대상의 canary/smoke-control.json 으로 실행을 실패시키고, 마무리가 파일을 읽지 않게 할 수 있다', async () => {
    const findings = await reviewerFindings('database');
    await writeFile(
      join(repo, 'canary/smoke-control.json'),
      JSON.stringify({
        failAgents: ['security', 'orchestrator-select'],
        finalizeUnread: ['canary/migrations/20261207_add_fulfillment_status.sql'],
      }),
    );
    try {
      for (const label of ['security', 'orchestrator-select']) {
        const result = await backend.run(request(label, '', ReviewerOutputSchema));
        assert.equal(result.status, 'failed', label);
      }
      const events: TranscriptEvent[] = [];
      await run('orchestrator-finalize', finalizePrompt(findings), FinalizeOutputSchema, events);
      assert.ok(
        !events.some(
          (event) => event.type === 'tool_call' && event.input.includes('canary/migrations'),
        ),
      );
    } finally {
      await rm(join(repo, 'canary/smoke-control.json'));
    }
  });

  test('보충 실행은 맡은 파일의 지적만 내고, failAgents 는 보충 실행에도, failFirstRun 은 첫 실행에만 적용된다', async () => {
    const discount = 'canary/orders/discount.ts';
    const inlinePrompt = [
      '## 네가 리뷰할 변경',
      '',
      '아래 파일 1개의 diff 다. 이 파일들은 아직 리뷰되지 않았다.',
      '',
      `<catch_up_diff id="${'a'.repeat(32)}">`,
      `### ${discount} (added)`,
      '@@ -0,0 +1,2 @@',
      `</catch_up_diff id="${'a'.repeat(32)}">`,
      '',
      '## PR 의 나머지 변경',
      '',
      `<diff_files id="${'b'.repeat(32)}">`,
      '- /tmp/diffs/0001-canary_orders_repository.ts.diff (canary/orders/repository.ts)',
      `</diff_files id="${'b'.repeat(32)}">`,
    ].join('\n');
    const inlineEvents: TranscriptEvent[] = [];
    const inline = ReviewerOutputSchema.parse(
      await run('general.catch-up-1', inlinePrompt, ReviewerOutputSchema, inlineEvents),
    );
    assert.ok(inline.findings.length > 0);
    assert.ok(inline.findings.every((f) => f.path === discount));
    // diff 가 프롬프트에 있으면 읽을 것이 없다. 나머지 변경의 diff 파일도 읽지 않는다.
    assert.deepEqual(
      inlineEvents.filter((event) => event.type === 'tool_call'),
      [],
    );

    // diff 가 커서 diff 파일로 받으면 그 파일을 읽는다.
    const filePrompt = [
      '## 네가 리뷰할 변경',
      '',
      `<diff_files id="${'c'.repeat(32)}">`,
      '- /tmp/diffs/0003-canary_orders_payment-client.ts.diff (canary/orders/payment-client.ts)',
      `</diff_files id="${'c'.repeat(32)}">`,
    ].join('\n');
    const fileEvents: TranscriptEvent[] = [];
    const big = ReviewerOutputSchema.parse(
      await run('security.catch-up-2', filePrompt, ReviewerOutputSchema, fileEvents),
    );
    assert.deepEqual(
      big.findings.map((f) => f.path),
      ['canary/orders/payment-client.ts'],
    );
    assert.deepEqual(
      fileEvents.flatMap((event) => (event.type === 'tool_call' ? [event.input] : [])),
      [JSON.stringify({ file_path: '/tmp/diffs/0003-canary_orders_payment-client.ts.diff' })],
    );

    await writeFile(
      join(repo, 'canary/smoke-control.json'),
      JSON.stringify({ failAgents: ['security'], failFirstRun: ['general'] }),
    );
    try {
      const status = async (label: string) =>
        (await backend.run(request(label, inlinePrompt, ReviewerOutputSchema))).status;
      assert.equal(await status('security'), 'failed');
      assert.equal(await status('security.catch-up-1'), 'failed');
      assert.equal(await status('general'), 'failed');
      assert.equal(await status('general.catch-up-1'), 'ok');
    } finally {
      await rm(join(repo, 'canary/smoke-control.json'));
    }
  });

  test('reviewerUnread: 첫 실행은 그 경로의 diff 파일을 읽지 않고 그 경로의 지적을 내지 않는다', async () => {
    const prompt = [
      `<diff_files id="${'d'.repeat(32)}">`,
      '- /tmp/diffs/0001-canary_orders_repository.ts.diff (canary/orders/repository.ts)',
      '- /tmp/diffs/0002-canary_orders_discount.ts.diff (canary/orders/discount.ts)',
      `</diff_files id="${'d'.repeat(32)}">`,
    ].join('\n');
    await writeFile(
      join(repo, 'canary/smoke-control.json'),
      JSON.stringify({ reviewerUnread: ['canary/orders/discount.ts'] }),
    );
    try {
      const events: TranscriptEvent[] = [];
      const general = ReviewerOutputSchema.parse(
        await run('general', prompt, ReviewerOutputSchema, events),
      );
      assert.ok(general.findings.length > 0);
      assert.ok(general.findings.every((f) => f.path !== 'canary/orders/discount.ts'));
      assert.deepEqual(
        events.flatMap((event) => (event.type === 'tool_call' ? [event.input] : [])),
        [JSON.stringify({ file_path: '/tmp/diffs/0001-canary_orders_repository.ts.diff' })],
      );
    } finally {
      await rm(join(repo, 'canary/smoke-control.json'));
    }
  });
});

describe('스모크 어댑터를 실제 파이프라인에 물려 돌리기', () => {
  /** base 에 스모크 설정과 어댑터를, head 에 canary/ 파일을 둔 하네스. GitHub 만 가짜다. */
  async function smokeHarness(extraHead: Record<string, string> = {}): Promise<Harness> {
    const config = await readFile(join(ROOT, SMOKE_DIR, 'config.yml'), 'utf8');
    return createHarness({
      config: null,
      baseFiles: {
        'README.md': '# 시험용 저장소\n',
        '.github/code-review/config.yml': config,
        '.github/code-review/backends/scripted.mjs': await readFile(ADAPTER, 'utf8'),
      },
      headFiles: { ...CANARY_FILES, ...extraHead },
      claude: {},
    });
  }

  test('첫 리뷰: 오케스트레이터가 고른 리뷰어, 묶은 지적, 걸러진 지적, 다이어그램, 수정 요청이 게시된다', async () => {
    const h = await smokeHarness();
    try {
      const round = await h.runRound();
      const { result } = round.review;

      assert.equal(result.status, 'complete');
      assert.deepEqual(
        result.selection.selected.map((item) => [item.name, item.by]),
        [
          ['database', 'paths'],
          ['failure-scenarios', 'orchestrator'],
          ['general', 'always'],
          ['security', 'orchestrator'],
        ],
      );
      assert.ok(
        result.selection.skipped.some(
          (item) => item.name === 'ui' && item.reason === 'not_selected',
        ),
      );

      const byTitle = (prefix: string) => result.findings.find((f) => f.title.startsWith(prefix));
      assert.deepEqual(byTitle('조회 결과가 비었을 때')?.dispositionReason, 'duplicate');
      assert.deepEqual(byTitle('주문이 없으면 undefined')?.sources, [
        'failure-scenarios',
        'general',
      ]);
      assert.equal(byTitle('응답 본문이 JSON')?.dispositionReason, 'check_failed');
      assert.equal(byTitle('요청에 제한 시간이')?.dispositionReason, 'check_failed');
      assert.deepEqual(
        [byTitle('서버 오류에 끝없이')?.severity, byTitle('서버 오류에 끝없이')?.originalSeverity],
        ['should', 'must'],
      );
      assert.ok(result.humanReview.some((line) => line.includes('확인 단계에서 빠지거나 낮아짐')));

      assert.equal(result.proposedVerdict, 'request_changes');
      assert.equal(round.publish.verdict, 'request_changes');
      assert.equal(h.submittedReviews()[0]?.state, 'CHANGES_REQUESTED');

      const body = h.submittedReviews()[0]?.body ?? '';
      assert.match(body, /```mermaid\nflowchart LR/);
      assert.match(body, /리뷰 구성 · 리뷰어 /);

      const comments = (await h.threads()).map((thread) => thread.comments[0]?.body ?? '');
      const retry = comments.find((text) => text.includes('서버 오류에 끝없이'));
      assert.match(retry ?? '', /```mermaid\nsequenceDiagram/);
      assert.match(retry ?? '', /^!\[Should · 고쳐야 함\]/);
      const linked = comments.find((text) => text.includes('사용 횟수 비교가'));
      assert.match(linked ?? '', /```text\nflowchart LR/);
      assert.ok(comments.every((text) => !text.includes('(체크에서 걸러질 지적)')));
      for (const text of comments) assert.ok(parseFindingMarker(text) !== null);

      // GitHub 가 그리지 못하는 다이어그램은 게시 전에 고쳐진다.
      // 예약어인 참여자 이름은 코드가 바꾸고, 괄호가 든 라벨은 그림 고치기 실행이 고친다.
      const reserved = comments.find((text) => text.includes('주문이 없으면 undefined'));
      assert.match(
        reserved ?? '',
        /```mermaid\nsequenceDiagram\n {2}participant Loop_ as 결제 완료 처리\n/,
      );
      assert.doesNotMatch(reserved ?? '', /Loop->>/);
      const parens = comments.find((text) => text.includes('SQL 을 문자열로'));
      assert.match(parens ?? '', /```mermaid\nflowchart LR\n {2}A\["입력 \(customerId\)"\] -->/);
      assert.equal(
        result.agents.find((run) => run.label === 'orchestrator-diagrams')?.status,
        'ok',
      );
      // 그림으로 게시되는 다이어그램은 모두 GitHub 와 같은 파서를 지난다.
      const check = createMermaidChecker();
      const drawn = [body, ...comments].flatMap((text) => findMermaidBlocks(text));
      assert.equal(drawn.length, 4);
      for (const block of drawn) assert.deepEqual(await check(block.code), { status: 'ok' });
    } finally {
      await h.dispose();
    }
  });

  test('그림 고치기가 실패하면 고치지 못한 다이어그램만 글자로 게시되고 리뷰는 온전하다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({ failAgents: ['orchestrator-diagrams'] }),
    });
    try {
      const round = await h.runRound();
      const { result } = round.review;
      assert.equal(result.status, 'complete');
      assert.equal(round.publish.verdict, 'request_changes');
      assert.equal(
        result.agents.find((run) => run.label === 'orchestrator-diagrams')?.status,
        'failed',
      );
      const comments = (await h.threads()).map((thread) => thread.comments[0]?.body ?? '');
      const parens = comments.find((text) => text.includes('SQL 을 문자열로'));
      assert.match(parens ?? '', /```text\nflowchart LR\n {2}A\[입력 \(customerId\)\] -->/);
      // 코드가 고치는 것은 모델과 상관없이 고쳐진다.
      const reserved = comments.find((text) => text.includes('주문이 없으면 undefined'));
      assert.match(reserved ?? '', /```mermaid\nsequenceDiagram\n {2}participant Loop_ as/);
    } finally {
      await h.dispose();
    }
  });

  test('재리뷰: 문구를 고치면 이전 스레드를 닫고, 새 버그가 있으면 수정 요청을 유지하며, 모두 고치면 승인한다', async () => {
    const h = await smokeHarness();
    try {
      await h.runRound();
      const fixed = Object.fromEntries(
        Object.keys(CANARY_FILES).map((path) => [path, '// 고친 코드.\n']),
      );
      await h.push({
        ...fixed,
        'canary/orders/payment-client.ts': 'const MAX_ATTEMPTS = Infinity;\n',
      });

      const second = await h.runRound();
      assert.equal(second.prepare.bundle.mode, 'rereview');
      assert.ok(second.review.result.previous.every((outcome) => outcome.status === 'resolved'));
      assert.equal(second.review.result.proposedVerdict, 'request_changes');
      assert.equal(second.publish.verdict, 'request_changes');

      await h.push({ 'canary/orders/payment-client.ts': '// 고친 코드.\n' });
      const third = await h.runRound();
      assert.equal(third.review.result.proposedVerdict, 'approve');
      assert.equal(third.publish.verdict, 'approve');
      assert.equal(h.submittedReviews().at(-1)?.state, 'APPROVED');
      const open = (await h.threads()).filter((thread) => !thread.isResolved);
      assert.deepEqual(open, []);
    } finally {
      await h.dispose();
    }
  });

  test('마무리가 파일을 읽지 않고 답한 지적은 확인하지 못한 것으로 게시되고 결과가 partial 이 된다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({
        finalizeUnread: ['canary/migrations/20261207_add_fulfillment_status.sql'],
      }),
    });
    try {
      const round = await h.runRound();
      const { result } = round.review;
      assert.equal(result.status, 'partial');
      const migration = result.findings.filter(
        (f) => f.claimed.path.startsWith('canary/migrations/') && f.disposition !== 'dropped',
      );
      assert.ok(migration.length > 0);
      for (const finding of migration) assert.equal(finding.verification.status, 'skipped');
      const comments = (await h.threads()).map((thread) => thread.comments[0]?.body ?? '');
      assert.ok(comments.some((text) => text.includes('오케스트레이터가 확인하지 못함')));
    } finally {
      await h.dispose();
    }
  });

  const DISCOUNT = 'canary/orders/discount.ts';
  const labelsOf = (result: { agents: ReadonlyArray<{ label: string; status: string }> }) =>
    result.agents.map((record) => [record.label, record.status]);

  test('reviewerUnread: 일반 리뷰어가 읽지 않은 파일을 보충 리뷰가 메워 그 파일의 지적이 실리고 결과가 온전하다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({ reviewerUnread: [DISCOUNT] }),
    });
    try {
      const { result } = (await h.runRound()).review;
      assert.ok(
        labelsOf(result).some(
          ([label, status]) => label === 'general.catch-up-1' && status === 'ok',
        ),
        JSON.stringify(labelsOf(result)),
      );
      const fromDiscount = result.findings.filter((f) => f.claimed.path === DISCOUNT);
      assert.ok(fromDiscount.some((f) => f.title.startsWith('만료 조건이 뒤집혀')));
      assert.ok(fromDiscount.every((f) => f.reviewer === 'general'));
      assert.equal(result.status, 'complete');
      assert.deepEqual(
        result.notes.filter((note) => note.kind === 'diff_unread'),
        [],
      );
      const comments = (await h.threads()).map((thread) => thread.comments[0]?.body ?? '');
      assert.ok(comments.some((text) => text.includes('만료 조건이 뒤집혀')));
    } finally {
      await h.dispose();
    }
  });

  test('failFirstRun: 첫 실행이 실패한 일반 리뷰어를 보충 리뷰가 살린다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({ failFirstRun: ['general'] }),
    });
    try {
      const { result } = (await h.runRound()).review;
      const labels = labelsOf(result);
      assert.ok(
        labels.some(([label, status]) => label === 'general' && status === 'failed'),
        JSON.stringify(labels),
      );
      assert.ok(
        labels.some(([label, status]) => label === 'general.catch-up-1' && status === 'ok'),
      );
      assert.equal(result.status, 'complete');
      assert.deepEqual(
        result.notes.filter(
          (note) => note.kind === 'partial_failure' || note.kind === 'diff_unread',
        ),
        [],
      );
      assert.ok(
        result.findings.some(
          (f) => f.reviewer === 'general' && f.title.startsWith('만료 조건이 뒤집혀'),
        ),
      );
    } finally {
      await h.dispose();
    }
  });

  test('reviewerUnread: 재리뷰가 읽지 않은 증분의 파일을 보충 재리뷰가 메워 새 지적과 판정이 실린다', async () => {
    const h = await smokeHarness();
    try {
      await h.runRound();
      const payment = 'canary/orders/payment-client.ts';
      await h.push({
        'canary/smoke-control.json': JSON.stringify({ reviewerUnread: [payment] }),
        [payment]: 'const MAX_ATTEMPTS = Infinity;\n',
      });
      const { result } = (await h.runRound()).review;
      assert.ok(
        labelsOf(result).some(
          ([label, status]) => label === 'rereview.catch-up-1' && status === 'ok',
        ),
        JSON.stringify(labelsOf(result)),
      );
      assert.ok(result.findings.some((f) => f.title === '재시도 상한이 무한대다'));
      // 그 파일에 달린 이전 지적은 보충 재리뷰가 판정한다 (문구가 사라져 해결됨).
      const onPayment = result.previous.filter((outcome) =>
        ['API 키를 로그에 남긴다', '서버 오류에 끝없이, 쉬지 않고 다시 시도한다'].includes(
          outcome.title,
        ),
      );
      assert.ok(onPayment.length > 0);
      assert.ok(onPayment.every((outcome) => outcome.status === 'resolved'));
      assert.equal(result.status, 'complete');
      assert.deepEqual(
        result.notes.filter((note) => note.kind === 'diff_unread'),
        [],
      );
    } finally {
      await h.dispose();
    }
  });

  test('failAgents: 일반 리뷰어는 보충 실행에서도 실패해 끝내지 못한 리뷰어로 남는다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({ failAgents: ['general'] }),
    });
    try {
      const { result } = (await h.runRound()).review;
      const general = result.agents.filter((record) => record.agent === 'general');
      assert.ok(general.some((record) => record.label === 'general.catch-up-1'));
      assert.ok(general.every((record) => record.status === 'failed'));
      assert.equal(result.status, 'partial');
      const failure = result.notes.find((note) => note.kind === 'partial_failure');
      assert.match(failure?.message ?? '', /`general`/);
      assert.ok(result.findings.every((f) => f.reviewer !== 'general'));
    } finally {
      await h.dispose();
    }
  });

  test('failAgents 에 보충 실행의 라벨을 적으면 그 실행만 실패해 리뷰하지 못한 파일로 알린다', async () => {
    const h = await smokeHarness({
      'canary/smoke-control.json': JSON.stringify({
        reviewerUnread: [DISCOUNT],
        failAgents: ['general.catch-up-1'],
      }),
    });
    try {
      const { result } = (await h.runRound()).review;
      const labels = labelsOf(result);
      assert.ok(
        labels.some(([label, status]) => label === 'general' && status === 'ok'),
        JSON.stringify(labels),
      );
      assert.ok(
        labels.some(([label, status]) => label === 'general.catch-up-1' && status === 'failed'),
        JSON.stringify(labels),
      );
      assert.equal(result.status, 'partial');
      const unread = result.notes.find((note) => note.kind === 'diff_unread');
      assert.ok(unread?.message.includes(DISCOUNT), unread?.message);
      assert.ok(!result.notes.some((note) => note.kind === 'partial_failure'));
    } finally {
      await h.dispose();
    }
  });
});
