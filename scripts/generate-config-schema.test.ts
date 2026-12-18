import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ConfigSchema } from '../src/core/schema/config.ts';
import { generateConfigSchema, SCHEMA_PATH } from './generate-config-schema.ts';

const TEMPLATE_PATH = new URL('../templates/config/config.yml', import.meta.url);

test('커밋된 schema/config.schema.json 이 생성 결과와 같다', async () => {
  const committed = await readFile(SCHEMA_PATH, 'utf8');
  assert.equal(committed, generateConfigSchema(), 'npm run schema 로 다시 만드세요.');
});

test('생성 결과에 $id 와 title 이 있고 모르는 키를 막는다', () => {
  const schema = JSON.parse(generateConfigSchema());
  assert.equal(typeof schema.$id, 'string');
  assert.equal(typeof schema.title, 'string');
  assert.equal(schema.additionalProperties, false);
});

test('설정 예시를 그대로 쓰면 기본 설정과 같다', async () => {
  const template = parse(await readFile(TEMPLATE_PATH, 'utf8'), { uniqueKeys: true });
  assert.deepEqual(ConfigSchema.parse(template), ConfigSchema.parse({}));
});

test('설정 예시의 주석 처리된 항목을 풀어도 스키마가 받아들인다', async () => {
  const text = await readFile(TEMPLATE_PATH, 'utf8');
  // 주석 처리된 설정 줄(`# key: ...`, `#   - ...`)만 푼다. 한국어 설명과 구분선은 주석으로 남는다.
  const uncommented = text
    .split('\n')
    .map((line) => {
      const match = /^# ?(.*)$/.exec(line);
      const content = match?.[1] ?? '';
      const code = content.split(' #')[0] ?? '';
      const isSetting =
        /^\s*[a-zA-Z"[-]/.test(content) && !/[가-힣─]/.test(code) && !content.startsWith('yaml-');
      return match && isSetting ? content : line;
    })
    .join('\n');
  // 지식 소스는 기본값과 예시를 따로 보여 주므로 뒤의 예시가 이긴다.
  const result = ConfigSchema.safeParse(parse(uncommented, { uniqueKeys: false }));
  assert.ok(result.success, JSON.stringify(result.error?.issues));
  assert.equal(result.data.knowledge.sources.length, 3);
  assert.equal(result.data.backends['in-house']?.use, './backends/in-house.mjs');
});
