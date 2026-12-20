import type { AgentDefinition } from '../core/schema/agent-def.ts';
import { roleOfAgent } from '../core/schema/agent-def.ts';
import type {
  FinalizeOutput,
  FindingChecks,
  NormalizedFinding,
  RawRisk,
} from '../core/schema/agent-io.ts';
import {
  BUNDLE_SCHEMA_VERSION,
  type ChangedFile,
  type ContextBundle,
  type FinalFinding,
  type PreviousReview,
  type PreviousThread,
  type PullRequest,
  type ResultBundle,
} from '../core/schema/bundle.ts';
import {
  BUILTIN_BACKEND_PROFILES,
  BUILTIN_DEFAULT_CHAIN,
  type Config,
  type ConfigInput,
  ConfigSchema,
} from '../core/schema/config.ts';

/**
 * 테스트용 빌더. 스키마에 맞는 기본값을 만들고, 테스트가 관심 있는 필드만 덮어쓴다.
 * 테스트 파일에서만 가져다 쓴다.
 */

export const SHA_BASE = 'b'.repeat(40);
export const SHA_HEAD = 'a'.repeat(40);
export const SHA_MERGE_BASE = 'c'.repeat(40);

/** 기본값이 채워지고 내장 프로필·체인이 들어간 설정. loadConfig 가 돌려주는 것과 같은 모양이다. */
export function makeConfig(input: ConfigInput = {}): Config {
  const config = ConfigSchema.parse(input);
  return {
    ...config,
    backends: { ...BUILTIN_BACKEND_PROFILES, ...config.backends },
    chains: { default: [...BUILTIN_DEFAULT_CHAIN], ...config.chains },
  };
}

export function makeAgent(name: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  const role = roleOfAgent(name);
  return {
    name,
    role,
    source: 'builtin',
    description: `${name} 리뷰어`,
    activation: {
      always: false,
      paths: [],
      labels: [],
      when: role === 'reviewer' ? `${name} 의 관점이 필요한 변경이 있을 때` : '',
    },
    profiles: [...BUILTIN_DEFAULT_CHAIN],
    exec: 'none',
    network: false,
    timeoutMinutes: 10,
    maxTurns: 60,
    requiresKnowledge: false,
    enabled: true,
    instructions: `${name} 의 역할 지침.`,
    ...overrides,
  };
}

/** 시스템 역할 세 개와 상시 리뷰어 `general` 하나. */
export function makeDefaultAgents(): AgentDefinition[] {
  return [
    makeAgent('general', { activation: { always: true, paths: [], labels: [], when: '' } }),
    makeAgent('orchestrator'),
    makeAgent('rereview'),
    makeAgent('meta-review'),
  ];
}

export function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    nodeId: 'PR_node7',
    url: 'https://github.com/acme/app/pull/7',
    title: '결제 재시도 로직 추가',
    body: '## Intent\n결제 실패 시 최대 3회 재시도한다.',
    author: 'alice',
    labels: [],
    draft: false,
    state: 'open',
    baseRef: 'main',
    baseSha: SHA_BASE,
    headRef: 'feature/retry',
    headSha: SHA_HEAD,
    mergeBaseSha: SHA_MERGE_BASE,
    isFork: false,
    ...overrides,
  };
}

/**
 * 변경 파일. patch 를 주지 않으면 한 줄을 고친 hunk 를 넣는다.
 * 추가·삭제 줄 수는 patch 에서 센다.
 */
export function makeChangedFile(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  const patch =
    overrides.patch === undefined
      ? '@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;'
      : overrides.patch;
  const lines = patch === null ? [] : patch.split('\n');
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: lines.filter((line) => line.startsWith('+')).length,
    deletions: lines.filter((line) => line.startsWith('-')).length,
    excludedBy: null,
    ...overrides,
    patch,
  };
}

export function makeContextBundle(overrides: Partial<ContextBundle> = {}): ContextBundle {
  return {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    createdAt: '2026-12-07T00:00:00.000Z',
    repo: { owner: 'acme', name: 'app' },
    pr: makePullRequest(),
    mode: 'full',
    depth: 'standard',
    round: 1,
    trigger: { event: 'pull_request', action: 'opened', actor: 'alice' },
    files: [makeChangedFile('src/pay.ts')],
    previous: { reviews: [], threads: [], incremental: null },
    staleness: null,
    botLogins: ['github-actions'],
    config: makeConfig(),
    agents: makeDefaultAgents(),
    knowledgeDocuments: [],
    repoDir: '/repo',
    trustedConfigDir: null,
    ...overrides,
  };
}

export function makeNormalizedFinding(
  overrides: Partial<NormalizedFinding> = {},
): NormalizedFinding {
  return {
    title: '재시도 횟수에 상한이 없음',
    severity: 'must',
    category: 'reliability',
    path: 'src/pay.ts',
    side: 'new',
    startLine: 2,
    endLine: 2,
    quote: 'const b = 3;',
    body: '실패가 계속되면 무한히 재시도한다. 상한을 둔다.',
    suggestion: null,
    evidence: [],
    rule: null,
    ...overrides,
  };
}

let findingSequence = 0;

/**
 * 줄에 달린, 아직 아무 처리도 거치지 않은 지적 (createFinding 의 처음 상태와 같다:
 * verification 은 skipped, checks 는 null). id 를 주지 않으면 순번으로 만든다.
 */
export function makeFinding(overrides: Partial<FinalFinding> = {}): FinalFinding {
  findingSequence += 1;
  const id = overrides.id ?? `f_${findingSequence.toString(16).padStart(12, '0')}`;
  return {
    id,
    reviewer: 'general',
    sources: [overrides.reviewer ?? 'general'],
    profile: 'claude',
    family: 'claude',
    title: '재시도 횟수에 상한이 없음',
    severity: 'must',
    originalSeverity: overrides.severity ?? 'must',
    category: 'reliability',
    body: '실패가 계속되면 무한히 재시도한다. 상한을 둔다.',
    suggestion: null,
    suggestionCommittable: false,
    evidence: [],
    rule: null,
    claimed: { path: 'src/pay.ts', side: 'new', startLine: 2, endLine: 2, quote: 'const b = 3;' },
    anchor: {
      kind: 'line',
      path: 'src/pay.ts',
      side: 'RIGHT',
      startLine: 2,
      line: 2,
      match: 'exact',
    },
    verification: { status: 'skipped', reason: null, profile: null },
    checks: null,
    failedChecks: [],
    disposition: 'inline',
    dispositionReason: null,
    duplicateOf: null,
    ...overrides,
  };
}

/** 체크리스트. 주지 않은 항목은 모두 참이다. */
export function makeChecks(overrides: Partial<FindingChecks> = {}): FindingChecks {
  return {
    codeMatches: true,
    causedByChange: true,
    pathTraced: true,
    unguarded: true,
    unintended: true,
    ...overrides,
  };
}

/** 오케스트레이터의 마무리 항목 하나. 체크리스트를 모두 통과하고 아무것도 고쳐 쓰지 않는다. */
export function makeFinalizeDecision(
  overrides: Partial<FinalizeOutput['findings'][number]> = {},
): FinalizeOutput['findings'][number] {
  return {
    ids: [],
    duplicateOf: null,
    checks: makeChecks(),
    severity: 'must',
    title: null,
    body: null,
    suggestionOk: true,
    note: '코드를 읽어 확인했다.',
    ...overrides,
  };
}

/** 이 봇의 이전 리뷰. round 와 mode 는 마커에, listed 는 목록 마커에 든 값이다. */
export function makePreviousReview(
  round: number,
  mode: 'full' | 'rereview',
  listed: PreviousReview['listed'] = {},
): PreviousReview {
  return {
    reviewId: `PRR_${round}`,
    marker: { run: `${round}-1`, head: 'a'.repeat(40), mode, round, risk: null },
    listed,
    state: 'COMMENTED',
    submittedAt: `2026-12-0${round}T00:00:00Z`,
    url: `https://github.com/acme/app/pull/7#pullrequestreview-${round}`,
  };
}

export function makeThread(overrides: Partial<PreviousThread> = {}): PreviousThread {
  return {
    threadId: 'PRRT_thread1',
    marker: {
      id: 'f_0000000000aa',
      reviewer: 'general',
      sources: ['general'],
      severity: 'must',
      category: 'reliability',
      verification: 'confirmed',
    },
    title: '재시도 횟수에 상한이 없음',
    body: '실패가 계속되면 무한히 재시도한다. 상한을 둔다.',
    path: 'src/pay.ts',
    subject: 'line',
    side: 'RIGHT',
    line: 2,
    startLine: null,
    round: 1,
    isResolved: false,
    resolvedBy: null,
    isOutdated: false,
    postedHead: null,
    evidence: [],
    evidenceChanged: false,
    replies: [],
    url: 'https://github.com/acme/app/pull/7#discussion_r1',
    ...overrides,
  };
}

/** 오케스트레이터가 낸 위험도. 기본은 medium 이다. */
export function makeRisk(level: RawRisk['level'] = 'medium'): RawRisk {
  return {
    level,
    factors: [{ area: '결제 재시도', level, why: '실패한 결제를 다시 시도하는 횟수를 바꿔요.' }],
    worstCase: '결제가 두 번 청구됨.',
  };
}

export function makeResultBundle(overrides: Partial<ResultBundle> = {}): ResultBundle {
  const pr = makePullRequest();
  return {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    runId: '1000-1',
    createdAt: '2026-12-07T00:10:00.000Z',
    repo: { owner: 'acme', name: 'app' },
    pr: { number: pr.number, nodeId: pr.nodeId, url: pr.url, headSha: pr.headSha },
    mode: 'full',
    depth: 'standard',
    round: 1,
    status: 'complete',
    verdict: 'comment',
    proposedVerdict: 'comment',
    verdictCap: null,
    verdictReason: '고쳐야 할 것은 없지만 사람이 동작을 확인해야 한다.',
    risk: null,
    selection: { selected: [{ name: 'general', by: 'always', reason: '' }], skipped: [] },
    overview: '결제 실패 시 재시도하는 로직을 추가했다.',
    notes: [],
    humanReview: [],
    findings: [],
    discarded: [],
    previous: [],
    metaAdvice: null,
    agents: [],
    durationMs: 60_000,
    botLogins: ['github-actions'],
    ...overrides,
  };
}
