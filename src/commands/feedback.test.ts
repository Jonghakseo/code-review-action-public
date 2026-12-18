import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { UserError } from '../core/errors.ts';
import { command, parseFeedbackInputs } from './feedback.ts';

function parse(inputs: Record<string, string>, env: Record<string, string> = {}) {
  return parseFeedbackInputs((name) => inputs[name] ?? '', env);
}

function assertInputError(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof UserError);
    assert.equal(error.code, 'E_INPUT_INVALID');
    assert.match(error.message, pattern);
    return true;
  });
}

describe('parseFeedbackInputs', () => {
  test('기본값은 collect 와 30일이고 토큰과 저장소는 환경변수에서 읽는다', () => {
    assert.deepEqual(
      parse({ 'data-dir': 'data' }, { GH_TOKEN: 'gh', GITHUB_REPOSITORY: 'acme/web' }),
      {
        command: 'collect',
        token: 'gh',
        repo: { owner: 'acme', name: 'web' },
        dataDir: 'data',
        sinceDays: 30,
        botLogins: [],
      },
    );
  });

  test('입력의 토큰이 GITHUB_TOKEN 보다, GITHUB_TOKEN 이 GH_TOKEN 보다 먼저다', () => {
    const env = { GITHUB_TOKEN: 'env', GH_TOKEN: 'gh', GITHUB_REPOSITORY: 'acme/web' };
    const fromInput = parse({ 'data-dir': 'd', 'github-token': 'input' }, env);
    const fromEnv = parse({ 'data-dir': 'd' }, env);
    assert.equal(fromInput.command === 'collect' && fromInput.token, 'input');
    assert.equal(fromEnv.command === 'collect' && fromEnv.token, 'env');
  });

  test('bot-logins 는 쉼표로 나누고 정규화한다', () => {
    const parsed = parse(
      { 'data-dir': 'd', 'bot-logins': ' Review-Bot[bot], ,other ', repo: 'a/b' },
      { GITHUB_TOKEN: 't' },
    );
    assert.deepEqual(parsed.command === 'collect' && parsed.botLogins, ['review-bot', 'other']);
  });

  test('repo 입력이 GITHUB_REPOSITORY 보다 먼저다', () => {
    const parsed = parse(
      { 'data-dir': 'd', repo: 'mine/repo' },
      { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'acme/web' },
    );
    assert.deepEqual(parsed.command === 'collect' && parsed.repo, { owner: 'mine', name: 'repo' });
  });

  test('collect 에 토큰이 없으면 E_INPUT_INVALID 다', () => {
    assertInputError(() => parse({ 'data-dir': 'd', repo: 'a/b' }), /토큰/);
  });

  test('collect 에 저장소가 없거나 형식이 틀리면 E_INPUT_INVALID 다', () => {
    assertInputError(() => parse({ 'data-dir': 'd' }, { GITHUB_TOKEN: 't' }), /owner\/name/);
    assertInputError(
      () => parse({ 'data-dir': 'd', repo: 'a/b/c' }, { GITHUB_TOKEN: 't' }),
      /owner\/name/,
    );
  });

  test('report 는 토큰 없이 되고 report-file 기본값은 data-dir 아래 report.md 다', () => {
    assert.deepEqual(parse({ command: 'report', 'data-dir': 'data', 'since-days': '0' }), {
      command: 'report',
      dataDir: 'data',
      sinceDays: 0,
      reportFile: join('data', 'report.md'),
    });
  });

  test('data-dir 가 비어 있으면 E_INPUT_INVALID 다', () => {
    assertInputError(() => parse({ command: 'report' }), /data-dir/);
  });

  test('since-days 가 0 이상의 정수가 아니면 E_INPUT_INVALID 다', () => {
    for (const value of ['-1', '1.5', 'abc']) {
      assertInputError(
        () => parse({ command: 'report', 'data-dir': 'd', 'since-days': value }),
        /since-days/,
      );
    }
  });

  test('알 수 없는 command 는 E_INPUT_INVALID 다', () => {
    assertInputError(() => parse({ command: 'publish', 'data-dir': 'd' }), /collect 나 report/);
  });
});

describe('command', () => {
  test('저장소 입력은 터미널 전용이다', () => {
    assert.equal(command.name, 'feedback');
    assert.deepEqual(
      command.inputs.filter((input) => input.cliOnly).map((input) => input.name),
      ['repo'],
    );
  });
});
