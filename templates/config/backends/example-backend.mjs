// 사용자 정의 백엔드 예시: OpenAI 호환 Chat Completions API(사내 게이트웨이, 자체 호스팅 모델)를 부른다.
// 설정 디렉터리의 backends/ 에 복사하고 config.yml 에서 가리킨다. 계약은 docs/guide/backends.md 에 있다.
//
//   backends:
//     in-house:
//       use: ./backends/example-backend.mjs
//       model: my-model                       # 게이트웨이가 받는 모델 이름
//       env: [IN_HOUSE_LLM_TOKEN]             # 이 이름만 context.env 로 들어온다
//       options:
//         baseUrl: https://llm.example.internal/v1
//
// 도구가 없다. 에이전트는 파일을 읽지 못하고 프롬프트만 보고 답한다.
// 기본 설정은 diff 를 프롬프트에 넣지 않으므로, 이 어댑터를 쓰는 저장소는 config.yml 에
// `limits.promptDiffBytes: 150000` 처럼 양수를 적어 diff 를 프롬프트에 넣게 한다.
// 그래서 exec, network, mcpServers 는 쓰지 않는다. 쓰지 않으면 정책을 어길 일도 없다.
// deep 은 오케스트레이터의 마무리처럼 깊이 따져야 하는 실행인지다. 이 어댑터는 추론 강도를 고를 수 없어 무시한다.
// Node 내장 기능(fetch)만 쓴다. 외부 패키지는 import 할 수 없다. 파일도 쓰지 않는다.

/** 토큰을 받을 환경변수. 프로필의 `env` 에도 같은 이름을 적는다. */
const TOKEN_ENV = 'IN_HOUSE_LLM_TOKEN';

/**
 * @typedef {'rate_limited' | 'auth' | 'overloaded' | 'timeout' | 'aborted' | 'invalid_output' | 'max_turns' | 'unavailable' | 'error'} FailureReason
 * @typedef {{ inputTokens: number, outputTokens: number, cachedInputTokens: number, costUsd: number | null, turns: number | null }} Usage
 * @typedef {{ status: 'ok', output: unknown, usage: Usage | null } | { status: 'failed', reason: FailureReason, message: string, usage: Usage | null }} RunResult
 * @typedef {{ label: string, systemPrompt: string, prompt: string, outputSchema: Record<string, unknown>, mcpServers: readonly unknown[], deep: boolean, timeoutMs: number, signal: AbortSignal, onEvent: (event: { type: string, [key: string]: unknown }) => void }} Request
 * @typedef {{ profile: string, model: string | null, options: Record<string, unknown>, env: Record<string, string>, log: (message: string) => void }} Context
 */

/** @param {FailureReason} reason @param {string} message @param {Usage | null} [usage] @returns {RunResult} */
function failed(reason, message, usage = null) {
  return { status: 'failed', reason, message, usage };
}

/**
 * HTTP 상태를 실패 사유로 바꾼다. auth, rate_limited 는 이번 리뷰에서 이 프로필을 막고 체인의 다음 프로필로 넘어간다.
 * @param {number} status @returns {FailureReason}
 */
function reasonOf(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'overloaded';
  return 'error';
}

/** @param {Record<string, unknown> | undefined} usage @returns {Usage | null} */
function toUsage(usage) {
  if (usage === undefined) return null;
  const details = /** @type {{ cached_tokens?: number } | undefined} */ (
    usage.prompt_tokens_details
  );
  return {
    inputTokens: Number(usage.prompt_tokens ?? 0),
    outputTokens: Number(usage.completion_tokens ?? 0),
    cachedInputTokens: Number(details?.cached_tokens ?? 0),
    costUsd: null,
    turns: 1,
  };
}

/** @param {Context} context */
function create(context) {
  const baseUrl = typeof context.options.baseUrl === 'string' ? context.options.baseUrl : null;
  // context.env 에는 프로필의 env 에 적은 변수만 있다. 이 값은 로그와 결과물에서 이미 가려진다.
  // 토큰을 교환해 새 토큰을 얻는다면 그 값은 context.maskSecret(value) 로 직접 등록한다.
  const token = context.env[TOKEN_ENV];

  return {
    // 모델을 부르지 않고 쓸 수 있는지만 본다. 막히면 이 프로필은 건너뛰고 다음 프로필을 쓴다.
    async check() {
      if (token === undefined) {
        return { ok: false, reason: 'missing_credentials', message: `${TOKEN_ENV} 가 없습니다.` };
      }
      if (baseUrl === null || context.model === null) {
        const message = `프로필 ${context.profile} 에 options.baseUrl 과 model 을 적으세요.`;
        return { ok: false, reason: 'unavailable', message };
      }
      return { ok: true };
    },

    // 예외를 던지지 않는다. 모든 실패를 결과로 돌려준다.
    /** @param {Request} request @returns {Promise<RunResult>} */
    async run(request) {
      if (request.mcpServers.length > 0) {
        context.log(`${request.label}: MCP 를 쓰지 않는 어댑터라 지식 도구 없이 실행합니다.`);
      }
      // 제한 시간과 취소 신호를 함께 지킨다. 어느 쪽이 먼저 켜졌는지로 사유를 가른다.
      const timeout = AbortSignal.timeout(request.timeoutMs);
      const signal = AbortSignal.any([request.signal, timeout]);
      request.onEvent({ type: 'info', message: `${context.model} 호출` });

      /** @type {{ choices?: Array<{ message?: { content?: string | null } }>, usage?: Record<string, unknown> }} */
      let data;
      try {
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            model: context.model,
            messages: [
              { role: 'system', content: request.systemPrompt },
              { role: 'user', content: request.prompt },
            ],
            // 구조화 출력. outputSchema 는 모든 키가 required 이고 additionalProperties 가 false 라 strict 로 보낼 수 있다.
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'output', strict: true, schema: request.outputSchema },
            },
          }),
        });
        if (!response.ok) {
          const text = (await response.text()).slice(0, 500);
          return failed(reasonOf(response.status), `HTTP ${response.status}: ${text}`);
        }
        data = await response.json();
      } catch (error) {
        if (request.signal.aborted) return failed('aborted', '취소됐습니다.');
        if (timeout.aborted)
          return failed('timeout', `제한 시간 ${request.timeoutMs}ms 를 넘겼습니다.`);
        if (error instanceof SyntaxError)
          return failed('invalid_output', '응답이 JSON 이 아닙니다.');
        // 메시지에 시크릿을 넣지 않는다. 토큰은 헤더에만 있어 오류 메시지에 나오지 않는다.
        return failed('error', `요청 실패: ${error instanceof Error ? error.message : error}`);
      }

      const usage = toUsage(data.usage);
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        return failed('invalid_output', '응답에 메시지가 없습니다.', usage);
      }
      request.onEvent({ type: 'text', text: content.slice(0, 4000) });
      try {
        // 스키마 검증은 부르는 쪽이 한다. 여기서는 JSON 으로 파싱만 한다.
        return { status: 'ok', output: JSON.parse(content), usage };
      } catch {
        return failed('invalid_output', '응답이 JSON 이 아닙니다.', usage);
      }
    },
  };
}

export default {
  // 계약 버전. 로더는 1 이 아니면 읽지 않는다.
  apiVersion: 1,
  // 런타임 계열. 어느 계열의 모델로 돌았는지 실행 기록과 로그에 남는다. 내장 claude, codex 와 다른 이름을 준다.
  family: 'in-house',
  create,
};
