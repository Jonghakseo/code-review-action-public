import { z } from 'zod';
import { EnvNameSchema, NameSchema, RiskLevelSchema } from './common.ts';

/**
 * 쓰는 쪽 저장소의 설정 파일(`<config-dir>/config.yml`) 스키마.
 *
 * - 모든 항목에 기본값이 있다. 빈 파일이나 파일이 없는 상태로도 동작한다.
 * - 객체는 모두 strict 다. 모르는 키는 오타로 보고 거부한다.
 * - 배열 값은 기본값과 합치지 않고 통째로 바꾼다. 예외는 각 항목의 설명에 적는다.
 * - `.describe()` 는 JSON Schema 를 거쳐 에디터 도움말과 설정 문서가 된다.
 *
 * 스키마를 바꾸면 `npm run schema` 로 `schema/config.schema.json` 을 다시 만든다.
 */

// ── 게이트 ────────────────────────────────────────────────────────────────

/** `gate.useDefaultIgnores` 가 켜져 있을 때 리뷰 대상에서 빼는 파일. 생성물과 잠금 파일이다. */
export const DEFAULT_IGNORE_PATHS: readonly string[] = [
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/go.sum',
  '**/poetry.lock',
  '**/uv.lock',
  '**/Pipfile.lock',
  '**/Gemfile.lock',
  '**/composer.lock',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/*.snap',
  '**/dist/**',
  '**/build/**',
  '**/vendor/**',
  '**/node_modules/**',
  '**/__generated__/**',
  '**/*.generated.*',
  '**/*.pb.go',
];

const GateSchema = z
  .strictObject({
    skipAuthors: z
      .array(z.string().min(1))
      .default(['dependabot[bot]', 'renovate[bot]'])
      .describe(
        '이 로그인이 작성한 PR 은 리뷰하지 않는다. `[bot]` 접미사와 대소문자는 무시하고 비교한다.',
      ),
    skipLabels: z
      .array(z.string().min(1))
      .default(['skip-ai-review'])
      .describe('이 라벨 중 하나라도 붙은 PR 은 리뷰하지 않는다.'),
    requireLabels: z
      .array(z.string().min(1))
      .default([])
      .describe('비어 있지 않으면, 이 라벨 중 하나가 붙은 PR 만 리뷰한다.'),
    useDefaultIgnores: z
      .boolean()
      .default(true)
      .describe('잠금 파일, 빌드 산출물 같은 기본 무시 목록을 적용한다.'),
    ignorePaths: z
      .array(z.string().min(1))
      .default([])
      .describe('리뷰 대상에서 뺄 파일의 glob. 기본 무시 목록에 더해진다.'),
    maxChangedFiles: z
      .int()
      .positive()
      .default(200)
      .describe('리뷰 대상 파일이 이보다 많으면 리뷰하지 않는다.'),
    maxChangedLines: z
      .int()
      .positive()
      .default(8000)
      .describe('리뷰 대상 파일의 추가·삭제 줄 합이 이보다 많으면 리뷰하지 않는다.'),
  })
  .prefault({})
  .describe('리뷰를 돌릴지 정하는 조건. 모델을 부르기 전에 코드가 판단한다.');

// ── 깊이 ──────────────────────────────────────────────────────────────────

const DepthSchema = z
  .strictObject({
    lightMaxChangedLines: z
      .int()
      .min(0)
      .default(30)
      .describe(
        '추가·삭제 줄 합이 이 값 이하이고 파일 수 조건도 맞으면 light 로 돈다. 0이면 light 를 쓰지 않는다.',
      ),
    lightMaxChangedFiles: z
      .int()
      .min(0)
      .default(3)
      .describe('리뷰 대상 파일 수가 이 값 이하이고 줄 수 조건도 맞으면 light 로 돈다.'),
  })
  .prefault({})
  .describe(
    '작은 변경은 light 깊이로 돈다: 상시 리뷰어만 실행하고 오케스트레이터의 선별을 건너뛴다.',
  );

// ── 백엔드 ────────────────────────────────────────────────────────────────

export const BackendAuthSchema = z.enum(['subscription', 'api-key']);
export type BackendAuth = z.infer<typeof BackendAuthSchema>;

export const BackendProfileSchema = z.strictObject({
  use: z
    .string()
    .min(1)
    .describe(
      '어댑터. 내장 어댑터 이름(`claude`, `codex`) 또는 설정 디렉터리 기준 모듈 경로(`./backends/my.mjs`).',
    ),
  auth: BackendAuthSchema.default('subscription').describe(
    '내장 어댑터가 쓸 자격 증명. subscription = 구독 로그인, api-key = API 키. 사용자 정의 어댑터는 무시한다.',
  ),
  model: z
    .string()
    .min(1)
    .nullable()
    .default(null)
    .describe('모델 이름. null 이면 런타임의 기본 모델을 쓴다.'),
  effort: z
    .string()
    .min(1)
    .nullable()
    .default(null)
    .describe(
      '추론 강도. 값은 런타임이 정한다 (예: low, medium, high). null 이면 어댑터가 정한다: claude 는 high, codex 는 런타임 기본값.',
    ),
  env: z
    .array(EnvNameSchema)
    .default([])
    .describe(
      '이 프로필의 에이전트 프로세스에 추가로 넘길 환경변수 이름. 사용자 정의 어댑터의 자격 증명에 쓴다.',
    ),
  options: z
    .record(z.string(), z.unknown())
    .default({})
    .describe('어댑터에 그대로 전달되는 옵션. 뜻은 어댑터가 정한다.'),
});
export type BackendProfile = z.infer<typeof BackendProfileSchema>;

/** 설정에 적지 않아도 항상 있는 프로필. 같은 이름을 설정에 적으면 그 항목이 대신한다. */
export const BUILTIN_BACKEND_PROFILES: Readonly<Record<string, BackendProfile>> = {
  claude: { use: 'claude', auth: 'subscription', model: null, effort: null, env: [], options: {} },
  codex: { use: 'codex', auth: 'subscription', model: null, effort: null, env: [], options: {} },
  'claude-api': { use: 'claude', auth: 'api-key', model: null, effort: null, env: [], options: {} },
  'codex-api': { use: 'codex', auth: 'api-key', model: null, effort: null, env: [], options: {} },
};

/** 설정에 `chains.default` 가 없을 때 쓰는 폴백 순서. 자격 증명이 없는 프로필은 건너뛴다. */
export const BUILTIN_DEFAULT_CHAIN: readonly string[] = [
  'claude',
  'codex',
  'claude-api',
  'codex-api',
];

/**
 * 체인의 한 단계. `<프로필>` 또는 `<프로필>/<모델>`.
 * `claude/claude-opus-5-5` 는 프로필 `claude` 의 어댑터와 자격 증명을 쓰고 모델만 `claude-opus-5-5` 로 바꾼다.
 */
export const ModelStepSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\/\S+)?$/,
    '`프로필` 또는 `프로필/모델` 꼴로 씁니다 (예: claude, claude/claude-opus-5-5)',
  );
export type ModelStep = z.infer<typeof ModelStepSchema>;

// ── 에이전트 ──────────────────────────────────────────────────────────────

export const ActivationSchema = z
  .strictObject({
    always: z.boolean().default(false).describe('항상 실행한다.'),
    paths: z
      .array(z.string().min(1))
      .default([])
      .describe('리뷰 대상 파일 중 하나라도 이 glob 에 맞으면 실행한다.'),
    labels: z
      .array(z.string().min(1))
      .default([])
      .describe('PR 에 이 라벨 중 하나라도 있으면 실행한다.'),
    when: z
      .string()
      .default('')
      .describe(
        '언제 이 리뷰어가 필요한지 한두 문장. 위 규칙에 걸리지 않았을 때 오케스트레이터가 이 글과 description 을 읽고 실행 여부를 정한다. ' +
          '예: "DB 스키마나 쿼리가 바뀔 때". 비우면 오케스트레이터에 맡기지 않는다 (위 규칙으로만 실행한다).',
      ),
  })
  .describe('리뷰어를 언제 실행할지. 조건 중 하나라도 맞으면 실행한다.');
export type Activation = z.infer<typeof ActivationSchema>;

export const ExecPolicySchema = z.enum(['none', 'sandboxed']);
export type ExecPolicy = z.infer<typeof ExecPolicySchema>;

const AgentOverrideSchema = z
  .strictObject({
    enabled: z
      .boolean()
      .optional()
      .describe('false 면 이 에이전트를 쓰지 않는다. 생략하면 정의 파일의 값.'),
    models: z
      .array(ModelStepSchema)
      .min(1)
      .optional()
      .describe(
        '이 에이전트가 쓸 모델. 앞에서부터 시도한다. 첫째가 선호 모델이고 나머지가 폴백이다. ' +
          '정의 파일의 `models` 와 `chain` 을 대신한다.',
      ),
    chain: NameSchema.optional().describe('이 에이전트가 쓸 체인 이름. 생략하면 정의 파일의 값.'),
    instructions: z
      .string()
      .min(1)
      .optional()
      .describe(
        '정의 파일의 지침 뒤에 덧붙일 지침. 프리셋을 그대로 쓰면서 이 저장소의 규칙을 더할 때 쓴다.',
      ),
    activation: ActivationSchema.optional().describe(
      '실행 조건. 정의 파일의 값을 통째로 바꾼다. 생략하면 정의 파일의 값.',
    ),
    exec: ExecPolicySchema.optional().describe('명령 실행 정책. 생략하면 정의 파일의 값.'),
    network: z
      .boolean()
      .optional()
      .describe('웹 검색·가져오기 허용 여부. 생략하면 정의 파일의 값.'),
    timeoutMinutes: z
      .number()
      .positive()
      .optional()
      .describe('한 번 실행의 제한 시간(분). 생략하면 정의 파일의 값.'),
    maxTurns: z
      .int()
      .positive()
      .optional()
      .describe('한 번 실행의 최대 턴 수. 생략하면 정의 파일의 값.'),
  })
  .describe('에이전트 정의 파일의 front matter 값을 덮어쓴다. 적은 항목만 바뀐다.');
export type AgentOverride = z.infer<typeof AgentOverrideSchema>;

// ── 상한, 판정 ────────────────────────────────────────────────────────────

const LimitsSchema = z
  .strictObject({
    maxInlineComments: z
      .int()
      .min(0)
      .default(15)
      .describe(
        '리뷰 한 건에 다는 인라인·파일 코멘트 수의 상한. 넘친 지적은 요약에 목록으로 적는다.',
      ),
    maxNit: z.int().min(0).default(2).describe('게시할 nit(하면 좋음) 지적 수의 상한.'),
    concurrency: z.int().min(1).max(16).default(4).describe('동시에 돌리는 에이전트 세션 수.'),
    agentTimeoutMinutes: z
      .number()
      .positive()
      .default(10)
      .describe('에이전트 한 번 실행의 제한 시간(분).'),
    totalTimeoutMinutes: z
      .number()
      .positive()
      .default(30)
      .describe(
        '리뷰 단계 전체의 제한 시간(분). 넘으면 남은 실행을 멈추고 그때까지의 결과로 마무리한다.',
      ),
    maxTurns: z.int().positive().default(60).describe('에이전트 한 번 실행의 최대 턴 수.'),
    promptDiffBytes: z
      .int()
      .min(0)
      .default(0)
      .describe(
        '프롬프트에 직접 넣을 diff 의 크기(바이트). 기본 0 이면 diff 를 프롬프트에 넣지 않는다: 에이전트는 변경 파일 목록과 파일마다의 diff 파일 경로를 받고, PR 을 체크아웃한 저장소에서 무엇을 읽을지 스스로 정한다. 0 보다 크면 그 크기까지는 프롬프트에 넣는다 (코드, 테스트, 문서·데이터 순으로, 같은 순위에서는 작은 파일부터. 통째로 지워진 파일은 맨 뒤). 어느 쪽이든 전체를 보는 리뷰어가 읽지 않은 파일은 보충 리뷰로 다시 맡기고, 그래도 리뷰하지 못한 파일은 리뷰 본문에 알린다 (통째로 지워진 파일은 세지 않는다).',
      ),
  })
  .prefault({})
  .describe('개수·시간·크기 상한. 코드가 집행한다.');

const VerdictPolicySchema = z
  .strictObject({
    approve: z
      .boolean()
      .default(false)
      .describe(
        '오케스트레이터가 승인으로 판정했을 때 APPROVE 로 게시한다. false 면 COMMENT 로 게시한다. ' +
          '승인은 리뷰가 온전히 끝나지 않았거나 버그 지적이 남아 있으면 켜져 있어도 나가지 않는다.',
      ),
    requestChanges: z
      .boolean()
      .default(false)
      .describe(
        '오케스트레이터가 수정 요청으로 판정했을 때 REQUEST_CHANGES 로 게시한다. false 면 COMMENT 로 게시한다.',
      ),
    approveMaxRisk: RiskLevelSchema.nullable()
      .default(null)
      .describe(
        '승인을 이 위험도까지만 내보낸다. 오케스트레이터가 정한 위험도(low, medium, high, very_high)가 이보다 높으면 ' +
          '승인으로 판정해도 COMMENT 로 게시한다. 위험도를 정하지 못했을 때도 그렇다. null 이면 위험도로 막지 않는다. ' +
          '`approve` 가 켜져 있을 때만 뜻이 있다.',
      ),
  })
  .prefault({})
  .describe(
    '판정을 GitHub 의 리뷰 상태로 게시할지. 판정은 오케스트레이터가 한다. 기본은 둘 다 꺼져 있어 항상 COMMENT 로 게시한다.',
  );

const RereviewSchema = z
  .strictObject({
    metaReviewRounds: z
      .array(z.int().min(2))
      .default([3, 5, 7])
      .describe(
        '이 회차의 재리뷰에는 메타 리뷰어를 함께 돌린다. 리뷰가 반복되는 원인을 설계 관점에서 본다.',
      ),
    resolveThreads: z
      .boolean()
      .default(true)
      .describe(
        '해결됐다고 판정한 이전 지적의 스레드를 닫는다. 작성자가 이미 닫아 둔 must(버그) 스레드는 다시 열었다가 닫아, 닫은 계정을 이 봇으로 바꾼다. ' +
          '끄면 끝난 지적도 작성자가 아닌 사람이 닫을 때까지 재리뷰마다 다시 판정한다.',
      ),
    mustSettlement: z
      .enum(['auto', 'agent', 'strict'])
      .default('auto')
      .describe(
        'must(버그) 지적을 무엇으로 끝낼지. ' +
          'agent = 재리뷰 에이전트의 판정으로 끝낸다. 해결됐다고 보거나 답글의 설명을 받아들이면 스레드를 닫는다. ' +
          'strict = 에이전트가 해결됐다고 판정하고, 그 줄이나 지적의 근거로 든 위치(`경로:줄` 범위)가 바뀌었을 때만 끝낸다. 설명만으로는 끝나지 않고, 작성자가 아닌 사람이 스레드를 닫아야 한다. ' +
          'auto = 판정이 머지를 막거나 여는 데 쓰이면(verdict.approve 나 verdict.requestChanges 가 켜져 있으면) strict, 아니면 agent.',
      ),
  })
  .prefault({})
  .describe('재리뷰(이 봇의 이전 리뷰가 있는 PR) 동작.');

// ── 지식 소스 ─────────────────────────────────────────────────────────────

const AttachToSchema = z
  .union([z.literal('all'), z.array(NameSchema).min(1)])
  .describe('이 소스를 받을 에이전트. `all` 또는 에이전트 이름 목록.');

const SOURCE_NAME_DESCRIPTION =
  '소스 이름. 알림에 쓰이고, mcp 소스면 도구 이름의 일부가 된다. 다른 소스와 겹치면 안 된다.';

const KnowledgeFilesSchema = z.strictObject({
  name: NameSchema.describe(SOURCE_NAME_DESCRIPTION),
  type: z.literal('files').describe('소스 종류. 저장소 문서를 프롬프트에 넣는다.'),
  paths: z
    .array(z.string().min(1))
    .min(1)
    .describe('저장소 루트 기준 glob. base ref 의 파일을 읽어 프롬프트에 넣는다.'),
  maxBytes: z
    .int()
    .positive()
    .default(60_000)
    .describe('이 소스가 프롬프트에서 차지할 수 있는 최대 크기(바이트).'),
  attachTo: AttachToSchema.default('all'),
});

const KnowledgeCommandSchema = z.strictObject({
  name: NameSchema.describe(SOURCE_NAME_DESCRIPTION),
  type: z.literal('command').describe('소스 종류. 명령의 출력을 프롬프트에 넣는다.'),
  run: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      '실행할 명령과 인자. 작업 디렉터리는 base ref 에서 꺼낸 설정 디렉터리다 (PR 이 바꾼 파일이 아니다). ' +
        '그래서 `./kb/search.sh` 같은 상대 경로는 설정 디렉터리 안의 파일을 가리킨다. ' +
        'PR 정보(저장소, 번호, 제목, 변경 파일 경로, 체크아웃 경로)가 JSON 으로 stdin 에 들어가고, stdout 이 프롬프트에 들어간다.',
    ),
  env: z.array(EnvNameSchema).default([]).describe('명령에 넘길 환경변수 이름.'),
  timeoutSeconds: z
    .int()
    .positive()
    .max(600)
    .default(60)
    .describe('명령의 제한 시간(초). 넘으면 명령을 끝내고 실패로 본다.'),
  maxBytes: z.int().positive().default(60_000).describe('stdout 에서 쓸 최대 크기(바이트).'),
  required: z
    .boolean()
    .default(false)
    .describe('true 면 명령이 실패할 때 리뷰를 실패시킨다. false 면 요약에 적고 계속한다.'),
  attachTo: AttachToSchema.default(['knowledge']),
});

/** MCP 헤더 값 안에서 환경변수를 가리키는 문법: `${NAME}`. 이름은 대문자, 숫자, 밑줄이다. */
export const ENV_REFERENCE_PATTERN = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

/** 헤더 값의 `${` 는 모두 ENV_REFERENCE_PATTERN 에 맞아야 한다. 오타가 글자 그대로 헤더로 나가지 않게 한다. */
function hasOnlyValidEnvReferences(value: string): boolean {
  return !value.replace(ENV_REFERENCE_PATTERN, '').includes('${');
}

const KnowledgeMcpSchema = z.strictObject({
  name: NameSchema.describe(SOURCE_NAME_DESCRIPTION),
  type: z.literal('mcp').describe('소스 종류. 에이전트가 MCP 도구로 직접 찾아본다.'),
  url: z.url({ protocol: /^https$/ }).describe('MCP 서버 주소 (Streamable HTTP). https 만 받는다.'),
  headers: z
    .record(
      z.string().min(1),
      z.string().refine(hasOnlyValidEnvReferences, {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: 설정 파일의 치환 문법을 설명하는 글이다
        message: '`${이름}` 의 이름은 대문자, 숫자, 밑줄만 쓸 수 있습니다 (예: `${KB_TOKEN}`)',
      }),
    )
    .default({})
    .describe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 설정 파일의 치환 문법을 설명하는 글이다
      '요청 헤더. 값의 `${NAME}` 은 환경변수 값으로 바뀐다. 예: `Authorization: "Bearer ${KB_TOKEN}"`.',
    ),
  tools: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      '에이전트에게 허용할 도구 이름. 읽기 전용 도구만 적는다. 목록에 없는 도구는 쓸 수 없다.',
    ),
  timeoutSeconds: z
    .int()
    .positive()
    .max(600)
    .default(60)
    .describe('도구 호출 한 번의 제한 시간(초).'),
  required: z
    .boolean()
    .default(false)
    .describe(
      'true 면 헤더에 쓸 환경변수가 없을 때 리뷰를 실패시킨다. false 면 이 소스를 빼고 계속한다.',
    ),
  attachTo: AttachToSchema.default(['knowledge']),
});

export const KnowledgeSourceSchema = z.discriminatedUnion('type', [
  KnowledgeFilesSchema,
  KnowledgeCommandSchema,
  KnowledgeMcpSchema,
]);
export type KnowledgeSource = z.infer<typeof KnowledgeSourceSchema>;
export type KnowledgeFilesSource = z.infer<typeof KnowledgeFilesSchema>;
export type KnowledgeCommandSource = z.infer<typeof KnowledgeCommandSchema>;
export type KnowledgeMcpSource = z.infer<typeof KnowledgeMcpSchema>;

const KnowledgeSchema = z
  .strictObject({
    sources: z
      .array(KnowledgeSourceSchema)
      .default([])
      .describe('지식 소스 목록. 항목마다 `type` 으로 종류를 정한다.'),
  })
  .prefault({})
  .describe(
    '리뷰어에게 줄 사내 지식. files = 저장소 문서를 프롬프트에 넣는다, command = 명령의 출력을 프롬프트에 넣는다, ' +
      'mcp = 에이전트가 MCP 도구로 직접 찾아본다.',
  );

// ── 그 밖 ─────────────────────────────────────────────────────────────────

const HumanReviewSchema = z
  .strictObject({
    paths: z
      .array(z.string().min(1))
      .default([])
      .describe('리뷰 대상 파일이 이 glob 에 맞으면 요약에 "사람 리뷰 권장"을 적는다.'),
  })
  .prefault({})
  .describe('사람 리뷰를 권하는 조건. must(버그) 지적이 있거나 리뷰어가 요청한 경우에도 권한다.');

const IdentitySchema = z
  .strictObject({
    botLogins: z
      .array(z.string().min(1))
      .default([])
      .describe(
        '이 봇의 이전 리뷰로 볼 계정. 게시 잡이 prepare 와 다른 토큰(GitHub App, 머신 유저)을 쓸 때 그 계정을 적는다. ' +
          'prepare 토큰의 계정은 항상 포함된다.',
      ),
  })
  .prefault({})
  .describe(
    '이 봇의 계정. 이 계정이 남긴 리뷰와 스레드만 이 봇의 것으로 보고 재리뷰와 멱등 게시에 쓴다.',
  );

// ── 최상위 ────────────────────────────────────────────────────────────────

export const ConfigSchema = z
  .strictObject({
    version: z.literal(1).default(1).describe('설정 형식 버전.'),
    gate: GateSchema,
    depth: DepthSchema,
    backends: z
      .record(NameSchema, BackendProfileSchema)
      .default({})
      .describe(
        '백엔드 프로필. 내장 프로필(`claude`, `codex`, `claude-api`, `codex-api`)에 더해지고, 같은 이름이면 대신한다.',
      ),
    chains: z
      .record(NameSchema, z.array(ModelStepSchema).min(1))
      .default({})
      .describe(
        '폴백 순서. 앞 프로필이 실패하면(한도 초과, 인증 실패, 오류) 다음 프로필로 넘어간다. ' +
          '단계는 `프로필` 또는 `프로필/모델` 이다 (예: `claude/claude-opus-5-5` 는 프로필 `claude` 에서 모델만 바꾼다). ' +
          '`default` 가 없으면 내장 순서를 쓴다.',
      ),
    agents: z
      .record(NameSchema, AgentOverrideSchema)
      .default({})
      .describe('에이전트별 덮어쓰기. 키는 에이전트 이름.'),
    limits: LimitsSchema,
    verdict: VerdictPolicySchema,
    rereview: RereviewSchema,
    knowledge: KnowledgeSchema,
    humanReview: HumanReviewSchema,
    identity: IdentitySchema,
  })
  .describe('code-review-action 설정.');

/** 설정 파일에 적는 모양. 모든 항목이 선택이다. */
export type ConfigInput = z.input<typeof ConfigSchema>;
/** 기본값이 채워진 설정. */
export type Config = z.infer<typeof ConfigSchema>;
