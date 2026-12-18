import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isUserError, UserError } from '../core/errors.ts';
import type { AgentFailureReason } from '../core/schema/bundle.ts';
import { NameSchema } from '../core/schema/common.ts';
import type { Config } from '../core/schema/config.ts';
import type { AgentBackend, BackendCheck, BackendModule } from './types.ts';

/**
 * 백엔드 레지스트리. 설정의 프로필을 백엔드 인스턴스로 만든다. 체인은 모른다:
 * 에이전트가 시도할 프로필 순서는 설정을 읽을 때 정해진다 (AgentDefinition.profiles).
 * 이번 리뷰에서 막힌 프로필(한도 초과, 인증 실패, 쓸 수 없음)을 기억해 다시 시도하지 않게 한다.
 */

export type ChainEntry = {
  /** 프로필 이름. */
  profile: string;
  family: string;
  backend: AgentBackend;
};

/** 프로필이 이번 리뷰에서 막힌 사유. */
export type BlockedState = { reason: AgentFailureReason; message: string };

/**
 * 쓸 수 있는 프로필이 하나도 없을 때 덧붙이는 안내. 막힌 사유에 맞는 것만 말한다.
 * 자격 증명은 있는데 런타임이 없어서 막혔을 때 자격 증명을 넣으라고 하면 틀린 길로 보낸다.
 */
export function unusableGuidance(reasons: readonly AgentFailureReason[]): string {
  const parts: string[] = [];
  if (reasons.includes('auth')) {
    parts.push(
      '자격 증명(CLAUDE_CODE_OAUTH_TOKEN, CODEX_AUTH_JSON, ANTHROPIC_API_KEY, OPENAI_API_KEY 중 쓰는 것)을 이 스텝의 환경변수로 넘긴다.',
    );
  }
  if (reasons.includes('unavailable')) {
    parts.push(
      '런타임을 쓸 수 없다고 나온 프로필은 그 런타임이 설치됐는지 확인한다. 액션은 자격 증명이 있는 런타임만 설치한다 (설치 로그의 --workspace runtimes/<이름>). 터미널에서는 저장소 루트에서 npm ci 를 옵션 없이 돌린다.',
    );
  }
  parts.push('쓰는 프로필을 바꾸려면 설정의 chains 나 에이전트의 models 를 고친다.');
  return parts.join(' ');
}

export interface BackendRegistry {
  /**
   * 프로필 이름을 주어진 순서 그대로 백엔드로 푼다.
   * 막힌 프로필도 들어 있다. 부르는 쪽이 시도 직전에 blocked 로 확인하고 건너뛴다.
   * 레지스트리를 만들 때 넘기지 않은 프로필이면 예외를 던진다 (프로그램 오류).
   */
  entries(profiles: readonly string[]): ChainEntry[];

  /**
   * 프로필이 지금 막혀 있으면 그 사유. 막히지 않았으면 null.
   * 동시에 도는 다른 실행이 언제든 막을 수 있으므로, 시도할 때마다 직전에 다시 읽는다.
   */
  blocked(profile: string): BlockedState | null;

  /**
   * 프로필을 이번 리뷰에서 막는다. 실행이 rate_limited, auth, unavailable 로 실패했을 때 부른다.
   * 같은 계정을 쓰는 다른 실행이 같은 벽에 다시 부딪히지 않게 한다.
   */
  block(profile: string, reason: AgentFailureReason, message: string): void;

  /** 막히지 않은 프로필이 하나라도 있는지. */
  isUsable(profiles: readonly string[]): boolean;

  /** 모든 백엔드의 dispose 를 부른다. */
  dispose(): Promise<void>;
}

export type CreateRegistryInput = {
  config: Config;
  /** 실제로 쓰일 프로필 이름 (켜진 에이전트의 profiles 를 모은 것). 이 프로필만 만든다. 겹쳐도 된다. */
  profiles: readonly string[];
  /** 프로세스 환경변수. 프로필마다 허용된 이름만 골라 BackendContext.env 로 넘긴다. */
  env: Readonly<Record<string, string | undefined>>;
  /** 사용자 정의 모듈을 찾을 디렉터리 (base ref 에서 꺼낸 설정 디렉터리). 없으면 null. */
  trustedConfigDir: string | null;
  /** 프로필마다 하위 디렉터리를 만들어 줄 임시 디렉터리. */
  tempDir: string;
  log: (message: string) => void;
  maskSecret: (value: string) => void;
  /** 내장 어댑터. 생략하면 claude 와 codex 를 필요할 때 읽어 온다. 테스트에서 가짜를 넣는다. */
  builtins?: Readonly<Record<string, () => Promise<BackendModule>>>;
};

// 정적 import 를 하지 않는다. 쓰이지 않는 어댑터의 SDK 를 읽지 않으려는 것이다.
const DEFAULT_BUILTINS: Readonly<Record<string, () => Promise<BackendModule>>> = {
  claude: () => import('./claude.ts').then((m) => m.default),
  codex: () => import('./codex.ts').then((m) => m.default),
};

type ProfileState = {
  family: string;
  backend: AgentBackend;
  blocked: BlockedState | null;
};

/**
 * 레지스트리를 만든다.
 *
 * - 프로필의 `use` 가 내장 이름이면 builtins 에서, `./` 로 시작하면 trustedConfigDir 기준 경로의 모듈을
 *   동적 import 해서 default export 를 쓴다. 모듈이 계약(apiVersion 이 1, family 가 NameSchema 에 맞는 문자열,
 *   create 가 함수)에 맞지 않으면 UserError(E_EXTENSION_INVALID). 사용자 정의 모듈인데 trustedConfigDir 가
 *   null 이거나 경로가 trustedConfigDir 밖을 가리키면 같은 오류다.
 * - BackendContext.env 에는 모듈의 credentialEnv(auth) 와 프로필의 `env` 에 적힌 이름 중 값이 있는 것만 넣는다.
 *   systemEnv 에는 SYSTEM_ENV_NAMES 의 변수만 넣는다. 넣은 자격 증명 값은 maskSecret 으로 등록한다.
 *   systemEnv 의 값이 인증 정보가 든 URL(프록시 주소)이면 그 인증 정보도 등록한다.
 * - 프로필마다 check() 를 한 번 부른다. 실패하면 그 프로필을 막힌 상태로 둔다 (missing_credentials → auth).
 *   check() 나 create() 가 예외를 던지면 unavailable 로 막는다. 단, create() 가 던진 UserError 는
 *   (프로필 설정이 틀렸다는 뜻이므로) 그대로 올린다.
 * - 같은 프로필은 여러 에이전트가 써도 인스턴스를 하나만 만든다.
 */
export async function createBackendRegistry(input: CreateRegistryInput): Promise<BackendRegistry> {
  const { config } = input;
  const builtins = input.builtins ?? DEFAULT_BUILTINS;
  const modules = new Map<string, Promise<BackendModule>>();
  const states = new Map<string, ProfileState>();

  const systemEnv = pickEnv(input.env, SYSTEM_ENV_NAMES);
  for (const value of Object.values(systemEnv)) {
    for (const secret of urlCredentials(value)) input.maskSecret(secret);
  }
  const profileNames = [...new Set(input.profiles)];

  for (const name of profileNames) {
    const profile = config.backends[name];
    if (profile === undefined) {
      throw new UserError(
        'E_CONFIG_INVALID',
        `백엔드 프로필 '${name}' 이 설정에 없습니다. 설정의 backends 에 추가하거나 체인과 에이전트의 models 에서 빼세요.`,
      );
    }
    let loading = modules.get(profile.use);
    if (loading === undefined) {
      loading = loadModule(profile.use, builtins, input.trustedConfigDir);
      modules.set(profile.use, loading);
    }
    const module = await loading;

    const credentialNames = [...(module.credentialEnv?.(profile.auth) ?? []), ...profile.env];
    const env = pickEnv(input.env, credentialNames);
    for (const value of Object.values(env)) input.maskSecret(value);

    const tempDir = join(input.tempDir, name);
    await mkdir(tempDir, { recursive: true });

    let backend: AgentBackend;
    let blocked: BlockedState | null;
    try {
      backend = await module.create({
        profile: name,
        auth: profile.auth,
        model: profile.model,
        effort: profile.effort,
        options: profile.options,
        env,
        systemEnv,
        tempDir,
        log: input.log,
        maskSecret: input.maskSecret,
      });
      blocked = toBlocked(await runCheck(backend));
    } catch (error) {
      // 설정이 틀렸다는 오류는 사용자가 고쳐야 하므로 그대로 올린다.
      // 그 밖의 오류는 그 프로필만 쓰지 않는다. 프로필 하나 때문에 리뷰 전체를 죽이지 않는다.
      if (isUserError(error)) throw error;
      const message = `백엔드를 만들지 못했습니다: ${error instanceof Error ? error.message : String(error)}`;
      backend = unavailableBackend(message);
      blocked = { reason: 'unavailable', message };
    }
    states.set(name, { family: module.family, backend, blocked });
    input.log(
      blocked === null
        ? `백엔드 프로필 ${name} (${module.family}): 사용 가능`
        : `백엔드 프로필 ${name} (${module.family}): 건너뜀 (${blocked.reason}) ${blocked.message}`,
    );
  }

  return {
    entries(profiles) {
      return profiles.map((profile) => {
        const state = mustGet(states, profile);
        return { profile, family: state.family, backend: state.backend };
      });
    },
    blocked(profile) {
      return mustGet(states, profile).blocked;
    },
    block(profile, reason, message) {
      const state = mustGet(states, profile);
      // 처음 막힌 사유를 남긴다. 뒤따르는 실패는 같은 벽의 반복이다.
      state.blocked ??= { reason, message };
    },
    isUsable(profiles) {
      return profiles.some((profile) => mustGet(states, profile).blocked === null);
    },
    async dispose() {
      await Promise.all([...states.values()].map((state) => state.backend.dispose?.()));
    },
  };
}

function mustGet(states: Map<string, ProfileState>, profile: string): ProfileState {
  const state = states.get(profile);
  if (state === undefined) {
    throw new Error(`레지스트리를 만들 때 넘기지 않은 프로필입니다: ${profile}`);
  }
  return state;
}

/** 만들지 못한 프로필의 자리를 채운다. 막힌 상태라 실행되지 않지만, 불리면 실패로 답한다. */
function unavailableBackend(message: string): AgentBackend {
  return {
    check: async () => ({ ok: false, reason: 'unavailable', message }),
    run: async () => ({ status: 'failed', reason: 'unavailable', message, usage: null }),
  };
}

async function runCheck(backend: AgentBackend): Promise<BackendCheck> {
  try {
    return await backend.check();
  } catch (error) {
    // 점검 실패 하나로 리뷰 전체를 죽이지 않는다. 그 프로필만 쓰지 않는다.
    return {
      ok: false,
      reason: 'unavailable',
      message: `점검 중 오류: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function toBlocked(check: BackendCheck): BlockedState | null {
  if (check.ok) return null;
  return {
    reason: check.reason === 'missing_credentials' ? 'auth' : 'unavailable',
    message: check.message,
  };
}

function pickEnv(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== '') picked[name] = value;
  }
  return picked;
}

/**
 * `http://user:pass@host` 꼴 URL 의 인증 정보. 비밀번호가 있으면 비밀번호와 `user:pass` 를,
 * 사용자 이름만 있으면 (토큰을 사용자 이름에 넣는 프록시) 사용자 이름을 돌려준다.
 * 원문과 같은 퍼센트 인코딩 그대로라서 원문에서 찾아 가릴 수 있다.
 */
export function urlCredentials(value: string): string[] {
  if (!URL.canParse(value)) return [];
  const { username, password } = new URL(value);
  if (password !== '') return [password, `${username}:${password}`];
  return username === '' ? [] : [username];
}

async function loadModule(
  use: string,
  builtins: Readonly<Record<string, () => Promise<BackendModule>>>,
  trustedConfigDir: string | null,
): Promise<BackendModule> {
  const builtin = Object.hasOwn(builtins, use) ? builtins[use] : undefined;
  if (builtin !== undefined) return validateModule(await builtin(), use);

  if (!use.startsWith('.') && !isAbsolute(use)) {
    throw new UserError(
      'E_CONFIG_INVALID',
      `알 수 없는 백엔드 어댑터 '${use}' 입니다. 내장 이름(${Object.keys(builtins).join(', ')})이나 ` +
        '설정 디렉터리 기준 경로(./backends/my.mjs)를 쓰세요.',
    );
  }
  if (trustedConfigDir === null) {
    throw new UserError(
      'E_EXTENSION_INVALID',
      `사용자 정의 백엔드 '${use}' 를 읽을 설정 디렉터리가 base ref 에 없습니다. ` +
        '설정 디렉터리와 모듈 파일을 기본 브랜치에 먼저 머지하세요.',
    );
  }
  const path = resolve(trustedConfigDir, use);
  const fromDir = relative(trustedConfigDir, path);
  if (fromDir === '..' || fromDir.startsWith(`..${sep}`) || isAbsolute(fromDir)) {
    throw new UserError(
      'E_EXTENSION_INVALID',
      `사용자 정의 백엔드 '${use}' 가 설정 디렉터리 밖을 가리킵니다. 모듈은 설정 디렉터리 안에 두세요.`,
    );
  }
  let imported: { default?: unknown };
  try {
    imported = await import(pathToFileURL(path).href);
  } catch (error) {
    throw new UserError(
      'E_EXTENSION_INVALID',
      `사용자 정의 백엔드 '${use}' 를 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return validateModule(imported.default, use);
}

function validateModule(value: unknown, use: string): BackendModule {
  const fail = (what: string): never => {
    throw new UserError(
      'E_EXTENSION_INVALID',
      `백엔드 모듈 '${use}' 가 계약에 맞지 않습니다: ${what}. docs/guide/backends.md 를 보세요.`,
    );
  };
  if (typeof value !== 'object' || value === null) {
    return fail('default export 가 객체가 아닙니다');
  }
  const module = value as Record<string, unknown>;
  if (module.apiVersion !== 1) fail(`apiVersion 이 1 이 아닙니다 (${String(module.apiVersion)})`);
  if (!NameSchema.safeParse(module.family).success) {
    fail('family 는 소문자, 숫자, 하이픈으로 된 문자열이어야 합니다');
  }
  if (typeof module.create !== 'function') fail('create 가 함수가 아닙니다');
  if (module.credentialEnv !== undefined && typeof module.credentialEnv !== 'function') {
    fail('credentialEnv 가 함수가 아닙니다');
  }
  return value as BackendModule;
}

/**
 * 에이전트 프로세스에 넘기는 시스템 환경변수. 프록시 주소에 들어 있는 인증 정보는 가린다
 * (값은 그대로 넘긴다. 프록시 인증에 필요하다).
 * `process.env` 를 통째로 넘기지 않으려고 허용 목록으로 관리한다.
 */
export const SYSTEM_ENV_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'CI',
  'RUNNER_OS',
  'RUNNER_ARCH',
  'RUNNER_TEMP',
];
