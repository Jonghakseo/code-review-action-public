import { isMap, isSeq, LineCounter, type Node, parseDocument } from 'yaml';
import { z } from 'zod';
import { UserError } from '../core/errors.ts';

/**
 * 설정 파일과 front matter 의 YAML 을 읽고, 스키마 위반을 사람이 바로 고칠 수 있는 한국어 문장으로 바꾼다.
 */

type Path = readonly PropertyKey[];

export type ParsedYaml = {
  /** YAML 을 JS 값으로 바꾼 것. 빈 문서는 빈 객체다. */
  value: unknown;
  /** 설정 안의 위치가 몇 번째 줄인지. 그 위치가 문서에 없으면 가장 가까운 상위 항목의 줄이다. */
  lineOf(path: Path): number | null;
};

/**
 * YAML 을 파싱한다. 문법 오류와 중복 키는 UserError(E_CONFIG_INVALID)다.
 * @param lineOffset 문서가 파일의 몇 번째 줄 뒤에서 시작하는지. front matter 는 `---` 한 줄 뒤다.
 */
export function parseYaml(text: string, file: string, lineOffset = 0): ParsedYaml {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { uniqueKeys: true, lineCounter, prettyErrors: false });
  const lineAt = (offset: number) => lineCounter.linePos(offset).line + lineOffset;

  if (doc.errors.length > 0) {
    const lines = doc.errors.map((error) => {
      const { line, col } = lineCounter.linePos(error.pos[0]);
      const what = error.code === 'DUPLICATE_KEY' ? '같은 키가 두 번 나옵니다' : 'YAML 문법 오류';
      return `- ${file}:${line + lineOffset}:${col}: ${what} (${error.code}: ${error.message})`;
    });
    throw new UserError(
      'E_CONFIG_INVALID',
      `YAML 을 읽지 못했습니다.\n${lines.join('\n')}\n표시된 줄을 고친 뒤 다시 실행하세요.`,
    );
  }

  return {
    value: doc.toJS() ?? {},
    lineOf(path) {
      let node: unknown = doc.contents;
      let line: number | null = null;
      for (const segment of path) {
        if (isMap(node)) {
          const pair = node.items.find((item) => keyValue(item.key) === segment);
          if (!pair) break;
          line = rangeLine(pair.key, lineAt) ?? line;
          node = pair.value;
        } else if (isSeq(node) && typeof segment === 'number') {
          const item = node.items[segment];
          if (!item) break;
          line = rangeLine(item, lineAt) ?? line;
          node = item;
        } else {
          break;
        }
      }
      return line ?? rangeLine(doc.contents, lineAt);
    },
  };
}

function keyValue(key: unknown): unknown {
  return key !== null && typeof key === 'object' && 'value' in key ? key.value : key;
}

function rangeLine(node: unknown, lineAt: (offset: number) => number): number | null {
  const range = (node as Partial<Node> | null)?.range;
  return range ? lineAt(range[0]) : null;
}

/**
 * zod 이슈를 한 줄씩의 한국어 설명으로 바꾼다. 위반이 여러 개면 모두 돌려준다.
 * 줄 형식: `<file> 의 <위치> (<n>번째 줄): <설명>`
 * 모르는 키의 줄에는 removedNote 가 그 위치에 준 글을 붙인다 (없어진 키를 무엇으로 옮기는지).
 */
export function describeIssues(
  schema: z.ZodType,
  issues: readonly z.core.$ZodIssue[],
  input: unknown,
  file: string,
  lineOf: ParsedYaml['lineOf'],
  removedNote: (path: Path) => string | null = () => null,
): string[] {
  const at = (path: Path, text: string) => {
    const line = lineOf(path);
    return `- ${file} 의 ${formatPath(path)}${line === null ? '' : ` (${line}번째 줄)`}: ${text}`;
  };

  return issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      const target = schemaAt(schema, issue.path, input)?.schema;
      const allowed = target instanceof z.ZodObject ? Object.keys(target.shape) : [];
      const parent = issue.path.length === 0 ? '최상위에' : `${formatPath(issue.path)} 에`;
      return issue.keys.map((key) => {
        const path = [...issue.path, key];
        const note = removedNote(path);
        return at(
          path,
          `모르는 항목입니다. ${parent} 쓸 수 있는 항목: ${allowed.join(', ')}${note === null ? '' : `. ${note}`}`,
        );
      });
    }
    const text = describeIssue(issue, valueAt(input, issue.path));
    // 형식 문제는 무엇이 맞는 형식인지 알아야 고칠 수 있다. 스키마의 항목 설명을 붙인다.
    const description =
      issue.code === 'invalid_union' || issue.code === 'invalid_format'
        ? schemaAt(schema, issue.path, input)?.description
        : undefined;
    return [at(issue.path, description ? `${text} 항목 설명: ${description}` : text)];
  });
}

function describeIssue(issue: z.core.$ZodIssue, value: unknown): string {
  switch (issue.code) {
    case 'invalid_type':
      if (value === undefined) return '꼭 적어야 하는 항목입니다.';
      return `형식이 다릅니다. 필요한 형식: ${TYPE_NAMES[issue.expected] ?? issue.expected}. 지금 값: ${typeName(value)}.`;
    case 'invalid_value':
      return `다음 중 하나여야 합니다: ${issue.values.map((v) => JSON.stringify(v)).join(', ')}`;
    case 'invalid_union':
      if ('options' in issue && Array.isArray(issue.options)) {
        return `다음 중 하나여야 합니다: ${issue.options.map((v) => JSON.stringify(v)).join(', ')}`;
      }
      return '쓸 수 있는 형식 중 어느 것에도 맞지 않습니다.';
    case 'too_small': {
      const bound = `${issue.minimum}${unitOf(issue.origin)}`;
      return issue.inclusive === false
        ? `${bound}보다 커야 합니다.`
        : `${bound} 이상이어야 합니다.`;
    }
    case 'too_big': {
      const bound = `${issue.maximum}${unitOf(issue.origin)}`;
      return issue.inclusive === false
        ? `${bound}보다 작아야 합니다.`
        : `${bound} 이하여야 합니다.`;
    }
    case 'invalid_key':
      return `키가 규칙에 맞지 않습니다. ${issue.issues.map((sub) => koreanMessage(sub)).join(' ')}`;
    case 'invalid_format':
      return koreanMessage(issue);
    default:
      return issue.message;
  }
}

/** 스키마에 직접 적은 한국어 메시지는 그대로 쓰고, zod 기본 메시지(영어)는 형식 이름으로 바꾼다. */
function koreanMessage(issue: z.core.$ZodIssue): string {
  if (/[가-힣]/.test(issue.message)) return issue.message;
  if (issue.code === 'invalid_format') return `형식이 맞지 않습니다 (${issue.format}).`;
  return issue.message;
}

function unitOf(origin: string): string {
  return origin === 'array' ? '개' : origin === 'string' ? '자' : '';
}

const TYPE_NAMES: Record<string, string> = {
  string: '문자열',
  number: '숫자',
  int: '정수',
  boolean: 'true 또는 false',
  array: '목록',
  object: '객체(키: 값)',
  record: '객체(키: 값)',
};

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return '목록';
  return TYPE_NAMES[typeof value] ?? typeof value;
}

function valueAt(input: unknown, path: Path): unknown {
  let current = input;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** 경로를 설정 파일에 적는 모양으로 쓴다. 예: `chains.default[1]`. */
export function formatPath(path: Path): string {
  if (path.length === 0) return '(최상위)';
  return path
    .map((segment, i) =>
      typeof segment === 'number' ? `[${segment}]` : `${i === 0 ? '' : '.'}${String(segment)}`,
    )
    .join('');
}

/**
 * 그 위치의 스키마와 설명. 오류에 쓸 수 있는 항목과 항목 설명을 보여 주려는 것이다.
 * 판별 유니언은 입력 값의 판별 키로 갈래를 고른다. 위치를 따라갈 수 없으면 null.
 */
function schemaAt(
  schema: z.ZodType,
  path: Path,
  input: unknown,
): { schema: unknown; description: string | undefined } | null {
  let current: unknown = schema;
  let description: string | undefined;
  let value = input;
  let i = 0;
  for (;;) {
    // 설명은 감싼 쪽(default 등)에도 안쪽에도 붙을 수 있다. 바깥에 붙은 것을 우선한다.
    for (let inner = current; inner instanceof z.ZodType; inner = unwrapOnce(inner)) {
      description ??= inner.description;
    }
    current = unwrap(current);
    if (current instanceof z.ZodDiscriminatedUnion) {
      const discriminator = current.def.discriminator;
      const tag = valueAt(value, [discriminator]);
      current = current.options.find((option) => {
        const field = option instanceof z.ZodObject ? option.shape[discriminator] : undefined;
        return field instanceof z.ZodLiteral && field.values.has(tag as z.core.util.Literal);
      });
      continue;
    }
    const segment = path[i];
    if (segment === undefined) return { schema: current, description };
    value = valueAt(value, [segment]);
    i++;
    description = undefined;
    if (current instanceof z.ZodObject) current = current.shape[segment as string];
    else if (current instanceof z.ZodRecord) current = current.valueType;
    else if (current instanceof z.ZodArray) current = current.element;
    else return null;
  }
}

function unwrap(schema: unknown): unknown {
  let current = schema;
  for (let next = unwrapOnce(current); next !== undefined; next = unwrapOnce(current)) {
    current = next;
  }
  return current;
}

function unwrapOnce(schema: unknown): z.ZodType | undefined {
  if (
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable
  ) {
    return schema.unwrap() as z.ZodType;
  }
  return undefined;
}
