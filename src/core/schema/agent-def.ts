import { z } from 'zod';
import {
  type AgentRole,
  AgentRoleSchema,
  NameSchema,
  SYSTEM_AGENT_NAMES,
  type SystemAgentName,
} from './common.ts';
import { ActivationSchema, ExecPolicySchema, ModelStepSchema } from './config.ts';

/**
 * 에이전트 정의 파일(`agents/<name>.md`)의 형식.
 *
 * 파일은 YAML front matter 와 본문으로 이뤄진다. 본문은 그 에이전트의 역할 지침이다.
 * 공통 지침(출력 형식, 심각도 기준, PR 맥락, diff)은 `src/pipeline/prompt.ts` 가 덧붙인다.
 *
 * 이름이 `orchestrator`, `rereview`, `meta-review` 인 정의는 시스템 역할이고,
 * 그 밖의 이름은 모두 리뷰어다.
 */

export const AgentFrontMatterSchema = z.strictObject({
  name: NameSchema.optional().describe(
    '에이전트 이름. 생략하면 파일 이름이다. 적으면 파일 이름과 같아야 한다.',
  ),
  description: z
    .string()
    .default('')
    .describe(
      '이 에이전트가 무엇을 보는지 한두 문장. 오케스트레이터가 이 설명을 읽고 실행 여부를 정한다.',
    ),
  activation: ActivationSchema.optional().describe(
    '리뷰어의 실행 조건. 생략하면 오케스트레이터가 description 을 읽고 실행 여부를 정한다. 시스템 역할에는 쓰지 않는다.',
  ),
  models: z
    .array(ModelStepSchema)
    .min(1)
    .optional()
    .describe(
      '이 에이전트가 쓸 모델. 앞에서부터 시도한다. 첫째가 선호 모델이고 나머지가 폴백이다. 적으면 `chain` 대신 쓴다.',
    ),
  chain: NameSchema.default('default').describe('사용할 백엔드 체인 이름.'),
  exec: ExecPolicySchema.default('none').describe(
    '명령 실행 정책. none = 파일 읽기와 검색만. sandboxed = 읽기 전용 샌드박스 안에서 명령을 실행할 수 있다.',
  ),
  network: z.boolean().default(false).describe('웹 검색과 가져오기를 허용한다.'),
  timeoutMinutes: z
    .number()
    .positive()
    .optional()
    .describe('한 번 실행의 제한 시간(분). 생략하면 `limits.agentTimeoutMinutes`.'),
  maxTurns: z
    .int()
    .positive()
    .optional()
    .describe('한 번 실행의 최대 턴 수. 생략하면 `limits.maxTurns`.'),
  requiresKnowledge: z
    .boolean()
    .default(false)
    .describe('true 면 이 에이전트에 붙은 지식 소스가 하나도 없을 때 실행하지 않는다.'),
  enabled: z.boolean().default(true).describe('false 면 쓰지 않는다.'),
});
export type AgentFrontMatter = z.infer<typeof AgentFrontMatterSchema>;

/**
 * 읽기와 덮어쓰기가 끝난 에이전트 정의. 리뷰 단계는 이 모양만 본다.
 * `context.json` 에 그대로 들어간다.
 */
export const AgentDefinitionSchema = z.object({
  name: NameSchema,
  role: AgentRoleSchema,
  /** builtin = 이 저장소의 `agents/`, custom = 쓰는 쪽 저장소의 설정 디렉터리. */
  source: z.enum(['builtin', 'custom']),
  description: z.string(),
  activation: ActivationSchema,
  /**
   * 순서대로 시도할 백엔드 프로필. 첫째가 선호, 나머지가 폴백.
   * `models` 나 `chain` 을 풀어 만든다 (src/config/load.ts).
   */
  profiles: z.array(NameSchema).min(1),
  exec: ExecPolicySchema,
  network: z.boolean(),
  timeoutMinutes: z.number().positive(),
  maxTurns: z.int().positive(),
  requiresKnowledge: z.boolean(),
  enabled: z.boolean(),
  /** 정의 파일의 본문. 이 에이전트의 역할 지침이다. */
  instructions: z.string().min(1),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export function roleOfAgent(name: string): AgentRole {
  return isSystemAgentName(name) ? name : 'reviewer';
}

export function isSystemAgentName(name: string): name is SystemAgentName {
  return (SYSTEM_AGENT_NAMES as readonly string[]).includes(name);
}
