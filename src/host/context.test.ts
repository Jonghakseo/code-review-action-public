import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readActionsContext } from './context.ts';

const ACTIONS_ENV = {
  GITHUB_REPOSITORY: 'acme/app',
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_EVENT_PATH: '/event.json',
  GITHUB_ACTOR: 'alice',
  GITHUB_RUN_ID: '1000',
  GITHUB_RUN_ATTEMPT: '2',
  GITHUB_SERVER_URL: 'https://github.com',
};

function filesWith(payload: unknown) {
  return (path: string) => (path === '/event.json' ? JSON.stringify(payload) : null);
}

test('pull_request 이벤트면 페이로드에서 PR 번호와 action 을 읽는다', () => {
  const context = readActionsContext(
    ACTIONS_ENV,
    filesWith({ action: 'opened', pull_request: { number: 7, title: 't' } }),
  );
  assert.deepEqual(context, {
    repo: { owner: 'acme', name: 'app' },
    prNumber: 7,
    event: 'pull_request',
    action: 'opened',
    actor: 'alice',
    runId: '1000-2',
    runUrl: 'https://github.com/acme/app/actions/runs/1000',
  });
});

test('PR 에 달린 issue_comment 이벤트면 이슈 번호가 PR 번호다', () => {
  const context = readActionsContext(
    { ...ACTIONS_ENV, GITHUB_EVENT_NAME: 'issue_comment' },
    filesWith({ action: 'created', issue: { number: 9, pull_request: { url: 'x' } } }),
  );
  assert.equal(context.prNumber, 9);
  assert.equal(context.action, 'created');
});

test('이슈에 달린 issue_comment 이벤트면 PR 번호가 없다', () => {
  const context = readActionsContext(
    { ...ACTIONS_ENV, GITHUB_EVENT_NAME: 'issue_comment' },
    filesWith({ action: 'created', issue: { number: 9 } }),
  );
  assert.equal(context.prNumber, null);
});

test('페이로드 파일이 없으면 PR 번호와 action 이 null 이다', () => {
  const context = readActionsContext(ACTIONS_ENV, () => null);
  assert.equal(context.prNumber, null);
  assert.equal(context.action, null);
  assert.equal(context.event, 'pull_request');
});

test('페이로드가 JSON 이 아니면 예외 없이 null 이다', () => {
  const context = readActionsContext(ACTIONS_ENV, () => '{oops');
  assert.equal(context.prNumber, null);
  assert.equal(context.action, null);
});

test('Actions 밖이면 이벤트는 local 이고 나머지는 비어 있다', () => {
  assert.deepEqual(
    readActionsContext({}, () => null),
    {
      repo: null,
      prNumber: null,
      event: 'local',
      action: null,
      actor: '',
      runId: null,
      runUrl: null,
    },
  );
});
