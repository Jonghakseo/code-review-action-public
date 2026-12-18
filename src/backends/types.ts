import type { AgentFailureReason, AgentUsage } from '../core/schema/bundle.ts';
import type { BackendAuth, ExecPolicy } from '../core/schema/config.ts';

/**
 * 런타임 어댑터(백엔드)의 계약.
 *
 * 백엔드는 "프롬프트와 출력 스키마를 받아 에이전트를 한 번 돌리고 구조화된 결과를 돌려주는 것"이다.
 * 내장 어댑터(claude, codex)와 쓰는 쪽 저장소가 주입하는 사용자 정의 어댑터가 같은 계약을 따른다.
 *
 * 사용자 정의 어댑터는 이 파일의 타입을 가져올 수 없으므로 (다른 저장소다),
 * 같은 내용을 `docs/guide/backends.md` 에 적어 둔다. 이 파일을 바꾸면 그 문서도 바꾼다.
 */

/** 계약 버전. 호환되지 않게 바꿀 때 올린다. 모듈의 apiVersion 이 다르면 읽지 않는다. */
export const BACKEND_API_VERSION = 1;

// ── 요청 ──────────────────────────────────────────────────────────────────

/** 에이전트에 붙일 MCP 서버 하나. 헤더의 환경변수 치환은 끝난 상태다. */
export type McpServerSpec = {
  name: string;
  /** https 주소 (Streamable HTTP). */
  url: string;
  /** 값에 시크릿이 들어 있을 수 있다. 로그나 명령줄 인자로 내보내지 않는다. */
  headers: Readonly<Record<string, string>>;
  /** 허용할 도구 이름. 이 목록에 없는 도구는 에이전트가 쓸 수 없어야 한다. */
  tools: readonly string[];
  /** 도구 호출 한 번의 제한 시간(초). */
  timeoutSeconds: number;
};

export type AgentRequest = {
  /** 실행을 구분하는 이름. 로그에 쓴다. 예: `security`, `orchestrator-finalize`. */
  label: string;
  systemPrompt: string;
  prompt: string;
  /** 에이전트의 작업 디렉터리. 저장소 체크아웃이다. */
  cwd: string;
  /** cwd 밖에서 읽기를 허용할 디렉터리 (에이전트가 읽을 diff 파일이 있는 곳 등). */
  readableDirs: readonly string[];
  /**
   * 출력이 따라야 할 JSON Schema. 최상위는 객체이고, 모든 프로퍼티가 required 이며,
   * additionalProperties 는 false 다. (toPortableJsonSchema 가 만든 것)
   */
  outputSchema: Readonly<Record<string, unknown>>;
  /**
   * 명령 실행 정책.
   * - none: 파일 읽기와 검색만 허용한다.
   * - sandboxed: 읽기 전용 샌드박스 안에서 명령 실행을 허용한다.
   * 어느 쪽이든 파일 쓰기는 허용하지 않는다. none 을 지킬 수 없는 런타임은 sandboxed 로 동작해도 된다
   * (읽기 전용이고 네트워크가 막혀 있다면).
   */
  exec: ExecPolicy;
  /**
   * 웹 검색과 웹 가져오기 도구를 허용하는지. MCP 서버 접속은 이 값과 상관없이 허용한다.
   * 명령 실행(셸)의 네트워크는 이 값과 상관없이 항상 막는다.
   */
  network: boolean;
  /**
   * 붙일 MCP 서버. 헤더 값(시크릿)은 명령줄 인자나 로그로 나가지 않게 넘겨야 하고,
   * 에이전트가 실행하는 명령의 환경변수에도 보이지 않아야 한다.
   */
  mcpServers: readonly McpServerSpec[];
  /** 최대 턴 수. 턴 수를 제한할 수 없는 런타임은 무시해도 된다 (제한 시간이 상한이 된다). */
  maxTurns: number;
  /**
   * 깊이 따져야 하는 실행인지. 오케스트레이터의 마무리처럼 지적의 전제를 하나씩 확인해야 하는 실행이다.
   * 런타임이 추론 강도를 고를 수 있고 프로필이 강도를 정하지 않았으면, 어댑터가 강도를 올린다. 무시해도 된다.
   */
  deep: boolean;
  /** 제한 시간(ms). 넘기면 백엔드가 스스로 멈추고 timeout 으로 답한다. */
  timeoutMs: number;
  /** 취소 신호. 켜지면 실행을 멈추고 aborted 로 답한다. */
  signal: AbortSignal;
  /**
   * 실행 중 일어난 일을 알린다. 트랜스크립트로 저장된다.
   * 어댑터는 문자열을 자르지 않는다. 실행기가 시크릿을 가린 뒤 자른다 (자른 뒤 가리면 경계의 조각이 남는다).
   */
  onEvent: (event: TranscriptEvent) => void;
};

/**
 * 트랜스크립트 한 줄. 프롬프트를 다듬을 때 에이전트가 무엇을 했는지 보는 용도다.
 * 어댑터는 자르지 않는다. 실행기가 가린 뒤 자른다.
 *
 * - tool_call: 에이전트가 저장소나 바깥을 보려고 한 호출. 실행기는 이 입력으로 에이전트가 무엇을 읽었는지 본다.
 * - answer: 에이전트가 낸 구조화된 답. 런타임이 답을 도구 호출로 받더라도(Claude 의 StructuredOutput)
 *   tool_call 로 알리지 않는다. 답에는 읽지 않은 파일의 경로도 적히므로, 읽은 것과 섞이면 안 된다.
 */
export type TranscriptEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; tool: string; input: string }
  | { type: 'answer'; text: string }
  | { type: 'tool_result'; tool: string; output: string; isError: boolean }
  | { type: 'info'; message: string }
  | { type: 'error'; message: string };

// ── 결과 ──────────────────────────────────────────────────────────────────

export type AgentRunResult =
  | {
      status: 'ok';
      /** 구조화 출력. JSON 으로 파싱된 값이다. 스키마 검증은 부르는 쪽이 한다. */
      output: unknown;
      usage: AgentUsage | null;
    }
  | {
      status: 'failed';
      /**
       * 실패 종류. 부르는 쪽이 이것으로 다음 동작을 정한다.
       * rate_limited, auth, unavailable 은 이번 리뷰에서 그 프로필을 더 쓰지 않게 한다.
       */
      reason: AgentFailureReason;
      /**
       * 사람이 읽는 설명. 시크릿을 넣지 않는다. 붙이는 stderr 도 자르지 않는다.
       * 실행기가 가린 뒤 줄인다.
       */
      message: string;
      usage: AgentUsage | null;
    };

export type BackendCheck =
  | { ok: true }
  | {
      ok: false;
      /** missing_credentials = 필요한 환경변수가 없다. unavailable = 런타임을 쓸 수 없다. */
      reason: 'missing_credentials' | 'unavailable';
      message: string;
    };

/** 프로필 하나에 대응하는 백엔드 인스턴스. */
export interface AgentBackend {
  /** 모델을 부르지 않고 쓸 수 있는지 점검한다. 리뷰를 시작할 때 프로필마다 한 번 부른다. */
  check(): Promise<BackendCheck>;

  /**
   * 에이전트를 한 번 돌린다. 예외를 던지지 않고 실패를 결과로 돌려준다.
   * 동시에 여러 번 불릴 수 있다. 실행끼리 상태를 공유하지 않는다.
   */
  run(request: AgentRequest): Promise<AgentRunResult>;

  /** 임시 파일 같은 자원을 정리한다. 리뷰가 끝날 때 한 번 부른다. */
  dispose?(): Promise<void>;
}

// ── 모듈 ──────────────────────────────────────────────────────────────────

/** 백엔드 인스턴스를 만들 때 받는 것. 설정의 프로필 하나에 해당한다. */
export type BackendContext = {
  /** 프로필 이름. */
  profile: string;
  /** 내장 어댑터가 쓸 자격 증명 종류. */
  auth: BackendAuth;
  /** 모델 이름. null 이면 런타임 기본값. */
  model: string | null;
  /** 추론 강도. null 이면 어댑터가 정한다 (내장 claude 는 high, 내장 codex 는 런타임 기본값). */
  effort: string | null;
  /** 프로필의 `options`. 뜻은 어댑터가 정한다. */
  options: Readonly<Record<string, unknown>>;
  /**
   * 이 프로필에 허용된 환경변수. 모듈의 credentialEnv 와 프로필의 `env` 에 적힌 이름 중 값이 있는 것만 들어 있다.
   * 에이전트 프로세스에는 이것과 systemEnv 만 넘긴다.
   */
  env: Readonly<Record<string, string>>;
  /** PATH, HOME 같은 시스템 변수. 자격 증명은 없다. */
  systemEnv: Readonly<Record<string, string>>;
  /** 이 프로필이 쓸 수 있는 빈 임시 디렉터리. 리뷰가 끝나면 지워진다. */
  tempDir: string;
  /** 진행 상황을 로그에 남긴다. */
  log: (message: string) => void;
  /**
   * 로그와 결과물에서 가려야 할 값을 등록한다.
   * 어댑터는 자격 증명에서 꺼내거나 만들어 낸 값(인증 파일 안의 토큰, 교환해 받은 토큰)도 각각 등록해야 한다.
   * context.env 로 받은 값은 이미 등록돼 있다.
   */
  maskSecret: (value: string) => void;
};

/**
 * 백엔드 모듈. 내장 어댑터와 사용자 정의 어댑터가 default export 로 내보내는 모양이다.
 */
export type BackendModule = {
  apiVersion: typeof BACKEND_API_VERSION;
  /**
   * 런타임 계열. 어느 계열로 돌았는지 실행 기록과 로그, doctor 에 남긴다. 실행 순서나 결과는 바꾸지 않는다.
   * 내장 어댑터는 `claude`, `codex` 다. 소문자·숫자·하이픈만 쓴다 (NameSchema).
   */
  family: string;
  /**
   * 이 어댑터가 읽는 자격 증명 환경변수 이름. 여기 적힌 이름만 BackendContext.env 로 들어온다.
   * 사용자 정의 어댑터는 생략하고 프로필의 `env` 를 써도 된다.
   */
  credentialEnv?(auth: BackendAuth): readonly string[];
  create(context: BackendContext): AgentBackend | Promise<AgentBackend>;
};
