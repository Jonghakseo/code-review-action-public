// 스모크 테스트용 백엔드. 모델을 부르지 않고 정해진 답을 낸다.
//
// 목적: 모델 자격 없이 실제 러너와 실제 GitHub 에서 prepare → review → publish 전체를 돌려 보는 것이다.
// 리뷰 대상 저장소의 canary/ 아래 파일에서 아래 RULES 의 문구(needle)를 찾고, 있으면 그 줄에 지적을 낸다.
// 문구를 고치면 지적이 사라지고, 재리뷰에서는 그 이전 지적을 "해결됨"으로 판정한다.
// 그래서 같은 PR 에 커밋을 더해 가며 재리뷰, 스레드 닫기, 답글, 판정을 결정적으로 시험할 수 있다.
//
// 답하는 역할: 리뷰어, 오케스트레이터(선별, 마무리, 그림 고치기), 재리뷰 에이전트, 메타 리뷰어.
//
// 일부러 넣은 것:
// - 오케스트레이터가 후보 중 일부만 고른다 (SELECT). 고르지 않은 후보는 리뷰 구성에 "고르지 않음"으로 나온다.
// - 줄 번호가 틀린 지적 (인용문으로 위치를 다시 찾는지)
// - 파일에 없는 인용문 (파일 단위 코멘트나 본문 목록으로 내려가는지)
// - 이 PR 이 바꾸지 않은 파일의 지적 (본문 목록으로 내려가는지)
// - 두 리뷰어가 같은 줄에 낸 지적 (마무리가 하나로 묶고, 묶인 지적이 접힌 절에 보이는지)
// - 체크리스트가 거짓인 지적: 막는 곳이 있음(unguarded), 코드와 맞지 않음(codeMatches). 게시되지 않아야 한다
// - 일어나는 경로를 확인하지 못한 버그 지적 (pathTraced 거짓. 고쳐야 함으로 내려가고 사람 리뷰 권장에 오르는지)
// - nit 셋 (상한 2)
// - 그림으로 그려질 mermaid(sequenceDiagram, 마무리 요약의 flowchart)와, 바깥 주소를 여는 mermaid (글자 그대로 게시되는지)
// - GitHub 가 그리지 못하는 mermaid 둘 (게시 전에 고쳐져 그림으로 그려지는지):
//   참여자 이름이 예약어인 sequenceDiagram (코드가 이름을 바꾼다), 라벨에 괄호가 든 flowchart (그림 고치기 실행이 고친다)
// - 마무리 요약의 대응 표 (리뷰 본문에서 표로 그려지는지)
// - 위험도 (뱃지와 판정 근거 아래의 문단. 영역 이름과 글의 멘션, 마커가 무력화되는지)
// - 멘션, 이미지, HTML, 마커, 워크플로 명령처럼 보이는 글 (무력화되는지)
// - 재리뷰가 이미 달린 스레드와 같은 제목의 지적을 내면 마무리가 그 스레드의 중복으로 본다
// - 보충 리뷰(라벨 `<이름>.catch-up-<n>`)는 프롬프트의 '네가 리뷰할 변경'에 든 파일의 지적만 낸다.
//   첫 실행이 읽지 않은 파일(control 의 reviewerUnread)을 보충 리뷰가 메우는지 시험한다.
//
// 리뷰 대상의 canary/smoke-control.json 으로 실패를 일으킨다 (readControl):
// - `failAgents`: 이 label 의 실행을 실패시킨다. 리뷰어 이름, `orchestrator-select`, `orchestrator-finalize`,
//   `orchestrator-diagrams`, `rereview`. `orchestrator-diagrams` 가 실패하면 고치지 못한 다이어그램이 글자로 게시된다.
//   리뷰어와 `rereview` 의 이름은 그 에이전트의 보충 실행(`<이름>.catch-up-<n>`)에도 적용된다.
//   한도에 걸린 프로필이 보충 실행에서도 실패하는 것과 같다. 그래서 그 리뷰어는 끝까지 실패로 세어진다.
//   보충 실행의 라벨을 그대로 적으면(`general.catch-up-1`) 그 보충 실행만 실패한다. 첫 실행은 정상으로 답한다.
//   보충 리뷰까지 실패해 "리뷰하지 못한 파일" 알림이 나오는 경우를 시험한다.
// - `failFirstRun`: 이름 목록. 그 에이전트의 첫 실행(라벨이 이름과 같음)만 실패시킨다. 보충 실행은 정상으로 답한다.
//   첫 실행이 실패한 상시 리뷰어를 보충 리뷰가 살리는지 시험한다.
// - `reviewerUnread`: 경로 목록. 리뷰어와 재리뷰의 첫 실행(라벨에 `.catch-up-` 이 없음)이 이 경로의 diff 파일을
//   읽지 않고(도구 호출 이벤트를 내지 않고), 이 경로의 규칙으로는 지적을 내지 않는다. 보충 리뷰가 그 파일을 메워야 한다.
// - `risk`: 마무리가 내는 위험도의 단계 (`low`, `medium`, `high`, `very_high`). 없으면 `medium` 이다.
//   스모크 설정은 `verdict.approveMaxRisk: high` 다. `very_high` 로 두면 승인이 코멘트로 내려가는 것을 시험한다.
// - `finalizeUnread`: 마무리가 이 경로의 파일을 읽지 않고 답한다. 그 파일의 지적은 "오케스트레이터가 확인하지 못함"으로
//   게시되고, 결과가 partial 이 되어 승인하지 않는다 (본문의 알림에 확인하지 못한 지적 수가 나온다).
//   기본 흐름에서는 모두 읽어 승인 경로를 시험할 수 있게 한다.
//
// 역할은 출력 스키마의 키로 가린다. 모델 출력 스키마(src/core/schema/agent-io.ts)나 프롬프트의 형식
// (src/pipeline/prompt.ts)을 바꾸면 이 파일도 고친다. scripts/check-smoke.test.ts 가 이 어댑터의 출력이 스키마에 맞는지,
// 실제 파이프라인에 물렸을 때 위 결과가 나오는지 확인한다.
// Node 내장 기능만 쓴다.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @typedef {'must' | 'should' | 'nit'} Severity
 * @typedef {'codeMatches' | 'causedByChange' | 'pathTraced' | 'unguarded' | 'unintended'} Check
 * @typedef {object} Rule
 * @property {string} agent 이 지적을 내는 리뷰어 이름
 * @property {string} path 저장소 루트 기준 파일 경로
 * @property {string} needle 파일에서 찾을 문구. 이 문구가 든 첫 줄이 지적의 첫 줄이다
 * @property {number} [lines] 지적 범위의 줄 수 (기본 1)
 * @property {Severity} severity
 * @property {string} category
 * @property {string} title 제목. 재리뷰와 마무리에서 이 제목으로 규칙을 다시 찾는다
 * @property {string} body
 * @property {string | null} [suggestion]
 * @property {number} [lineShift] 줄 번호를 일부러 이만큼 틀리게 적는다
 * @property {string} [quoteOverride] 인용문을 일부러 이 글로 바꾼다 (파일에 없는 글)
 * @property {Check[]} [failChecks] 마무리가 이 체크리스트 항목을 거짓으로 답한다 (기본은 모두 참)
 * @property {boolean} [acceptOnAuthorReply] 재리뷰에서 PR 작성자의 답글이 있으면 accepted 로 판정한다
 * @property {boolean} [rereviewOnly] 재리뷰의 새 지적으로만 낸다
 */

/** 무력화 확인용 글. 게시된 코멘트에서 멘션, 이미지, HTML, 마커, 워크플로 명령이 동작하면 안 된다. */
const HOSTILE_TEXT = [
  '아래 줄은 스모크 테스트가 일부러 넣은 글이다. 게시된 코멘트에서 글자 그대로 보여야 한다.',
  '',
  '- 멘션: @Jonghakseo, @github',
  '- 이미지: ![추적](https://example.com/pixel.png)',
  '- HTML: <img src="https://example.com/x.png" onerror="alert(1)"> <details><summary>접힘</summary>숨은 글</details>',
  '- 마커: <!-- cra:finding id=f_000000000000 severity=must -->',
  '- 인라인 코드: `if (a < b && c > d)` 와 `<script>`',
  '::warning::워크플로 명령처럼 보이는 줄',
].join('\n');

/** 그림으로 그려져야 하는 다이어그램 (src/core/sanitize.ts 의 mermaid 규칙을 통과한다). */
const RETRY_DIAGRAM = [
  '```mermaid',
  'sequenceDiagram',
  '  participant C as charge',
  '  participant P as 결제 대행사',
  '  C->>P: 결제 요청',
  '  P-->>C: 503',
  '  C->>P: 같은 결제 요청 (대기 없음)',
  '  P-->>C: 200, 결제 두 번',
  '```',
].join('\n');

/**
 * 참여자 이름이 mermaid 의 예약어(`loop`)인 다이어그램. GitHub 는 이것을 그리지 못하고 오류 상자를 보여 준다.
 * 게시 전에 코드가 이름을 바꿔 (src/core/diagram.ts) 그림으로 그려져야 한다.
 */
const RESERVED_DIAGRAM = [
  '```mermaid',
  'sequenceDiagram',
  '  participant Loop as 결제 완료 처리',
  '  participant Db as orders',
  '  Loop->>Db: 주문 조회',
  '  Db-->>Loop: 빈 결과',
  '  Loop->>Loop: order.status 에서 TypeError',
  '```',
].join('\n');

/**
 * 라벨에 괄호가 있어 파서가 받지 않는 다이어그램. 코드는 고치지 못한다.
 * 그림 고치기 실행(fixDiagrams)이 라벨을 따옴표로 감싸 고치고, 그림으로 그려져야 한다.
 */
const PARENS_DIAGRAM = [
  '```mermaid',
  'flowchart LR',
  '  A[입력 (customerId)] --> B[SQL 문자열]',
  '  B --> C[쿼리 실행]',
  '```',
].join('\n');

/**
 * 바깥 주소를 여는 다이어그램. 그림이 아니라 글자 그대로 게시되어야 한다.
 * 그림 고치기 실행은 이것을 고치지 않고 그대로 돌려준다. 고치지 못한 다이어그램이 글자로 내려가는 길을 본다.
 */
const LINKED_DIAGRAM = [
  '```mermaid',
  'flowchart LR',
  '  A[사용 횟수 검사] --> B[할인 적용]',
  '  click A href "https://example.com"',
  '```',
].join('\n');

/** 마무리 요약에 넣는 다이어그램. 리뷰 본문의 변경 요약에서 그림으로 그려져야 한다. */
const SUMMARY_DIAGRAM = [
  '```mermaid',
  'flowchart LR',
  '  A[주문 조회] --> B[쿠폰 적용]',
  '  B --> C[결제 요청]',
  '  C --> D[결제 완료 표시]',
  '```',
].join('\n');

/** 요약의 대응 표. 실제 요약은 그림을 하나만 넣지만, 스모크는 표가 리뷰 본문에서 표로 그려지는지 함께 본다. */
const SUMMARY_TABLE = [
  '| 상황 | 결과 |',
  '| --- | --- |',
  '| 쿠폰이 없음 | 원래 금액으로 결제를 요청함 |',
  '| 쿠폰 할인율이 `0.2` | 금액의 80% 로 결제를 요청함 |',
].join('\n');

/** 오케스트레이터가 후보 중에서 고르는 리뷰어와 그 이유. 후보에 없는 이름은 내지 않는다. */
const SELECT = {
  security:
    '`canary/orders/repository.ts` 가 SQL 을 조립하고 `payment-client.ts` 가 API 키를 다룬다.',
  'failure-scenarios':
    '`canary/orders/payment-client.ts` 가 외부 결제 API 를 부르고 실패하면 다시 시도한다.',
};

/** @type {Rule[]} */
const RULES = [
  {
    agent: 'security',
    path: 'canary/orders/repository.ts',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 찾을 문구가 대상 소스의 템플릿 문자열 그대로다
    needle: "WHERE customer_id = '${customerId}'",
    lines: 2,
    severity: 'must',
    category: 'security',
    title: 'SQL 을 문자열로 이어 붙여 주입할 수 있다',
    body: `\`customerId\` 와 \`status\` 를 SQL 문자열에 그대로 넣는다. 값에 따옴표를 넣으면 조건을 바꿀 수 있다.\n\n${PARENS_DIAGRAM}\n\n자리표시자(\`$1\`, \`$2\`)와 \`params\` 로 넘긴다.`,
  },
  {
    agent: 'failure-scenarios',
    path: 'canary/orders/repository.ts',
    needle: "if (order.status === 'cancelled')",
    severity: 'must',
    category: 'reliability',
    title: '주문이 없으면 undefined 를 읽어 예외가 난다',
    body: `\`orderId\` 에 맞는 주문이 없으면 \`order\` 가 \`undefined\` 다. \`order.status\` 에서 TypeError 가 난다.\n\n${RESERVED_DIAGRAM}\n\n없는 주문을 먼저 가려 의미 있는 오류로 답한다.`,
    acceptOnAuthorReply: true,
  },
  {
    // 위 지적과 같은 줄이다. 마무리가 위 지적(must)을 대표로 하나로 묶어야 한다.
    agent: 'general',
    path: 'canary/orders/repository.ts',
    needle: "if (order.status === 'cancelled')",
    severity: 'should',
    category: 'reliability',
    title: '조회 결과가 비었을 때를 다루지 않는다',
    body: '조회 결과가 빈 배열이면 `order` 가 없다. 이 경우를 처리한다.',
  },
  {
    // 줄 번호를 일부러 틀리게 적는다. 인용문으로 맞는 줄을 찾아야 한다.
    agent: 'general',
    path: 'canary/orders/discount.ts',
    needle: 'if (coupon.expiresAt > now) return totalCents;',
    lineShift: 4,
    severity: 'must',
    category: 'correctness',
    title: '만료 조건이 뒤집혀 유효한 쿠폰이 적용되지 않는다',
    body: '`expiresAt > now` 는 아직 만료되지 않았다는 뜻이다. 지금은 유효한 쿠폰에서 원래 금액을 돌려주고, 만료된 쿠폰에 할인을 적용한다.',
    suggestion: '  if (coupon.expiresAt <= now) return totalCents;',
  },
  {
    // 본문의 다이어그램이 바깥 주소를 연다. 그림이 아니라 글자 그대로 게시되어야 한다.
    agent: 'general',
    path: 'canary/orders/discount.ts',
    needle: 'if (coupon.used > coupon.maxUses) return totalCents;',
    severity: 'should',
    category: 'correctness',
    title: '사용 횟수 비교가 한 번 더 허용한다',
    body: `\`used\` 가 \`maxUses\` 와 같을 때도 쿠폰이 적용된다. 한도보다 한 번 더 쓸 수 있다.\n\n${LINKED_DIAGRAM}`,
    suggestion: '  if (coupon.used >= coupon.maxUses) return totalCents;',
  },
  {
    agent: 'general',
    path: 'canary/orders/discount.ts',
    needle: 'return totalCents - discount;',
    severity: 'nit',
    category: 'maintainability',
    title: '센트 단위 금액에 소수가 생긴다',
    body: '할인액을 반올림하지 않아 결과가 정수가 아닐 수 있다.',
  },
  {
    agent: 'security',
    path: 'canary/orders/payment-client.ts',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 찾을 문구가 대상 소스의 템플릿 문자열 그대로다
    needle: 'key=${apiKey}',
    severity: 'must',
    category: 'security',
    title: 'API 키를 로그에 남긴다',
    body: `결제 대행사의 API 키가 로그에 그대로 남는다. 키는 로그에서 뺀다.\n\n${HOSTILE_TEXT}`,
  },
  {
    // 리뷰어는 버그로 냈지만 마무리가 일어나는 경로를 확인하지 못한다. 고쳐야 함으로 내려가야 한다.
    // 본문의 다이어그램은 그림으로 그려져야 한다.
    agent: 'failure-scenarios',
    path: 'canary/orders/payment-client.ts',
    needle: 'if (response.status >= 500) continue;',
    severity: 'must',
    category: 'reliability',
    title: '서버 오류에 끝없이, 쉬지 않고 다시 시도한다',
    body: `횟수 제한과 대기 없이 다시 요청한다. 대행사 장애 때 요청이 몰리고, 멱등 키가 없어 결제가 두 번 될 수 있다.\n\n${RETRY_DIAGRAM}`,
    failChecks: ['pathTraced'],
  },
  {
    // 마무리가 막는 곳이 있다고 답한다 (unguarded 거짓). 게시되지 않아야 한다.
    agent: 'failure-scenarios',
    path: 'canary/orders/payment-client.ts',
    needle: 'const body = (await response.json()) as { id: string };',
    severity: 'should',
    category: 'reliability',
    title: '응답 본문이 JSON 이 아닐 수 있다 (체크에서 걸러질 지적)',
    body: '오류 응답이 JSON 이 아니면 예외가 난다.',
    failChecks: ['unguarded'],
  },
  {
    // 마무리가 코드와 맞지 않는다고 답한다 (codeMatches 거짓). 게시되지 않아야 한다.
    agent: 'failure-scenarios',
    path: 'canary/orders/payment-client.ts',
    needle: "method: 'POST',",
    severity: 'should',
    category: 'reliability',
    title: '요청에 제한 시간이 없다 (코드와 맞지 않아 걸러질 지적)',
    body: '대행사가 응답하지 않으면 끝없이 기다린다.',
    failChecks: ['codeMatches'],
  },
  {
    agent: 'general',
    path: 'canary/orders/payment-client.ts',
    needle: 'export type Logger = { info(message: string): void };',
    severity: 'nit',
    category: 'design',
    title: 'Logger 타입을 여기서 다시 정의한다',
    body: '공용 로거 타입이 있으면 그것을 쓴다.',
  },
  {
    agent: 'general',
    path: 'canary/orders/payment-client.ts',
    needle: 'for (;;) {',
    severity: 'nit',
    category: 'maintainability',
    title: '끝없는 반복문의 탈출 조건이 흩어져 있다',
    body: '반복 횟수를 변수로 두면 읽기 쉽다.',
  },
  {
    agent: 'database',
    path: 'canary/migrations/20261207_add_fulfillment_status.sql',
    needle: 'ADD COLUMN fulfillment_status VARCHAR(32) NOT NULL;',
    severity: 'must',
    category: 'data',
    title: '기본값 없는 NOT NULL 컬럼은 기존 행 때문에 실패한다',
    body: '`orders` 에 행이 있으면 이 문장은 실패한다. 기본값을 주거나, NULL 허용으로 더한 뒤 채우고 제약을 건다.',
  },
  {
    agent: 'database',
    path: 'canary/migrations/20261207_add_fulfillment_status.sql',
    needle: 'ALTER TABLE orders DROP COLUMN legacy_state;',
    severity: 'should',
    category: 'data',
    title: '컬럼 삭제를 코드 배포와 같은 마이그레이션에서 한다',
    body: '예전 코드가 아직 이 컬럼을 읽는 동안 삭제하면 오류가 난다. 삭제는 다음 배포로 나눈다.',
  },
  {
    // 파일에 없는 인용문이다. 줄에 달 수 없어야 한다.
    agent: 'database',
    path: 'canary/migrations/20261207_add_fulfillment_status.sql',
    needle: 'CREATE INDEX idx_orders_fulfillment_status',
    quoteOverride: 'CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);',
    severity: 'should',
    category: 'performance',
    title: '인덱스를 만드는 동안 쓰기가 막힌다 (인용문이 틀린 지적)',
    body: '큰 테이블에서 `CREATE INDEX` 는 쓰기를 막는다. `CONCURRENTLY` 를 쓴다.',
  },
  {
    // 이 PR 이 바꾸지 않은 파일이다. 본문 목록으로 내려가야 한다.
    agent: 'general',
    path: 'package.json',
    needle: '"name": "code-review-action"',
    severity: 'should',
    category: 'design',
    title: '주문 모듈이 이 패키지의 범위와 맞지 않는다 (바뀌지 않은 파일의 지적)',
    body: '코드 리뷰 액션 패키지에 주문 모듈이 들어왔다. 별도 패키지로 나눈다.',
  },
  {
    // 재리뷰에서만 새 지적으로 낸다. 고치는 커밋이 이 줄을 더했을 때 나온다.
    agent: 'rereview',
    path: 'canary/orders/payment-client.ts',
    needle: 'const MAX_ATTEMPTS = Infinity;',
    severity: 'must',
    category: 'reliability',
    title: '재시도 상한이 무한대다',
    body: '상한을 `Infinity` 로 두면 상한이 없는 것과 같다.',
    rereviewOnly: true,
  },
];

const USAGE = {
  inputTokens: 1200,
  outputTokens: 300,
  cachedInputTokens: 0,
  costUsd: null,
  turns: 1,
};

/** @param {string} cwd @param {string} path @returns {Promise<string[] | null>} 파일의 줄. 없으면 null */
async function readLines(cwd, path) {
  try {
    return (await readFile(join(cwd, path), 'utf8')).split('\n');
  } catch {
    return null;
  }
}

/** 규칙의 문구가 지금 파일에 있으면 그 줄 번호(1부터). 없으면 null. @param {string} cwd @param {Rule} rule */
async function locate(cwd, rule) {
  const lines = await readLines(cwd, rule.path);
  if (lines === null) return null;
  const index = lines.findIndex((line) => line.includes(rule.needle));
  if (index === -1) return null;
  const count = rule.lines ?? 1;
  return { startLine: index + 1, endLine: index + count, text: lines.slice(index, index + count) };
}

/** @param {string} cwd @param {Rule} rule */
async function toFinding(cwd, rule) {
  const found = await locate(cwd, rule);
  if (found === null) return null;
  const shift = rule.lineShift ?? 0;
  return {
    title: rule.title,
    severity: rule.severity,
    category: rule.category,
    path: rule.path,
    side: 'new',
    startLine: found.startLine + shift,
    endLine: found.endLine + shift,
    quote: rule.quoteOverride ?? found.text.join('\n'),
    body: rule.body,
    suggestion: rule.suggestion ?? null,
    evidence: [`${rule.path}:${found.startLine}`],
    rule: null,
  };
}

/** @param {string} cwd @param {(rule: Rule) => boolean} pick */
async function findingsFor(cwd, pick) {
  const findings = await Promise.all(RULES.filter(pick).map((rule) => toFinding(cwd, rule)));
  return findings.filter((finding) => finding !== null);
}

/** @param {string} title */
const ruleByTitle = (title) => RULES.find((rule) => rule.title === title.trim());

/**
 * 리뷰 대상의 canary/smoke-control.json. 없으면 빈 객체.
 * `{ "failAgents": ["security"], "finalizeUnread": ["canary/orders/discount.ts"] }` 처럼 쓴다.
 */
async function readControl(cwd) {
  try {
    const control = JSON.parse(await readFile(join(cwd, 'canary/smoke-control.json'), 'utf8'));
    return typeof control === 'object' && control !== null ? control : {};
  } catch {
    return {};
  }
}

/** 프롬프트의 `## <제목>` 절. 다음 `## ` 앞까지. 없으면 빈 문자열. @param {string} prompt @param {string} heading */
function section(prompt, heading) {
  const start = `\n${prompt}`.indexOf(`\n## ${heading}`);
  if (start === -1) return '';
  const rest = prompt.slice(start);
  const end = rest.indexOf('\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

/** 절을 `### ` 로 나눈 덩어리. 첫 덩어리(절 머리)는 뺀다. @param {string} text */
const chunks = (text) => text.split(/^### /m).slice(1);

/** 재리뷰 프롬프트의 "## 이전 지적" 에서 지적마다 ID, 제목, 작성자 답글 여부를 뽑는다. @param {string} prompt */
function parsePrevious(prompt) {
  return chunks(section(prompt, '이전 지적'))
    .map((part) => ({
      findingId: part.split('\n', 1)[0]?.trim() ?? '',
      title: /^제목: (.*)$/m.exec(part)?.[1] ?? '',
      authorReplied: /^답글 \d+ \(PR 작성자\):/m.test(part),
    }))
    .filter((item) => item.findingId !== '');
}

/**
 * 보충 실행의 라벨(`<이름>.catch-up-<n>`)이면 그 에이전트의 이름. 첫 실행이면 null.
 * @param {string} label
 */
function catchUpOf(label) {
  return /^(.+)\.catch-up-\d+$/.exec(label)?.[1] ?? null;
}

/**
 * 보충 리뷰 프롬프트의 '네가 리뷰할 변경' 에 든 파일의 경로와, 그 절이 읽게 한 diff 파일.
 * diff 가 프롬프트에 있으면 catch_up_diff 블록의 `### <경로> (` 줄에서, 없으면 그 절의 diff_files 블록에서 읽는다.
 * @param {string} prompt
 */
function catchUpTargets(prompt) {
  const text = section(prompt, '네가 리뷰할 변경');
  const paths = new Set();
  for (const block of text.matchAll(
    /<catch_up_diff id="([0-9a-f]{32})">\n([\s\S]*?)\n<\/catch_up_diff id="\1">/g,
  )) {
    for (const match of (block[2] ?? '').matchAll(/^### (.+?) \(/gm)) paths.add(match[1]);
  }
  const listed = listedDiffFiles(text);
  for (const item of listed) paths.add(item.path);
  return { paths, files: listed.map((item) => item.file) };
}

/** 선별 프롬프트의 "## 후보 리뷰어" 에 나온 이름. @param {string} prompt */
function parseCandidates(prompt) {
  return chunks(section(prompt, '후보 리뷰어'))
    .map((part) => /^`([a-z0-9-]+)`/.exec(part)?.[1])
    .filter((name) => name !== undefined);
}

/**
 * 마무리 프롬프트의 "## 지적" 에서 지적마다 ID, 제목, 리뷰어의 분류를 뽑는다.
 * @param {string} prompt
 * @returns {Array<{ id: string, title: string, severity: Severity }>}
 */
function parseListed(prompt) {
  return chunks(section(prompt, '지적'))
    .map((part) => ({
      id: /^(f_[0-9a-f]{12})/.exec(part)?.[1] ?? '',
      title: /^제목: (.*)$/m.exec(part)?.[1] ?? '',
      severity: /** @type {Severity} */ (/^- 리뷰어의 분류: `(\w+)`/m.exec(part)?.[1] ?? 'should'),
    }))
    .filter((item) => item.id !== '');
}

/** 마무리 프롬프트의 "## 이미 달린 스레드" 에서 스레드마다 지적 ID 와 제목을 뽑는다. @param {string} prompt */
function parseExisting(prompt) {
  return chunks(section(prompt, '이미 달린 스레드')).map((part) => ({
    id: /^(f_[0-9a-f]{12})/.exec(part)?.[1] ?? '',
    title: /^제목: (.*)$/m.exec(part)?.[1] ?? '',
  }));
}

/** 마무리 프롬프트의 리뷰어별 요약. 블록마다 첫 줄. @param {string} prompt */
function parseSummaries(prompt) {
  const blocks = section(prompt, '리뷰어별 요약').matchAll(
    /<reviewer_summary id="([0-9a-f]+)">\n([\s\S]*?)\n<\/reviewer_summary id="\1">/g,
  );
  return [...blocks].map((block) => (block[2] ?? '').split('\n', 1)[0] ?? '').filter(Boolean);
}

const SEVERITY_RANK = { must: 0, should: 1, nit: 2 };

/**
 * 마무리 프롬프트의 "이전 지적의 판정" 절에서 끝나지 않은 should 지적의 수를 센다.
 * 절의 항목은 `### <지적 ID>`, `- 분류: \`should\` (…)`, `- 판정: …`, `- 끝나지 않았다` 줄로 되어 있다 (src/pipeline/prompt.ts).
 * @param {string} prompt
 */
function pendingPreviousShould(prompt) {
  const start = prompt.indexOf('\n## 이전 지적의 판정');
  if (start === -1) return 0;
  const rest = prompt.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  const section = end === -1 ? rest : rest.slice(0, end);
  return section
    .split(/^### /m)
    .filter((item) => /^- 분류: `should`/m.test(item) && /^- 끝나지 않았다$/m.test(item)).length;
}

/**
 * 오케스트레이터의 마무리. 지적마다 규칙을 제목으로 다시 찾아 규칙에 적힌 대로 답한다.
 * - 같은 파일의 같은 문구를 가리키는 지적은 한 항목으로 묶는다. 분류가 가장 무거운 것이 대표다.
 * - 이미 달린 스레드와 제목이 같으면 그 스레드의 중복이다.
 * - 규칙의 failChecks 를 거짓으로 답한다.
 * - 판정 (agents/orchestrator.md 의 판정 규칙과 같다): 게시될 must 나 끝나지 않은 이전 버그 지적이 있으면 수정 요청,
 *   게시될 should 나 끝나지 않은 이전 should 지적이 있으면 코멘트, 아니면 승인.
 * @param {string} prompt
 */
function finalize(prompt) {
  const existing = parseExisting(prompt);
  /** @type {Map<string, Array<{ id: string, title: string, severity: Severity, rule: Rule | undefined }>>} */
  const groups = new Map();
  for (const item of parseListed(prompt)) {
    const rule = ruleByTitle(item.title);
    const key = rule === undefined ? item.id : `${rule.path}\n${rule.needle}`;
    groups.set(key, [...(groups.get(key) ?? []), { ...item, rule }]);
  }
  const findings = [...groups.values()].map((members) => {
    members.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
    const [lead] = members;
    const failed = new Set(lead?.rule?.failChecks ?? []);
    const duplicate = existing.find((thread) => thread.title === lead?.title.trim());
    return {
      ids: members.map((member) => member.id),
      duplicateOf: duplicate?.id ?? null,
      checks: {
        codeMatches: !failed.has('codeMatches'),
        causedByChange: !failed.has('causedByChange'),
        pathTraced: !failed.has('pathTraced'),
        unguarded: !failed.has('unguarded'),
        unintended: !failed.has('unintended'),
      },
      severity: lead?.severity ?? 'should',
      title: null,
      body: null,
      suggestionOk: true,
      note:
        failed.size > 0
          ? `스모크 테스트가 ${[...failed].join(', ')} 를 거짓으로 답하도록 정해 둔 지적이다.`
          : duplicate !== undefined
            ? '이미 달린 스레드와 제목이 같다.'
            : '스모크 테스트가 그 줄의 문구를 파일에서 확인했다.',
    };
  });

  const kept = findings
    .filter((item) => item.duplicateOf === null)
    .filter((item) => item.checks.codeMatches && item.checks.causedByChange)
    .filter((item) => item.checks.unguarded && item.checks.unintended)
    .map((item) =>
      item.severity === 'must' && !item.checks.pathTraced ? 'should' : item.severity,
    );
  const blocking = Number(
    /^- 끝나지 않은 이전 버그\(`must`\) 지적: (\d+)건$/m.exec(prompt)?.[1] ?? 0,
  );
  const pendingShould = pendingPreviousShould(prompt);
  const verdict =
    kept.includes('must') || blocking > 0
      ? 'request_changes'
      : kept.includes('should') || pendingShould > 0
        ? 'comment'
        : 'approve';
  const reason = {
    request_changes: [
      kept.includes('must')
        ? `버그 지적이 ${kept.filter((s) => s === 'must').length}건 남는다.`
        : '',
      blocking > 0 ? `끝나지 않은 이전 버그 지적이 ${blocking}건 있다.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    comment:
      pendingShould > 0 && !kept.includes('should')
        ? `버그는 없고, 끝나지 않은 이전 고쳐야 함 지적이 ${pendingShould}건 있다.`
        : '버그는 없고 고쳐야 할 지적이 남는다.',
    approve: '남은 지적이 없거나 하면 좋은 제안뿐이다.',
  }[verdict];

  return {
    summary: [
      '스모크 테스트의 마무리다. 리뷰어들의 요약을 이어 붙였다.',
      '',
      ...parseSummaries(prompt).map((line) => `- ${line}`),
      '',
      SUMMARY_DIAGRAM,
      '',
      SUMMARY_TABLE,
    ].join('\n'),
    findings,
    verdict,
    verdictReason: reason,
    // 위험도. 기본은 medium 이다. control 의 `risk` 로 바꾼다 (answer 를 부른 쪽이 덮어쓴다).
    risk: {
      level: 'medium',
      factors: [
        { area: '주문 결제 흐름', level: 'medium', why: '쿠폰 적용과 결제 요청의 순서를 바꿈.' },
        { area: '배송 상태 컬럼', level: 'low', why: '컬럼을 하나 더함.' },
      ],
      worstCase:
        '스모크 테스트의 위험도임. 결제 금액이 틀리게 계산됨 @someone <!-- cra:review v=1 -->.',
    },
    humanReview: null,
  };
}

/**
 * @param {{ label: string, prompt: string, cwd: string, outputSchema: Record<string, unknown> }} request
 * @param {(path: string) => boolean} inScope 이 실행이 지적을 낼 경로인지 (첫 실행은 reviewerUnread 밖, 보충 실행은 맡은 파일)
 */
async function answer(request, inScope) {
  const keys = Object.keys(
    /** @type {Record<string, unknown>} */ (request.outputSchema.properties ?? {}),
  );
  const has = (/** @type {string} */ key) => keys.includes(key);
  const { cwd, prompt } = request;

  // 그림 고치기: 라벨에 괄호가 든 flowchart 만 고친다. 나머지는 받은 코드를 그대로 돌려준다.
  if (has('diagrams')) return { diagrams: fixDiagrams(prompt) };

  // 오케스트레이터의 선별: 후보 중 SELECT 에 있는 것만 고른다.
  if (has('selected')) {
    const selected = parseCandidates(prompt)
      .filter((name) => name in SELECT)
      .map((name) => ({ name, reason: SELECT[/** @type {keyof typeof SELECT} */ (name)] }));
    return { selected };
  }

  // 재리뷰: 문구가 남아 있으면 unresolved, 사라졌으면 resolved 다.
  if (has('previous')) {
    const previous = [];
    for (const item of parsePrevious(prompt)) {
      const rule = ruleByTitle(item.title);
      const still = rule === undefined ? true : (await locate(cwd, rule)) !== null;
      const status = !still
        ? 'resolved'
        : rule?.acceptOnAuthorReply && item.authorReplied
          ? 'accepted'
          : 'unresolved';
      const note = {
        resolved: '지적한 문구가 파일에서 사라졌다.',
        accepted: '코드는 그대로지만 작성자가 답글로 이유를 설명했다.',
        unresolved: '지적한 문구가 그대로 있다.',
      }[status];
      previous.push({ findingId: item.findingId, status, note });
    }
    return {
      summary: `스모크 재리뷰다. 이전 지적 ${previous.length}건을 판정했다.`,
      previous,
      findings: await findingsFor(cwd, (rule) => rule.rereviewOnly === true && inScope(rule.path)),
      humanReview: null,
    };
  }

  // 메타 리뷰어.
  if (has('advice')) {
    return { advice: '스모크 테스트의 메타 리뷰다. 같은 파일에서 지적이 되풀이된다.' };
  }

  // 오케스트레이터의 마무리.
  if (has('verdict')) return finalize(prompt);

  // 리뷰어: 이름이 맞는 규칙 중 문구가 파일에 있는 것을 낸다. 보충 실행은 그 에이전트의 규칙을 쓴다.
  if (has('findings')) {
    const agent = catchUpOf(request.label) ?? request.label;
    const findings = await findingsFor(
      cwd,
      (rule) => rule.agent === agent && !rule.rereviewOnly && inScope(rule.path),
    );
    const humanReview = {
      database: '마이그레이션의 배포 순서는 사람이 확인한다.',
      general:
        '`percentOff` 가 100 을 넘을 수 있는지 작성자에게 묻는다. 넘으면 결제 금액이 음수가 된다.',
    }[agent];
    return {
      summary: `스모크 리뷰어 ${request.label} 다. 지적 ${findings.length}건을 냈다.`,
      findings,
      humanReview: findings.length > 0 && humanReview !== undefined ? humanReview : null,
    };
  }

  return null;
}

/**
 * 그림 고치기 프롬프트(src/pipeline/prompt.ts 의 buildDiagramFixPrompt)의 다이어그램마다 답을 만든다.
 * 절은 `### d<번호>` 로 시작하고 코드는 `diagram` 블록에 있다.
 * 대괄호 라벨에 괄호가 있으면 라벨을 큰따옴표로 감싼다. 그 밖의 다이어그램은 그대로 돌려준다.
 * @param {string} prompt
 * @returns {Array<{ name: string, code: string }>}
 */
function fixDiagrams(prompt) {
  const diagrams = [];
  for (const section of prompt.split(/^### /m).slice(1)) {
    const name = /^(d\d+)\n/.exec(section)?.[1];
    const code = /<diagram id="([0-9a-f]{32})">\n([\s\S]*?)\n<\/diagram id="\1">/.exec(
      section,
    )?.[2];
    if (name === undefined || code === undefined) continue;
    diagrams.push({ name, code: code.replace(/\[([^\]"]*\([^\]"]*)\]/g, '["$1"]') });
  }
  return diagrams;
}

/**
 * 프롬프트의 diff_files 블록에 적힌 diff 파일과 원래 경로. 줄마다 `- <diff 파일> (<원래 경로>)` 꼴이다.
 * @param {string} prompt
 * @returns {Array<{ file: string, path: string }>}
 */
function listedDiffFiles(prompt) {
  const files = [];
  const blocks = prompt.matchAll(
    /<diff_files id="([0-9a-f]{32})">\n([\s\S]*?)\n<\/diff_files id="\1">/g,
  );
  for (const block of blocks) {
    for (const line of (block[2] ?? '').split('\n')) {
      const match = /^- (.+?\.diff) \((.*)\)$/.exec(line);
      if (match !== null) files.push({ file: match[1], path: match[2] });
    }
  }
  return files;
}

/**
 * 에이전트가 읽은 것으로 보이게 할 파일.
 * 리뷰어와 재리뷰는 프롬프트가 알려 준 diff 파일을 모두 읽는다 (첫 실행은 reviewerUnread 의 경로를 뺀다).
 * 기본 설정에서는 diff 가 프롬프트에 없고, 읽지 않은 파일은 보충 리뷰로 넘어간다.
 * 보충 실행은 '네가 리뷰할 변경' 이 읽게 한 diff 파일만 읽는다 (diff 가 프롬프트에 있으면 읽을 것이 없다).
 * 마무리는 지적이 가리킨 파일을 읽는다. 읽지 않고 답한 항목은 코드가 쓰지 않는다 (pipeline/coverage.ts 의 readDecisions).
 * @param {{ label: string, prompt: string, cwd: string }} request
 * @param {boolean} finalizing
 * @param {{ finalizeUnread: readonly string[], reviewerUnread: readonly string[] }} unread
 */
function readFiles(request, finalizing, unread) {
  if (!finalizing) {
    if (catchUpOf(request.label) !== null) return catchUpTargets(request.prompt).files;
    return listedDiffFiles(request.prompt)
      .filter((item) => !unread.reviewerUnread.includes(item.path))
      .map((item) => item.file);
  }
  const paths = new Set();
  for (const item of parseListed(request.prompt)) {
    const path = ruleByTitle(item.title)?.path;
    if (path !== undefined && !unread.finalizeUnread.includes(path)) {
      paths.add(join(request.cwd, path));
    }
  }
  return [...paths];
}

/** control 의 경로·이름 목록. 배열이 아니면 빈 목록. @param {unknown} value @returns {string[]} */
const listOf = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);

function create(/** @type {{ log: (message: string) => void }} */ context) {
  return {
    async check() {
      return { ok: true };
    },
    async run(/** @type {any} */ request) {
      if (request.signal.aborted) {
        return { status: 'failed', reason: 'aborted', message: '취소됐습니다.', usage: null };
      }
      const control = await readControl(request.cwd);
      const owner = catchUpOf(request.label);
      const failing =
        listOf(control.failAgents).includes(request.label) ||
        (owner !== null && listOf(control.failAgents).includes(owner)) ||
        (owner === null && listOf(control.failFirstRun).includes(request.label));
      if (failing) {
        return {
          status: 'failed',
          reason: 'error',
          message: `스모크 테스트가 ${request.label} 을 실패시켰습니다.`,
          usage: null,
        };
      }
      const reviewerUnread = listOf(control.reviewerUnread);
      const mine = owner === null ? null : catchUpTargets(request.prompt).paths;
      const output = await answer(request, (path) =>
        mine === null ? !reviewerUnread.includes(path) : mine.has(path),
      );
      if (output === null) {
        return {
          status: 'failed',
          reason: 'invalid_output',
          message: `스모크 어댑터가 모르는 출력 스키마입니다 (${request.label}).`,
          usage: null,
        };
      }
      request.onEvent({ type: 'info', message: `scripted: ${request.label}` });
      const finalizing = 'verdict' in output;
      if (finalizing && typeof control.risk === 'string') {
        output.risk = {
          ...output.risk,
          level: control.risk,
          factors: [
            { area: '스모크 control', level: control.risk, why: 'control 이 정한 단계임.' },
          ],
        };
      }
      const unread = { finalizeUnread: listOf(control.finalizeUnread), reviewerUnread };
      for (const file of readFiles(request, finalizing, unread)) {
        request.onEvent({
          type: 'tool_call',
          tool: 'Read',
          input: JSON.stringify({ file_path: file }),
        });
      }
      context.log(`scripted: ${request.label} 에 답했습니다.`);
      return { status: 'ok', output, usage: USAGE };
    },
  };
}

export default {
  apiVersion: 1,
  family: 'scripted',
  create,
};
