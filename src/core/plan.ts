import picomatch from 'picomatch';
import { isPending } from './previous.ts';
import type { AgentDefinition } from './schema/agent-def.ts';
import type {
  ChangedFile,
  ContextBundle,
  PreviousReview,
  PreviousThread,
  PullRequest,
} from './schema/bundle.ts';
import {
  normalizeLogin,
  type ReviewDepth,
  type ReviewMode,
  SEVERITY_RANK,
} from './schema/common.ts';
import { type Config, DEFAULT_IGNORE_PATHS, type KnowledgeSource } from './schema/config.ts';

/**
 * 모델을 부르기 전에 코드가 내리는 결정들: 리뷰를 돌릴지, 어떤 깊이로, 어떤 방식으로, 어떤 리뷰어로.
 * 모두 순수 함수다.
 */

// ── 게이트 ────────────────────────────────────────────────────────────────

export const SKIP_REASONS = [
  /** PR 이 열려 있지 않다. */
  'not_open',
  /** 포크에서 온 PR 이다. */
  'fork',
  /** 작성자가 gate.skipAuthors 에 있다. */
  'author',
  /** gate.skipLabels 의 라벨이 붙어 있다. */
  'label',
  /** gate.requireLabels 의 라벨이 하나도 없다. */
  'missing_label',
  /** 리뷰 대상 파일이 없다. */
  'no_reviewable_files',
  /** 리뷰 대상 파일이 gate.maxChangedFiles 보다 많다. */
  'too_many_files',
  /** 리뷰 대상 줄이 gate.maxChangedLines 보다 많다. */
  'too_many_lines',
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export type GateDecision =
  | { run: true }
  | {
      run: false;
      reason: SkipReason;
      /** 로그와 잡 요약에 쓸 한국어 설명. */
      message: string;
    };

/**
 * 변경 파일마다 리뷰 대상인지 정한다.
 *
 * - 비교할 glob: `gate.useDefaultIgnores` 가 켜져 있으면 DEFAULT_IGNORE_PATHS 를 먼저, 그다음 `gate.ignorePaths`.
 *   `gate.ignorePaths` 는 useDefaultIgnores 와 상관없이 항상 적용한다.
 * - glob 은 저장소 루트 기준 경로 전체와 비교한다. 점으로 시작하는 경로도 맞는다 (picomatch 의 dot 옵션).
 * - 맞으면 excludedBy 에 위 순서에서 처음 맞은 glob 을 넣는다. 맞지 않으면 null.
 * - 삭제된 파일(status 가 removed)도 리뷰 대상이다.
 * - 입력 순서를 지킨다.
 */
export function classifyFiles(
  files: ReadonlyArray<Omit<ChangedFile, 'excludedBy'>>,
  config: Config,
): ChangedFile[] {
  const globs = [
    ...(config.gate.useDefaultIgnores ? DEFAULT_IGNORE_PATHS : []),
    ...config.gate.ignorePaths,
  ];
  const matchers = globs.map((glob) => ({ glob, isMatch: picomatch(glob, { dot: true }) }));
  return files.map((file) => ({
    ...file,
    excludedBy: matchers.find((matcher) => matcher.isMatch(file.path))?.glob ?? null,
  }));
}

/**
 * 리뷰를 돌릴지 정한다. 위에서부터 처음 걸리는 사유로 건너뛴다. (SKIP_REASONS 의 순서)
 *
 * - 작성자와 로그인은 normalizeLogin 을 거쳐 비교한다.
 * - 라벨은 대소문자를 구분하지 않는다.
 * - 파일 수와 줄 수는 리뷰 대상 파일만 센다.
 */
export function decideGate(input: {
  pr: Pick<PullRequest, 'state' | 'isFork' | 'author' | 'labels'>;
  files: readonly ChangedFile[];
  config: Config;
}): GateDecision {
  const { pr, config } = input;
  const gate = config.gate;
  const skip = (reason: SkipReason, message: string): GateDecision => ({
    run: false,
    reason,
    message,
  });

  if (pr.state !== 'open') return skip('not_open', `PR 이 열려 있지 않습니다 (${pr.state}).`);
  if (pr.isFork) return skip('fork', '포크에서 온 PR 은 리뷰하지 않습니다.');
  const author = normalizeLogin(pr.author);
  if (gate.skipAuthors.some((login) => normalizeLogin(login) === author)) {
    return skip('author', `작성자 ${pr.author} 의 PR 은 리뷰하지 않습니다 (gate.skipAuthors).`);
  }
  const labels = new Set(pr.labels.map((label) => label.toLowerCase()));
  const skipLabel = gate.skipLabels.find((label) => labels.has(label.toLowerCase()));
  if (skipLabel !== undefined) {
    return skip('label', `라벨 ${skipLabel} 이 붙은 PR 은 리뷰하지 않습니다 (gate.skipLabels).`);
  }
  if (
    gate.requireLabels.length > 0 &&
    !gate.requireLabels.some((label) => labels.has(label.toLowerCase()))
  ) {
    return skip(
      'missing_label',
      `필요한 라벨이 없습니다: ${gate.requireLabels.join(', ')} (gate.requireLabels).`,
    );
  }
  const reviewable = reviewableFiles(input.files);
  if (reviewable.length === 0) return skip('no_reviewable_files', '리뷰할 파일이 없습니다.');
  if (reviewable.length > gate.maxChangedFiles) {
    return skip(
      'too_many_files',
      `리뷰 대상 파일이 ${reviewable.length}개로 상한 ${gate.maxChangedFiles}개를 넘습니다 (gate.maxChangedFiles).`,
    );
  }
  const lines = countLines(reviewable);
  if (lines > gate.maxChangedLines) {
    return skip(
      'too_many_lines',
      `리뷰 대상 줄이 ${lines}줄로 상한 ${gate.maxChangedLines}줄을 넘습니다 (gate.maxChangedLines).`,
    );
  }
  return { run: true };
}

/**
 * 리뷰 깊이. 리뷰 대상 줄 수가 `depth.lightMaxChangedLines` 이하이고
 * 파일 수가 `depth.lightMaxChangedFiles` 이하면 light, 아니면 standard.
 * lightMaxChangedLines 가 0 이면 항상 standard.
 */
export function decideDepth(files: readonly ChangedFile[], config: Config): ReviewDepth {
  const { lightMaxChangedLines, lightMaxChangedFiles } = config.depth;
  if (lightMaxChangedLines === 0) return 'standard';
  const reviewable = reviewableFiles(files);
  return countLines(reviewable) <= lightMaxChangedLines && reviewable.length <= lightMaxChangedFiles
    ? 'light'
    : 'standard';
}

/**
 * 리뷰 방식. requested 가 auto 면, 이 봇의 이전 리뷰가 하나라도 있을 때 rereview, 없으면 full.
 * requested 가 rereview 인데 이전 리뷰가 없으면 full 로 바꾼다 (다시 볼 지적이 없다).
 * rereview 에이전트가 꺼져 있으면 (rereviewEnabled 가 false) 항상 full 이다.
 */
export function decideMode(
  requested: 'auto' | ReviewMode,
  previousReviews: readonly PreviousReview[],
  rereviewEnabled: boolean,
): ReviewMode {
  if (requested === 'full' || !rereviewEnabled) return 'full';
  return previousReviews.length > 0 ? 'rereview' : 'full';
}

/**
 * 건너뛴 사실을 PR 에 알려야 하는지.
 *
 * 조용히 건너뛰면 작성자는 리뷰가 진행 중인지 건너뛰었는지 알 수 없다. 다음 경우에 알린다.
 * - 변경이 너무 크다 (too_many_files, too_many_lines). 리뷰를 기대했을 것이다.
 * - 사람이 직접 요청했다 (isExplicitRequest). 사유가 무엇이든 답한다.
 *
 * 그 밖의 건너뜀(봇 작성자, 건너뛰기 라벨 등)은 의도된 것이라 알리지 않는다.
 */
export function shouldAnnounceSkip(reason: SkipReason, trigger: ReviewTrigger): boolean {
  return reason === 'too_many_files' || reason === 'too_many_lines' || isExplicitRequest(trigger);
}

/** 리뷰를 일으킨 이벤트. `action` 은 페이로드의 action 이다 (없으면 null 이나 생략). */
export type ReviewTrigger = { event: string; action?: string | null };

/**
 * 사람이 이 리뷰를 직접 요청했는지. 요청한 사람은 답을 기다린다.
 * - `issue_comment`: PR 코멘트 (`/review`).
 * - `pull_request` 의 `review_requested`: 이 봇을 리뷰어로 요청했다 (Re-request review 포함).
 *   어느 리뷰어가 요청됐는지는 워크플로의 조건이 가린다. 이 봇이 아니면 워크플로가 돌지 않는다.
 * - `workflow_dispatch`: 워크플로를 손으로 실행했다.
 * PR 이 열리거나 초안에서 벗어나 자동으로 도는 리뷰는 해당하지 않는다.
 */
export function isExplicitRequest(trigger: ReviewTrigger): boolean {
  return (
    trigger.event === 'issue_comment' ||
    trigger.event === 'workflow_dispatch' ||
    (trigger.event === 'pull_request' && trigger.action === 'review_requested')
  );
}

// ── 리뷰어 계획 ───────────────────────────────────────────────────────────

export const REVIEWER_SKIP_REASONS = [
  /** 정의가 꺼져 있다. */
  'disabled',
  /** light 깊이라 상시 리뷰어만 돈다. */
  'light_depth',
  /** requiresKnowledge 인데 붙은 지식 소스가 없다. */
  'no_knowledge',
  /** 어떤 규칙에도 걸리지 않았고 오케스트레이터에 맡기지도 않았다 (activation.when 이 비어 있다). */
  'no_rule_matched',
] as const;
export type ReviewerSkipReason = (typeof REVIEWER_SKIP_REASONS)[number];

export type ReviewerPlan = {
  /** 규칙으로 실행이 확정된 리뷰어. 이름순. by 와 reason 은 ReviewerSelection 의 것이다. */
  selected: Array<{ agent: AgentDefinition; by: 'always' | 'paths' | 'labels'; reason: string }>;
  /** 오케스트레이터가 실행 여부를 정할 리뷰어 (activation.when 이 있다). 이름순. */
  candidates: AgentDefinition[];
  /** 실행하지 않는 리뷰어와 이유. 이름순. */
  skipped: Array<{ name: string; reason: ReviewerSkipReason }>;
};

/**
 * 어떤 리뷰어를 돌릴지 규칙으로 정한다. role 이 reviewer 인 정의만 본다.
 *
 * 정의마다 위에서부터 처음 맞는 것을 적용한다.
 * 1. enabled 가 false → skipped(disabled)
 * 2. requiresKnowledge 인데 knowledgeSourcesFor 가 비어 있음 → skipped(no_knowledge)
 * 3. activation.always → selected(by always, reason '')
 * 4. depth 가 light → skipped(light_depth)
 * 5. activation.paths 중 하나가 리뷰 대상 파일 하나와 맞음 → selected(by paths, reason = 처음 맞은 glob)
 * 6. activation.labels 중 하나가 PR 라벨에 있음 (대소문자 무시) → selected(by labels, reason = 그 라벨)
 * 7. activation.when 이 비어 있지 않음 (공백만 있으면 빈 것) → candidates
 * 8. 그 밖 → skipped(no_rule_matched)
 *
 * 오케스트레이터는 끌 수 없으므로 (설정을 읽을 때 막는다) 후보를 맡길 곳이 없는 경우는 없다.
 */
export function planReviewers(
  bundle: Pick<ContextBundle, 'agents' | 'files' | 'pr' | 'depth' | 'config'>,
): ReviewerPlan {
  const reviewable = reviewableFiles(bundle.files);
  const labels = new Set(bundle.pr.labels.map((label) => label.toLowerCase()));
  const plan: ReviewerPlan = { selected: [], candidates: [], skipped: [] };
  const reviewers = bundle.agents
    .filter((agent) => agent.role === 'reviewer')
    .sort((a, b) => compareText(a.name, b.name));

  for (const agent of reviewers) {
    const { activation } = agent;
    const skip = (reason: ReviewerSkipReason) => plan.skipped.push({ name: agent.name, reason });
    if (!agent.enabled) {
      skip('disabled');
      continue;
    }
    if (agent.requiresKnowledge && knowledgeSourcesFor(agent.name, bundle.config).length === 0) {
      skip('no_knowledge');
      continue;
    }
    if (activation.always) {
      plan.selected.push({ agent, by: 'always', reason: '' });
      continue;
    }
    if (bundle.depth === 'light') {
      skip('light_depth');
      continue;
    }
    const glob = activation.paths.find((pattern) =>
      reviewable.some((file) => picomatch.isMatch(file.path, pattern, { dot: true })),
    );
    if (glob !== undefined) {
      plan.selected.push({ agent, by: 'paths', reason: glob });
      continue;
    }
    const label = activation.labels.find((name) => labels.has(name.toLowerCase()));
    if (label !== undefined) {
      plan.selected.push({ agent, by: 'labels', reason: label });
      continue;
    }
    if (activation.when.trim() !== '') plan.candidates.push(agent);
    else skip('no_rule_matched');
  }
  return plan;
}

/**
 * 오케스트레이터의 선별을 반영한다. 모델이 낸 이름 중 후보에 있는 것만 받는다.
 *
 * - 후보에 없는 이름(없는 리뷰어, 꺼진 리뷰어, 시스템 역할, 이미 확정된 리뷰어)은 버린다.
 * - 같은 이름이 여러 번 나오면 처음 것(과 그 이유)만 쓴다.
 * - chosen 과 notChosen 은 모두 이름순이다. 둘을 합치면 candidates 와 같다.
 */
export function applySelection(
  candidates: readonly AgentDefinition[],
  selected: ReadonlyArray<{ name: string; reason: string }>,
): { chosen: Array<{ agent: AgentDefinition; reason: string }>; notChosen: AgentDefinition[] } {
  const reasons = new Map<string, string>();
  for (const { name, reason } of selected) {
    if (!reasons.has(name)) reasons.set(name, reason);
  }
  const sorted = [...candidates].sort((a, b) => compareText(a.name, b.name));
  const chosen: Array<{ agent: AgentDefinition; reason: string }> = [];
  const notChosen: AgentDefinition[] = [];
  for (const agent of sorted) {
    const reason = reasons.get(agent.name);
    if (reason === undefined) notChosen.push(agent);
    else chosen.push({ agent, reason });
  }
  return { chosen, notChosen };
}

/**
 * 한 에이전트에 붙는 지식 소스. `attachTo` 가 `all` 이거나 그 에이전트 이름을 포함하는 소스다.
 * 설정에 적힌 순서를 지킨다.
 */
export function knowledgeSourcesFor(agentName: string, config: Config): KnowledgeSource[] {
  return config.knowledge.sources.filter(
    (source) => source.attachTo === 'all' || source.attachTo.includes(agentName),
  );
}

// ── 이전 스레드 ───────────────────────────────────────────────────────────

/**
 * 재리뷰 에이전트에게 판정을 맡길 이전 지적. 아직 끝나지 않은 스레드다 (previous.ts 의 isPending):
 * 열려 있는 것과, 작성자가 스스로 닫은 must(버그) 스레드.
 * 심각도가 무거운 순, 같으면 경로와 줄 순이다.
 */
export function threadsToRecheck(
  threads: readonly PreviousThread[],
  prAuthor: string,
): PreviousThread[] {
  // 파일 단위 스레드와 위치를 잃은 스레드(line 이 null)는 그 파일의 줄 스레드보다 앞에 둔다.
  return threads
    .filter((thread) => isPending(thread, prAuthor))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.marker.severity] - SEVERITY_RANK[b.marker.severity] ||
        compareText(a.path, b.path) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        compareText(a.threadId, b.threadId),
    );
}

// ── 내부 ──────────────────────────────────────────────────────────────────

function reviewableFiles(files: readonly ChangedFile[]): ChangedFile[] {
  return files.filter((file) => file.excludedBy === null);
}

function countLines(files: readonly ChangedFile[]): number {
  return files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
}

/** 로캘과 상관없이 같은 결과를 내는 문자열 비교. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
