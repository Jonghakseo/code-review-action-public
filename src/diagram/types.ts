/**
 * 다이어그램의 문법을 확인한 결과.
 * - ok: 그릴 수 있다.
 * - invalid: 파서가 받지 않는다. message 는 파서의 오류 글이다 (다이어그램의 글이 섞여 있다).
 * - unknown: 이 다이어그램은 확인하지 못했다. 파서가 문법 오류가 아닌 예외를 냈다 (브라우저에서만 도는 코드에 닿았다).
 *   틀렸다는 뜻이 아니다. GitHub 에서는 그려질 수 있다.
 * - unavailable: 파서를 쓸 수 없다 (선택 의존성이 설치되지 않음). 어느 다이어그램도 확인하지 못한다.
 */
export type DiagramSyntax =
  | { status: 'ok' }
  | { status: 'invalid'; message: string }
  | { status: 'unknown'; message: string }
  | { status: 'unavailable'; message: string };

/** mermaid 다이어그램 하나의 문법을 확인한다. code 는 코드 블록의 울타리를 뺀 내용이다. 예외를 던지지 않는다. */
export type CheckDiagram = (code: string) => Promise<DiagramSyntax>;
