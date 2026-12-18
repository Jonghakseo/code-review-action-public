import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentFrontMatterSchema } from './agent-def.ts';
import { ConfigSchema, ModelStepSchema } from './config.ts';

test('없어진 설정(verify, filters, limits.maxQuestion, activation.router)은 오타처럼 거부한다', () => {
  for (const input of [
    { verify: { maxFindings: 5 } },
    { filters: { minConfidence: 50 } },
    { limits: { maxQuestion: 1 } },
    { agents: { security: { activation: { router: true } } } },
  ]) {
    assert.equal(ConfigSchema.safeParse(input).success, false, JSON.stringify(input));
  }
});

test('리뷰어의 사용 시점(when)은 비어 있는 것이 기본이다', () => {
  const config = ConfigSchema.parse({ agents: { db: { activation: { paths: ['db/**'] } } } });
  assert.deepEqual(config.agents.db?.activation, {
    always: false,
    paths: ['db/**'],
    labels: [],
    when: '',
  });
});

test('모델 단계는 프로필 이름이나 프로필/모델 꼴이다', () => {
  for (const step of ['claude', 'claude-api', 'claude/claude-opus-5-5', 'codex/gpt-5.1-codex']) {
    assert.ok(ModelStepSchema.safeParse(step).success, step);
  }
  for (const step of ['', 'Claude', '/opus', 'claude/', 'claude/a b', 'claude--x']) {
    assert.equal(ModelStepSchema.safeParse(step).success, false, step);
  }
});

test('체인과 덮어쓰기에 모델 단계를 쓸 수 있고, 덮어쓰기에 지침을 더할 수 있다', () => {
  const config = ConfigSchema.parse({
    chains: { default: ['claude/claude-opus-5-5', 'codex'] },
    agents: {
      general: { models: ['codex/gpt-5.1', 'claude'], instructions: '이 저장소는 Go 1.23 이다.' },
    },
  });
  assert.deepEqual(config.chains.default, ['claude/claude-opus-5-5', 'codex']);
  assert.deepEqual(config.agents.general?.models, ['codex/gpt-5.1', 'claude']);
  assert.equal(config.agents.general?.instructions, '이 저장소는 Go 1.23 이다.');
  assert.equal(ConfigSchema.safeParse({ agents: { general: { models: [] } } }).success, false);
  assert.equal(
    ConfigSchema.safeParse({ agents: { general: { instructions: '' } } }).success,
    false,
  );
});

test('정의 파일의 front matter 에 models 를 쓸 수 있다', () => {
  const parsed = AgentFrontMatterSchema.parse({ models: ['claude/claude-opus-5-5', 'codex'] });
  assert.deepEqual(parsed.models, ['claude/claude-opus-5-5', 'codex']);
  assert.equal(parsed.chain, 'default');
  assert.equal(AgentFrontMatterSchema.safeParse({ activation: { router: true } }).success, false);
});

test('전체 제한 시간의 기본값은 30분이다 (마무리가 리뷰어 뒤에 한 번 더 돈다)', () => {
  assert.equal(ConfigSchema.parse({}).limits.totalTimeoutMinutes, 30);
});
