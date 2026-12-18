import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentDefinitionSchema } from '../core/schema/agent-def.ts';
import { FinalizeOutputSchema, RawFindingSchema } from '../core/schema/agent-io.ts';
import {
  ContextBundleSchema,
  FinalFindingSchema,
  PreviousThreadSchema,
  ResultBundleSchema,
} from '../core/schema/bundle.ts';
import {
  makeAgent,
  makeContextBundle,
  makeDefaultAgents,
  makeFinalizeDecision,
  makeFinding,
  makeNormalizedFinding,
  makeResultBundle,
  makeRisk,
  makeThread,
} from './builders.ts';

test('빌더가 만든 값은 스키마를 통과한다', () => {
  assert.deepEqual(ContextBundleSchema.parse(makeContextBundle()), makeContextBundle());
  assert.deepEqual(ResultBundleSchema.parse(makeResultBundle()), makeResultBundle());
  FinalFindingSchema.parse(makeFinding());
  PreviousThreadSchema.parse(makeThread());
  RawFindingSchema.parse(makeNormalizedFinding());
  AgentDefinitionSchema.parse(makeAgent('security'));
  for (const agent of makeDefaultAgents()) AgentDefinitionSchema.parse(agent);
  FinalizeOutputSchema.parse({
    summary: '요약',
    findings: [makeFinalizeDecision({ ids: ['f_000000000001'] })],
    verdict: 'comment',
    verdictReason: '근거',
    risk: makeRisk(),
    humanReview: null,
  });
});

test('결과 번들에 지적을 넣어도 스키마를 통과한다', () => {
  const result = makeResultBundle({ findings: [makeFinding(), makeFinding({ severity: 'nit' })] });
  ResultBundleSchema.parse(result);
});

test('결과 번들의 verdictCap 은 기본이 null 이고 판정을 낮춘 이유를 담는다', () => {
  assert.equal(makeResultBundle().verdictCap, null);
  const capped = makeResultBundle({ verdict: 'comment', verdictCap: 'must_overruled' });
  assert.equal(ResultBundleSchema.parse(capped).verdictCap, 'must_overruled');
  assert.throws(() => ResultBundleSchema.parse({ ...capped, verdictCap: 'head_moved' }));
});

test('게시 단계가 예전 수정 요청을 거두지 않았다는 알림을 결과에 담을 수 있다', () => {
  const notes = [{ kind: 'changes_requested_kept' as const, message: '거두지 않았다.' }];
  assert.deepEqual(ResultBundleSchema.parse(makeResultBundle({ notes })).notes, notes);
});
