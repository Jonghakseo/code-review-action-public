import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedactor, MIN_SECRET_LENGTH, secretValuesFromEnv } from './redact.ts';

test('등록한 값이 나오는 곳을 모두 지운다', () => {
  const redactor = createRedactor(['ghp_abcdefgh1234']);
  assert.equal(redactor.redact('a ghp_abcdefgh1234 b ghp_abcdefgh1234'), 'a *** b ***');
});

test('정규식 특수문자가 든 시크릿도 글자 그대로 지운다', () => {
  const secret = 'a.b*c+d?(e)[f]$^|\\';
  const redactor = createRedactor([secret]);
  assert.equal(redactor.redact(`x=${secret};`), 'x=***;');
  assert.equal(redactor.redact('aXbbbcdde'), 'aXbbbcdde');
});

test('여러 줄 시크릿을 지운다', () => {
  const pem = '-----BEGIN KEY-----\nMIIEvQIBADANBg\n-----END KEY-----';
  const redactor = createRedactor([pem]);
  assert.equal(redactor.redact(`키:\n${pem}\n끝`), '키:\n***\n끝');
});

test('한 시크릿이 다른 시크릿의 일부면 긴 것부터 지운다', () => {
  const redactor = createRedactor(['token-12345678']);
  redactor.add('token-12345678-extended');
  assert.equal(redactor.redact('token-12345678-extended / token-12345678'), '*** / ***');
});

test('base64, 16진수, URL 인코딩한 시크릿도 지운다', () => {
  const secret = 'sk-ant?secret/value+1';
  const redactor = createRedactor([secret]);
  const bytes = Buffer.from(secret);
  const encodings = [
    bytes.toString('base64'),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('base64url'),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    encodeURIComponent(secret),
  ];
  for (const encoded of encodings) {
    assert.equal(redactor.redact(`[${encoded}]`), '[***]', encoded);
  }
});

test('JSON 값 안의 토큰을 따로 지운다', () => {
  const auth = JSON.stringify({
    tokens: { access_token: 'eyJhbGciOiJIUzI1NiJ9.payload', id: ['refresh-abcdefgh'] },
    mode: 'chatgpt',
  });
  const redactor = createRedactor([auth]);
  assert.equal(
    redactor.redact('access=eyJhbGciOiJIUzI1NiJ9.payload refresh=refresh-abcdefgh mode=chatgpt'),
    'access=*** refresh=*** mode=chatgpt',
  );
});

test('짧거나 공백뿐인 값은 등록하지 않고 앞뒤 공백은 뗀다', () => {
  const short = 'x'.repeat(MIN_SECRET_LENGTH - 1);
  const redactor = createRedactor([short, '          ', '  padded-secret  ']);
  assert.equal(redactor.redact(`${short} padded-secret`), `${short} ***`);
});

test('redactDeep 은 키는 두고 문자열 값만 지운 새 값을 돌려준다', () => {
  const redactor = createRedactor(['secret-value-1']);
  const input = {
    'secret-value-1': ['secret-value-1', 3, null, true],
    nested: { text: 'a secret-value-1 b' },
  };
  const output = redactor.redactDeep(input);
  assert.deepEqual(output, {
    'secret-value-1': ['***', 3, null, true],
    nested: { text: 'a *** b' },
  });
  assert.deepEqual(input.nested, { text: 'a secret-value-1 b' });
  assert.equal(input['secret-value-1'][0], 'secret-value-1');
});

test('이름이 시크릿 패턴에 맞는 환경변수의 값을 고른다', () => {
  const env = {
    GITHUB_TOKEN: 'ghs_token',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    OPENAI_API_KEY: 'sk-key',
    DB_PASSWORD: 'pw',
    GITHUB_REPOSITORY: 'acme/app',
    HOME: '/home/runner',
    EMPTY_SECRET: '',
    MISSING_TOKEN: undefined,
    KB_URL: 'https://kb.internal',
  };
  assert.deepEqual(secretValuesFromEnv(env, []), ['ghs_token', 'oauth', 'sk-key', 'pw']);
  assert.deepEqual(secretValuesFromEnv(env, ['KB_URL']), [
    'ghs_token',
    'oauth',
    'sk-key',
    'pw',
    'https://kb.internal',
  ]);
});

test('AUTH 는 단어로 있을 때만 시크릿 이름으로 본다', () => {
  const env = {
    GIT_AUTHOR_NAME: 'Kim Chulsoo',
    GIT_AUTHOR_EMAIL: 'kim@example.com',
    AUTHOR: 'someone-name',
    CODEX_AUTH_JSON: '{"token":"x"}',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
    BASIC_AUTH: 'user:pass',
    MY_OAUTH: 'oauth-only',
  };
  assert.deepEqual(secretValuesFromEnv(env, []), [
    '{"token":"x"}',
    'oauth-token',
    'user:pass',
    'oauth-only',
  ]);
});
