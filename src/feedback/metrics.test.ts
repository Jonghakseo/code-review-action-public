import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { Category, Severity } from '../core/schema/common.ts';
import type {
  FindingOutcome,
  FindingRecord,
  MetricRow,
  PullFeedback,
} from '../core/schema/feedback.ts';
import { buildMetricsReport, loadPullFeedbacks, renderMetricsReport } from './metrics.ts';

const NOW = new Date('2026-05-01T00:00:00Z');

// ── 보조 함수 ─────────────────────────────────────────────────────────────

let nextId = 0;

function finding(
  outcome: FindingOutcome,
  options: {
    reviewer?: string;
    category?: Category;
    severity?: Severity;
    thumbsUp?: number;
    thumbsDown?: number;
  } = {},
): FindingRecord {
  nextId += 1;
  const reviewer = options.reviewer ?? 'security';
  return {
    marker: {
      id: `f_${nextId.toString(16).padStart(12, '0')}`,
      reviewer,
      sources: [reviewer],
      severity: options.severity ?? 'should',
      category: options.category ?? 'correctness',
      verification: 'confirmed',
    },
    round: 1,
    path: 'src/a.ts',
    commentUrl: 'https://github.com/acme/web/pull/1#discussion_r1',
    createdAt: '2026-04-02T00:00:00Z',
    signals: {
      isResolved: false,
      isOutdated: false,
      resolvedBy: null,
      resolvedByBot: false,
      thumbsUp: options.thumbsUp ?? 0,
      thumbsDown: options.thumbsDown ?? 0,
      humanReplies: 0,
      rereviewStatus: null,
    },
    outcome,
    basis: 'none',
  };
}

function pull(
  findings: FindingRecord[],
  number = 1,
  createdAt = '2026-04-01T00:00:00Z',
): PullFeedback {
  return {
    schemaVersion: 1,
    collectedAt: NOW.toISOString(),
    repo: { owner: 'acme', name: 'web' },
    pr: {
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      author: 'alice',
      state: 'merged',
      createdAt,
      closedAt: null,
    },
    reviews: [],
    findings,
  };
}

function repeat(count: number, make: () => FindingRecord): FindingRecord[] {
  return Array.from({ length: count }, make);
}

function overall(findings: FindingRecord[]): MetricRow {
  return buildMetricsReport([pull(findings)], { now: NOW, since: null }).overall;
}

// ── buildMetricsReport ────────────────────────────────────────────────────

describe('buildMetricsReport', () => {
  test('반영률은 pending 을 빼고 판정된 지적 중 addressed 의 비율이다', () => {
    const row = overall([
      finding('addressed'),
      finding('dismissed'),
      finding('rejected'),
      finding('ignored'),
      finding('pending'),
      finding('pending'),
    ]);
    assert.equal(row.total, 6);
    assert.equal(row.pending, 2);
    assert.equal(row.adoptionRate, 0.25);
  });

  test('판정된 지적이 없으면 반영률은 null 이고 표본 부족이다', () => {
    const row = overall([finding('pending')]);
    assert.equal(row.adoptionRate, null);
    assert.equal(row.health, 'low_data');
  });

  test('판정된 지적이 5건 미만이면 pending 이 많아도 표본 부족이다', () => {
    const row = overall([
      ...repeat(4, () => finding('addressed')),
      ...repeat(10, () => finding('pending')),
    ]);
    assert.equal(row.health, 'low_data');
  });

  test('판정된 지적이 5건이면 판단한다', () => {
    assert.equal(overall(repeat(5, () => finding('addressed'))).health, 'healthy');
  });

  test('👎 가 3건 이상이고 👍 보다 많고 10% 이상이면 소음 많음이다', () => {
    const findings = [
      ...repeat(3, () => finding('rejected', { thumbsDown: 1 })),
      ...repeat(27, () => finding('addressed')),
    ];
    assert.equal(overall(findings).health, 'noisy');
  });

  test('👎 비율이 10% 에 못 미치면 소음 많음이 아니다', () => {
    const findings = [
      ...repeat(3, () => finding('rejected', { thumbsDown: 1 })),
      ...repeat(28, () => finding('addressed')),
    ];
    assert.equal(overall(findings).health, 'healthy');
  });

  test('👎 가 2건이면 소음 많음이 아니다', () => {
    const findings = [
      ...repeat(2, () => finding('rejected', { thumbsDown: 1 })),
      ...repeat(3, () => finding('addressed')),
    ];
    assert.equal(overall(findings).health, 'healthy');
  });

  test('👎 가 👍 보다 많지 않으면 소음 많음이 아니다', () => {
    const findings = [
      ...repeat(3, () => finding('rejected', { thumbsDown: 1 })),
      ...repeat(3, () => finding('addressed', { thumbsUp: 1 })),
    ];
    assert.equal(overall(findings).health, 'healthy');
  });

  test('반영률이 20% 이하면 반영 낮음이다', () => {
    const findings = [finding('addressed'), ...repeat(4, () => finding('ignored'))];
    assert.equal(overall(findings).adoptionRate, 0.2);
    assert.equal(overall(findings).health, 'ignored');
  });

  test('반영률이 20% 를 넘으면 양호다', () => {
    const findings = [
      ...repeat(2, () => finding('addressed')),
      ...repeat(7, () => finding('dismissed')),
    ];
    assert.equal(overall(findings).health, 'healthy');
  });

  test('묶음은 지적 수가 많은 순, 같으면 이름순이다', () => {
    const report = buildMetricsReport(
      [
        pull([
          finding('addressed', { reviewer: 'perf', severity: 'nit', category: 'performance' }),
          finding('addressed', { reviewer: 'logic', severity: 'must', category: 'security' }),
          finding('addressed', { reviewer: 'security', severity: 'must', category: 'security' }),
          finding('addressed', { reviewer: 'security', severity: 'nit', category: 'data' }),
        ]),
      ],
      { now: NOW, since: null },
    );
    assert.deepEqual(
      report.byReviewer.map((row) => [row.key, row.total]),
      [
        ['security', 2],
        ['logic', 1],
        ['perf', 1],
      ],
    );
    assert.deepEqual(
      report.byCategory.map((row) => row.key),
      ['security', 'data', 'performance'],
    );
    assert.deepEqual(
      report.bySeverity.map((row) => row.key),
      ['must', 'nit'],
    );
  });

  test('since 가 있으면 그 이후에 만든 PR 만 집계한다', () => {
    const since = new Date('2026-04-01T00:00:00Z');
    const report = buildMetricsReport(
      [
        pull([finding('addressed')], 1, '2026-03-31T23:59:59Z'),
        pull([finding('ignored')], 2, '2026-04-01T00:00:00Z'),
      ],
      { now: NOW, since },
    );
    assert.equal(report.pulls, 1);
    assert.equal(report.since, since.toISOString());
    assert.equal(report.overall.ignored, 1);
    assert.equal(report.overall.addressed, 0);
    assert.equal(report.generatedAt, NOW.toISOString());
  });

  test('👍 와 👎 는 지적마다 더한다', () => {
    const row = overall([
      finding('pending', { thumbsUp: 2 }),
      finding('pending', { thumbsDown: 1 }),
    ]);
    assert.deepEqual([row.thumbsUp, row.thumbsDown], [2, 1]);
  });
});

// ── renderMetricsReport ───────────────────────────────────────────────────

describe('renderMetricsReport', () => {
  test('요약, 표 세 개, 정의 세 줄을 쓰고 비율은 퍼센트 정수다', () => {
    const findings = [...repeat(2, () => finding('addressed')), finding('ignored')];
    const markdown = renderMetricsReport(
      buildMetricsReport([pull(findings)], { now: NOW, since: null }),
    );
    assert.match(markdown, /전체 기간 PR 1건, 지적 3건, 반영률 67%/);
    assert.match(markdown, /### 리뷰어별/);
    assert.match(markdown, /### 분류별/);
    assert.match(markdown, /### 심각도별/);
    assert.match(
      markdown,
      /\| security \| 3 \| 2 \| 0 \| 0 \| 1 \| 0 \| 0 \| 0 \| 67% \| 표본 부족 \|/,
    );
    assert.match(markdown, /pending 은 분모에 넣지 않는다/);
    assert.match(markdown, /다른 파일에서 고친 경우는 dismissed 로 잡힌다/);
    assert.match(markdown, /건강 상태:/);
  });

  test('이름에 | 가 있어도 표가 깨지지 않는다', () => {
    const report = buildMetricsReport([pull([finding('addressed')])], { now: NOW, since: null });
    const row = report.byReviewer[0];
    assert.ok(row !== undefined);
    const markdown = renderMetricsReport({ ...report, byReviewer: [{ ...row, key: 'a|b' }] });
    const line = markdown.split('\n').find((text) => text.startsWith('| a'));
    assert.equal(line?.split(/(?<!\\)\|/).length, 13);
    assert.ok(line?.includes('a\\|b'));
  });

  test('지적이 없으면 표 대신 안내를 쓴다', () => {
    const markdown = renderMetricsReport(buildMetricsReport([], { now: NOW, since: null }));
    assert.match(markdown, /반영률 -/);
    assert.match(markdown, /집계할 지적이 없습니다/);
  });
});

// ── loadPullFeedbacks ─────────────────────────────────────────────────────

describe('loadPullFeedbacks', () => {
  test('하위 디렉터리의 pr-*.json 을 읽고 형식이 맞지 않는 파일은 경고하고 건너뛴다', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'metrics-'));
    try {
      const dir = join(dataDir, 'acme', 'web');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'pr-1.json'), JSON.stringify(pull([finding('addressed')], 1)));
      await writeFile(join(dir, 'pr-2.json'), '{ 깨짐');
      await writeFile(join(dir, 'pr-3.json'), JSON.stringify({ schemaVersion: 1 }));
      await writeFile(join(dataDir, 'report.json'), '{}');

      const warnings: string[] = [];
      const pulls = await loadPullFeedbacks(dataDir, (message) => warnings.push(message));
      assert.deepEqual(
        pulls.map((entry) => entry.pr.number),
        [1],
      );
      assert.equal(warnings.length, 2);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
