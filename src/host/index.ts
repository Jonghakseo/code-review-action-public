/** GitHub Actions 안에서 쓰는 Host. 입력은 `INPUT_*` 환경변수에서 온다. */
export { createActionsHost } from './actions.ts';

/**
 * 터미널에서 쓰는 Host. 입력은 inputs 에서 온다 (CLI 옵션을 파싱한 것).
 * 로그는 표준 오류로, 잡 요약은 표준 출력으로 쓴다. output 은 debug 로만 남긴다.
 */
export { createLocalHost } from './local.ts';
