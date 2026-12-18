import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import picomatch from 'picomatch';
import { UserError } from '../core/errors.ts';
import {
  type AgentDefinition,
  AgentFrontMatterSchema,
  isSystemAgentName,
  roleOfAgent,
} from '../core/schema/agent-def.ts';
import type { KnowledgeDocument } from '../core/schema/bundle.ts';
import { NameSchema, SYSTEM_AGENT_NAMES } from '../core/schema/common.ts';
import {
  type Activation,
  type BackendProfile,
  BUILTIN_BACKEND_PROFILES,
  BUILTIN_DEFAULT_CHAIN,
  type Config,
  ConfigSchema,
  type KnowledgeFilesSource,
  type ModelStep,
} from '../core/schema/config.ts';
import type { TrustedTree } from '../git/types.ts';
import {
  MIGRATION_GUIDE,
  removedAgentNote,
  removedKeyNote,
  removedRoleFileError,
  renamedReviewerWarning,
} from './removed.ts';
import { describeIssues, formatPath, parseYaml } from './yaml.ts';

/**
 * 설정과 에이전트 정의를 읽는다. prepare 단계가 부르고, 결과는 `context.json` 에 들어간다.
 *
 * 쓰는 쪽 저장소의 파일은 모두 TrustedTree(base ref)로 읽는다. PR 이 바꾼 설정으로 PR 을 리뷰하지 않기 위해서다.
 */

export type LoadedConfig = {
  /**
   * 기본값과 내장 프로필·체인이 채워지고 참조 검사를 통과한 설정.
   * `backends` 에는 `프로필/모델` 단계를 푼 파생 프로필이 더해져 있고, `chains` 의 값은 프로필 이름이다.
   */
  config: Config;
  /**
   * 내장 정의와 사용자 정의를 합치고 `config.agents` 의 덮어쓰기를 적용한 정의. 이름순. 꺼진 것도 들어 있다.
   * `profiles` 는 config.backends 에 있는 프로필 이름이다.
   */
  agents: AgentDefinition[];
  /** `files` 지식 소스에서 읽은 문서. 설정에 적힌 소스 순서, 소스 안에서는 경로순. */
  knowledgeDocuments: KnowledgeDocument[];
  /** 고칠 필요는 없지만 알려야 할 것 (예: 덮어쓰기가 가리키는 에이전트가 꺼져 있음). 한국어 문장. */
  warnings: string[];
  /** 읽은 설정 파일의 경로 (`<configDir>/config.yml` 또는 `.yaml`). 설정 파일이 없어 기본값을 썼으면 null. */
  configPath: string | null;
};

/** 켜진 에이전트. 리뷰가 실제로 돌리는 것이다. */
export function agentsInUse(loaded: Pick<LoadedConfig, 'agents'>): AgentDefinition[] {
  return loaded.agents.filter((agent) => agent.enabled);
}

/** 에이전트들이 쓰는 프로필. 처음 나온 순서이고, 여러 에이전트가 써도 한 번만. */
export function profilesInUse(agents: readonly AgentDefinition[]): string[] {
  return [...new Set(agents.flatMap((agent) => agent.profiles))];
}

export type LoadConfigInput = {
  /** 쓰는 쪽 저장소의 파일을 읽는 창구. */
  tree: TrustedTree;
  /** 저장소 루트 기준 설정 디렉터리. 예: `.github/code-review`. */
  configDir: string;
  /** 이 액션 저장소의 내장 에이전트 정의 디렉터리(절대 경로). */
  builtinAgentsDir: string;
};

/**
 * 설정 파일만 읽는다. 에이전트 정의와 지식 문서는 읽지 않는다.
 * 게시 단계가 판정 정책(`verdict`, `rereview.resolveThreads`)을 base ref 에서 직접 확인하는 데 쓴다.
 * loadConfig 의 1, 2번과 같은 일을 한다. 에이전트를 가리키는 참조 검사는 하지 않고, 체인의 단계도 풀지 않는다.
 */
export async function readConfigFile(tree: TrustedTree, configDir: string): Promise<Config> {
  return (await readConfig(tree, configDir)).config;
}

async function readConfig(
  tree: TrustedTree,
  configDir: string,
): Promise<{ config: Config; file: string; found: boolean }> {
  const ymlPath = `${configDir}/config.yml`;
  const yamlPath = `${configDir}/config.yaml`;
  const [yml, yaml] = await Promise.all([tree.read(ymlPath), tree.read(yamlPath)]);
  if (yml !== null && yaml !== null) {
    throw new UserError(
      'E_CONFIG_INVALID',
      `설정 파일이 두 개 있습니다 (${tree.label}): ${ymlPath}, ${yamlPath}. 하나만 남기세요.`,
    );
  }
  const file = yaml !== null ? yamlPath : ymlPath;
  const text = yml ?? yaml;

  let parsed: Config;
  if (text === null) {
    parsed = ConfigSchema.parse({});
  } else {
    const doc = parseYaml(text, file);
    const result = ConfigSchema.safeParse(doc.value);
    if (!result.success) {
      let removed = false;
      const lines = describeIssues(
        ConfigSchema,
        result.error.issues,
        doc.value,
        file,
        doc.lineOf,
        (path) => {
          const note = removedKeyNote('config', path);
          removed ||= note !== null;
          return note;
        },
      );
      throw configError(tree, lines, removed);
    }
    parsed = result.data;
  }

  return {
    file,
    found: text !== null,
    config: {
      ...parsed,
      backends: { ...BUILTIN_BACKEND_PROFILES, ...parsed.backends },
      chains: { default: [...BUILTIN_DEFAULT_CHAIN], ...parsed.chains },
    },
  };
}

/** @param removed 없어진 키가 걸린 줄이 있다. 끝에 옮기는 방법을 한 번 붙인다. */
function configError(tree: TrustedTree, lines: readonly string[], removed: boolean): UserError {
  return new UserError(
    'E_CONFIG_INVALID',
    `설정이 잘못됐습니다 (${withParticle(tree.label, '에서')} 읽음).\n${lines.join('\n')}\n` +
      '표시된 곳을 고친 뒤 다시 실행하세요. 항목 설명은 schema/config.schema.json 에 있습니다.' +
      (removed ? `\n${MIGRATION_GUIDE}` : ''),
  );
}

/**
 * label 뒤에 조사를 붙인다. 한국어 낱말(`작업 트리`)로 끝나면 붙여 쓰고, 커밋 해시나 괄호로 끝나면 띄운다.
 * 받침에 따라 모양이 바뀌지 않는 조사(`에`, `에서`)만 받는다.
 */
function withParticle(label: string, particle: '에' | '에서'): string {
  return /[가-힣]$/.test(label) ? `${label}${particle}` : `${label} ${particle}`;
}

/**
 * 설정을 읽고 검증한다. 문제가 있으면 UserError(E_CONFIG_INVALID)를 던진다.
 * 메시지에는 파일 경로, 설정 안의 위치(예: `chains.default[1]`, `agents.ui.models[0]`), 고치는 방법을 적는다.
 *
 * 1. `<configDir>/config.yml` 을 읽는다 (`.yaml` 도 받는다. 둘 다 있으면 오류). 없으면 빈 설정이다.
 *    YAML 문법 오류, 스키마 위반은 오류다.
 * 2. 내장 프로필(BUILTIN_BACKEND_PROFILES)에 설정의 `backends` 를 덮어 합친다.
 *    `chains.default` 가 없으면 BUILTIN_DEFAULT_CHAIN 을 넣는다.
 * 3. 에이전트 정의를 읽는다. 내장은 builtinAgentsDir 의 `*.md`, 사용자 정의는 `<configDir>/agents/*.md` 다.
 *    같은 이름이면 사용자 정의가 내장을 통째로 대신한다. 그다음 `config.agents` 의 덮어쓰기를 적용한다.
 *    없어진 역할의 사용자 정의 파일(`router.md`, `verifier.md`)은 오류다. 이름을 바꾼 내장 리뷰어의 파일(`dependencies.md`)은 경고한다.
 *    없어진 키나 에이전트가 걸린 오류에는 무엇으로 옮기는지 붙인다 (removed.ts).
 *    timeoutMinutes 와 maxTurns 가 없으면 `limits` 의 값으로 채운다.
 *    덮어쓰기의 `instructions` 는 본문 뒤에 `이 저장소의 추가 지침` 절로 붙인다. 리뷰어와 다른 시스템 역할은
 *    `##` 절이다. 오케스트레이터는 `#` 절이다: 본문을 `# 선별`, `# 마무리` 로 나눠 실행마다 고르므로,
 *    `##` 로 붙이면 마지막 절에 딸려 한 실행에만 들어간다.
 *    리뷰어의 activation 이 없으면 오케스트레이터에 맡긴다: `when` 이 description 이다 (비었으면 정해 둔 문장).
 *    시스템 역할의 activation 은 모두 false 와 빈 값이다. 실행 조건이 하나도 없는 켜진 리뷰어는 경고한다.
 * 4. 모델 단계를 프로필 이름으로 푼다 (resolveStep). 단계는 2의 프로필만 가리킨다 (파생 프로필은 가리키지 못한다). `config.chains` 의 값을 먼저, 그다음 에이전트를 이름순으로 푼다.
 *    에이전트의 profiles 는 덮어쓰기의 `models` → 정의 파일의 `models` → 덮어쓰기의 `chain` → 정의 파일의 `chain`
 *    가운데 처음 있는 것으로 정한다. 겹치는 프로필은 처음 것만 남긴다.
 * 5. 참조를 검사한다 (모두 오류):
 *    - 체인이나 에이전트의 models 가 없는 프로필을 가리킴, 에이전트가 없는 체인을 가리킴
 *    - `config.agents` 나 지식 소스의 `attachTo` 가 없는 에이전트를 가리킴
 *    - 지식 소스 이름이 겹침
 *    - 시스템 역할(orchestrator, rereview, meta-review)의 정의가 없음
 *    - 오케스트레이터가 꺼져 있음. 리뷰어를 고르고 결과를 취합하고 판정하는 역할이라 끌 수 없다.
 *    - 프로필의 `use` 가 내장 이름도 아니고 `./` 로 시작하는 경로도 아님
 * 6. `files` 지식 소스를 읽는다. glob 을 tree.list() 결과와 맞춰 보고(picomatch, dot 허용), 경로순으로 읽는다.
 *    소스마다 maxBytes 까지만 담는다. 넘으면 마지막 문서를 자르고 truncated 를 표시하며, 그 뒤 문서는 뺀다.
 */
export async function loadConfig(input: LoadConfigInput): Promise<LoadedConfig> {
  const { tree, configDir } = input;
  const { config, file, found } = await readConfig(tree, configDir);
  const warnings: string[] = [];

  const builtin = await readBuiltinAgents(input.builtinAgentsDir);
  const custom = await readCustomAgents(tree, configDir);
  const parsedByName = new Map<string, LocatedAgent>();
  for (const agent of [...builtin, ...custom]) parsedByName.set(agent.parsed.name, agent);

  for (const { parsed } of custom) {
    const warning = renamedReviewerWarning(parsed.name, `${configDir}/agents/${parsed.name}.md`);
    if (warning !== null) warnings.push(warning);
  }

  const errors: string[] = [];
  let removed = false;
  const at = (path: readonly PropertyKey[], text: string) =>
    `- ${file} 의 ${formatPath(path)}: ${text}`;
  const missingAgent = (name: string) => {
    const note = removedAgentNote(name);
    removed ||= note !== null;
    return `에이전트 '${name}' 이 없습니다. 있는 에이전트: ${[...parsedByName.keys()].sort().join(', ')}${note === null ? '' : `. ${note}`}`;
  };

  for (const [name, override] of Object.entries(config.agents)) {
    if (!parsedByName.has(name)) {
      errors.push(at(['agents', name], missingAgent(name)));
    } else if (isSystemAgentName(name) && override.activation !== undefined) {
      warnings.push(
        `${file} 의 agents.${name}.activation: 시스템 역할에는 쓰지 않습니다. 무시합니다.`,
      );
    }
  }

  // 파생 프로필을 더하기 전의 프로필. 단계가 가리킬 수 있는 것은 이것뿐이고, 없는 프로필을 알릴 때 이 목록을 보여 준다.
  const declared = Object.keys(config.backends);
  const declaredSet = new Set(declared);
  const resolve = (step: ModelStep, where: string): string | null => {
    const resolved = resolveStep(config.backends, declaredSet, step);
    if (resolved === null) {
      const profile = step.split('/')[0] ?? step;
      errors.push(
        `- ${where}: 프로필 '${profile}' 이 없습니다. backends 에 정의하거나 있는 프로필(${declared.join(', ')})을 쓰세요.`,
      );
    }
    return resolved;
  };

  for (const [chain, steps] of Object.entries(config.chains)) {
    config.chains[chain] = steps.flatMap(
      (step, i) => resolve(step, `${file} 의 ${formatPath(['chains', chain, i])}`) ?? [],
    );
  }

  const agents: AgentDefinition[] = [...parsedByName.values()]
    .sort((a, b) => compare(a.parsed.name, b.parsed.name))
    .map(({ parsed, source, origin }) => {
      const { models, chain, ...definition } = parsed;
      const override = config.agents[parsed.name] ?? {};
      const system = isSystemAgentName(parsed.name);
      if (system && parsed.activation !== null) {
        warnings.push(
          `${origin}: 시스템 역할 '${parsed.name}' 의 activation 은 쓰지 않습니다. 무시합니다.`,
        );
      }
      const activation: Activation = system
        ? { always: false, paths: [], labels: [], when: '' }
        : (override.activation ??
          parsed.activation ?? {
            always: false,
            paths: [],
            labels: [],
            when: parsed.description || DEFAULT_WHEN,
          });
      const agent: AgentDefinition = {
        ...definition,
        source,
        activation,
        profiles: resolveAgentProfiles({
          override,
          models,
          chain,
          where: {
            override: `${file} 의 agents.${parsed.name}`,
            definition: origin,
          },
          chains: config.chains,
          resolve,
          errors,
        }),
        enabled: override.enabled ?? parsed.enabled,
        exec: override.exec ?? parsed.exec,
        network: override.network ?? parsed.network,
        timeoutMinutes:
          override.timeoutMinutes ?? parsed.timeoutMinutes ?? config.limits.agentTimeoutMinutes,
        maxTurns: override.maxTurns ?? parsed.maxTurns ?? config.limits.maxTurns,
        instructions:
          override.instructions === undefined
            ? parsed.instructions
            : `${parsed.instructions}\n\n${parsed.name === 'orchestrator' ? '#' : '##'} 이 저장소의 추가 지침\n\n${override.instructions.trim()}`,
      };

      if (agent.name === 'orchestrator' && !agent.enabled) {
        errors.push(
          override.enabled === false
            ? `- ${file} 의 agents.orchestrator.enabled: ${ORCHESTRATOR_REQUIRED} agents.orchestrator.enabled 를 지우세요.`
            : `- ${origin} 의 enabled: ${ORCHESTRATOR_REQUIRED} enabled: false 를 지우세요.`,
        );
      }
      if (!agent.enabled && Object.keys(override).some((key) => key !== 'enabled')) {
        warnings.push(
          `${file} 의 agents.${agent.name}: 꺼진 에이전트라 덮어쓰기가 쓰이지 않습니다.`,
        );
      }
      const { always, paths, labels, when } = agent.activation;
      const unreachable =
        !always && paths.length === 0 && labels.length === 0 && when.trim() === '';
      if (agent.enabled && agent.role === 'reviewer' && unreachable) {
        warnings.push(
          `리뷰어 '${agent.name}' 은 실행 조건이 하나도 없어 실행되지 않습니다. activation 을 적거나 enabled: false 로 끄세요.`,
        );
      }
      return agent;
    });

  for (const name of SYSTEM_AGENT_NAMES) {
    if (!parsedByName.has(name)) {
      errors.push(
        `- 시스템 역할 '${name}' 의 정의가 없습니다. ${configDir}/agents/${name}.md 를 두거나 내장 정의를 확인하세요.`,
      );
    }
  }

  for (const name of declared) {
    const profile = config.backends[name];
    if (
      profile !== undefined &&
      !BUILTIN_ADAPTERS.includes(profile.use) &&
      !profile.use.startsWith('./')
    ) {
      errors.push(
        at(
          ['backends', name, 'use'],
          `'${profile.use}' 는 쓸 수 없습니다. 내장 어댑터 이름(${BUILTIN_ADAPTERS.join(', ')})이나 './' 로 시작하는 설정 디렉터리 기준 경로를 쓰세요.`,
        ),
      );
    }
  }

  const sourceIndex = new Map<string, number>();
  config.knowledge.sources.forEach((source, i) => {
    const first = sourceIndex.get(source.name);
    if (first !== undefined) {
      errors.push(
        at(
          ['knowledge', 'sources', i, 'name'],
          `'${source.name}' 이 knowledge.sources[${first}] 와 겹칩니다. 이름을 바꾸세요.`,
        ),
      );
    } else {
      sourceIndex.set(source.name, i);
    }
    if (source.attachTo !== 'all') {
      source.attachTo.forEach((name, j) => {
        if (!parsedByName.has(name)) {
          errors.push(at(['knowledge', 'sources', i, 'attachTo', j], missingAgent(name)));
        }
      });
    }
  });

  if (errors.length > 0) throw configError(tree, errors, removed);

  const knowledgeDocuments: KnowledgeDocument[] = [];
  for (const source of config.knowledge.sources) {
    if (source.type !== 'files') continue;
    const documents = await readKnowledgeFiles(tree, source);
    if (documents.length === 0) {
      warnings.push(
        `지식 소스 '${source.name}' 의 paths 에 맞는 파일이 ${withParticle(tree.label, '에')} 없습니다.`,
      );
    }
    knowledgeDocuments.push(...documents);
  }

  return { config, agents, knowledgeDocuments, warnings, configPath: found ? file : null };
}

const ORCHESTRATOR_REQUIRED =
  '오케스트레이터는 끌 수 없습니다. 리뷰어를 고르고 결과를 취합하고 판정합니다.';

/** activation 을 적지 않은 리뷰어의 when. description 도 비었을 때 쓴다. */
const DEFAULT_WHEN = '이 리뷰어의 관점이 필요한 변경이 있을 때';

/** 파생 프로필 이름의 상한. NameSchema 의 길이 제한이다. */
const MAX_NAME_LENGTH = 40;

/**
 * 모델 단계 하나를 프로필 이름으로 푼다. 프로필이 없으면 null.
 *
 * p 는 declared(설정에 적힌 프로필과 내장 프로필)에서만 찾는다. 파생 프로필은 `p/m` 단계로만 만들고 가리킨다.
 * 자동으로 지은 파생 이름(`claude-2` 등)은 다른 단계의 순서나 다른 에이전트의 models 에 따라 달라지므로,
 * 그 이름을 다른 단계가 가리키게 두면 단계의 순서만 바꿔도 결과가 달라진다.
 *
 * - `p` → p.
 * - `p/m` → p 를 복사해 model 만 m 으로 바꾼 파생 프로필. m 이 p 의 model 과 같으면 p 다.
 *   이름은 `p-<m 을 이름 꼴로 바꾼 것>` 이고 40자 안으로 자른다. 같은 이름에 다른 내용이 있으면 `-2`, `-3` 을 붙인다.
 *   같은 내용이면 그 이름을 다시 쓴다. 새로 만든 파생 프로필은 backends 에 넣는다.
 */
function resolveStep(
  backends: Record<string, BackendProfile>,
  declared: ReadonlySet<string>,
  step: ModelStep,
): string | null {
  const slash = step.indexOf('/');
  const name = slash === -1 ? step : step.slice(0, slash);
  const base = declared.has(name) ? backends[name] : undefined;
  if (base === undefined) return null;
  if (slash === -1) return name;
  const model = step.slice(slash + 1);
  if (model === base.model) return name;

  const derived: BackendProfile = { ...base, model };
  const stem = `${name}-${trimHyphens(model.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}`;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const candidate = `${trimHyphens(stem.slice(0, MAX_NAME_LENGTH - suffix.length))}${suffix}`;
    const existing = Object.hasOwn(backends, candidate) ? backends[candidate] : undefined;
    if (existing === undefined) {
      backends[candidate] = derived;
      return candidate;
    }
    if (isDeepStrictEqual(existing, derived)) return candidate;
  }
}

function trimHyphens(text: string): string {
  return text.replace(/^-+|-+$/g, '');
}

/**
 * 에이전트가 시도할 프로필 순서. 덮어쓰기의 models → 정의 파일의 models → 덮어쓰기의 chain → 정의 파일의 chain.
 * 풀지 못한 단계와 없는 체인은 errors 에 적고 뺀다. 겹치는 프로필은 처음 것만 남긴다.
 */
function resolveAgentProfiles(input: {
  override: Config['agents'][string];
  models: readonly ModelStep[] | null;
  chain: string;
  where: { override: string; definition: string };
  chains: Config['chains'];
  resolve: (step: ModelStep, where: string) => string | null;
  errors: string[];
}): string[] {
  const { override, where } = input;
  const fromModels = (steps: readonly ModelStep[], at: string) =>
    steps.flatMap((step, i) => input.resolve(step, `${at}[${i}]`) ?? []);

  let profiles: string[];
  if (override.models !== undefined) {
    profiles = fromModels(override.models, `${where.override}.models`);
  } else if (input.models !== null) {
    profiles = fromModels(input.models, `${where.definition} 의 models`);
  } else {
    const chain = override.chain ?? input.chain;
    const steps = Object.hasOwn(input.chains, chain) ? input.chains[chain] : undefined;
    if (steps === undefined) {
      const at =
        override.chain !== undefined ? `${where.override}.chain` : `${where.definition} 의 chain`;
      input.errors.push(
        `- ${at}: 체인 '${chain}' 이 없습니다. 설정의 chains 에 정의하거나 있는 체인(${Object.keys(input.chains).join(', ')})을 쓰거나, models 로 모델을 직접 적으세요.`,
      );
      return [];
    }
    profiles = steps;
  }
  return [...new Set(profiles)];
}

/** 프로필의 `use` 에 쓸 수 있는 내장 어댑터 이름. */
const BUILTIN_ADAPTERS: readonly string[] = ['claude', 'codex'];

type LocatedAgent = { parsed: ParsedAgentFile; source: AgentDefinition['source']; origin: string };

async function readBuiltinAgents(dir: string): Promise<LocatedAgent[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort(compare);
  return Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      const text = await readFile(path, 'utf8');
      const origin = `내장 정의 ${path}`;
      return { parsed: parseAgentFile(name.slice(0, -3), text, origin), source: 'builtin', origin };
    }),
  );
}

async function readCustomAgents(tree: TrustedTree, configDir: string): Promise<LocatedAgent[]> {
  const dir = `${configDir}/agents/`;
  const paths = (await tree.list(`${configDir}/agents`))
    .filter(
      (path) =>
        path.startsWith(dir) && path.endsWith('.md') && !path.slice(dir.length).includes('/'),
    )
    .sort(compare);
  const agents: LocatedAgent[] = [];
  for (const path of paths) {
    const removedRole = removedRoleFileError(path.slice(dir.length, -3), path);
    if (removedRole !== null) throw new UserError('E_CONFIG_INVALID', removedRole);
    const text = await tree.read(path);
    if (text === null) continue;
    const origin = `${path} (${tree.label})`;
    agents.push({
      parsed: parseAgentFile(path.slice(dir.length, -3), text, origin),
      source: 'custom',
      origin,
    });
  }
  return agents;
}

/** 경로순으로 읽어 maxBytes 까지 담는다. 넘치는 문서는 UTF-8 문자 경계에서 자르고, 그 뒤 문서는 뺀다. */
async function readKnowledgeFiles(
  tree: TrustedTree,
  source: KnowledgeFilesSource,
): Promise<KnowledgeDocument[]> {
  const matches = picomatch(source.paths, { dot: true });
  const paths = (await tree.list()).filter((path) => matches(path)).sort(compare);
  const documents: KnowledgeDocument[] = [];
  let remaining = source.maxBytes;
  for (const path of paths) {
    const content = await tree.read(path);
    if (content === null) continue;
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length <= remaining) {
      documents.push({ source: source.name, path, content, truncated: false });
      remaining -= bytes.length;
      continue;
    }
    let end = remaining;
    // 이어지는 바이트(10xxxxxx)에서 끊으면 문자가 깨진다. 그 문자의 시작으로 물린다.
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    documents.push({
      source: source.name,
      path,
      content: bytes.subarray(0, end).toString('utf8'),
      truncated: true,
    });
    break;
  }
  return documents;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 에이전트 정의 파일 하나를 파싱한다. 덮어쓰기와 `limits` 기본값은 적용하지 않은 상태다.
 *
 * 파일은 `---` 로 감싼 YAML front matter 로 시작하고 그 뒤가 본문이다. front matter 가 없으면 전체가 본문이다.
 * 본문이 비어 있거나, front matter 가 스키마에 맞지 않거나, `name` 이 파일 이름과 다르면 UserError 다.
 *
 * @param fileName 확장자를 뺀 파일 이름. 에이전트 이름이 된다.
 * @param text 파일 내용
 * @param origin 오류 메시지에 쓸 파일 위치 설명
 */
export function parseAgentFile(fileName: string, text: string, origin: string): ParsedAgentFile {
  const fail = (message: string) =>
    new UserError('E_CONFIG_INVALID', `에이전트 정의가 잘못됐습니다: ${origin}\n${message}`);

  if (!NameSchema.safeParse(fileName).success) {
    throw fail(
      `파일 이름 '${fileName}' 은 에이전트 이름으로 쓸 수 없습니다. 소문자, 숫자, 하이픈만 쓰고 소문자로 시작하게 바꾸세요.`,
    );
  }

  const match = FRONT_MATTER.exec(text);
  const body = (match ? text.slice(match[0].length) : text).trim();
  let frontMatter: unknown = {};
  let lineOf: (path: readonly PropertyKey[]) => number | null = () => null;
  if (match) {
    const doc = parseYaml(match[1] ?? '', origin, 1);
    frontMatter = doc.value;
    lineOf = doc.lineOf;
  }

  const result = AgentFrontMatterSchema.safeParse(frontMatter);
  if (!result.success) {
    let removed = false;
    const lines = describeIssues(
      AgentFrontMatterSchema,
      result.error.issues,
      frontMatter,
      origin,
      lineOf,
      (path) => {
        const note = removedKeyNote('frontMatter', path);
        removed ||= note !== null;
        return note;
      },
    );
    throw fail(
      `${lines.join('\n')}\nfront matter 를 고치세요.${removed ? `\n${MIGRATION_GUIDE}` : ''}`,
    );
  }
  const data = result.data;
  if (data.name !== undefined && data.name !== fileName) {
    throw fail(
      `front matter 의 name '${data.name}' 이 파일 이름 '${fileName}' 과 다릅니다. name 을 지우거나 파일 이름과 같게 하세요.`,
    );
  }
  if (body === '') {
    throw fail('본문이 비어 있습니다. front matter 뒤에 이 에이전트의 역할 지침을 적으세요.');
  }

  return {
    name: fileName,
    role: roleOfAgent(fileName),
    description: data.description,
    activation: data.activation ?? null,
    models: data.models ?? null,
    chain: data.chain,
    exec: data.exec,
    network: data.network,
    timeoutMinutes: data.timeoutMinutes ?? null,
    maxTurns: data.maxTurns ?? null,
    requiresKnowledge: data.requiresKnowledge,
    enabled: data.enabled,
    instructions: body,
  };
}

/** 첫 줄의 `---` 부터 다음 `---` 줄까지. 둘 사이가 비어 있어도 된다. */
const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * 파싱만 끝난 정의. timeoutMinutes 와 maxTurns 는 파일에 없으면 null 이다.
 * 프로필 순서(profiles)는 아직 풀지 않았다. models 와 chain 을 그대로 담는다.
 */
export type ParsedAgentFile = Omit<
  AgentDefinition,
  'source' | 'timeoutMinutes' | 'maxTurns' | 'activation' | 'profiles'
> & {
  timeoutMinutes: number | null;
  maxTurns: number | null;
  /** 파일에 activation 이 없으면 null. */
  activation: AgentDefinition['activation'] | null;
  /** 파일에 models 가 없으면 null. */
  models: ModelStep[] | null;
  /** 체인 이름. 파일에 없으면 `default`. models 가 있으면 쓰지 않는다. */
  chain: string;
};
