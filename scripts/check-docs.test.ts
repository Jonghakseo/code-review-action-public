import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { parseDocument } from 'yaml';
import { loadConfig } from '../src/config/load.ts';
import { isUserError } from '../src/core/errors.ts';
import { ConfigSchema } from '../src/core/schema/config.ts';
import { createMemoryTree } from '../src/testing/memory-tree.ts';

/**
 * 사용 문서가 낡지 않았는지 확인한다.
 * - 문서의 설정 예시(` ```yaml ` 블록 중 설정 파일의 조각)가 지금의 설정 읽기를 통과한다.
 * - 문서 사이의 상대 링크가 있는 파일을 가리킨다.
 */

const ROOT = join(import.meta.dirname, '..');
const CONFIG_DIR = '.github/code-review';
const BUILTIN_AGENTS_DIR = join(ROOT, 'agents');

/**
 * 문서의 예시가 만드는 사용자 정의 리뷰어의 이름. 이 이름을 가리키는 설정 조각은 빈 정의 파일을 곁들여 읽는다.
 * 여기에 없는 이름은 내장 에이전트여야 한다. 그래서 없어진 이름(`router`, `dependencies`)을 쓴 예시는 실패한다.
 */
const DOC_CUSTOM_AGENTS: ReadonlySet<string> = new Set(['api-compat', 'payments']);

type YamlBlock = { file: string; line: number; text: string };

async function guideFiles(): Promise<string[]> {
  const names = await readdir(join(ROOT, 'docs/guide'));
  return [
    'README.md',
    ...names
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => `docs/guide/${name}`),
  ];
}

/** `docs/**\/*.md`, README.md, AGENTS.md. 저장소 루트 기준 경로. */
async function linkedFiles(): Promise<string[]> {
  const entries = await readdir(join(ROOT, 'docs'), { recursive: true });
  return [
    'README.md',
    'AGENTS.md',
    ...entries
      .filter((entry) => entry.endsWith('.md'))
      .sort()
      .map((entry) => `docs/${entry}`),
  ];
}

/**
 * 울타리 코드 블록 중 정보 문자열이 `yaml` 인 것. 목록 안의 들여 쓴 블록도 찾는다 (들여쓰기를 뗀다).
 * line 은 여는 울타리의 줄 번호(1부터)다.
 */
function yamlBlocks(file: string, text: string): YamlBlock[] {
  const lines = text.split('\n');
  const blocks: YamlBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^(\s*)(`{3,}|~{3,})\s*(\S*)/.exec(lines[i] ?? '');
    if (open === null) continue;
    const indent = open[1] ?? '';
    const fence = open[2] ?? '```';
    let end = i + 1;
    while (end < lines.length && (lines[end] ?? '').trim() !== fence) end += 1;
    if (open[3] === 'yaml' || open[3] === 'yml') {
      const body = lines
        .slice(i + 1, end)
        .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()));
      blocks.push({ file, line: i + 1, text: body.join('\n') });
    }
    i = end;
  }
  return blocks;
}

const CONFIG_KEYS: ReadonlySet<string> = new Set(Object.keys(ConfigSchema.shape));

/** 설정 파일의 조각인지: 매핑이고 모든 최상위 키가 설정의 최상위 키다. */
function asConfigFragment(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => CONFIG_KEYS.has(key))) return null;
  return value as Record<string, unknown>;
}

/** 조각이 가리키는 에이전트 이름 중 DOC_CUSTOM_AGENTS 에 있는 것. */
function customAgentsIn(fragment: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const agents = fragment.agents;
  if (agents !== null && typeof agents === 'object') {
    for (const name of Object.keys(agents)) names.add(name);
  }
  const knowledge = fragment.knowledge as { sources?: Array<{ attachTo?: unknown }> } | undefined;
  for (const source of knowledge?.sources ?? []) {
    if (Array.isArray(source.attachTo)) {
      for (const name of source.attachTo) if (typeof name === 'string') names.add(name);
    }
  }
  return [...names].filter((name) => DOC_CUSTOM_AGENTS.has(name)).sort();
}

function where(block: YamlBlock): string {
  return `${block.file}:${block.line}`;
}

describe('문서의 설정 예시', () => {
  test('설정 조각이 지금의 설정 스키마와 설정 읽기를 통과한다', async () => {
    const fragments: Array<{ block: YamlBlock; fragment: Record<string, unknown> }> = [];
    for (const file of await guideFiles()) {
      const text = await readFile(join(ROOT, file), 'utf8');
      for (const block of yamlBlocks(file, text)) {
        const doc = parseDocument(block.text, { uniqueKeys: true });
        assert.equal(
          doc.errors.length,
          0,
          `${where(block)} 의 YAML 을 읽지 못했습니다: ${doc.errors.map((error) => error.message).join('; ')}`,
        );
        const fragment = asConfigFragment(doc.toJS());
        if (fragment !== null) fragments.push({ block, fragment });
      }
    }
    assert.ok(
      fragments.length > 0,
      '설정 조각을 하나도 찾지 못했습니다. 가리는 규칙을 확인하세요.',
    );

    for (const { block, fragment } of fragments) {
      const parsed = ConfigSchema.safeParse({ version: 1, ...fragment });
      assert.ok(
        parsed.success,
        `${where(block)} 의 설정 예시가 스키마에 맞지 않습니다:\n${parsed.error?.message ?? ''}`,
      );

      const files: Record<string, string> = { [`${CONFIG_DIR}/config.yml`]: block.text };
      for (const name of customAgentsIn(fragment)) {
        files[`${CONFIG_DIR}/agents/${name}.md`] =
          '---\ndescription: 문서 예시의 리뷰어\nactivation:\n  labels: [docs]\n---\n문서 예시.\n';
      }
      try {
        await loadConfig({
          tree: createMemoryTree(files, 'docs'),
          configDir: CONFIG_DIR,
          builtinAgentsDir: BUILTIN_AGENTS_DIR,
        });
      } catch (error) {
        if (!isUserError(error)) throw error;
        assert.fail(`${where(block)} 의 설정 예시를 읽지 못했습니다:\n${error.message}`);
      }
    }
  });
});

describe('문서의 링크', () => {
  test('상대 링크가 있는 파일을 가리킨다', async () => {
    const broken: string[] = [];
    let checked = 0;
    for (const file of await linkedFiles()) {
      const text = await readFile(join(ROOT, file), 'utf8');
      for (const { line, target } of relativeLinks(text)) {
        checked += 1;
        const path = join(ROOT, dirname(file), decodeURIComponent(target));
        if (!(await exists(path))) {
          broken.push(`${file}:${line}: ${target} (${relative(ROOT, path)} 이 없습니다)`);
        }
      }
    }
    assert.ok(checked > 0, '상대 링크를 하나도 찾지 못했습니다. 찾는 규칙을 확인하세요.');
    assert.deepEqual(broken, [], `깨진 링크:\n${broken.join('\n')}`);
  });
});

/**
 * `[글](경로)` 꼴의 상대 링크. 주소(스킴이 있는 것)와 문서 안 앵커(`#…`)는 뺀다. 경로의 `#앵커` 는 뗀다.
 * 울타리 코드 블록과 인라인 코드 안은 보지 않는다.
 */
function relativeLinks(text: string): Array<{ line: number; target: string }> {
  const links: Array<{ line: number; target: string }> = [];
  let fence: string | null = null;
  text.split('\n').forEach((raw, index) => {
    const open = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (open !== null) {
      const marker = open[1] ?? '';
      if (fence === null) fence = marker;
      else if (raw.trim() === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const prose = raw.replace(/(`+)[\s\S]*?\1/g, '');
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const href = match[1] ?? '';
      if (href === '' || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      const target = href.split('#')[0] ?? '';
      if (target !== '') links.push({ line: index + 1, target });
    }
  });
  return links;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
