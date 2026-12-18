/**
 * 내장 어댑터가 자격 증명을 읽는 환경변수 이름.
 *
 * 의존성이 없는 파일이다. bootstrap.mjs 가 설치 전에 읽어, 자격 증명이 있는 런타임만 설치한다.
 * 어댑터(claude.ts, codex.ts)도 이 이름을 쓴다. 두 곳이 어긋나면 설치하지 않은 런타임을 쓰려 하게 된다.
 */

export const CLAUDE_CREDENTIAL_ENV = {
  subscription: 'CLAUDE_CODE_OAUTH_TOKEN',
  'api-key': 'ANTHROPIC_API_KEY',
} as const;

export const CODEX_CREDENTIAL_ENV = {
  subscription: ['CODEX_AUTH_JSON'],
  'api-key': ['OPENAI_API_KEY', 'CODEX_API_KEY'],
} as const;

/** 런타임(워크스페이스 runtimes/<이름>)마다 그 런타임을 쓸 수 있게 하는 변수. 하나라도 값이 있으면 설치한다. */
export const RUNTIME_CREDENTIAL_ENV: Readonly<Record<'claude' | 'codex', readonly string[]>> = {
  claude: Object.values(CLAUDE_CREDENTIAL_ENV),
  codex: Object.values(CODEX_CREDENTIAL_ENV).flat(),
};
