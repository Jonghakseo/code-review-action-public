import { z } from 'zod';

/**
 * Codex 인증 파일(`$CODEX_HOME/auth.json`) 읽기.
 *
 * 필드는 codex 소스(codex-rs/login/src/auth/storage.rs 의 AuthDotJson, token_data.rs 의 TokenData)를 따른다.
 * 모르는 필드(oauth_provenance, login_owner_id 등)는 지우지 않고 그대로 다시 쓴다.
 * 갱신한 파일을 codex 가 다시 읽을 때 빠진 필드 때문에 다른 로그인으로 보지 않게 하려는 것이다.
 */

const TokensSchema = z.looseObject({
  id_token: z.string(),
  access_token: z.string(),
  refresh_token: z.string(),
  account_id: z.string().nullish(),
});

const AuthFileSchema = z.looseObject({
  auth_mode: z.string().nullish(),
  OPENAI_API_KEY: z.string().nullish(),
  tokens: TokensSchema.nullish(),
  last_refresh: z.string().nullish(),
});

export type CodexAuthFile = z.infer<typeof AuthFileSchema>;

/** 구독 로그인 파일. tokens 가 있다. */
export type ChatgptAuthFile = CodexAuthFile & { tokens: z.infer<typeof TokensSchema> };

export type ParsedAuthFile = { ok: true; file: ChatgptAuthFile } | { ok: false; message: string };

/**
 * auth.json 내용을 읽어 구독 로그인 파일인지 확인한다.
 * auth_mode 가 없으면 codex 처럼 OPENAI_API_KEY 유무로 판단한다 (manager.rs 의 resolved_mode).
 */
export function parseChatgptAuthFile(text: string): ParsedAuthFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, message: 'JSON 이 아니다. auth.json 파일 내용 전체를 넣는다.' };
  }
  const parsed = AuthFileSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, message: 'auth.json 모양이 아니다. auth.json 파일 내용 전체를 넣는다.' };
  }
  const file = parsed.data;
  const mode = file.auth_mode ?? (file.OPENAI_API_KEY ? 'apikey' : 'chatgpt');
  if (!mode.startsWith('chatgpt')) {
    return {
      ok: false,
      message: `ChatGPT 로그인 파일이 아니다 (auth_mode: ${mode}). API 키는 api-key 프로필로 넣는다.`,
    };
  }
  if (!file.tokens || file.tokens.access_token === '') {
    return { ok: false, message: 'access 토큰이 없다. codex login 으로 다시 로그인한다.' };
  }
  return { ok: true, file: { ...file, tokens: file.tokens } };
}

/** JWT payload 의 exp. 서명은 검증하지 않는다. 읽지 못하면 null. */
export function readJwtExpiry(jwt: string): Date | null {
  const payload = jwt.split('.')[1];
  if (payload === undefined) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof claims !== 'object' || claims === null || !('exp' in claims)) return null;
    return typeof claims.exp === 'number' ? new Date(claims.exp * 1000) : null;
  } catch {
    return null;
  }
}

/** refresh 토큰을 비운 사본. 리뷰 잡이 토큰을 갱신해 저장된 refresh 토큰을 죽이지 않게 한다. */
export function withoutRefreshToken(file: ChatgptAuthFile): ChatgptAuthFile {
  return { ...file, tokens: { ...file.tokens, refresh_token: '' } };
}

/** 파일에서 가려야 할 값. 빈 문자열은 뺀다. */
export function authFileSecrets(file: ChatgptAuthFile): string[] {
  return [file.tokens.access_token, file.tokens.id_token, file.tokens.refresh_token].filter(
    (value) => value !== '',
  );
}

export function serializeAuthFile(file: CodexAuthFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
