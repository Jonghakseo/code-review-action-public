import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createFakeGitHub } from '../testing/fake-github.ts';
import { createApiTree } from './api-tree.ts';

const REPO = { owner: 'acme', name: 'app' };
const SHA = 'b'.repeat(40);

describe('createApiTree', () => {
  const { reader } = createFakeGitHub({
    repoFiles: { [SHA]: { '.github/code-review/config.yml': 'version: 1\n' } },
  });
  const tree = createApiTree(reader, REPO, SHA);

  test('그 커밋의 파일을 읽고, 없는 파일은 null 이다', async () => {
    assert.equal(await tree.read('.github/code-review/config.yml'), 'version: 1\n');
    assert.equal(await tree.read('.github/code-review/config.yaml'), null);
  });

  test('다른 커밋의 파일은 읽지 않는다', async () => {
    const other = createApiTree(reader, REPO, 'a'.repeat(40));
    assert.equal(await other.read('.github/code-review/config.yml'), null);
  });

  test('라벨에 커밋 앞 7자와 API 가 들어간다', () => {
    assert.equal(tree.label, '커밋 bbbbbbb (API)');
  });

  test('목록과 풀기는 지원하지 않는다고 거부한다', async () => {
    await assert.rejects(tree.list(), /지원하지 않습니다/);
    await assert.rejects(tree.export('.github', '/tmp/x'), /지원하지 않습니다/);
  });
});
