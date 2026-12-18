import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ConfigSchema, DEFAULT_IGNORE_PATHS } from '../src/core/schema/config.ts';
import { DOCS_PATH, generateConfigDocs } from './generate-config-docs.ts';

test('커밋된 docs/guide/configuration.md 가 생성 결과와 같다', async () => {
  const committed = await readFile(DOCS_PATH, 'utf8');
  assert.equal(
    committed,
    generateConfigDocs(),
    'node scripts/generate-config-docs.ts 로 다시 만드세요.',
  );
});

test('스키마의 최상위 키마다 문서에 절이 있다', () => {
  const docs = generateConfigDocs();
  for (const key of Object.keys(ConfigSchema.shape)) {
    assert.ok(docs.includes(`\n## \`${key}\`\n`), `${key} 절이 없습니다`);
  }
});

test('중첩된 항목도 하위 절이나 표로 풀려 있다', () => {
  const docs = generateConfigDocs();
  for (const heading of [
    '### `backends.<이름>`',
    '### `agents.<이름>`',
    '#### `agents.<이름>.activation`',
    '#### `knowledge.sources[]`: `type: files`',
    '#### `knowledge.sources[]`: `type: command`',
    '#### `knowledge.sources[]`: `type: mcp`',
  ]) {
    assert.ok(docs.includes(`\n${heading}\n`), `${heading} 가 없습니다`);
  }
  for (const glob of DEFAULT_IGNORE_PATHS) assert.ok(docs.includes(`- \`${glob}\``));
});

test('다시 만들어도 결과가 같다', () => {
  assert.equal(generateConfigDocs(), generateConfigDocs());
});
