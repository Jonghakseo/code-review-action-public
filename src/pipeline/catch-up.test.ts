import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { renderAnnotatedDiff } from '../core/diff.ts';
import type { ChangedFile } from '../core/schema/bundle.ts';
import { makeChangedFile, makeContextBundle, makeDefaultAgents } from '../testing/builders.ts';
import {
  CATCH_UP_CHUNK_BYTES,
  CATCH_UP_MIN_MS,
  canCatchUp,
  catchUpBudgetMs,
  planCatchUp,
} from './catch-up.ts';

/** bytes 에 가까운 크기의 diff 를 만드는 파일. 추가한 줄 하나가 약 100바이트다. */
function sized(path: string, bytes: number, overrides: Partial<ChangedFile> = {}): ChangedFile {
  const lines = Math.max(1, Math.round(bytes / 100));
  const body = Array.from({ length: lines }, (_, index) => `+${'x'.repeat(80)}${index}`);
  return makeChangedFile(path, {
    status: 'added',
    patch: `@@ -0,0 +1,${lines} @@\n${body.join('\n')}`,
    ...overrides,
  });
}

/** 파일마다 diff 파일 경로를 붙인 목록 (buildPromptDiff 의 files 와 같은 꼴). */
function listed(files: readonly ChangedFile[]) {
  return files.map((file, index) => ({
    path: file.path,
    file: `/t/diff/${String(index + 1).padStart(4, '0')}-${file.path.replace(/[^A-Za-z0-9._-]/g, '_')}.diff`,
  }));
}

describe('planCatchUp', () => {
  test('작은 파일 여럿은 한 실행에 담기고, diff 가 프롬프트용 블록에 들어간다', () => {
    const files = [makeChangedFile('src/a.ts'), makeChangedFile('src/b.ts')];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['src/a.ts', 'src/b.ts'],
      maxChunks: 8,
    });
    assert.equal(plan.chunks.length, 1);
    assert.deepEqual(plan.left, []);
    const [chunk] = plan.chunks;
    assert.deepEqual(chunk?.paths, ['src/a.ts', 'src/b.ts']);
    assert.equal(
      chunk?.diff.inline,
      `${renderAnnotatedDiff(files[0] as ChangedFile)}\n\n${renderAnnotatedDiff(files[1] as ChangedFile)}`,
    );
    assert.deepEqual(chunk?.diff.inlined, listed(files));
    assert.deepEqual(chunk?.diff.files, []);
    assert.deepEqual(chunk?.diff.parts, []);
    assert.deepEqual(chunk?.diff.removed, []);
    assert.deepEqual(chunk?.diff.excluded, []);
  });

  test('담으면 상한을 넘는 파일은 새 실행을 연다', () => {
    const files = [sized('src/a.ts', 70_000), sized('src/b.ts', 70_000)];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['src/a.ts', 'src/b.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/a.ts'], ['src/b.ts']],
    );
    for (const chunk of plan.chunks) {
      assert.ok(Buffer.byteLength(chunk.diff.inline, 'utf8') <= CATCH_UP_CHUNK_BYTES);
    }
  });

  test('혼자서 상한을 넘는 파일은 프롬프트에 넣지 않고 그 diff 파일을 읽게 한다', () => {
    const big = sized('src/big.ts', CATCH_UP_CHUNK_BYTES + 10_000);
    const small = makeChangedFile('src/small.ts');
    const files = [big, small];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['src/big.ts', 'src/small.ts'],
      maxChunks: 8,
    });
    const alone = plan.chunks.find((chunk) => chunk.paths.includes('src/big.ts'));
    assert.deepEqual(alone?.paths, ['src/big.ts']);
    assert.equal(alone?.diff.inline, '');
    assert.deepEqual(alone?.diff.inlined, []);
    assert.deepEqual(alone?.diff.files, [listed(files)[0]]);
    // 프롬프트에 넣었던 파일이면 inlined 에서 diff 파일을 찾는다.
    const fromInlined = planCatchUp({
      given: { files: [], inlined: listed([big]) },
      sources: [big],
      missing: ['src/big.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(fromInlined.chunks[0]?.diff.files, listed([big]));
    // diff 파일을 찾지 못하면 맡길 수 없다.
    const lost = planCatchUp({
      given: { files: [], inlined: [] },
      sources: [big],
      missing: ['src/big.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(lost, { chunks: [], left: ['src/big.ts'] });
  });

  test('코드가 테스트와 문서보다 먼저 담기고, 같은 순위에서는 sources 의 순서다', () => {
    const files = [
      sized('docs/guide.md', 70_000),
      sized('src/b.test.ts', 70_000),
      sized('src/z.ts', 70_000),
      sized('src/a.ts', 70_000),
    ];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: files.map((file) => file.path),
      maxChunks: 8,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/z.ts'], ['src/a.ts'], ['src/b.test.ts'], ['docs/guide.md']],
    );
  });

  test('maxChunks 를 넘는 실행은 버리고 그 파일은 left 다 (missing 의 순서)', () => {
    const files = [
      sized('docs/guide.md', 70_000),
      sized('src/a.ts', 70_000),
      sized('src/b.ts', 70_000),
    ];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['docs/guide.md', 'src/b.ts', 'src/a.ts'],
      maxChunks: 1,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/a.ts']],
    );
    assert.deepEqual(plan.left, ['docs/guide.md', 'src/b.ts']);
    const none = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['src/a.ts'],
      maxChunks: 0,
    });
    assert.deepEqual(none, { chunks: [], left: ['src/a.ts'] });
  });

  test('파일 사이의 구분자도 크기에 센다', () => {
    /** 주석 달린 diff 가 정확히 bytes 바이트인 파일. 줄 하나를 늘리거나 줄여 맞춘다. */
    const exact = (path: string, bytes: number): ChangedFile => {
      const base = sized(path, bytes);
      const short = bytes - Buffer.byteLength(renderAnnotatedDiff(base), 'utf8');
      const patch = base.patch ?? '';
      const cut = patch.lastIndexOf('\n') + 1;
      const last = patch.slice(cut);
      // 마지막 줄의 글자 수로 크기를 맞춘다. 줄 머리의 줄 번호는 바뀌지 않는다.
      const resized =
        short >= 0 ? `${last}${'y'.repeat(short)}` : last.slice(0, last.length + short);
      const file = { ...base, patch: `${patch.slice(0, cut)}${resized}` };
      assert.equal(Buffer.byteLength(renderAnnotatedDiff(file), 'utf8'), bytes);
      return file;
    };
    // 딱 상한인 파일 하나는 담긴다.
    const one = exact('src/one.ts', CATCH_UP_CHUNK_BYTES);
    const single = planCatchUp({
      given: { files: listed([one]), inlined: [] },
      sources: [one],
      missing: ['src/one.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(single.chunks[0]?.paths, ['src/one.ts']);
    assert.equal(
      Buffer.byteLength(single.chunks[0]?.diff.inline ?? '', 'utf8'),
      CATCH_UP_CHUNK_BYTES,
    );

    // 둘을 이으면 구분자까지 120,002바이트라 한 실행에 담기지 않는다.
    const half = CATCH_UP_CHUNK_BYTES / 2;
    const files = [exact('src/a.ts', half), exact('src/b.ts', half)];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['src/a.ts', 'src/b.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/a.ts'], ['src/b.ts']],
    );
    for (const chunk of plan.chunks) {
      assert.ok(Buffer.byteLength(chunk.diff.inline, 'utf8') <= CATCH_UP_CHUNK_BYTES);
    }
    // 1바이트씩 작으면 구분자까지 딱 상한이라 함께 담긴다.
    const fit = [exact('src/a.ts', half - 1), exact('src/b.ts', half - 1)];
    const together = planCatchUp({
      given: { files: listed(fit), inlined: [] },
      sources: fit,
      missing: ['src/a.ts', 'src/b.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(
      together.chunks.map((chunk) => chunk.paths),
      [['src/a.ts', 'src/b.ts']],
    );
    assert.equal(
      Buffer.byteLength(together.chunks[0]?.diff.inline ?? '', 'utf8'),
      CATCH_UP_CHUNK_BYTES,
    );
  });

  test('통째로 지워진 파일은 left 다', () => {
    const removed = makeChangedFile('src/old.ts', {
      status: 'removed',
      patch: '@@ -1,1 +0,0 @@\n-export const old = 1;',
    });
    const ok = makeChangedFile('src/ok.ts');
    const files = [removed, ok];
    const plan = planCatchUp({
      given: { files: [], inlined: listed(files) },
      sources: files,
      missing: ['src/old.ts', 'src/ok.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/ok.ts']],
    );
    assert.deepEqual(plan.left, ['src/old.ts']);
  });

  test('리뷰 대상이 아닌 파일, sources 에 없는 경로, patch 가 없는 파일은 left 다', () => {
    const excluded = makeChangedFile('dist/app.js', { excludedBy: 'dist/**' });
    const noPatch = makeChangedFile('src/huge.ts', { patch: null, additions: 9000 });
    const ok = makeChangedFile('src/ok.ts');
    const files = [excluded, noPatch, ok];
    const plan = planCatchUp({
      given: { files: listed(files), inlined: [] },
      sources: files,
      missing: ['dist/app.js', 'src/ghost.ts', 'src/huge.ts', 'src/ok.ts'],
      maxChunks: 8,
    });
    assert.deepEqual(
      plan.chunks.map((chunk) => chunk.paths),
      [['src/ok.ts']],
    );
    assert.deepEqual(plan.left, ['dist/app.js', 'src/ghost.ts', 'src/huge.ts']);
  });
});

describe('보충 리뷰의 시간', () => {
  /** 오케스트레이터의 제한 시간이 15분인 번들. enabled 가 false 면 오케스트레이터가 꺼져 있다. */
  const bundle = (enabled = true) =>
    makeContextBundle({
      agents: makeDefaultAgents().map((agent) =>
        agent.name === 'orchestrator' ? { ...agent, timeoutMinutes: 15, enabled } : agent,
      ),
    });
  const deps = (remaining: number, aborted = false) => {
    const controller = new AbortController();
    if (aborted) controller.abort();
    return { signal: controller.signal, remainingMs: () => remaining };
  };

  test('쓸 수 있는 시간은 남은 시간에서 켜진 오케스트레이터의 제한 시간을 뺀 것이다', () => {
    assert.equal(catchUpBudgetMs(deps(40 * 60_000), bundle()), 25 * 60_000);
    // 오케스트레이터가 꺼져 있으면 마무리가 돌지 않으므로 빼지 않는다.
    assert.equal(catchUpBudgetMs(deps(40 * 60_000), bundle(false)), 40 * 60_000);
    assert.equal(catchUpBudgetMs(deps(5 * 60_000), bundle()), -10 * 60_000);
  });

  test('쓸 수 있는 시간이 딱 3분이면 시작하고, 1ms 모자라면 시작하지 않는다', () => {
    const need = 15 * 60_000 + CATCH_UP_MIN_MS;
    assert.equal(CATCH_UP_MIN_MS, 3 * 60_000);
    assert.equal(canCatchUp(deps(need), bundle()), true);
    assert.equal(canCatchUp(deps(need - 1), bundle()), false);
  });

  test('취소 신호가 켜졌으면 시작하지 않는다', () => {
    assert.equal(canCatchUp(deps(Number.POSITIVE_INFINITY, true), bundle()), false);
  });
});
