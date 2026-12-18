import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createBackendRegistry } from '../src/backends/registry.ts';
import type { AgentBackend, AgentRequest } from '../src/backends/types.ts';
import { parseAgentFile } from '../src/config/load.ts';
import { createKnowledgeProvider } from '../src/pipeline/knowledge.ts';
import { makeChangedFile, makeConfig, makeContextBundle } from '../src/testing/builders.ts';

/**
 * 쓰는 쪽에 복사해 쓰라고 내놓은 예시(`templates/config/`)가 실제로 동작하는지,
 * 문서에 실은 백엔드 계약이 소스와 어긋나지 않는지 확인한다.
 */

const ROOT = join(import.meta.dirname, '..');
const TEMPLATES = join(ROOT, 'templates/config');

let temp: string;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'cra-templates-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe('예시 백엔드 (backends/example-backend.mjs)', () => {
  /** 예시 모듈을 설정 디렉터리에 두고 레지스트리로 읽어 프로필 하나의 백엔드를 얻는다. */
  async function loadExample(env: Record<string, string>): Promise<{
    backend: AgentBackend;
    blocked: unknown;
    masked: string[];
  }> {
    const configDir = await mkdtemp(join(temp, 'config-'));
    await mkdir(join(configDir, 'backends'));
    await copyFile(
      join(TEMPLATES, 'backends/example-backend.mjs'),
      join(configDir, 'backends/example-backend.mjs'),
    );
    const masked: string[] = [];
    const registry = await createBackendRegistry({
      config: makeConfig({
        backends: {
          'in-house': {
            use: './backends/example-backend.mjs',
            model: 'gateway-model',
            env: ['IN_HOUSE_LLM_TOKEN'],
            options: { baseUrl: 'https://llm.example.internal/v1' },
          },
        },
        chains: { default: ['in-house'] },
      }),
      profiles: ['in-house'],
      env,
      trustedConfigDir: configDir,
      tempDir: join(configDir, 'tmp'),
      log: () => {},
      maskSecret: (value) => masked.push(value),
    });
    const [entry] = registry.entries(['in-house']);
    assert.ok(entry);
    assert.equal(entry.family, 'in-house');
    return { backend: entry.backend, blocked: registry.blocked(entry.profile), masked };
  }

  function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
    return {
      label: 'general',
      systemPrompt: '시스템',
      prompt: '프롬프트',
      cwd: temp,
      readableDirs: [],
      outputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      exec: 'none',
      network: false,
      mcpServers: [],
      maxTurns: 10,
      deep: false,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onEvent: () => {},
      ...overrides,
    };
  }

  type Call = { url: string; init: RequestInit | undefined };

  /** 테스트 동안만 전역 fetch 를 바꿔 끼운다. */
  async function withFetch<T>(
    respond: () => Response,
    body: (calls: Call[]) => Promise<T>,
  ): Promise<T> {
    const original = globalThis.fetch;
    const calls: Call[] = [];
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return respond();
    };
    try {
      return await body(calls);
    } finally {
      globalThis.fetch = original;
    }
  }

  test('토큰이 없으면 프로필이 auth 로 막힌다', async () => {
    const { blocked } = await loadExample({});
    assert.deepEqual(blocked, {
      reason: 'auth',
      message: 'IN_HOUSE_LLM_TOKEN 가 없습니다.',
    });
  });

  test('성공 응답이면 메시지 내용을 JSON 으로 파싱해 돌려주고 사용량을 옮긴다', async () => {
    const { backend, blocked, masked } = await loadExample({ IN_HOUSE_LLM_TOKEN: 'secret-token' });
    assert.equal(blocked, null);
    assert.deepEqual(masked, ['secret-token']);
    const reply = {
      choices: [{ message: { content: '{"summary":"좋다","findings":[]}' } }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    };
    await withFetch(
      () => Response.json(reply),
      async (calls) => {
        const result = await backend.run(request());
        assert.deepEqual(result, {
          status: 'ok',
          output: { summary: '좋다', findings: [] },
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            cachedInputTokens: 20,
            costUsd: null,
            turns: 1,
          },
        });
        const [call] = calls;
        assert.equal(call?.url, 'https://llm.example.internal/v1/chat/completions');
        const sent = JSON.parse(String(call?.init?.body));
        assert.equal(sent.model, 'gateway-model');
        assert.equal(sent.response_format.type, 'json_schema');
        assert.deepEqual(
          sent.messages.map((message: { role: string }) => message.role),
          ['system', 'user'],
        );
      },
    );
  });

  test('401 은 auth, 429 는 rate_limited 실패로 돌려주고 예외를 던지지 않는다', async () => {
    const { backend } = await loadExample({ IN_HOUSE_LLM_TOKEN: 'secret-token' });
    for (const [status, reason] of [
      [401, 'auth'],
      [429, 'rate_limited'],
      [503, 'overloaded'],
    ] as const) {
      const result = await withFetch(
        () => new Response('거부', { status }),
        () => backend.run(request()),
      );
      assert.equal(result.status, 'failed');
      assert.equal(result.status === 'failed' && result.reason, reason, `HTTP ${status}`);
    }
  });

  test('취소 신호가 켜져 있으면 aborted 로 끝난다', async () => {
    const { backend } = await loadExample({ IN_HOUSE_LLM_TOKEN: 'secret-token' });
    const controller = new AbortController();
    controller.abort();
    const result = await withFetch(
      () => {
        throw new DOMException('aborted', 'AbortError');
      },
      () => backend.run(request({ signal: controller.signal })),
    );
    assert.equal(result.status === 'failed' && result.reason, 'aborted');
  });
});

test('예시 지식 명령은 변경 파일의 디렉터리를 언급한 문서를 출력한다', async () => {
  const configDir = await mkdtemp(join(temp, 'kb-'));
  await mkdir(join(configDir, 'knowledge/notes'), { recursive: true });
  const script = join(configDir, 'knowledge/example-search.sh');
  await copyFile(join(TEMPLATES, 'knowledge/example-search.sh'), script);
  await chmod(script, 0o755);
  await writeFile(
    join(configDir, 'knowledge/notes/payments.md'),
    '# 결제\n\n`src/payments` 의 외부 호출은 멱등 키를 쓴다.\n',
  );
  await writeFile(join(configDir, 'knowledge/notes/ui.md'), '`src/ui` 는 디자인 시스템을 쓴다.\n');

  const provider = createKnowledgeProvider({
    signal: new AbortController().signal,
    bundle: makeContextBundle({
      config: makeConfig({
        knowledge: {
          sources: [{ name: 'notes', type: 'command', run: ['./knowledge/example-search.sh'] }],
        },
      }),
      files: [makeChangedFile('src/payments/charge.ts')],
      trustedConfigDir: configDir,
    }),
    env: { PATH: process.env.PATH },
    maskSecret: () => {},
    log: () => {},
  });
  const knowledge = await provider.forAgent('knowledge');
  assert.deepEqual(provider.notes(), []);
  const [output] = knowledge.commandOutputs;
  assert.ok(output);
  assert.match(output.output, /## payments\.md/);
  assert.match(output.output, /멱등 키/);
  assert.doesNotMatch(output.output, /디자인 시스템/);
});

test('예시 리뷰어 정의가 에이전트 정의 형식을 통과한다', async () => {
  const text = await readFile(join(TEMPLATES, 'agents/example-reviewer.md'), 'utf8');
  const parsed = parseAgentFile(
    'example-reviewer',
    text,
    'templates/config/agents/example-reviewer.md',
  );
  assert.equal(parsed.role, 'reviewer');
  assert.ok(parsed.instructions.length > 0);
});

describe('docs/guide/backends.md 의 계약 타입', () => {
  const TYPES = [
    'AgentRequest',
    'AgentRunResult',
    'BackendContext',
    'BackendModule',
    'AgentBackend',
    'McpServerSpec',
  ];

  test('문서의 타입 정의가 src/backends/types.ts 와 필드 이름이 같다', async () => {
    const source = await readFile(join(ROOT, 'src/backends/types.ts'), 'utf8');
    const docs = await readFile(join(ROOT, 'docs/guide/backends.md'), 'utf8');
    const code = [...docs.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]).join('\n');
    for (const name of TYPES) {
      const expected = fieldNames(declaration(source, name));
      assert.ok(expected.length > 0, `${name} 를 소스에서 찾지 못했습니다`);
      assert.deepEqual(fieldNames(declaration(code, name)), expected, `${name} 가 소스와 다릅니다`);
    }
  });
});

/** `type X =` 나 `interface X {` 부터 다음에 0열에서 시작하는 줄(닫는 괄호나 다음 선언) 앞까지. 없으면 빈 문자열. */
function declaration(text: string, name: string): string {
  const start = text.search(new RegExp(`(?:type ${name} =|interface ${name} \\{)`));
  if (start === -1) return '';
  const rest = text.slice(start);
  const end = rest.search(/\n(?=\S)/);
  return end === -1 ? rest : rest.slice(0, end);
}

/** 선언 안의 필드와 메서드 이름. 주석은 뺀다. */
function fieldNames(declarationText: string): string[] {
  const code = declarationText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const names = [...code.matchAll(/^\s*([A-Za-z]+)\??\s*[:(]/gm)].map((match) => match[1] ?? '');
  return [...new Set(names)].sort();
}
