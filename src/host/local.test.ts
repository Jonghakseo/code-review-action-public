import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalHost } from './local.ts';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) },
  };
}

test('등록한 시크릿은 로그와 잡 요약에서 가려진다', async () => {
  const { out, err, io } = capture();
  const host = createLocalHost({ inputs: {}, env: {} }, io);
  host.maskSecret('tok');
  host.maskSecret('token-123');
  host.info('토큰은 token-123 이다');
  host.warning('tok 만 있다');
  host.output('secret', 'token-123');
  await host.group('묶음 tok', async () => undefined);
  await host.appendSummary('요약 token-123');
  assert.equal(
    err.join(''),
    '[info] 토큰은 *** 이다\n[warn] *** 만 있다\n[debug] output secret=***\n[group] 묶음 ***\n',
  );
  assert.equal(out.join(''), '요약 ***\n');
});

test('없는 입력은 빈 문자열이고 있는 입력은 앞뒤 공백을 뗀다', () => {
  const host = createLocalHost({ inputs: { mode: ' full ' }, env: {} }, capture().io);
  assert.equal(host.input('mode'), 'full');
  assert.equal(host.input('pr-number'), '');
});

test('env 를 주면 그 환경변수를 쓴다', () => {
  const host = createLocalHost({ inputs: {}, env: { A: '1' } }, capture().io);
  assert.deepEqual(host.env, { A: '1' });
  assert.equal(host.kind, 'local');
});

test('group 은 감싼 함수의 결과를 돌려준다', async () => {
  const host = createLocalHost({ inputs: {}, env: {} }, capture().io);
  assert.equal(await host.group('g', async () => 42), 42);
});
