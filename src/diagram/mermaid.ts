import { createRequire } from 'node:module';
import type { CheckDiagram, DiagramSyntax } from './types.ts';

/**
 * mermaid 의 실제 파서로 다이어그램의 문법을 확인한다. GitHub 가 그리는 것과 같은 파서다.
 *
 * - 버전은 GitHub 가 쓰는 것에 맞춘다 (package.json 에 고정). 파서가 다르면 여기서 통과한 그림이 GitHub 에서 깨진다.
 *   GitHub 의 버전을 확인하는 법은 docs/guide/operations.md 의 "mermaid 버전" 에 있다 (결정은 decisions.md 의 D56).
 * - mermaid 와 dompurify 는 선택 의존성이다. 모델을 돌리는 명령의 설치(bootstrap.mjs 의 extras)에만 들어 있다.
 *   읽지 못하면 unavailable 로 답한다. 그림 확인은 리뷰를 멈출 일이 아니다.
 * - 처음 부를 때 읽는다. 다이어그램이 없는 리뷰는 mermaid 를 읽지 않는다 (읽는 데 0.2초쯤, 메모리 100MB 쯤 든다).
 * - 파서는 브라우저 없이 돈다. 다만 flowchart, stateDiagram, classDiagram 의 파서는 라벨을 DOMPurify 로 거르는데,
 *   DOM 이 없으면 DOMPurify 에 그 함수들이 없어 예외가 난다. 문법만 볼 것이므로 아무것도 거르지 않는 대역을 넣는다.
 *   이 프로세스는 다이어그램을 그리지 않는다. 그리는 것은 GitHub 이고 거르는 것도 GitHub 다.
 * - 문법 오류만 invalid 로 답한다. 파서가 던지는 문법 오류에는 `hash` 가 붙어 있다 (jison 의 오류와 mermaid 가 뜻을
 *   따지다 내는 오류). 종류를 알 수 없는 글은 UnknownDiagramError 다. 그 밖의 예외는 DOM 이 없어서 난 것이다.
 *   sequenceDiagram 의 `box` 는 색 이름을 `window.CSS` 로 확인하다 `window is not defined` 를 던진다.
 *   GitHub 에서는 그려지는 다이어그램이므로 틀렸다고 하지 않고 unknown 으로 답한다.
 * - 받는 글은 sanitize.ts 의 안전 검사를 지난 것만 넘긴다 (60줄, 4,000자 이하). 그 크기에서 가장 오래 걸린 입력이 0.4초였다.
 */
export function createMermaidChecker(): CheckDiagram {
  let loading: Promise<Parser | string> | null = null;
  return async (code) => {
    loading ??= loadParser();
    const parser = await loading;
    if (typeof parser === 'string') return { status: 'unavailable', message: parser };
    return parser(code);
  };
}

type Parser = (code: string) => Promise<DiagramSyntax>;

/** 오류 글의 상한. 파서는 기대한 토큰을 길게 늘어놓는다. */
const MAX_ERROR_CHARS = 600;

async function loadParser(): Promise<Parser | string> {
  try {
    const purify: unknown = (await import('dompurify')).default;
    stubDomPurify(purify as Record<string, unknown>);
    const { default: mermaid } = await import('mermaid');
    return async (code) => {
      try {
        await mermaid.parse(code);
        return { status: 'ok' };
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error))
          .trim()
          .slice(0, MAX_ERROR_CHARS);
        return { status: isSyntaxError(error) ? 'invalid' : 'unknown', message };
      }
    };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 파서가 문법이 틀렸다고 낸 오류인가. 아니면 이 환경(DOM 없음)에서 난 예외다. */
function isSyntaxError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return 'hash' in error || ('name' in error && error.name === 'UnknownDiagramError');
}

/** 설치된 mermaid 의 버전. 설치되지 않았으면 null. doctor 가 GitHub 의 버전과 견준다. */
export function installedMermaidVersion(): string | null {
  try {
    const manifest: unknown = createRequire(import.meta.url)('mermaid/package.json');
    const version =
      typeof manifest === 'object' && manifest !== null && 'version' in manifest
        ? manifest.version
        : null;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** DOM 이 없을 때 DOMPurify 에 빠져 있는 함수를 채운다. 이미 있으면 (DOM 이 있는 환경) 두고 쓴다. */
function stubDomPurify(purify: Record<string, unknown>): void {
  const stubs: Record<string, (...args: unknown[]) => unknown> = {
    sanitize: (dirty) => String(dirty),
    addHook: () => {},
    removeHook: () => {},
    removeHooks: () => {},
    removeAllHooks: () => {},
    setConfig: () => {},
    clearConfig: () => {},
  };
  for (const [name, stub] of Object.entries(stubs)) {
    if (typeof purify[name] !== 'function') purify[name] = stub;
  }
}
