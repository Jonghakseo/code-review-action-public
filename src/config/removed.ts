/**
 * 2026-12 의 구조 변경으로 없어진 설정과 에이전트. 예전 설정을 그대로 둔 저장소가 오류 글만 보고 무엇으로 옮길지 알게 한다.
 *
 * 호환 계층이 아니다. 없어진 키는 그대로 오류이고, 이 표는 오류 줄에 붙일 글만 정한다.
 */

type Path = readonly PropertyKey[];

/** 없어진 키가 하나라도 걸린 오류 글의 끝에 한 번 붙인다. */
export const MIGRATION_GUIDE = '옮기는 방법: docs/guide/operations.md 의 "올릴 때 고칠 것"';

const ROUTER_ACTIVATION =
  '`router` 는 없어졌습니다. `when` 에 언제 이 리뷰어가 필요한지 한두 문장으로 적으세요. 오케스트레이터가 그 글을 읽고 고릅니다.';

const REMOVED_ROLE =
  '`router` / `verifier` 역할은 없어졌습니다. 리뷰어를 고르고 지적을 확인하는 일은 오케스트레이터가 합니다. 모델이나 지침은 `agents.orchestrator` 에 적으세요.';

const REMOVED_AGENTS: Readonly<Record<string, string>> = {
  router: REMOVED_ROLE,
  verifier: REMOVED_ROLE,
  dependencies: '`dependencies` 리뷰어는 `contracts` 로 이름이 바뀌었습니다.',
};

/**
 * 설정 파일(`where: 'config'`)이나 에이전트 정의의 front matter(`'frontMatter'`)에서 모르는 키로 걸린 위치가
 * 없어진 키면 붙일 글, 아니면 null. path 는 문서 최상위부터의 위치이고 마지막이 그 키다.
 */
export function removedKeyNote(where: 'config' | 'frontMatter', path: Path): string | null {
  const key = path.join('.');
  if (where === 'frontMatter') return key === 'activation.router' ? ROUTER_ACTIVATION : null;
  if (key === 'verify') {
    return '이 항목은 없어졌습니다. 지우세요. 지적의 확인은 오케스트레이터가 합니다. 확인에 쓸 모델은 `agents.orchestrator.models` 로 정합니다.';
  }
  if (key === 'filters') {
    return '이 항목은 없어졌습니다. 지우세요. 확신 점수 대신 오케스트레이터의 체크리스트로 거릅니다.';
  }
  if (key === 'limits.maxQuestion') {
    return '이 항목은 없어졌습니다. 지우세요. 질문 분류가 없어졌습니다.';
  }
  if (path.length === 4 && path[0] === 'agents' && key.endsWith('.activation.router')) {
    return ROUTER_ACTIVATION;
  }
  return null;
}

/** 없는 에이전트를 가리킨 이름(`agents.<이름>`, 지식 소스의 `attachTo`)이 없어진 에이전트면 붙일 글, 아니면 null. */
export function removedAgentNote(name: string): string | null {
  return Object.hasOwn(REMOVED_AGENTS, name) ? (REMOVED_AGENTS[name] ?? null) : null;
}

/**
 * 사용자 정의 에이전트 파일의 이름이 없어진 시스템 역할이면 오류 글, 아니면 null.
 * 그대로 읽으면 검증자나 라우터용 본문이 아무 알림 없이 리뷰어로 돈다.
 */
export function removedRoleFileError(name: string, path: string): string | null {
  return name === 'router' || name === 'verifier'
    ? `${path}: router / verifier 역할은 없어졌습니다. 리뷰어를 고르고 지적을 확인하는 일은 오케스트레이터가 합니다. 지침을 옮기려면 agents/orchestrator.md 를 두거나 설정의 agents.orchestrator.instructions 에 적고, 이 파일은 지우세요.`
    : null;
}

/**
 * 사용자 정의 에이전트 파일의 이름이 이름을 바꾼 내장 리뷰어면 경고, 아니면 null.
 * 오류는 아니다: 그 이름의 사용자 정의 리뷰어로 쓸 수 있다. 다만 내장을 대신하던 파일이면 대신하지 못한다.
 */
export function renamedReviewerWarning(name: string, path: string): string | null {
  return name === 'dependencies'
    ? `${path}: 내장 리뷰어 dependencies 는 contracts 로 이름이 바뀌었습니다. 이 파일은 사용자 정의 리뷰어 dependencies 로 돕니다. 내장 contracts 를 대신하려면 파일 이름을 contracts.md 로 바꾸세요.`
    : null;
}
