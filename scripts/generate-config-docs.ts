import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { EnvNameSchema, NameSchema } from '../src/core/schema/common.ts';
import {
  BUILTIN_BACKEND_PROFILES,
  BUILTIN_DEFAULT_CHAIN,
  ConfigSchema,
  DEFAULT_IGNORE_PATHS,
} from '../src/core/schema/config.ts';

/**
 * 설정 참조 문서(`docs/guide/configuration.md`)를 스키마에서 만든다.
 * 손으로 쓴 참조는 스키마와 어긋나므로, 항목 설명은 모두 `.describe()` 에서 온다.
 *
 *   node scripts/generate-config-docs.ts           파일을 다시 쓴다
 *   node scripts/generate-config-docs.ts --check   파일이 최신이 아니면 종료 코드 1
 */

export const DOCS_PATH = new URL('../docs/guide/configuration.md', import.meta.url);

type Json = z.core.JSONSchema.JSONSchema;

const NAME_PATTERN = z.toJSONSchema(NameSchema).pattern;
const ENV_NAME_PATTERN = z.toJSONSchema(EnvNameSchema).pattern;

/** 표에 그대로 싣기에 긴 배열 기본값은 앞의 몇 개만 보인다. */
const MAX_DEFAULT_ITEMS = 4;

/** 절 끝에 붙이는 "자세히" 링크. 같은 내용을 두 곳에 쓰지 않으려고 사용 가이드로 보낸다. */
const SEE_ALSO: Readonly<Record<string, string>> = {
  backends: '[backends.md](backends.md)',
  chains: '[backends.md](backends.md)',
  agents: '[reviewers.md](reviewers.md)',
  limits: '[operations.md](operations.md)',
  verdict: '[operations.md](operations.md)',
  knowledge: '[knowledge.md](knowledge.md)',
};

/** 스키마로 표현되지 않는 내장 값. 해당 절 끝에 싣는다. */
const EXTRAS: Readonly<Record<string, () => string[]>> = {
  gate: () => [
    '### 기본 무시 목록',
    '',
    '`gate.useDefaultIgnores` 가 켜져 있으면 다음 파일을 리뷰 대상에서 뺀다 (`DEFAULT_IGNORE_PATHS`).',
    '',
    ...DEFAULT_IGNORE_PATHS.map((glob) => `- \`${glob}\``),
    '',
  ],
  backends: () => [
    '### 내장 프로필',
    '',
    '설정에 적지 않아도 있다 (`BUILTIN_BACKEND_PROFILES`). 같은 이름을 적으면 그 항목이 내장 프로필을 대신한다.',
    '',
    '| 이름 | `use` | `auth` | `model` | `effort` |',
    '| --- | --- | --- | --- | --- |',
    ...Object.entries(BUILTIN_BACKEND_PROFILES).map(
      ([name, profile]) =>
        `| \`${name}\` | \`${profile.use}\` | \`${profile.auth}\` | ${code(profile.model)} | ${code(profile.effort)} |`,
    ),
    '',
  ],
  chains: () => [
    '### 내장 기본 체인',
    '',
    '`chains.default` 를 적지 않으면 이 순서를 쓴다 (`BUILTIN_DEFAULT_CHAIN`). 자격 증명이 없는 프로필은 건너뛴다.',
    '',
    BUILTIN_DEFAULT_CHAIN.map((name) => `\`${name}\``).join(' → '),
    '',
  ],
};

const HEADER = `# 설정 참조

\`config.yml\` 의 모든 항목과 기본값을 적는다.

> 이 파일은 생성물이다. 직접 고치지 않는다.
> 고치려면 \`src/core/schema/config.ts\` 의 \`.describe()\` 를 고치고 \`node scripts/generate-config-docs.ts\` 를 돌린다.

## 설정 파일

- 위치는 쓰는 쪽 저장소의 \`.github/code-review/config.yml\` 이다. \`config.yaml\` 도 받는다. 둘 다 있으면 오류다.
- 디렉터리는 액션 입력 \`config-dir\` 로 바꾼다.
- 파일이 없거나 비어 있으면 모든 항목이 기본값이다.
- 설정은 PR 의 base 브랜치에서 읽는다. PR 에서 바꾼 설정은 머지된 뒤부터 쓰인다.
- 모르는 키는 오타로 보고 거부한다.
- 배열은 기본값과 합쳐지지 않고 통째로 바뀐다. 예를 들어 \`gate.skipAuthors\` 에 계정 하나를 더하려면 기본값의 두 계정도 함께 적는다.
- 객체는 적은 키만 바뀌고 나머지는 기본값이다.
- 시작점은 [templates/config/config.yml](../../templates/config/config.yml) 이다. 모든 항목이 기본값과 함께 주석으로 들어 있다.

## 에디터 자동완성

[schema/config.schema.json](../../schema/config.schema.json) 이 이 설정의 JSON Schema 다. YAML 언어 서버(VS Code 의 YAML 확장 등)는 파일 첫 줄의 주석으로 스키마를 찾는다.

\`\`\`yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/YOUR-ORG/code-review-action/main/schema/config.schema.json
\`\`\`

이 액션 저장소가 비공개라 주소가 열리지 않으면, \`schema/config.schema.json\` 을 설정 디렉터리에 복사하고 \`$schema=./config.schema.json\` 으로 가리킨다.

## 표 읽는 법

- 기본값 \`—\`: 기본값이 없고 생략할 수 있다. 생략하면 어디서 값을 가져오는지는 설명에 있다.
- 기본값 **필수**: 그 항목을 쓸 때 꼭 적는다.
- 이름: 소문자·숫자·하이픈. 소문자로 시작하고 40자 이내다.
- 시간과 크기의 단위는 키 이름과 설명에 있다.
`;

/** 문서 전체. 같은 스키마에서는 항상 같은 글을 낸다. */
export function generateConfigDocs(): string {
  const root = z.toJSONSchema(ConfigSchema, { io: 'input' });
  const entries = Object.entries(root.properties ?? {}).map(
    ([key, schema]) => [key, asSchema(schema)] as const,
  );
  const lines = [HEADER, '## 항목', ''];
  for (const [key, schema] of entries) {
    // GitHub 는 제목의 앵커를 소문자로 만든다.
    const summary = firstSentence(schema.description);
    lines.push(`- [\`${key}\`](#${key.toLowerCase()})${summary === '' ? '' : `: ${summary}`}`);
  }
  lines.push('');
  for (const [key, schema] of entries) {
    lines.push(...topSection(key, schema));
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function topSection(key: string, schema: Json): string[] {
  const lines = [`## \`${key}\``, ''];
  if (schema.description !== undefined) lines.push(schema.description, '');
  if (isComplex(schema)) {
    lines.push(...body(key, schema, 3));
  } else {
    lines.push(...table([[key, schema, false]]));
  }
  lines.push(...(EXTRAS[key]?.() ?? []));
  const seeAlso = SEE_ALSO[key];
  if (seeAlso !== undefined) lines.push(`자세히: ${seeAlso}`, '');
  return lines;
}

/** 복합 값의 본문. 하위 복합 값은 표 아래에 한 단계 낮은 절로 푼다. */
function body(path: string, schema: Json, level: number): string[] {
  const lines: string[] = [];
  const heading = (title: string) => `${'#'.repeat(Math.min(level, 6))} ${title}`;

  if (schema.properties !== undefined) {
    const required = new Set(schema.required ?? []);
    const props = Object.entries(schema.properties).map(
      ([name, value]) => [name, asSchema(value), required.has(name)] as const,
    );
    lines.push(...table(props));
    for (const [name, value] of props) {
      if (!isComplex(value)) continue;
      lines.push(heading(`\`${path}.${name}\``), '');
      if (value.description !== undefined) lines.push(value.description, '');
      lines.push(...body(`${path}.${name}`, value, level + 1));
    }
    return lines;
  }

  const value = recordValue(schema);
  if (value !== null) {
    const keyType =
      schema.propertyNames === undefined ? '문자열' : typeOf(asSchema(schema.propertyNames));
    lines.push(`- 키: ${keyType}`, `- 값: ${typeOf(value)}`, '');
    if (value.properties !== undefined) {
      lines.push(heading(`\`${path}.<이름>\``), '');
      if (value.description !== undefined) lines.push(value.description, '');
      lines.push(...body(`${path}.<이름>`, value, level + 1));
    }
    return lines;
  }

  const items = itemsOf(schema);
  const variants = items?.oneOf ?? items?.anyOf;
  if (variants !== undefined) {
    lines.push(`항목은 \`type\` 에 따라 ${variants.length}가지다.`, '');
    for (const variant of variants) {
      lines.push(heading(`\`${path}[]\`: ${discriminator(variant) ?? '객체'}`), '');
      if (variant.description !== undefined) lines.push(variant.description, '');
      lines.push(...body(`${path}[]`, variant, level + 1));
    }
    return lines;
  }
  if (items !== null && items.properties !== undefined) {
    lines.push(`항목은 다음 객체다.`, '');
    return [...lines, ...body(`${path}[]`, items, level)];
  }
  return lines;
}

function table(rows: ReadonlyArray<readonly [string, Json, boolean]>): string[] {
  return [
    '| 키 | 타입 | 기본값 | 설명 |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      ([name, schema, required]) =>
        `| \`${name}\` | ${cell(typeOf(schema))} | ${cell(defaultOf(schema, required))} | ${cell(schema.description ?? '')} |`,
    ),
    '',
  ];
}

/** 표 아래에 따로 풀어 쓸 값인지. 단순 값의 배열과 문자열 맵은 표의 한 줄로 충분하다. */
function isComplex(schema: Json): boolean {
  if (schema.properties !== undefined) return true;
  const value = recordValue(schema);
  if (value !== null) return value.properties !== undefined || value.type === 'array';
  const items = itemsOf(schema);
  return items !== null && (items.properties !== undefined || items.oneOf !== undefined);
}

function recordValue(schema: Json): Json | null {
  const value = schema.additionalProperties;
  if (schema.type !== 'object' || value === undefined || typeof value === 'boolean') return null;
  return value;
}

function typeOf(schema: Json): string {
  if (schema.const !== undefined) return code(schema.const);
  if (schema.enum !== undefined) return schema.enum.map(code).join(' | ');
  const union = schema.anyOf ?? schema.oneOf;
  if (union !== undefined) return union.map(typeOf).join(' 또는 ');
  switch (schema.type) {
    case 'string':
      if (schema.pattern === NAME_PATTERN) return '이름';
      if (schema.pattern === ENV_NAME_PATTERN) return '환경변수 이름';
      if (schema.format === 'uri') return 'URL';
      return '문자열';
    case 'integer':
      return `정수${range(schema, true)}`;
    case 'number':
      return `수${range(schema, false)}`;
    case 'boolean':
      return '불리언';
    case 'null':
      return code(null);
    case 'array': {
      const item = itemsOf(schema);
      const union = item !== null && (item.anyOf ?? item.oneOf) !== undefined;
      const items = item === null ? '값' : union ? `(${typeOf(item)})` : typeOf(item);
      const min = schema.minItems === undefined ? '' : ` (${schema.minItems}개 이상)`;
      return `${items} 배열${min}`;
    }
    case 'object': {
      if (schema.properties !== undefined) {
        const tag = discriminator(schema);
        return tag === null ? '객체' : `${tag} 객체`;
      }
      const value = recordValue(schema);
      if (value === null) return '객체';
      const key =
        schema.propertyNames === undefined ? '문자열' : typeOf(asSchema(schema.propertyNames));
      return `${key} → ${typeOf(value)} 맵`;
    }
    default:
      return '아무 값';
  }
}

function range(schema: Json, integer: boolean): string {
  const exclusive = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : null;
  const low = schema.minimum ?? (integer && exclusive !== null ? exclusive + 1 : null);
  const high =
    schema.maximum !== undefined && schema.maximum < Number.MAX_SAFE_INTEGER
      ? schema.maximum
      : null;
  if (low !== null && high !== null) return ` (${low}~${high})`;
  if (low !== null) return ` (${low} 이상)`;
  if (exclusive !== null) return ` (${exclusive} 초과)`;
  if (high !== null) return ` (${high} 이하)`;
  return '';
}

/** `type` 이 상수인 객체(지식 소스의 종류)를 `type: files` 처럼 부른다. */
function discriminator(schema: Json): string | null {
  const tag = schema.properties?.type;
  if (tag === undefined || typeof tag === 'boolean' || tag.const === undefined) return null;
  return `\`type: ${String(tag.const)}\``;
}

function defaultOf(schema: Json, required: boolean): string {
  if (!('default' in schema)) return required ? '**필수**' : '—';
  const value = schema.default;
  if (Array.isArray(value) && value.length > MAX_DEFAULT_ITEMS) {
    const shown = value.slice(0, MAX_DEFAULT_ITEMS - 1).map((item) => JSON.stringify(item));
    return `\`[${shown.join(', ')}, …]\` (${value.length}개)`;
  }
  if (Array.isArray(value)) return `\`[${value.map((item) => JSON.stringify(item)).join(', ')}]\``;
  return code(value);
}

function code(value: unknown): string {
  return `\`${typeof value === 'string' ? value : JSON.stringify(value)}\``;
}

function cell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function firstSentence(text: string | undefined): string {
  if (text === undefined) return '';
  const end = text.indexOf('. ');
  return end === -1 ? text : text.slice(0, end + 1);
}

/** 배열 항목의 스키마. 이 설정에는 튜플이 없다. */
function itemsOf(schema: Json): Json | null {
  const items = schema.items;
  return items === undefined || Array.isArray(items) ? null : asSchema(items);
}

function asSchema(value: z.core.JSONSchema._JSONSchema): Json {
  // 불리언 스키마(true = 아무 값)는 빈 스키마와 같다.
  return typeof value === 'boolean' ? {} : value;
}

if (import.meta.main) {
  const expected = generateConfigDocs();
  if (process.argv.includes('--check')) {
    const current = await readFile(DOCS_PATH, 'utf8').catch(() => null);
    if (current !== expected) {
      process.stderr.write(
        'docs/guide/configuration.md 가 최신이 아닙니다. node scripts/generate-config-docs.ts 로 다시 만드세요.\n',
      );
      process.exitCode = 1;
    }
  } else {
    await writeFile(DOCS_PATH, expected);
    process.stdout.write('docs/guide/configuration.md 를 만들었습니다.\n');
  }
}
