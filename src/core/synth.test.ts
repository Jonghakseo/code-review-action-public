import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  makeChecks,
  makeConfig,
  makeFinalizeDecision,
  makeFinding,
  makeNormalizedFinding,
  makeThread,
  SHA_HEAD,
} from '../testing/builders.ts';
import { FINDING_LIMITS, type RawFinding, REQUIRED_CHECKS } from './schema/agent-io.ts';
import type { Anchor, FinalFinding, PreviousThread } from './schema/bundle.ts';
import type { Severity } from './schema/common.ts';
import {
  applyFinalize,
  applyLimits,
  buildFindings,
  compareFindings,
  consolidateByLocation,
  countUnconsolidated,
  type FinalizeDecision,
} from './synth.ts';

// ── 보조 함수 ─────────────────────────────────────────────────────────────

function lineAnchor(startLine: number, line = startLine, path = 'src/pay.ts'): Anchor {
  return { kind: 'line', path, side: 'RIGHT', startLine, line, match: 'exact' };
}

function fileAnchor(path = 'src/pay.ts'): Anchor {
  return { kind: 'file', path, reason: 'quote_not_found' };
}

function at(startLine: number, line = startLine, overrides: Partial<FinalFinding> = {}) {
  return makeFinding({ anchor: lineAnchor(startLine, line), ...overrides });
}

function byId(findings: readonly FinalFinding[], id: string): FinalFinding {
  const found = findings.find((finding) => finding.id === id);
  assert.ok(found, `지적 ${id} 이 결과에 없다`);
  return found;
}

function reversed<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}

function raw(overrides: Partial<RawFinding> = {}): RawFinding {
  return makeNormalizedFinding(overrides);
}

const alwaysLine = (): Anchor => lineAnchor(2);

// ── compareFindings ───────────────────────────────────────────────────────

describe('compareFindings', () => {
  test('심각도, 확인됨, 경로, 줄, ID 순으로 정렬한다', () => {
    const must = at(5, 5, { id: 'f_000000000001', severity: 'must' });
    const shouldConfirmed = at(9, 9, {
      id: 'f_000000000002',
      severity: 'should',
      verification: { status: 'confirmed', reason: '맞다', profile: 'claude' },
    });
    const shouldPathA = makeFinding({
      id: 'f_000000000004',
      severity: 'should',
      anchor: lineAnchor(9, 9, 'a.ts'),
    });
    const shouldLine3 = at(3, 3, { id: 'f_000000000006', severity: 'should' });
    const shouldLine3b = at(3, 3, { id: 'f_000000000007', severity: 'should' });
    const nit = at(1, 1, { id: 'f_000000000005', severity: 'nit' });
    const expected = [must, shouldConfirmed, shouldPathA, shouldLine3, shouldLine3b, nit];
    assert.deepEqual(
      reversed(expected)
        .sort(compareFindings)
        .map((finding) => finding.id),
      expected.map((finding) => finding.id),
    );
  });
});

// ── buildFindings ─────────────────────────────────────────────────────────

describe('buildFindings', () => {
  test('제목이 빈 지적은 discarded 로 간다', () => {
    const result = buildFindings({
      outputs: [
        {
          reviewer: 'general',
          profile: 'claude',
          family: 'claude',
          findings: [raw({ title: '  ' }), raw()],
        },
      ],
      headSha: SHA_HEAD,
      resolveAnchor: alwaysLine,
    });
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.discarded, [
      { reviewer: 'general', title: '  ', reason: '제목이 비어 있음' },
    ]);
  });

  test('같은 리뷰어가 같은 지적을 두 번 내면 하나만 남고 하나는 discarded 로 간다', () => {
    const result = buildFindings({
      outputs: [
        { reviewer: 'general', profile: 'claude', family: 'claude', findings: [raw(), raw()] },
      ],
      headSha: SHA_HEAD,
      resolveAnchor: alwaysLine,
    });
    assert.equal(result.findings.length, 1);
    assert.equal(result.discarded.length, 1);
    assert.equal(result.discarded[0]?.reviewer, 'general');
  });

  test('분류만 다른 두 지적은 ID 가 달라 둘 다 남는다', () => {
    const result = buildFindings({
      outputs: [
        {
          reviewer: 'general',
          profile: 'claude',
          family: 'claude',
          findings: [raw({ category: 'reliability' }), raw({ category: 'performance' })],
        },
      ],
      headSha: SHA_HEAD,
      resolveAnchor: alwaysLine,
    });
    assert.equal(result.findings.length, 2);
    assert.equal(result.discarded.length, 0);
  });

  test('여러 리뷰어의 지적을 처음 상태로 만들고 ID 는 모두 다르다', () => {
    const result = buildFindings({
      outputs: [
        {
          reviewer: 'general',
          profile: 'claude',
          family: 'claude',
          findings: [raw(), raw({ title: '다른 제목' })],
        },
        { reviewer: 'security', profile: 'codex', family: 'codex', findings: [raw()] },
      ],
      headSha: SHA_HEAD,
      resolveAnchor: (claim) =>
        claim.path === 'src/pay.ts' ? lineAnchor(claim.startLine) : fileAnchor(claim.path),
    });
    const ids = result.findings.map((finding) => finding.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
    const security = result.findings.find((finding) => finding.reviewer === 'security');
    assert.ok(security);
    assert.deepEqual(security.sources, ['security']);
    assert.equal(security.profile, 'codex');
    assert.equal(security.disposition, 'inline');
    assert.equal(security.dispositionReason, null);
    assert.equal(security.verification.status, 'skipped');
    assert.equal(security.checks, null);
    assert.deepEqual(security.failedChecks, []);
    assert.equal(security.originalSeverity, security.severity);
  });

  test('앵커가 none 이면 summary(unanchored), file 이면 file 로 시작한다', () => {
    const result = buildFindings({
      outputs: [
        {
          reviewer: 'general',
          profile: 'claude',
          family: 'claude',
          findings: [raw({ path: 'gone.ts' }), raw({ path: 'other.ts' })],
        },
      ],
      headSha: SHA_HEAD,
      resolveAnchor: (claim) =>
        claim.path === 'gone.ts'
          ? { kind: 'none', reason: 'file_not_in_diff' }
          : fileAnchor(claim.path),
    });
    const gone = result.findings.find((finding) => finding.claimed.path === 'gone.ts');
    const other = result.findings.find((finding) => finding.claimed.path === 'other.ts');
    assert.equal(gone?.disposition, 'summary');
    assert.equal(gone?.dispositionReason, 'unanchored');
    assert.equal(other?.disposition, 'file');
    assert.equal(other?.dispositionReason, null);
  });

  test('출력 순서를 바꿔도 결과의 지적 목록은 같다', () => {
    const outputs = [
      {
        reviewer: 'general',
        profile: 'claude',
        family: 'claude',
        findings: [raw({ severity: 'nit' }), raw({ title: 'B' })],
      },
      { reviewer: 'security', profile: 'codex', family: 'codex', findings: [raw()] },
    ];
    const a = buildFindings({ outputs, headSha: SHA_HEAD, resolveAnchor: alwaysLine });
    const b = buildFindings({
      outputs: reversed(outputs),
      headSha: SHA_HEAD,
      resolveAnchor: alwaysLine,
    });
    assert.deepEqual(a.findings, b.findings);
  });
});

// ── applyFinalize ─────────────────────────────────────────────────────────

describe('applyFinalize', () => {
  const ID1 = 'f_000000000a01';
  const ID2 = 'f_000000000a02';
  const ID3 = 'f_000000000a03';
  const EXISTING = 'f_0000000000ee';

  function findings(): FinalFinding[] {
    return [
      at(2, 2, { id: ID1, reviewer: 'general', sources: ['general'] }),
      at(2, 3, { id: ID2, reviewer: 'security', sources: ['security'] }),
      at(8, 8, { id: ID3, reviewer: 'concurrency', sources: ['concurrency'], severity: 'should' }),
    ];
  }

  function finalize(
    decisions: FinalizeDecision[],
    input: FinalFinding[] = findings(),
    existing: Array<[string, Severity]> = [[EXISTING, 'must']],
  ): FinalFinding[] {
    return applyFinalize({
      findings: input,
      decisions,
      existing: new Map(existing),
      profile: 'codex',
    });
  }

  test('체크리스트를 모두 통과하면 confirmed 이고 체크, 근거, 프로필이 채워진다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID1], note: '  호출부를 읽었다. \n' })]);
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'inline');
    assert.deepEqual(one.verification, {
      status: 'confirmed',
      reason: '호출부를 읽었다.',
      profile: 'codex',
    });
    assert.deepEqual(one.checks, makeChecks());
    assert.deepEqual(one.failedChecks, []);
    assert.equal(one.severity, 'must');
  });

  test('note 가 비어 있으면 근거는 null 이다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID1], note: '   ' })]);
    assert.equal(byId(out, ID1).verification.reason, null);
  });

  test('첫 ID 가 대표이고 나머지 ID 중 모르는 것은 뺀다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID2, 'f_ffffffffffff', ID1] })]);
    assert.equal(byId(out, ID2).verification.status, 'confirmed');
    assert.equal(byId(out, ID1).dispositionReason, 'duplicate');
    assert.equal(byId(out, ID1).duplicateOf, ID2);
  });

  test('첫 ID 를 모르면 항목을 통째로 버리고 아무 지적도 바꾸지 않는다', () => {
    // 항목의 체크와 글은 첫 ID 의 지적을 두고 쓴 것이다. 다른 지적에 옮겨 붙이지 않는다.
    const input = findings();
    for (const ids of [['f_ffffffffffff'], ['f_ffffffffffff', ID2, ID1]]) {
      const out = finalize([makeFinalizeDecision({ ids })], input);
      assert.deepEqual(out, [...input].sort(compareFindings));
    }
  });

  test('첫 ID 를 앞 항목이 이미 다뤘으면 항목을 통째로 버리고 나머지 지적은 다뤄지지 않은 채 남는다', () => {
    const input = [
      at(2, 2, { id: ID1 }),
      at(2, 3, {
        id: ID2,
        reviewer: 'security',
        sources: ['security'],
        suggestion: 'const b = 4;',
        suggestionCommittable: true,
      }),
    ];
    const out = finalize(
      [
        makeFinalizeDecision({ ids: [ID1], severity: 'nit' }),
        makeFinalizeDecision({ ids: [ID1, ID2], severity: 'must', suggestionOk: false }),
      ],
      input,
    );
    const one = byId(out, ID1);
    assert.equal(one.severity, 'nit');
    assert.deepEqual(one.sources, ['general']);
    assert.deepEqual(byId(out, ID2), byId(input, ID2));
    assert.equal(byId(out, ID2).verification.status, 'skipped');
    assert.equal(byId(out, ID2).suggestion, 'const b = 4;');
  });

  test('나머지 ID 중 앞 항목이 이미 다룬 것은 뺀다', () => {
    const out = finalize([
      makeFinalizeDecision({ ids: [ID1], severity: 'nit' }),
      makeFinalizeDecision({ ids: [ID2, ID1] }),
    ]);
    assert.equal(byId(out, ID1).disposition, 'inline');
    assert.equal(byId(out, ID1).severity, 'nit');
    assert.deepEqual(byId(out, ID2).sources, ['security']);
  });

  test('대표가 아닌 지적은 duplicate 로 버리고 대표의 sources 에 리뷰어를 더한다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID1, ID3, ID2] })]);
    const rep = byId(out, ID1);
    assert.deepEqual(rep.sources, ['general', 'concurrency', 'security']);
    for (const id of [ID2, ID3]) {
      const other = byId(out, id);
      assert.equal(other.disposition, 'dropped');
      assert.equal(other.dispositionReason, 'duplicate');
      assert.equal(other.duplicateOf, ID1);
      assert.equal(other.verification.status, 'not_required');
      assert.equal(other.checks, null);
    }
  });

  test('sources 는 대표의 리뷰어가 맨 앞이고 나머지는 이름순, 중복 없이 합친다', () => {
    const input = [
      at(2, 2, { id: ID1, reviewer: 'general', sources: ['general', 'zeta'] }),
      at(2, 2, { id: ID2, reviewer: 'general', sources: ['general'] }),
      at(2, 2, { id: ID3, reviewer: 'alpha', sources: ['alpha'] }),
    ];
    const out = finalize([makeFinalizeDecision({ ids: [ID1, ID2, ID3] })], input);
    assert.deepEqual(byId(out, ID1).sources, ['general', 'alpha', 'zeta']);
  });

  test('이미 달린 스레드와 같은 문제면 체크리스트와 상관없이 duplicate_existing 으로 버린다', () => {
    const checks = makeChecks({ codeMatches: false });
    const out = finalize([makeFinalizeDecision({ ids: [ID1], duplicateOf: EXISTING, checks })]);
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'dropped');
    assert.equal(one.dispositionReason, 'duplicate_existing');
    assert.equal(one.duplicateOf, EXISTING);
    assert.equal(one.verification.status, 'not_required');
    assert.equal(one.verification.profile, 'codex');
    assert.deepEqual(one.checks, checks);
    assert.deepEqual(one.failedChecks, []);
  });

  test('더 가벼운 기존 스레드를 duplicateOf 로 대면 무시하고 새로 단다', () => {
    // 닫힌 nit 스레드의 "중복"으로 새 버그가 사라지면 안 된다.
    const out = finalize(
      [makeFinalizeDecision({ ids: [ID1], duplicateOf: EXISTING })],
      findings(),
      [[EXISTING, 'nit']],
    );
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'inline');
    assert.equal(one.duplicateOf, null);
    assert.equal(one.severity, 'must');
    assert.equal(one.verification.status, 'confirmed');
  });

  test('같거나 더 무거운 기존 스레드를 duplicateOf 로 대면 버린다', () => {
    for (const thread of ['must', 'should'] as const) {
      const out = finalize(
        [makeFinalizeDecision({ ids: [ID3], severity: 'should', duplicateOf: EXISTING })],
        findings(),
        [[EXISTING, thread]],
      );
      assert.equal(byId(out, ID3).dispositionReason, 'duplicate_existing', thread);
    }
  });

  test('경로를 확인하지 못해 should 로 내려간 지적은 should 스레드의 중복으로 버린다', () => {
    const out = finalize(
      [
        makeFinalizeDecision({
          ids: [ID1],
          severity: 'must',
          checks: makeChecks({ pathTraced: false }),
          duplicateOf: EXISTING,
        }),
      ],
      findings(),
      [[EXISTING, 'should']],
    );
    assert.equal(byId(out, ID1).dispositionReason, 'duplicate_existing');
    assert.equal(byId(out, ID1).duplicateOf, EXISTING);
  });

  test('기존 스레드에 없는 duplicateOf 는 모델이 지어낸 것으로 보고 무시한다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID1], duplicateOf: 'f_0123456789ab' })]);
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'inline');
    assert.equal(one.duplicateOf, null);
    assert.equal(one.verification.status, 'confirmed');
  });

  test('같은 리뷰의 지적 ID 를 duplicateOf 로 대도 기존 스레드가 아니면 무시한다', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID1], duplicateOf: ID2 })]);
    assert.equal(byId(out, ID1).verification.status, 'confirmed');
  });

  for (const check of REQUIRED_CHECKS) {
    test(`필수 체크 ${check} 가 거짓이면 check_failed 로 버리고 refuted 로 남긴다`, () => {
      const checks = makeChecks({ [check]: false });
      const out = finalize([makeFinalizeDecision({ ids: [ID1], checks, note: '막는 곳이 있다.' })]);
      const one = byId(out, ID1);
      assert.equal(one.disposition, 'dropped');
      assert.equal(one.dispositionReason, 'check_failed');
      assert.equal(one.duplicateOf, null);
      assert.equal(one.verification.status, 'refuted');
      assert.equal(one.verification.reason, '막는 곳이 있다.');
      assert.deepEqual(one.failedChecks, [check]);
      assert.deepEqual(one.checks, checks);
    });
  }

  test('필수 체크가 여럿 거짓이면 failedChecks 는 FINDING_CHECKS 순이고 pathTraced 는 넣지 않는다', () => {
    const checks = makeChecks({ unintended: false, codeMatches: false, pathTraced: false });
    const out = finalize([makeFinalizeDecision({ ids: [ID1], checks })]);
    assert.deepEqual(byId(out, ID1).failedChecks, ['codeMatches', 'unintended']);
  });

  test('pathTraced 가 거짓인 must 는 should 로 낮추고 failedChecks 에 남긴다', () => {
    const checks = makeChecks({ pathTraced: false });
    const out = finalize([makeFinalizeDecision({ ids: [ID1], severity: 'must', checks })]);
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'inline');
    assert.equal(one.severity, 'should');
    assert.equal(one.originalSeverity, 'must');
    assert.equal(one.verification.status, 'confirmed');
    assert.deepEqual(one.failedChecks, ['pathTraced']);
  });

  test('pathTraced 가 거짓이어도 should 와 nit 은 그대로다', () => {
    const checks = makeChecks({ pathTraced: false });
    for (const severity of ['should', 'nit'] as const) {
      const out = finalize([makeFinalizeDecision({ ids: [ID1], severity, checks })]);
      assert.equal(byId(out, ID1).severity, severity);
      assert.deepEqual(byId(out, ID1).failedChecks, []);
    }
  });

  test('오케스트레이터는 분류를 올릴 수 있다 (originalSeverity 는 그대로)', () => {
    const out = finalize([makeFinalizeDecision({ ids: [ID3], severity: 'must' })]);
    const three = byId(out, ID3);
    assert.equal(three.severity, 'must');
    assert.equal(three.originalSeverity, 'should');
  });

  test('제목과 본문을 고쳐 쓰면 바꾸고 정규화와 같은 규칙으로 다듬어 자른다', () => {
    const out = finalize([
      makeFinalizeDecision({
        ids: [ID1],
        title: '  새\n제목  ',
        body: `\n${'가'.repeat(FINDING_LIMITS.bodyChars + 10)}\n`,
      }),
    ]);
    const one = byId(out, ID1);
    assert.equal(one.title, '새 제목');
    assert.equal(one.body.length, FINDING_LIMITS.bodyChars);
    assert.ok(one.body.endsWith('…'));

    const long = finalize([
      makeFinalizeDecision({ ids: [ID1], title: '제'.repeat(FINDING_LIMITS.titleChars + 5) }),
    ]);
    assert.equal(byId(long, ID1).title.length, FINDING_LIMITS.titleChars);
  });

  test('null 이거나 다듬은 뒤 빈 제목·본문은 바꾸지 않는다', () => {
    const original = byId(findings(), ID1);
    for (const [title, body] of [
      [null, null],
      ['  \n ', '\n\n'],
    ] as const) {
      const one = byId(finalize([makeFinalizeDecision({ ids: [ID1], title, body })]), ID1);
      assert.equal(one.title, original.title);
      assert.equal(one.body, original.body);
    }
  });

  test('suggestionOk 가 false 면 제안 코드를 빼고, true 면 그대로 둔다', () => {
    const input = [
      at(2, 2, {
        id: ID1,
        suggestion: 'const b = 4;',
        suggestionCommittable: true,
      }),
    ];
    const rejected = byId(
      finalize([makeFinalizeDecision({ ids: [ID1], suggestionOk: false })], input),
      ID1,
    );
    assert.equal(rejected.suggestion, null);
    assert.equal(rejected.suggestionCommittable, false);
    const kept = byId(finalize([makeFinalizeDecision({ ids: [ID1] })], input), ID1);
    assert.equal(kept.suggestion, 'const b = 4;');
    assert.equal(kept.suggestionCommittable, true);
  });

  test('어느 항목도 다루지 않은 지적은 그대로 둔다 (skipped)', () => {
    const input = findings();
    const out = finalize([makeFinalizeDecision({ ids: [ID1] })], input);
    assert.deepEqual(byId(out, ID3), byId(input, ID3));
    assert.equal(byId(out, ID3).verification.status, 'skipped');
    assert.equal(countUnconsolidated(out), 2);
  });

  test('결과는 compareFindings 순이고 입력을 바꾸지 않는다', () => {
    const input = findings();
    const snapshot = structuredClone(input);
    const out = finalize(
      [
        makeFinalizeDecision({ ids: [ID3], severity: 'must' }),
        makeFinalizeDecision({ ids: [ID2], severity: 'nit' }),
      ],
      reversed(input),
    );
    assert.deepEqual(input, snapshot);
    assert.deepEqual(
      out.map((finding) => finding.id),
      [...out].sort(compareFindings).map((finding) => finding.id),
    );
    // 확인된 must(ID3)가 확인되지 않은 must(ID1)보다 앞이다.
    assert.deepEqual(
      out.map((finding) => finding.id),
      [ID3, ID1, ID2],
    );
  });
});

// ── consolidateByLocation ─────────────────────────────────────────────────

describe('consolidateByLocation', () => {
  const ID1 = 'f_000000000c01';
  const ID2 = 'f_000000000c02';
  const ID3 = 'f_000000000c03';
  const THREAD = 'f_0000000000e1';

  function thread(overrides: Partial<PreviousThread> = {}, severity: Severity = 'must') {
    const base = makeThread(overrides);
    return { ...base, marker: { ...base.marker, id: THREAD, severity } };
  }

  test('기존 줄 스레드와 줄이 겹치고 더 무겁지 않으면 duplicate_existing 으로 버린다', () => {
    // 스레드는 [1, 3], 지적은 [3, 4] 다. 한 줄만 겹쳐도 겹친다.
    const out = consolidateByLocation(
      [at(3, 4, { id: ID1, severity: 'should' })],
      [thread({ startLine: 1, line: 3 })],
    );
    const one = byId(out, ID1);
    assert.equal(one.disposition, 'dropped');
    assert.equal(one.dispositionReason, 'duplicate_existing');
    assert.equal(one.duplicateOf, THREAD);
    assert.equal(one.verification.status, 'skipped');
  });

  test('기존 스레드보다 무거운 지적, 겹치지 않는 지적은 남긴다', () => {
    const findings = [
      at(2, 2, { id: ID1, severity: 'must' }),
      at(5, 6, { id: ID2, severity: 'nit' }),
    ];
    const out = consolidateByLocation(findings, [thread({ line: 2 }, 'should')]);
    assert.deepEqual(
      out.map((finding) => finding.disposition),
      ['inline', 'inline'],
    );
  });

  test('경로나 쪽이 다른 스레드, 파일 스레드, 위치를 잃은 스레드와는 견주지 않는다', () => {
    const threads = [
      thread({ path: 'src/other.ts' }),
      thread({ side: 'LEFT' }),
      thread({ subject: 'file', line: null }),
      thread({ line: null, isOutdated: true }),
    ];
    const out = consolidateByLocation([at(2, 2, { id: ID1 })], threads);
    assert.equal(byId(out, ID1).disposition, 'inline');
  });

  test('겹치는 스레드가 여럿이면 threads 순서로 첫 스레드를 가리킨다', () => {
    const first = { ...thread(), marker: { ...thread().marker, id: 'f_0000000000f1' } };
    const out = consolidateByLocation([at(2, 2, { id: ID1 })], [first, thread()]);
    assert.equal(byId(out, ID1).duplicateOf, 'f_0000000000f1');
  });

  test('서로 겹치는 지적은 compareFindings 순으로 앞선 대표에 묶고 sources 를 합친다', () => {
    const findings = [
      at(3, 4, { id: ID2, reviewer: 'security', sources: ['security'], severity: 'should' }),
      at(2, 3, { id: ID1, reviewer: 'general', sources: ['general'], severity: 'must' }),
    ];
    const out = consolidateByLocation(findings, []);
    const rep = byId(out, ID1);
    assert.equal(rep.disposition, 'inline');
    assert.deepEqual(rep.sources, ['general', 'security']);
    const other = byId(out, ID2);
    assert.equal(other.disposition, 'dropped');
    assert.equal(other.dispositionReason, 'duplicate');
    assert.equal(other.duplicateOf, ID1);
    assert.equal(other.verification.status, 'skipped');
  });

  test('대표끼리만 견준다: 묶인 지적과만 겹치는 지적은 새 대표가 된다', () => {
    const findings = [
      at(1, 3, { id: ID1 }),
      at(3, 5, { id: ID2, reviewer: 'security', sources: ['security'] }),
      at(5, 7, { id: ID3, reviewer: 'ui', sources: ['ui'] }),
    ];
    const out = consolidateByLocation(findings, []);
    assert.equal(byId(out, ID2).duplicateOf, ID1);
    assert.equal(byId(out, ID3).disposition, 'inline');
    assert.deepEqual(byId(out, ID1).sources, ['general', 'security']);
  });

  test('쪽이나 경로가 다르면 줄이 같아도 묶지 않는다', () => {
    const left: Anchor = {
      kind: 'line',
      path: 'src/pay.ts',
      side: 'LEFT',
      startLine: 2,
      line: 2,
      match: 'exact',
    };
    const findings = [
      at(2, 2, { id: ID1 }),
      makeFinding({ id: ID2, anchor: left }),
      makeFinding({ id: ID3, anchor: lineAnchor(2, 2, 'src/other.ts') }),
    ];
    const out = consolidateByLocation(findings, []);
    assert.ok(out.every((finding) => finding.disposition === 'inline'));
  });

  test('줄 앵커가 아닌 지적은 건드리지 않고 결과는 compareFindings 순이다', () => {
    const findings = [
      makeFinding({ id: ID1, anchor: fileAnchor(), disposition: 'file' }),
      makeFinding({
        id: ID2,
        anchor: { kind: 'none', reason: 'quote_not_found' },
        disposition: 'summary',
        dispositionReason: 'unanchored',
      }),
      at(2, 2, { id: ID3, severity: 'nit' }),
    ];
    const snapshot = structuredClone(findings);
    const out = consolidateByLocation(findings, [
      thread({ path: 'src/pay.ts', subject: 'file', line: null }),
    ]);
    assert.deepEqual(findings, snapshot);
    assert.deepEqual(byId(out, ID1), findings[0]);
    assert.deepEqual(byId(out, ID2), findings[1]);
    assert.deepEqual(
      out.map((finding) => finding.id),
      [...findings].sort(compareFindings).map((finding) => finding.id),
    );
  });
});

describe('countUnconsolidated', () => {
  test('버려지지 않았고 skipped 인 지적만 센다', () => {
    const out = [
      makeFinding(),
      makeFinding({ disposition: 'summary', dispositionReason: 'unanchored' }),
      makeFinding({ disposition: 'dropped', dispositionReason: 'duplicate' }),
      makeFinding({ verification: { status: 'confirmed', reason: null, profile: 'claude' } }),
    ];
    assert.equal(countUnconsolidated(out), 2);
    assert.equal(countUnconsolidated([]), 0);
  });
});

// ── applyLimits ───────────────────────────────────────────────────────────

describe('applyLimits', () => {
  test('nit 상한은 앵커가 없는 nit 도 세고 넘친 인라인 nit 은 summary(cap) 로 내린다', () => {
    const summaryNit = makeFinding({
      severity: 'nit',
      anchor: { kind: 'none', reason: 'file_not_in_diff' },
      claimed: { path: 'a.ts', side: 'new', startLine: 1, endLine: 1, quote: 'x' },
      disposition: 'summary',
      dispositionReason: 'unanchored',
    });
    const inline1 = at(2, 2, { severity: 'nit' });
    const inline2 = at(4, 4, { severity: 'nit' });
    const out = applyLimits([inline2, inline1, summaryNit], makeConfig({ limits: { maxNit: 2 } }));
    assert.equal(byId(out, summaryNit.id).dispositionReason, 'unanchored');
    assert.equal(byId(out, inline1.id).disposition, 'inline');
    assert.equal(byId(out, inline2.id).disposition, 'summary');
    assert.equal(byId(out, inline2.id).dispositionReason, 'cap');
  });

  test('전체 상한은 must 가 먼저 자리를 차지하고 넘친 것은 summary(cap) 로 내린다', () => {
    const should = at(2, 2, { severity: 'should' });
    const must = makeFinding({
      severity: 'must',
      anchor: fileAnchor(),
      disposition: 'file',
    });
    const unanchored = makeFinding({
      severity: 'must',
      anchor: { kind: 'none', reason: 'file_not_in_diff' },
      disposition: 'summary',
      dispositionReason: 'unanchored',
    });
    const dropped = at(9, 9, {
      severity: 'must',
      disposition: 'dropped',
      dispositionReason: 'check_failed',
    });
    const out = applyLimits(
      [should, must, unanchored, dropped],
      makeConfig({ limits: { maxInlineComments: 1 } }),
    );
    assert.equal(byId(out, must.id).disposition, 'file');
    assert.equal(byId(out, should.id).disposition, 'summary');
    assert.equal(byId(out, should.id).dispositionReason, 'cap');
    assert.equal(byId(out, unanchored.id).dispositionReason, 'unanchored');
    assert.deepEqual(byId(out, dropped.id), dropped);
    assert.equal(out.length, 4);
  });

  test('확인된 지적이 확인되지 않은 같은 심각도의 지적보다 먼저 자리를 차지한다', () => {
    const unchecked = at(2, 2, { severity: 'should' });
    const confirmed = at(9, 9, {
      severity: 'should',
      verification: { status: 'confirmed', reason: null, profile: 'claude' },
    });
    const out = applyLimits(
      [unchecked, confirmed],
      makeConfig({ limits: { maxInlineComments: 1 } }),
    );
    assert.equal(byId(out, confirmed.id).disposition, 'inline');
    assert.equal(byId(out, unchecked.id).dispositionReason, 'cap');
  });

  test('maxInlineComments 가 0 이면 전부 summary 다', () => {
    const findings = [at(2), makeFinding({ anchor: fileAnchor(), disposition: 'file' })];
    const out = applyLimits(findings, makeConfig({ limits: { maxInlineComments: 0 } }));
    assert.ok(out.every((finding) => finding.disposition === 'summary'));
  });
});
