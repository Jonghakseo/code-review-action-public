import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isUserError } from '../core/errors.ts';
import { createLocalHost } from '../host/index.ts';
import { command, describeOutcome, localTarget, parseOriginUrl } from './local.ts';

const silent = { stdout: () => {}, stderr: () => {} };

function hostWith(inputs: Record<string, string>) {
  return createLocalHost({ inputs, env: {} }, silent);
}

const isInputError = (error: unknown) => isUserError(error) && error.code === 'E_INPUT_INVALID';

describe('localTarget', () => {
  test('pr 만 주면 PR 대상이다', () => {
    assert.deepEqual(localTarget(hostWith({ pr: '123' })), { kind: 'pr', number: 123 });
  });

  test('base 만 주면 로컬 브랜치 대상이다', () => {
    assert.deepEqual(localTarget(hostWith({ base: 'main' })), { kind: 'base', ref: 'main' });
  });

  test('pr 과 base 를 둘 다 주면 입력 오류다', () => {
    assert.throws(() => localTarget(hostWith({ pr: '1', base: 'main' })), isInputError);
  });

  test('pr 도 base 도 없으면 입력 오류다', () => {
    assert.throws(() => localTarget(hostWith({})), isInputError);
  });

  test('pr 이 양의 정수가 아니면 입력 오류다', () => {
    assert.throws(() => localTarget(hostWith({ pr: '0' })), isInputError);
    assert.throws(() => localTarget(hostWith({ pr: 'abc' })), isInputError);
  });

  test('명령을 돌려도 입력 검증이 먼저 막는다', async () => {
    await assert.rejects(() => command.run(hostWith({})), isInputError);
  });

  test('backend 가 real, fake 가 아니면 입력 오류다', async () => {
    await assert.rejects(() => command.run(hostWith({ base: 'main', backend: 'x' })), isInputError);
  });
});

describe('parseOriginUrl', () => {
  const expected = { owner: 'acme', name: 'web-app' };

  test('https 주소에서 owner/name 을 뽑는다 (.git 유무 모두)', () => {
    assert.deepEqual(parseOriginUrl('https://github.com/acme/web-app.git'), expected);
    assert.deepEqual(parseOriginUrl('https://github.com/acme/web-app'), expected);
    assert.deepEqual(parseOriginUrl('https://github.com/acme/web-app/\n'), expected);
  });

  test('ssh 주소에서 owner/name 을 뽑는다 (.git 유무 모두)', () => {
    assert.deepEqual(parseOriginUrl('git@github.com:acme/web-app.git'), expected);
    assert.deepEqual(parseOriginUrl('git@github.com:acme/web-app'), expected);
    assert.deepEqual(parseOriginUrl('ssh://git@github.com/acme/web-app.git'), expected);
  });

  test('이름에 점이 있어도 .git 만 뗀다', () => {
    assert.deepEqual(parseOriginUrl('git@github.com:acme/site.io.git'), {
      owner: 'acme',
      name: 'site.io',
    });
  });

  test('owner/name 모양이 아니면 null 이다', () => {
    assert.equal(parseOriginUrl('not-a-url'), null);
    assert.equal(parseOriginUrl(''), null);
  });
});

describe('describeOutcome', () => {
  test('고른 리뷰어와 고른 방법, 오케스트레이터 판정과 게시 판정을 한 줄로 보인다', () => {
    assert.equal(
      describeOutcome({
        mode: 'full',
        selection: {
          selected: [
            { name: 'general', by: 'always', reason: '' },
            { name: 'ui', by: 'orchestrator', reason: '뷰가 바뀐다' },
          ],
          skipped: [],
        },
        proposedVerdict: 'approve',
        verdict: 'comment',
        verdictCap: 'not_allowed',
      }),
      '리뷰어: general (항상), ui (오케스트레이터). 오케스트레이터 판정 approve, 게시 판정 comment (not_allowed).',
    );
  });

  test('재리뷰이고 오케스트레이터가 판정하지 못했으면 그렇게 적는다', () => {
    assert.equal(
      describeOutcome({
        mode: 'rereview',
        selection: { selected: [], skipped: [] },
        proposedVerdict: null,
        verdict: 'comment',
        verdictCap: 'no_decision',
      }),
      '리뷰어: 재리뷰 에이전트. 오케스트레이터 판정 없음, 게시 판정 comment (no_decision).',
    );
  });
});
