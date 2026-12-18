/**
 * 사용자가 고칠 수 있는 문제. 설정 오류, 빠진 입력, 잘못된 체크아웃 같은 것이다.
 * 메시지는 무엇이 잘못됐고 어떻게 고치는지를 한국어로 적는다.
 * 그 밖의 예외(버그, 예상 못 한 응답)는 이 타입으로 감싸지 않고 그대로 올려 보낸다.
 */
export class UserError extends Error {
  readonly code: UserErrorCode;

  constructor(code: UserErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UserError';
    this.code = code;
  }
}

export type UserErrorCode =
  /** 설정 파일이나 에이전트 정의가 스키마에 맞지 않는다. */
  | 'E_CONFIG_INVALID'
  /** 액션 입력이나 CLI 인자가 빠졌거나 잘못됐다. */
  | 'E_INPUT_INVALID'
  /** 작업 트리가 기대한 상태가 아니다 (다른 커밋, 얕은 이력, 남아 있는 자격 증명). */
  | 'E_CHECKOUT_INVALID'
  /** 단계 사이 번들 파일이 없거나 스키마에 맞지 않는다. */
  | 'E_BUNDLE_INVALID'
  /** 쓸 수 있는 백엔드가 하나도 없다 (자격 증명 없음, 설치 실패). */
  | 'E_BACKEND_UNAVAILABLE'
  /** 사용자 정의 확장(백엔드 모듈, 지식 명령)이 계약을 지키지 않는다. */
  | 'E_EXTENSION_INVALID'
  /** 토큰 권한이 모자라다. */
  | 'E_PERMISSION'
  /** 모든 리뷰어가 실패해 게시할 결과가 없다. */
  | 'E_REVIEW_FAILED'
  /** Codex 인증 파일이 없거나 만료됐거나 구독 로그인이 아니다. */
  | 'E_CODEX_AUTH'
  /** 실행 환경이 요구 사항에 맞지 않는다 (Node 버전, git 없음). */
  | 'E_ENVIRONMENT';

export function isUserError(error: unknown): error is UserError {
  return error instanceof UserError;
}
