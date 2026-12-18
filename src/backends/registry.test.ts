import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { UserError } from '../core/errors.ts';
import type { ConfigInput } from '../core/schema/config.ts';
import { makeConfig } from '../testing/builders.ts';
import { createScriptedBackendModule } from './fake.ts';
import { type CreateRegistryInput, createBackendRegistry } from './registry.ts';
import type { BackendContext, BackendModule } from './types.ts';

let tempDir: string;
before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cra-registry-'));
});
after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

const okHandler = () => ({ status: 'ok' as const, output: {}, usage: null });

/** 자격 증명 변수가 없으면 check 에서 missing_credentials 로 답하는 모듈. 받은 context 를 모은다. */
function credentialModule(family: string, credential: string) {
  const contexts: BackendContext[] = [];
  let creates = 0;
  const module: BackendModule = {
    apiVersion: 1,
    family,
    credentialEnv: () => [credential],
    create(context) {
      creates += 1;
      contexts.push(context);
      return {
        async check() {
          return context.env[credential] === undefined
            ? { ok: false, reason: 'missing_credentials', message: `${credential} 가 없습니다` }
            : { ok: true };
        },
        async run() {
          return okHandler();
        },
      };
    },
  };
  return { module, contexts, creates: () => creates };
}

function registryInput(
  config: ConfigInput,
  overrides: Partial<CreateRegistryInput> = {},
): CreateRegistryInput {
  return {
    config: makeConfig(config),
    profiles: Object.keys(config.backends ?? {}),
    env: {},
    trustedConfigDir: null,
    tempDir,
    log: () => {},
    maskSecret: () => {},
    builtins: {},
    ...overrides,
  };
}

describe('createBackendRegistry', () => {
  test('자격 증명이 없는 프로필은 auth 로 막히고, 있는 프로필은 자기 변수만 env 로 받는다', async () => {
    const alpha = credentialModule('alpha', 'ALPHA_TOKEN');
    const beta = credentialModule('beta', 'BETA_TOKEN');
    const masked: string[] = [];
    const logs: string[] = [];
    const registry = await createBackendRegistry(
      registryInput(
        {
          backends: { a: { use: 'alpha' }, b: { use: 'beta', env: ['EXTRA_KEY'] } },
        },
        {
          env: {
            ALPHA_TOKEN: 'alpha-secret-value',
            EXTRA_KEY: 'extra-secret-value',
            GITHUB_TOKEN: 'ghs_should_not_leak',
            PATH: '/usr/bin',
            HOME: '/home/runner',
          },
          builtins: { alpha: async () => alpha.module, beta: async () => beta.module },
          maskSecret: (value) => masked.push(value),
          log: (message) => logs.push(message),
        },
      ),
    );

    assert.equal(registry.blocked('a'), null);
    assert.deepEqual(registry.blocked('b'), { reason: 'auth', message: 'BETA_TOKEN 가 없습니다' });

    assert.deepEqual(alpha.contexts[0]?.env, { ALPHA_TOKEN: 'alpha-secret-value' });
    assert.deepEqual(beta.contexts[0]?.env, { EXTRA_KEY: 'extra-secret-value' });
    assert.deepEqual(alpha.contexts[0]?.systemEnv, { PATH: '/usr/bin', HOME: '/home/runner' });
    assert.deepEqual(masked.sort(), ['alpha-secret-value', 'extra-secret-value']);
    assert.equal(logs.length, 2);
    assert.match(logs[1] ?? '', /b .*건너뜀/);
    assert.equal(registry.isUsable(['a', 'b']), true);
  });

  test('시스템 변수의 프록시 주소에 든 인증 정보는 가리고 값은 그대로 넘긴다', async () => {
    const alpha = credentialModule('alpha', 'ALPHA_TOKEN');
    const masked: string[] = [];
    await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'alpha' } } },
        {
          env: {
            HTTPS_PROXY: 'http://proxy-user:proxy-p%40ss@proxy.internal:3128',
            http_proxy: 'http://token-only-user@proxy.internal:3128',
            NO_PROXY: 'localhost,127.0.0.1',
            PATH: '/usr/bin',
          },
          builtins: { alpha: async () => alpha.module },
          maskSecret: (value) => masked.push(value),
        },
      ),
    );

    assert.deepEqual(masked.sort(), ['proxy-p%40ss', 'proxy-user:proxy-p%40ss', 'token-only-user']);
    assert.equal(
      alpha.contexts[0]?.systemEnv.HTTPS_PROXY,
      'http://proxy-user:proxy-p%40ss@proxy.internal:3128',
    );
  });

  test('entries 는 주어진 프로필 순서 그대로 풀고 계열을 알려 준다', async () => {
    const claudeLike = createScriptedBackendModule({ handler: okHandler, family: 'claude' });
    const codexLike = createScriptedBackendModule({ handler: okHandler, family: 'codex' });
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { c1: { use: 'cl' }, x1: { use: 'cx' }, c2: { use: 'cl' } } },
        { builtins: { cl: async () => claudeLike.module, cx: async () => codexLike.module } },
      ),
    );

    assert.deepEqual(
      registry.entries(['x1', 'c2', 'c1']).map((entry) => [entry.profile, entry.family]),
      [
        ['x1', 'codex'],
        ['c2', 'claude'],
        ['c1', 'claude'],
      ],
    );
  });

  test('넘기지 않은 프로필만 만든다', async () => {
    const alpha = credentialModule('alpha', 'ALPHA_TOKEN');
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'alpha' }, unused: { use: 'alpha' } } },
        { profiles: ['a', 'a'], builtins: { alpha: async () => alpha.module } },
      ),
    );

    assert.equal(alpha.creates(), 1);
    assert.throws(() => registry.entries(['unused']), /넘기지 않은 프로필/);
  });

  test('block 한 프로필은 그 뒤 blocked 로 사유가 나오고, 다 막히면 쓸 수 없는 체인이 된다', async () => {
    const fake = createScriptedBackendModule({ handler: okHandler });
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'f' }, b: { use: 'f' } } },
        { builtins: { f: async () => fake.module } },
      ),
    );

    registry.block('a', 'rate_limited', '한도 초과');
    assert.deepEqual(registry.blocked('a'), { reason: 'rate_limited', message: '한도 초과' });
    assert.equal(registry.blocked('b'), null);
    assert.equal(registry.isUsable(['a', 'b']), true);
    assert.equal(registry.isUsable(['a']), false);

    registry.block('b', 'auth', '거부됨');
    assert.equal(registry.isUsable(['a', 'b']), false);
  });

  test('check 가 예외를 던지면 그 프로필만 unavailable 로 막는다', async () => {
    const throwing: BackendModule = {
      apiVersion: 1,
      family: 'boom',
      create: () => ({
        check: async () => {
          throw new Error('바이너리 없음');
        },
        run: async () => okHandler(),
      }),
    };
    const fake = createScriptedBackendModule({ handler: okHandler });
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'boom' }, b: { use: 'f' } } },
        { builtins: { boom: async () => throwing, f: async () => fake.module } },
      ),
    );

    assert.equal(registry.blocked('a')?.reason, 'unavailable');
    assert.match(registry.blocked('a')?.message ?? '', /바이너리 없음/);
    assert.equal(registry.blocked('b'), null);
  });

  test('같은 프로필을 여러 에이전트가 써도 create 는 한 번만 불린다', async () => {
    const alpha = credentialModule('alpha', 'ALPHA_TOKEN');
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'alpha' }, b: { use: 'alpha' } } },
        { profiles: ['a', 'b', 'a'], builtins: { alpha: async () => alpha.module } },
      ),
    );

    assert.equal(alpha.creates(), 2);
    assert.equal(registry.entries(['a'])[0]?.backend, registry.entries(['b', 'a'])[1]?.backend);
  });

  test('dispose 는 모든 백엔드의 dispose 를 부른다', async () => {
    let disposed = 0;
    const module: BackendModule = {
      apiVersion: 1,
      family: 'disp',
      create: () => ({
        check: async () => ({ ok: true }),
        run: async () => okHandler(),
        dispose: async () => {
          disposed += 1;
        },
      }),
    };
    const registry = await createBackendRegistry(
      registryInput(
        { backends: { a: { use: 'd' }, b: { use: 'd' } } },
        { builtins: { d: async () => module } },
      ),
    );
    await registry.dispose();
    assert.equal(disposed, 2);
  });

  describe('사용자 정의 모듈', () => {
    let configDir: string;
    before(async () => {
      configDir = await mkdtemp(join(tmpdir(), 'cra-config-'));
      await writeFile(
        join(configDir, 'good.mjs'),
        `export default {
          apiVersion: 1,
          family: 'custom',
          create: (context) => ({
            check: async () => ({ ok: true }),
            run: async () => ({ status: 'ok', output: { profile: context.profile }, usage: null }),
          }),
        };\n`,
      );
      await writeFile(
        join(configDir, 'bad-version.mjs'),
        `export default { apiVersion: 2, family: 'custom', create: () => ({}) };\n`,
      );
      await writeFile(
        join(configDir, 'bad-family.mjs'),
        `export default { apiVersion: 1, family: 'Custom_X', create: () => ({}) };\n`,
      );
      await writeFile(join(configDir, 'no-default.mjs'), 'export const x = 1;\n');
    });
    after(async () => {
      await rm(configDir, { recursive: true, force: true });
    });

    const customInput = (use: string, dir: string | null) =>
      registryInput({ backends: { mine: { use } } }, { trustedConfigDir: dir });

    test('설정 디렉터리 안의 .mjs 모듈을 읽어 백엔드로 쓴다', async () => {
      const registry = await createBackendRegistry(customInput('./good.mjs', configDir));
      const [entry] = registry.entries(['mine']);
      assert.equal(entry?.family, 'custom');
      assert.equal(registry.blocked('mine'), null);
    });

    for (const [file, pattern] of [
      ['./bad-version.mjs', /apiVersion/],
      ['./bad-family.mjs', /family/],
      ['./no-default.mjs', /default export/],
      ['./missing.mjs', /읽지 못했습니다/],
    ] as const) {
      test(`계약에 맞지 않는 모듈(${file})은 E_EXTENSION_INVALID 로 거부한다`, async () => {
        await assert.rejects(
          createBackendRegistry(customInput(file, configDir)),
          (error: unknown) =>
            error instanceof UserError &&
            error.code === 'E_EXTENSION_INVALID' &&
            pattern.test(error.message),
        );
      });
    }

    test('설정 디렉터리 밖을 가리키는 경로는 E_EXTENSION_INVALID 로 거부한다', async () => {
      await assert.rejects(
        createBackendRegistry(customInput('../outside.mjs', configDir)),
        (error: unknown) =>
          error instanceof UserError &&
          error.code === 'E_EXTENSION_INVALID' &&
          /밖을 가리킵니다/.test(error.message),
      );
    });

    test('trustedConfigDir 가 없으면 E_EXTENSION_INVALID 로 거부한다', async () => {
      await assert.rejects(
        createBackendRegistry(customInput('./good.mjs', null)),
        (error: unknown) => error instanceof UserError && error.code === 'E_EXTENSION_INVALID',
      );
    });

    test('내장 모듈도 계약을 검증한다', async () => {
      const broken = { apiVersion: 1, family: 'ok' } as unknown as BackendModule;
      await assert.rejects(
        createBackendRegistry(
          registryInput({ backends: { a: { use: 'x' } } }, { builtins: { x: async () => broken } }),
        ),
        (error: unknown) =>
          error instanceof UserError &&
          error.code === 'E_EXTENSION_INVALID' &&
          /create/.test(error.message),
      );
    });
  });
});
