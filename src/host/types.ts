/**
 * 실행 환경. GitHub Actions 안에서 도는지, 사람의 터미널에서 도는지를 가린다.
 * 단계 코드는 `@actions/core` 나 `console`, `process.env` 를 직접 쓰지 않고 이 포트를 쓴다.
 */
export interface Host {
  readonly kind: 'actions' | 'local';

  /** 프로세스 환경변수. 테스트에서 바꿔 끼울 수 있게 포트에 둔다. */
  readonly env: Readonly<Record<string, string | undefined>>;

  /** 입력값. 없으면 빈 문자열. Actions 에서는 액션 입력, 로컬에서는 CLI 옵션이다. */
  input(name: string): string;

  /** 출력값. Actions 에서는 스텝 output, 로컬에서는 무시한다. */
  output(name: string, value: string): void;

  debug(message: string): void;
  info(message: string): void;
  /** 눈에 띄어야 하는 정보. Actions 에서는 notice 주석으로 남는다. */
  notice(message: string): void;
  warning(message: string): void;
  error(message: string): void;

  /** 로그를 접을 수 있는 묶음으로 감싼다. */
  group<T>(title: string, run: () => Promise<T>): Promise<T>;

  /** 로그에서 가려야 할 값을 등록한다. */
  maskSecret(value: string): void;

  /** 잡 요약에 마크다운을 덧붙인다. 로컬에서는 표준 출력에 쓴다. */
  appendSummary(markdown: string): Promise<void>;
}
