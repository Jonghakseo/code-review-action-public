import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { UserError } from '../core/errors.ts';
import { decodeResultData, encodeResultData, RESULT_DATA_MAX_CHARS } from './handoff.ts';

describe('결과를 잡 출력으로 넘기는 인코딩', () => {
  test('인코딩한 글을 풀면 원래 글이다 (한글, 줄바꿈 포함)', () => {
    const json = JSON.stringify(
      { title: '만료 조건이 뒤집혔다', body: '첫 줄\n둘째 줄 `코드`' },
      null,
      2,
    );
    const data = encodeResultData(json);
    assert.ok(data !== null);
    assert.match(data, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(decodeResultData(data), json);
  });

  test('되풀이가 많은 JSON 은 원래보다 훨씬 작아진다', () => {
    const finding = {
      title: '지적',
      severity: 'should',
      path: 'src/a.ts',
      body: '설명 '.repeat(50),
    };
    const json = JSON.stringify({ findings: Array.from({ length: 200 }, () => finding) });
    const data = encodeResultData(json);
    assert.ok(data !== null);
    assert.ok(data.length < json.length / 10);
  });

  test('인코딩한 글이 상한을 넘으면 null 이다 (환경변수 하나의 크기 제한)', () => {
    // 무작위 글은 줄어들지 않는다.
    const json = JSON.stringify({ noise: randomBytes(RESULT_DATA_MAX_CHARS).toString('hex') });
    assert.equal(encodeResultData(json), null);
  });

  test('base64 가 아니거나 gzip 이 아니면 E_BUNDLE_INVALID 다', () => {
    const isInvalid = (error: unknown) =>
      error instanceof UserError && error.code === 'E_BUNDLE_INVALID';
    assert.throws(() => decodeResultData('$(curl evil) `id`'), isInvalid);
    assert.throws(() => decodeResultData(''), isInvalid);
    assert.throws(
      () => decodeResultData(Buffer.from('gzip 이 아닌 글').toString('base64')),
      isInvalid,
    );
  });

  test('아주 큰 글로 풀리는 입력은 거부한다', () => {
    const bomb = gzipSync(Buffer.alloc(32 * 1024 * 1024)).toString('base64');
    assert.ok(bomb.length < RESULT_DATA_MAX_CHARS);
    assert.throws(
      () => decodeResultData(bomb),
      (error) => error instanceof UserError && error.code === 'E_BUNDLE_INVALID',
    );
  });
});
