import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UserError } from '../core/errors.ts';
import {
  authFileSecrets,
  type ChatgptAuthFile,
  parseChatgptAuthFile,
  readJwtExpiry,
  serializeAuthFile,
  withoutRefreshToken,
} from './auth-file.ts';
import type { RunCodex } from './process.ts';

/**
 * Codex 토큰 갱신 (설계 8절 "Codex 토큰").
 *
 * 강제 갱신은 `codex app-server` 의 `account/read` 에 `refreshToken: true` 를 주는 공식 경로로 한다.
 * OAuth 엔드포인트를 직접 부르지 않는다. 근거는 docs/design/backend-codex.md 에 있다.
 */

const HOUR_MS = 60 * 60 * 1000;
/**
 * 마지막 갱신이 이보다 오래되면 남은 시간과 상관없이 갱신한다.
 * Codex 는 access 토큰의 만료를 읽지 못하면 last_refresh 가 8일을 넘었을 때 갱신한다
 * (codex-rs/login/src/auth/manager.rs rust-v0.174.0, 232행 TOKEN_REFRESH_INTERVAL = 8, 3721~3723행).
 * 리뷰 잡의 인증 파일은 refresh 토큰이 비어 있어 그 갱신은 실패하므로, 하루 앞서 여기서 갱신한다.
 */
const MAX_REFRESH_AGE_MS = 7 * 24 * HOUR_MS;
const APP_SERVER_TIMEOUT_MS = 120_000;
const ACCOUNT_READ_ID = 2;

const RELOGIN =
  '`codex login` 으로 다시 로그인하고, 새 auth.json 으로 CODEX_AUTH_JSON_FULL 과 CODEX_AUTH_JSON 시크릿을 새로 넣는다.';

export type CodexAuthOptions = {
  /** 완전한 auth.json 내용 (CODEX_AUTH_JSON_FULL). */
  authJson: string;
  outputDir: string;
  refresh: 'auto' | 'never';
  minValidHours: number;
  /** codex 프로세스에 넘길 시스템 변수. 자격 증명은 없다. */
  systemEnv: Readonly<Record<string, string>>;
  /** 임시 CODEX_HOME 을 만들 디렉터리. */
  tempRoot: string;
  now: () => Date;
  runCodex: RunCodex;
  /**
   * 인증 파일이 바뀌었는지. 완전한 파일을 쓴 직후, 파싱보다 먼저 부른다.
   * 그 뒤에 실패해도 워크플로가 바뀐 파일로 시크릿을 갱신할 수 있게 한다.
   */
  reportChanged: (changed: boolean) => void;
  log: (message: string) => void;
  warn: (message: string) => void;
  maskSecret: (value: string) => void;
};

export type CodexAuthReport = {
  /** access 토큰 만료 시각. 읽지 못하면 null. */
  expiresAt: Date | null;
  lastRefresh: string | null;
  /** 남은 시간(시간, 내림). 만료 시각을 모르면 null. */
  validHours: number | null;
};

export async function refreshCodexAuth(options: CodexAuthOptions): Promise<CodexAuthReport> {
  const initial = parseFull(options.authJson);
  for (const secret of authFileSecrets(initial)) options.maskSecret(secret);
  // 갱신을 시도하기 전에 만든다. 갱신 뒤에는 파일 쓰기 말고는 실패할 일이 없어야 한다.
  await mkdir(options.outputDir, { recursive: true });
  const fullPath = join(options.outputDir, 'auth.full.json');

  const codexHome = await mkdtemp(join(options.tempRoot, 'codex-auth-'));
  try {
    const authPath = join(codexHome, 'auth.json');
    const initialText = serializeAuthFile(initial);
    await writeFile(authPath, initialText, { mode: 0o600 });

    const now = options.now();
    const before = describe(initial, now);
    options.log(`현재 상태: ${before.text}`);

    let refreshResponse: AccountReadOutcome | null = null;
    if (options.refresh === 'never') {
      options.log('refresh=never 라서 갱신하지 않는다.');
    } else if (
      before.validHours !== null &&
      before.validHours > options.minValidHours &&
      !refreshIsStale(initial, now)
    ) {
      options.log(`남은 시간이 ${options.minValidHours}시간보다 길어서 갱신하지 않는다.`);
    } else {
      options.log('codex app-server 로 토큰 갱신을 요청한다.');
      refreshResponse = await requestRefresh(options, codexHome);
    }

    // 회전된 refresh 토큰을 잃지 않도록, 갱신 뒤에는 무엇보다 먼저 원문을 그대로 쓰고 바뀌었는지 알린다.
    // 옛 refresh 토큰은 이미 죽었다. 파싱과 판정은 그다음이다.
    const finalText = await readFile(authPath, 'utf8');
    await writeFile(fullPath, finalText, { mode: 0o600 });
    const changed = finalText !== initialText;
    options.reportChanged(changed);

    const final = changed ? parseRefreshed(finalText, fullPath) : initial;
    for (const secret of authFileSecrets(final)) options.maskSecret(secret);
    const after = describe(final, options.now());
    if (refreshResponse !== null) {
      options.log(changed ? `갱신했다: ${after.text}` : '인증 파일이 바뀌지 않았다.');
    }

    await writeFile(
      join(options.outputDir, 'auth.review.json'),
      serializeAuthFile(withoutRefreshToken(final)),
      { mode: 0o600 },
    );

    if (refreshResponse !== null && !changed) {
      if (refreshResponse.kind === 'rejected') {
        throw new UserError(
          'E_CODEX_AUTH',
          `Codex 가 토큰 갱신을 거부당했다. refresh 토큰이 이미 쓰였거나(refresh_token_reused) 만료·취소됐다. 같은 auth.json 을 다른 곳(다른 갱신 잡, 사람의 codex)에서 썼을 때 생긴다. ${RELOGIN}`,
        );
      }
      options.warn(
        `토큰을 갱신하지 못했다: ${
          refreshResponse.kind === 'failed'
            ? refreshResponse.detail
            : '응답은 왔지만 인증 파일이 바뀌지 않았다. 일시적인 실패일 수 있다.'
        }`,
      );
    }
    if (after.expired) {
      throw new UserError(
        'E_CODEX_AUTH',
        `access 토큰이 ${after.expiresAt?.toISOString()} 에 만료됐다. ${RELOGIN}`,
      );
    }
    return {
      expiresAt: after.expiresAt,
      lastRefresh: final.last_refresh ?? null,
      validHours: after.validHours,
    };
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
}

function parseFull(text: string): ChatgptAuthFile {
  const parsed = parseChatgptAuthFile(text);
  if (!parsed.ok) throw new UserError('E_CODEX_AUTH', `CODEX_AUTH_JSON_FULL: ${parsed.message}`);
  if (parsed.file.tokens.refresh_token === '') {
    throw new UserError(
      'E_CODEX_AUTH',
      `CODEX_AUTH_JSON_FULL 에 refresh 토큰이 없다. 리뷰용 파일(auth.review.json)이 아니라 완전한 auth.json 을 넣는다. ${RELOGIN}`,
    );
  }
  return parsed.file;
}

/** codex 가 갱신해 다시 쓴 파일. 모양이 달라도 완전한 파일은 이미 저장했다. */
function parseRefreshed(text: string, fullPath: string): ChatgptAuthFile {
  const parsed = parseChatgptAuthFile(text);
  if (parsed.ok) return parsed.file;
  throw new UserError(
    'E_CODEX_AUTH',
    `갱신된 인증 파일의 모양을 이해하지 못했다 (${parsed.message}). 완전한 파일은 저장했다: ${fullPath}. 시크릿 CODEX_AUTH_JSON_FULL 을 이 파일로 갱신하라. 리뷰용 파일(auth.review.json)은 만들지 못했다.`,
  );
}

/** 마지막 갱신이 MAX_REFRESH_AGE_MS 보다 오래됐는지. 시각을 모르거나 읽지 못하면 false. */
function refreshIsStale(file: ChatgptAuthFile, now: Date): boolean {
  const last = Date.parse(file.last_refresh ?? '');
  return !Number.isNaN(last) && now.getTime() - last > MAX_REFRESH_AGE_MS;
}

function describe(file: ChatgptAuthFile, now: Date) {
  const expiresAt = readJwtExpiry(file.tokens.access_token);
  const validHours =
    expiresAt === null ? null : Math.floor((expiresAt.getTime() - now.getTime()) / HOUR_MS);
  const expired = expiresAt !== null && expiresAt.getTime() <= now.getTime();
  const text = [
    `만료 ${expiresAt?.toISOString() ?? '알 수 없음'}`,
    `남은 시간 ${validHours ?? '알 수 없음'}시간`,
    `마지막 갱신 ${file.last_refresh ?? '알 수 없음'}`,
  ].join(', ');
  return { expiresAt, validHours, expired, text };
}

type AccountReadOutcome =
  /** account/read 가 계정을 돌려줬다. 갱신했는지는 파일로 판단한다. */
  | { kind: 'answered' }
  /** 영구 실패. app-server 는 refresh 가 영구 실패하면 account 를 null 로 답한다. */
  | { kind: 'rejected' }
  /** 응답이 없거나 오류. 일시적인 문제일 수 있다. */
  | { kind: 'failed'; detail: string };

/**
 * app-server 프로토콜(JSON-RPC, 한 줄에 메시지 하나): initialize → initialized → account/read.
 * 메서드와 매개변수는 `codex app-server generate-json-schema` 로 내보낸 스키마에서 확인했다.
 */
async function requestRefresh(
  options: CodexAuthOptions,
  codexHome: string,
): Promise<AccountReadOutcome> {
  const lines = [
    {
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'code-review-action', version: '1' } },
    },
    { method: 'initialized' },
    { id: ACCOUNT_READ_ID, method: 'account/read', params: { refreshToken: true } },
  ].map((message) => JSON.stringify(message));
  const result = await options.runCodex(
    ['app-server', '-c', 'cli_auth_credentials_store="file"', '-c', 'analytics.enabled=false'],
    { ...options.systemEnv, CODEX_HOME: codexHome },
    {
      lines,
      closeWhen: (line) => parseMessage(line)?.id === ACCOUNT_READ_ID,
      timeoutMs: APP_SERVER_TIMEOUT_MS,
    },
  );
  if (/refresh_token_(?:reused|expired|invalidated)|token_invalidated/i.test(result.stderr)) {
    return { kind: 'rejected' };
  }
  const response = result.stdout
    .split('\n')
    .map(parseMessage)
    .find((message) => message?.id === ACCOUNT_READ_ID);
  if (response === undefined || response === null) {
    return {
      kind: 'failed',
      detail: `app-server 가 응답하지 않았다 (종료 코드 ${result.code ?? '없음'}). ${result.stderr.trim().slice(0, 500)}`,
    };
  }
  if (response.error !== undefined) {
    return { kind: 'failed', detail: `app-server 오류: ${JSON.stringify(response.error)}` };
  }
  return response.account === null ? { kind: 'rejected' } : { kind: 'answered' };
}

type RpcMessage = { id: unknown; error?: unknown; account: unknown };

function parseMessage(line: string): RpcMessage | null {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== 'object' || value === null || !('id' in value)) return null;
    const result = 'result' in value ? value.result : undefined;
    const account =
      typeof result === 'object' && result !== null && 'account' in result ? result.account : null;
    return { id: value.id, error: 'error' in value ? value.error : undefined, account };
  } catch {
    return null;
  }
}
