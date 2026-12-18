import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  FEEDBACK_SCHEMA_VERSION,
  type FindingRecord,
  type HealthState,
  type MetricRow,
  type MetricsReport,
  type PullFeedback,
  PullFeedbackSchema,
} from '../core/schema/feedback.ts';

/*
 * 건강 상태의 임계값. Kodus 의 값을 시작점으로 쓴다.
 * 출처: kodustech/kodus-ai 의 kody-rules-health.helper.ts
 */
/** 판정된 지적(pending 제외)이 이보다 적으면 판단하지 않는다. */
const MIN_JUDGED = 5;
/** noisy: 👎 가 이 수 이상이고, 👍 보다 많고, 전체 대비 비율이 아래 값 이상. */
const NOISY_MIN_THUMBS_DOWN = 3;
const NOISY_MIN_THUMBS_DOWN_RATIO = 0.1;
/** ignored: 반영률이 이 값 이하. */
const IGNORED_MAX_ADOPTION = 0.2;

const OVERALL_KEY = '전체';

export function buildMetricsReport(
  pulls: readonly PullFeedback[],
  options: { now: Date; since: Date | null },
): MetricsReport {
  const { since } = options;
  const included =
    since === null
      ? pulls
      : pulls.filter((pull) => Date.parse(pull.pr.createdAt) >= since.getTime());
  const findings = included.flatMap((pull) => pull.findings);

  return {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    generatedAt: options.now.toISOString(),
    pulls: included.length,
    since: since === null ? null : since.toISOString(),
    overall: buildRow(OVERALL_KEY, findings),
    byReviewer: groupRows(findings, (finding) => finding.marker.reviewer),
    byCategory: groupRows(findings, (finding) => finding.marker.category),
    bySeverity: groupRows(findings, (finding) => finding.marker.severity),
  };
}

function groupRows(
  findings: readonly FindingRecord[],
  keyOf: (finding: FindingRecord) => string,
): MetricRow[] {
  const groups = Map.groupBy(findings, keyOf);
  return [...groups]
    .map(([key, group]) => buildRow(key, group))
    .sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function buildRow(key: string, findings: readonly FindingRecord[]): MetricRow {
  const count = (outcome: FindingRecord['outcome']) =>
    findings.filter((finding) => finding.outcome === outcome).length;
  const sum = (pick: (finding: FindingRecord) => number) =>
    findings.reduce((total, finding) => total + pick(finding), 0);

  const counts = {
    total: findings.length,
    addressed: count('addressed'),
    dismissed: count('dismissed'),
    rejected: count('rejected'),
    ignored: count('ignored'),
    pending: count('pending'),
    thumbsUp: sum((finding) => finding.signals.thumbsUp),
    thumbsDown: sum((finding) => finding.signals.thumbsDown),
  };
  const judged = counts.addressed + counts.dismissed + counts.rejected + counts.ignored;
  const adoptionRate = judged === 0 ? null : counts.addressed / judged;
  return { key, ...counts, adoptionRate, health: healthOf(counts, judged, adoptionRate) };
}

function healthOf(
  counts: { total: number; thumbsUp: number; thumbsDown: number },
  judged: number,
  adoptionRate: number | null,
): HealthState {
  if (judged < MIN_JUDGED || adoptionRate === null) return 'low_data';
  if (
    counts.thumbsDown >= NOISY_MIN_THUMBS_DOWN &&
    counts.thumbsDown > counts.thumbsUp &&
    counts.thumbsDown / counts.total >= NOISY_MIN_THUMBS_DOWN_RATIO
  ) {
    return 'noisy';
  }
  if (adoptionRate <= IGNORED_MAX_ADOPTION) return 'ignored';
  return 'healthy';
}

// ── 렌더 ──────────────────────────────────────────────────────────────────

const HEALTH_LABELS: Readonly<Record<HealthState, string>> = {
  low_data: '표본 부족',
  noisy: '소음 많음',
  ignored: '반영 낮음',
  healthy: '양호',
};

export function renderMetricsReport(report: MetricsReport): string {
  const { overall } = report;
  const period = report.since === null ? '전체 기간' : `${report.since.slice(0, 10)} 이후`;
  const lines = [
    '## 리뷰 피드백 지표',
    '',
    `${period} PR ${report.pulls}건, 지적 ${overall.total}건, 반영률 ${percent(overall.adoptionRate)}, ` +
      `👍 ${overall.thumbsUp} 👎 ${overall.thumbsDown}, 상태 ${HEALTH_LABELS[overall.health]}.`,
    '',
    ...renderTable('리뷰어', report.byReviewer),
    ...renderTable('분류', report.byCategory),
    ...renderTable('심각도', report.bySeverity),
    '- 반영률은 addressed / (addressed + dismissed + rejected + ignored) 다. pending 은 분모에 넣지 않는다.',
    '- 다른 파일에서 고친 경우는 dismissed 로 잡힌다. 재리뷰의 판정이 있으면 그것이 바로잡는다.',
    `- 건강 상태: 판정된 지적 ${MIN_JUDGED}건 미만이면 표본 부족, ` +
      `👎 ${NOISY_MIN_THUMBS_DOWN}건 이상이면서 👍 보다 많고 ${NOISY_MIN_THUMBS_DOWN_RATIO * 100}% 이상이면 소음 많음, ` +
      `반영률 ${IGNORED_MAX_ADOPTION * 100}% 이하면 반영 낮음이다.`,
    '',
  ];
  return lines.join('\n');
}

function renderTable(title: string, rows: readonly MetricRow[]): string[] {
  if (rows.length === 0) return [`### ${title}별`, '', '집계할 지적이 없습니다.', ''];
  return [
    `### ${title}별`,
    '',
    `| ${title} | 지적 | 반영 | 기각 | 거부 | 무시 | 대기 | 👍 | 👎 | 반영률 | 상태 |`,
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...rows.map(
      (row) =>
        `| ${escapeCell(row.key)} | ${row.total} | ${row.addressed} | ${row.dismissed} | ${row.rejected} | ` +
        `${row.ignored} | ${row.pending} | ${row.thumbsUp} | ${row.thumbsDown} | ` +
        `${percent(row.adoptionRate)} | ${HEALTH_LABELS[row.health]} |`,
    ),
    '',
  ];
}

function percent(rate: number | null): string {
  return rate === null ? '-' : `${Math.round(rate * 100)}%`;
}

function escapeCell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// ── 읽기 ──────────────────────────────────────────────────────────────────

const FEEDBACK_FILE = /^pr-\d+\.json$/;

/** dataDir 아래의 pr-*.json 을 모두 읽어 스키마로 검증한다. 맞지 않는 파일은 경고하고 건너뛴다. */
export async function loadPullFeedbacks(
  dataDir: string,
  warn: (message: string) => void,
): Promise<PullFeedback[]> {
  const paths = (await readdir(dataDir, { recursive: true }))
    .filter((path) => FEEDBACK_FILE.test(basename(path)))
    .sort();
  const pulls: PullFeedback[] = [];
  for (const path of paths) {
    const text = await readFile(join(dataDir, path), 'utf8');
    const parsed = PullFeedbackSchema.safeParse(parseJson(text));
    if (parsed.success) pulls.push(parsed.data);
    else warn(`피드백 파일 ${path} 이 형식에 맞지 않아 건너뜁니다.`);
  }
  return pulls;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
