import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CompareResult, GitHubReader } from '../github/types.ts';
import { makeThread } from '../testing/builders.ts';
import { createFakeGitHub } from '../testing/fake-github.ts';
import { threadsWithChangedEvidence } from './evidence-changes.ts';

const REPO = { owner: 'acme', name: 'app' };
const POSTED = '1'.repeat(40);
const OTHER_POSTED = '2'.repeat(40);
const HEAD = '3'.repeat(40);

/** web.ts 의 옛 3~4줄을 지운다. */
const FIX: CompareResult = {
  status: 'ahead',
  aheadBy: 1,
  behindBy: 0,
  files: [
    {
      path: 'src/web.ts',
      previousPath: null,
      status: 'modified',
      additions: 0,
      deletions: 2,
      patch: ['@@ -2,4 +2,2 @@', ' a', '-b', '-c', ' d'].join('\n'),
    },
  ],
  truncated: false,
};

const thread = (id: string, overrides: Parameters<typeof makeThread>[0] = {}) =>
  makeThread({
    threadId: id,
    postedHead: POSTED,
    evidence: [{ path: 'src/web.ts', startLine: 3, endLine: 3 }],
    ...overrides,
  });

/** compare 를 부른 횟수를 센다. */
function counting(reader: GitHubReader): { reader: GitHubReader; compares: string[] } {
  const compares: string[] = [];
  return {
    compares,
    reader: {
      ...reader,
      compare: (repo, base, head) => {
        compares.push(`${base}...${head}`);
        return reader.compare(repo, base, head);
      },
    },
  };
}

describe('threadsWithChangedEvidence', () => {
  test('지적을 단 커밋에서 지금 head 까지의 변경이 근거 위치에 닿은 스레드만 고른다', async () => {
    const { reader } = createFakeGitHub({ compare: { [`${POSTED}...${HEAD}`]: FIX } });
    const touched = thread('T1');
    const untouched = thread('T2', {
      evidence: [{ path: 'src/web.ts', startLine: 10, endLine: 12 }],
    });
    const changed = await threadsWithChangedEvidence(reader, REPO, [touched, untouched], HEAD);
    assert.deepEqual([...changed], ['T1']);
  });

  test('같은 커밋에서 단 스레드는 한 번만 비교한다', async () => {
    const fake = createFakeGitHub({
      compare: { [`${POSTED}...${HEAD}`]: FIX, [`${OTHER_POSTED}...${HEAD}`]: FIX },
    });
    const { reader, compares } = counting(fake.reader);
    const threads = [thread('T1'), thread('T2'), thread('T3', { postedHead: OTHER_POSTED })];
    const changed = await threadsWithChangedEvidence(reader, REPO, threads, HEAD);
    assert.deepEqual([...changed].sort(), ['T1', 'T2', 'T3']);
    assert.deepEqual(compares, [`${POSTED}...${HEAD}`, `${OTHER_POSTED}...${HEAD}`]);
  });

  test('근거 위치나 지적을 단 커밋을 모르면, 또는 그 뒤에 커밋이 없으면 비교하지 않는다', async () => {
    const { reader, compares } = counting(createFakeGitHub().reader);
    const threads = [
      thread('T1', { evidence: [] }),
      thread('T2', { postedHead: null }),
      thread('T3', { postedHead: HEAD }),
    ];
    assert.equal((await threadsWithChangedEvidence(reader, REPO, threads, HEAD)).size, 0);
    assert.deepEqual(compares, []);
  });

  test('이력이 갈라졌거나 커밋을 찾지 못하면 바뀌지 않은 것으로 본다 (줄 번호를 맞출 수 없다)', async () => {
    for (const status of ['diverged', 'behind'] as const) {
      const { reader } = createFakeGitHub({
        compare: { [`${POSTED}...${HEAD}`]: { ...FIX, status } },
      });
      assert.equal((await threadsWithChangedEvidence(reader, REPO, [thread('T1')], HEAD)).size, 0);
    }
    const { reader } = createFakeGitHub();
    assert.equal((await threadsWithChangedEvidence(reader, REPO, [thread('T1')], HEAD)).size, 0);
  });
});
