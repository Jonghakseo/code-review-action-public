import type { z } from 'zod';
import type { McpServerSpec } from '../backends/types.ts';
import type { AgentDefinition } from '../core/schema/agent-def.ts';
import type { AgentRunRecord } from '../core/schema/bundle.ts';

/**
 * 에이전트 실행기. 리뷰 흐름(full.ts, rereview.ts)은 백엔드를 직접 다루지 않고 이것만 쓴다.
 * 구현(runner.ts)은 프로필 폴백, 출력 검증, 트랜스크립트 기록을 맡는다. 테스트는 가짜 구현을 넣는다.
 */
export interface AgentRunner {
  /**
   * 에이전트를 한 번 돌린다. 예외를 던지지 않는다.
   *
   * 에이전트의 profiles 를 순서대로 시도한다. 한 프로필이 실패하면 다음으로 넘어간다.
   * 출력은 schema 로 검증한다. 맞지 않으면 그 시도는 invalid_output 실패다.
   * 취소 신호(전체 제한 시간)로 멈췄으면 다음 프로필을 시도하지 않는다.
   */
  run<T>(invocation: AgentInvocation<T>): Promise<AgentOutcome<T>>;

  /** 지금까지의 실행 기록. 시작한 순서대로다. */
  records(): AgentRunRecord[];
}

export type AgentInvocation<T> = {
  agent: AgentDefinition;
  /** 실행을 구분하는 이름. 한 리뷰 안에서 유일해야 한다. 트랜스크립트 파일 이름이 된다. */
  label: string;
  systemPrompt: string;
  prompt: string;
  /** 출력 스키마. 모델용 JSON Schema 를 만드는 데와 결과를 검증하는 데 함께 쓴다. */
  schema: z.ZodType<T>;
  mcpServers: readonly McpServerSpec[];
  /**
   * 깊이 따져야 하는 실행인지. 백엔드 요청의 deep 으로 그대로 간다 (AgentRequest.deep).
   * 부르는 쪽이 정한다: 오케스트레이터의 마무리에서 지적이 하나라도 있으면 true 다.
   * 리뷰어와 같은 강도로 확인하면 리뷰어의 틀린 전제를 그대로 통과시켰다.
   */
  deep: boolean;
  /**
   * 이 실행의 모든 시도에 주는 시간 (ms). 없으면 시도마다 에이전트의 제한 시간만 건다.
   * 있으면 시도마다의 제한 시간을 남은 예산으로 줄이고, 예산이 다 되면 다음 프로필을 시도하지 않는다.
   * 보충 리뷰가 쓴다: 마무리가 돌 시간을 남겨야 한다.
   */
  budgetMs?: number;
};

export type AgentOutcome<T> =
  | {
      status: 'ok';
      output: T;
      /** 성공한 프로필과 그 계열. */
      profile: string;
      family: string;
      record: AgentRunRecord;
      /**
       * 성공한 시도에서 에이전트가 한 도구 호출의 입력 (트랜스크립트의 tool_call.input). 호출한 순서다.
       * 프롬프트에 넣지 못한 diff 를 실제로 읽었는지 확인하는 데 쓴다 (coverage.ts).
       */
      toolInputs: readonly string[];
    }
  | { status: 'failed'; record: AgentRunRecord };
