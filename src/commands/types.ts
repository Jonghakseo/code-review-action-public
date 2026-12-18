import type { Host } from '../host/types.ts';

/**
 * CLI 명령 하나. `src/cli.ts` 가 이름으로 찾아 실행한다.
 *
 * 명령은 입력을 `host.input()` 으로만 읽는다. Actions 에서는 액션 입력이고, 로컬에서는 `--이름 값` 옵션이다.
 * 그래서 같은 명령이 액션과 터미널 양쪽에서 돈다.
 *
 * 명령 모듈은 `export const command: Command` 를 내보낸다.
 * 실패는 예외로 알린다. 사용자가 고칠 수 있는 문제는 UserError 다. `src/cli.ts` 가 받아서 종료 코드로 바꾼다.
 */
export type Command = {
  /** `node src/cli.ts <name>` 의 이름. */
  name: string;
  /** 도움말에 쓸 한 줄 설명. */
  summary: string;
  /**
   * 입력 이름과 설명. 도움말에 쓴다.
   * cliOnly 가 아닌 입력은 액션의 `action.yml` 입력과 이름·기본값이 같아야 한다 (actions.test.ts 가 확인한다).
   * cliOnly 인 입력은 터미널에서만 쓴다 (예: `--repo`. Actions 에서는 환경에서 얻는다).
   */
  inputs: ReadonlyArray<{
    name: string;
    description: string;
    default?: string;
    cliOnly?: boolean;
  }>;
  run(host: Host): Promise<void>;
};
