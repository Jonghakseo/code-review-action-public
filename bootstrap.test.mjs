import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { escapeCommandData, installParts, missingParts, npmArgs, npmEnv } from './bootstrap.mjs';
import { RUNTIME_CREDENTIAL_ENV } from './src/backends/runtime-credentials.ts';

describe('installParts', () => {
  test('모델을 부르지 않는 명령은 core 만 설치한다', () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 't', CODEX_AUTH_JSON: '{}' };
    assert.deepEqual(installParts('prepare', env, RUNTIME_CREDENTIAL_ENV), ['core']);
    assert.deepEqual(installParts('publish', env, RUNTIME_CREDENTIAL_ENV), ['core']);
    assert.deepEqual(installParts('feedback', env, RUNTIME_CREDENTIAL_ENV), ['core']);
  });

  test('모델을 부르는 명령은 자격 증명이 있는 런타임만 설치한다', () => {
    assert.deepEqual(
      installParts('review', { CLAUDE_CODE_OAUTH_TOKEN: 't' }, RUNTIME_CREDENTIAL_ENV),
      ['core', 'extras', 'claude'],
    );
    assert.deepEqual(installParts('review', { OPENAI_API_KEY: 'k' }, RUNTIME_CREDENTIAL_ENV), [
      'core',
      'extras',
      'codex',
    ]);
    assert.deepEqual(
      installParts(
        'doctor',
        { ANTHROPIC_API_KEY: 'k', CODEX_API_KEY: 'k' },
        RUNTIME_CREDENTIAL_ENV,
      ),
      ['core', 'extras', 'claude', 'codex'],
    );
  });

  test('값이 빈 변수는 없는 것으로 본다. Actions 는 없는 시크릿을 빈 글로 넘긴다', () => {
    assert.deepEqual(
      installParts(
        'review',
        { CLAUDE_CODE_OAUTH_TOKEN: 't', CODEX_AUTH_JSON: '' },
        RUNTIME_CREDENTIAL_ENV,
      ),
      ['core', 'extras', 'claude'],
    );
    assert.deepEqual(installParts('review', {}, RUNTIME_CREDENTIAL_ENV), ['core', 'extras']);
  });

  test('codex-auth 는 자격 증명과 상관없이 Codex 를 설치한다', () => {
    assert.deepEqual(installParts('codex-auth', {}, RUNTIME_CREDENTIAL_ENV), [
      'core',
      'extras',
      'codex',
    ]);
  });

  test('설치를 고르는 변수 이름은 어댑터가 자격 증명을 읽는 이름과 같다', async () => {
    const { default: claude } = await import('./src/backends/claude.ts');
    const { default: codex } = await import('./src/backends/codex.ts');
    for (const [module, part] of [
      [claude, 'claude'],
      [codex, 'codex'],
    ]) {
      for (const auth of ['subscription', 'api-key']) {
        for (const name of module.credentialEnv(auth)) {
          assert.ok(
            installParts('review', { [name]: 'x' }, RUNTIME_CREDENTIAL_ENV).includes(part),
            `${part} ${name}`,
          );
        }
      }
    }
  });
});

describe('missingParts', () => {
  test('도장이 없거나 잠금 파일 해시가 다르면 처음부터 설치한다', () => {
    assert.equal(missingParts(null, 'h', ['core']), null);
    assert.equal(missingParts({ lockHash: 'old', parts: ['core'] }, 'new', ['core']), null);
    // 예전 형식의 도장 ({ kind })
    assert.equal(missingParts({ lockHash: 'h', kind: 'full' }, 'h', ['core']), null);
  });

  test('앞 단계가 설치한 것은 두고 빠진 것만 고른다', () => {
    assert.deepEqual(
      missingParts({ lockHash: 'h', parts: ['core'] }, 'h', ['core', 'extras', 'claude']),
      ['extras', 'claude'],
    );
    assert.deepEqual(
      missingParts({ lockHash: 'h', parts: ['core', 'extras', 'claude'] }, 'h', ['core']),
      [],
    );
  });
});

describe('npmArgs', () => {
  const common = ['--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];

  test('core 만 처음 설치하면 선택 의존성과 런타임 워크스페이스를 뺀다', () => {
    assert.deepEqual(npmArgs(['core'], true), [
      'ci',
      ...common,
      '--omit=optional',
      '--workspaces=false',
    ]);
  });

  test('런타임을 처음 설치하면 그 워크스페이스만 고르고 선택 의존성(네이티브 바이너리)을 받는다', () => {
    assert.deepEqual(npmArgs(['core', 'extras', 'claude'], true), [
      'ci',
      ...common,
      '--include-workspace-root',
      '--workspace',
      'runtimes/claude',
    ]);
    assert.deepEqual(npmArgs(['core', 'extras'], true), ['ci', ...common, '--workspaces=false']);
  });

  test('이미 설치한 것이 있으면 지우지 않고 더한다', () => {
    assert.deepEqual(npmArgs(['core', 'extras', 'claude', 'codex'], false), [
      'install',
      '--no-save',
      ...common,
      '--include-workspace-root',
      '--workspace',
      'runtimes/claude',
      '--workspace',
      'runtimes/codex',
    ]);
  });
});

describe('npmEnv', () => {
  test('npm 에 필요한 변수만 넘기고 시크릿은 넘기지 않는다', () => {
    const env = npmEnv({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp',
      npm_config_registry: 'https://npm.example',
      NPM_CONFIG_USERCONFIG: '/home/runner/.npmrc',
      HTTPS_PROXY: 'http://proxy:3128',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      RUNNER_TEMP: '/runner/tmp',
      RUNNER_OS: 'Linux',
      RUNNER_ARCH: 'X64',
      RUNNER_TOOL_CACHE: '/opt/hostedtoolcache',
      RUNNER_SECRET_LIKE: 'secret-7',
      RUNNER_NAME: 'runner-1',
      CLAUDE_CODE_OAUTH_TOKEN: 'secret-1',
      ANTHROPIC_API_KEY: 'secret-2',
      OPENAI_API_KEY: 'secret-3',
      CODEX_AUTH_JSON: 'secret-4',
      GITHUB_TOKEN: 'secret-5',
      KB_TOKEN: 'secret-6',
      UNSET: undefined,
    });
    assert.deepEqual(env, {
      PATH: '/usr/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp',
      npm_config_registry: 'https://npm.example',
      NPM_CONFIG_USERCONFIG: '/home/runner/.npmrc',
      HTTPS_PROXY: 'http://proxy:3128',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      RUNNER_TEMP: '/runner/tmp',
      RUNNER_OS: 'Linux',
      RUNNER_ARCH: 'X64',
      RUNNER_TOOL_CACHE: '/opt/hostedtoolcache',
    });
  });
});

describe('escapeCommandData', () => {
  test('워크플로 명령 규칙대로 퍼센트와 줄바꿈을 이스케이프한다', () => {
    assert.equal(escapeCommandData('100%\r\n끝'), '100%25%0D%0A끝');
  });
});
