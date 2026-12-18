import type {
  AgentBackend,
  AgentRequest,
  AgentRunResult,
  BackendCheck,
  BackendModule,
  TranscriptEvent,
} from './types.ts';

/**
 * 가짜 백엔드. 모델을 부르지 않는다. 테스트와 `local --backend fake` 가 쓴다.
 */

export type FakeHandler = (request: AgentRequest) => AgentRunResult | Promise<AgentRunResult>;

const ABORTED: AgentRunResult = {
  status: 'failed',
  reason: 'aborted',
  message: '시작 전에 취소됐습니다',
  usage: null,
};

function fakeBackend(
  check: BackendCheck,
  handler: FakeHandler,
  calls?: AgentRequest[],
): AgentBackend {
  return {
    async check() {
      return check;
    },
    async run(request) {
      calls?.push(request);
      if (request.signal.aborted) return ABORTED;
      return handler(request);
    },
  };
}

/**
 * 정해 준 함수로 응답하는 백엔드 모듈. 테스트에서 쓴다.
 * 받은 요청은 calls 에 쌓인다. 요청의 신호가 이미 켜져 있으면 handler 를 부르지 않고 aborted 로 답한다.
 */
export function createScriptedBackendModule(options: {
  handler: FakeHandler;
  family?: string;
  check?: BackendCheck;
  credentialEnv?: readonly string[];
}): { module: BackendModule; calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  const { credentialEnv } = options;
  const module: BackendModule = {
    apiVersion: 1,
    family: options.family ?? 'fake',
    ...(credentialEnv === undefined ? {} : { credentialEnv: () => credentialEnv }),
    create() {
      return fakeBackend(options.check ?? { ok: true }, options.handler, calls);
    },
  };
  return { module, calls };
}

/**
 * 출력 스키마에서 "가장 작은 유효한 값"을 만들어 돌려주는 백엔드 모듈.
 * 문자열은 빈 문자열, 배열은 빈 배열, 숫자는 0, 불리언은 false, enum 은 첫 값, null 을 허용하면 null 이다.
 * 지적이 없는 리뷰가 끝까지 흐르는지 확인하는 용도다. 자격 증명이 필요 없다.
 */
export const minimalFakeBackendModule: BackendModule = {
  apiVersion: 1,
  family: 'fake',
  create() {
    return fakeBackend({ ok: true }, (request) => {
      for (const event of readListedDiffs(request.prompt)) request.onEvent(event);
      return { status: 'ok', output: minimalValue(request.outputSchema), usage: null };
    });
  },
};

/**
 * 프롬프트가 알려 준 diff 파일을 모두 읽는 에이전트의 도구 호출을 흉내 낸다.
 *
 * 기본 설정에서는 diff 가 프롬프트에 없고, 에이전트가 diff 파일을 읽어야 한다. 읽지 않으면 그 파일은
 * 리뷰되지 않은 것으로 남는다 (pipeline/coverage.ts). 정해진 답을 내는 가짜 에이전트는 아무것도 읽지 않으므로,
 * "변경을 다 읽은 에이전트"로 행세하려면 이 이벤트를 낸다. 프롬프트의 diff_files 블록에서 경로를 읽는다
 * (줄마다 `- <diff 파일> (<원래 경로>)` 꼴. pipeline/prompt.ts 의 diffSection).
 */
export function readListedDiffs(prompt: string): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  const blocks = prompt.matchAll(
    /<diff_files id="([0-9a-f]{32})">\n([\s\S]*?)\n<\/diff_files id="\1">/g,
  );
  for (const block of blocks) {
    for (const line of (block[2] ?? '').split('\n')) {
      const file = /^- (.+?\.diff) \(/.exec(line)?.[1];
      if (file !== undefined) {
        events.push({
          type: 'tool_call',
          tool: 'Read',
          input: JSON.stringify({ file_path: file }),
        });
      }
    }
  }
  return events;
}

function minimalValue(schema: unknown): unknown {
  if (typeof schema !== 'object' || schema === null) return null;
  const node = schema as Record<string, unknown>;
  if ('const' in node) return node.const;
  if (Array.isArray(node.enum)) return node.enum[0];
  const variants = node.anyOf ?? node.oneOf;
  if (Array.isArray(variants)) {
    const nullable = variants.find((variant) => isType(variant, 'null'));
    return nullable === undefined ? minimalValue(variants[0]) : null;
  }
  const type = Array.isArray(node.type)
    ? node.type.includes('null')
      ? 'null'
      : node.type[0]
    : node.type;
  switch (type) {
    case 'object': {
      const properties = (node.properties ?? {}) as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(properties).map(([name, sub]) => [name, minimalValue(sub)]),
      );
    }
    case 'array':
      return [];
    case 'string':
      return '';
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

function isType(schema: unknown, type: string): boolean {
  return (
    typeof schema === 'object' && schema !== null && (schema as { type?: unknown }).type === type
  );
}
