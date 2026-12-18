import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { ConfigSchema } from '../src/core/schema/config.ts';

/**
 * 설정 JSON Schema(`schema/config.schema.json`)를 만든다. 에디터의 자동 완성과 검사에 쓴다.
 *
 *   node scripts/generate-config-schema.ts           파일을 다시 쓴다
 *   node scripts/generate-config-schema.ts --check   파일이 최신이 아니면 종료 코드 1
 */

export const SCHEMA_PATH = new URL('../schema/config.schema.json', import.meta.url);

/** 생성 결과. 2칸 들여쓰기와 끝 줄바꿈으로 고정해서 다시 만들어도 diff 가 없다. */
export function generateConfigSchema(): string {
  // 설정 파일에 적는 모양이 대상이다. 기본값이 있는 항목은 선택이어야 하므로 input 쪽으로 만든다.
  const schema = z.toJSONSchema(ConfigSchema, { io: 'input' });
  const { $schema, ...rest } = schema;
  const document = {
    $schema,
    $id: 'urn:code-review-action:config',
    title: 'code-review-action 설정',
    ...rest,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

if (import.meta.main) {
  const expected = generateConfigSchema();
  if (process.argv.includes('--check')) {
    const current = await readFile(SCHEMA_PATH, 'utf8').catch(() => null);
    if (current !== expected) {
      process.stderr.write(
        'schema/config.schema.json 이 최신이 아닙니다. npm run schema 로 다시 만드세요.\n',
      );
      process.exitCode = 1;
    }
  } else {
    await writeFile(SCHEMA_PATH, expected);
    process.stdout.write('schema/config.schema.json 을 만들었습니다.\n');
  }
}
