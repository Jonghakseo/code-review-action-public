import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Command } from './types.ts';

const ACTIONS_DIR = fileURLToPath(new URL('../../actions/', import.meta.url));
const ACTION_NAMES = ['codex-auth', 'doctor', 'feedback', 'prepare', 'publish', 'review'];

const ActionSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputs: z
    .record(
      z.string(),
      z.object({
        description: z.string().min(1),
        default: z.string().optional(),
        required: z.boolean().optional(),
      }),
    )
    .default({}),
  outputs: z.record(z.string(), z.object({ description: z.string().min(1) })).default({}),
  runs: z.object({ using: z.string(), main: z.string() }),
});

function readAction(name: string) {
  return ActionSchema.parse(parse(readFileSync(`${ACTIONS_DIR}${name}/action.yml`, 'utf8')));
}

test('액션 디렉터리는 정해진 여섯 개다', () => {
  assert.deepEqual(readdirSync(ACTIONS_DIR).sort(), ACTION_NAMES);
});

for (const name of ACTION_NAMES) {
  describe(`actions/${name}`, () => {
    test('node24 로 main.mjs 를 실행하고, main.mjs 는 bootstrap 에 명령 이름을 넘긴다', () => {
      const action = readAction(name);
      assert.deepEqual(action.runs, { using: 'node24', main: 'main.mjs' });
      const main = `${ACTIONS_DIR}${name}/main.mjs`;
      assert.ok(existsSync(main));
      const source = readFileSync(main, 'utf8');
      assert.match(source, /^import \{ run \} from '\.\.\/\.\.\/bootstrap\.mjs';$/m);
      assert.match(source, new RegExp(`^await run\\('${name}'\\);$`, 'm'));
    });

    test('입력의 이름과 기본값이 명령 모듈의 inputs 와 같다', async () => {
      const { command }: { command: Command } = await import(`./${name}.ts`);
      const fromAction = Object.entries(readAction(name).inputs)
        .map(([input, spec]) => [input, spec.default ?? ''])
        .sort();
      const fromCommand = command.inputs
        .filter((input) => input.cliOnly !== true)
        .map((input) => [input.name, input.default ?? ''])
        .sort();
      assert.equal(command.name, name);
      assert.deepEqual(fromCommand, fromAction);
    });
  });
}
