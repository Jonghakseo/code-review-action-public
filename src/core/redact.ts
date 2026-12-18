/**
 * 알려진 시크릿 값을 나가는 문자열에서 지운다.
 *
 * 리뷰 단계는 자격 증명을 환경변수로 갖고 있다. 에이전트가 읽은 파일이나 도구 출력에 그 값이 섞여 들어와
 * 지적 본문이나 트랜스크립트로 나갈 수 있다. GitHub 의 로그 마스킹은 API 로 올리는 글과 아티팩트에는 적용되지 않는다.
 * 그래서 리뷰 단계가 결과물을 쓰기 전에 직접 지운다.
 */

/** 이보다 짧은 값은 시크릿으로 등록하지 않는다. 짧은 값은 평범한 글과 우연히 겹친다. */
export const MIN_SECRET_LENGTH = 8;

export type Redactor = {
  /**
   * 지울 값을 등록한다. MIN_SECRET_LENGTH 보다 짧거나 공백뿐인 값은 무시한다. 앞뒤 공백은 떼고 등록한다.
   *
   * 값 그대로와 함께, 흔한 변형도 지운다: base64 (표준, URL 안전, 패딩 유무), 16진수 (소문자, 대문자),
   * URL 인코딩. 값이 JSON 객체나 배열이면 그 안의 문자열 값들도 각각 등록한다 (auth.json 안의 토큰 등).
   * 모델이 값을 뒤집거나 쪼개 쓰는 것까지는 막지 못한다. 최선의 노력이다.
   */
  add(secret: string): void;
  /** 등록된 값이 나오는 곳을 모두 `***` 로 바꾼다. 긴 값부터 바꾼다 (짧은 값이 긴 값의 일부일 수 있다). */
  redact(text: string): string;
  /** JSON 으로 표현할 수 있는 값 안의 모든 문자열(객체의 키는 빼고)에 redact 를 적용한 새 값을 돌려준다. */
  redactDeep<T>(value: T): T;
};

export function createRedactor(secrets: readonly string[] = []): Redactor {
  const values = new Set<string>();
  // redact 가 부를 때마다 정렬하지 않도록 add 가 무효화한다.
  let longestFirst: string[] | null = null;

  const register = (value: string) => {
    if (value.length < MIN_SECRET_LENGTH || values.has(value)) return;
    values.add(value);
    longestFirst = null;
  };

  const add = (secret: string) => {
    const value = secret.trim();
    if (value.length < MIN_SECRET_LENGTH) return;
    for (const variant of encodedVariants(value)) register(variant);
    for (const inner of jsonStrings(value)) add(inner);
  };

  const redact = (text: string): string => {
    longestFirst ??= [...values].sort((a, b) => b.length - a.length);
    let result = text;
    for (const value of longestFirst) {
      if (result.includes(value)) result = result.split(value).join('***');
    }
    return result;
  };

  const redactDeep = <T>(value: T): T => deepMapStrings(value, redact) as T;

  for (const secret of secrets) add(secret);
  return { add, redact, redactDeep };
}

/** 값 그대로와 흔한 인코딩. base64 는 값 전체를 인코딩한 꼴만 다룬다 (긴 글 중간에서는 정렬이 달라진다). */
function encodedVariants(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const base64 = bytes.toString('base64');
  const base64Url = bytes.toString('base64url');
  const hex = bytes.toString('hex');
  return [
    value,
    base64,
    base64.replace(/=+$/, ''),
    base64Url,
    base64Url + '='.repeat((4 - (base64Url.length % 4)) % 4),
    hex,
    hex.toUpperCase(),
    encodeURIComponent(value),
  ];
}

/** 값이 JSON 객체나 배열이면 그 안의 모든 문자열 값. 아니면 빈 배열. */
function jsonStrings(value: string): string[] {
  if (!/^[[{]/.test(value)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  const found: string[] = [];
  deepMapStrings(parsed, (text) => {
    found.push(text);
    return text;
  });
  return found;
}

/** JSON 값의 문자열마다 map 을 적용한 새 값. 객체의 키는 그대로 둔다. */
function deepMapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((item) => deepMapStrings(item, map));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, deepMapStrings(item, map)]),
    );
  }
  return value;
}

/**
 * 이름이 이 패턴에 맞는 환경변수는 시크릿으로 본다.
 * AUTH 는 단어로 있을 때만 맞는다. `GIT_AUTHOR_NAME` 같은 이름과 메일 주소를 지우지 않기 위해서다.
 */
export const SECRET_ENV_NAME_PATTERN =
  /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|OAUTH|(?:^|_)AUTH(?:_|$)|API_?KEY|PRIVATE_?KEY/i;

/**
 * 환경변수에서 시크릿일 값들을 고른다. 리뷰 단계가 시작할 때 이 값들을 Redactor 에 등록한다.
 *
 * 고르는 기준: 이름이 SECRET_ENV_NAME_PATTERN 에 맞거나 extraNames 에 있는 변수의 값.
 * extraNames 에는 설정이 가리키는 이름을 넣는다 (프로필의 `env`, 지식 소스의 `env`, MCP 헤더가 참조하는 변수).
 * 값이 비어 있는 변수는 건너뛴다.
 *
 * 에이전트는 같은 사용자로 도는 다른 프로세스의 환경변수를 읽을 수 있다 (`/proc/<pid>/environ`).
 * 그래서 에이전트에게 넘긴 것만이 아니라 리뷰 단계의 프로세스가 가진 시크릿을 모두 등록한다.
 */
export function secretValuesFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  extraNames: readonly string[],
): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue;
    if (SECRET_ENV_NAME_PATTERN.test(name) || extraNames.includes(name)) values.add(value);
  }
  return [...values];
}
