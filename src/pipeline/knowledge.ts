import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { SYSTEM_ENV_NAMES } from '../backends/registry.ts';
import type { McpServerSpec } from '../backends/types.ts';
import { UserError } from '../core/errors.ts';
import { knowledgeSourcesFor } from '../core/plan.ts';
import type { ContextBundle, Note } from '../core/schema/bundle.ts';
import {
  ENV_REFERENCE_PATTERN,
  type KnowledgeCommandSource,
  type KnowledgeMcpSource,
  type KnowledgeSource,
} from '../core/schema/config.ts';
import type { AgentKnowledge } from './prompt.ts';

/**
 * 에이전트에 붙는 지식을 모은다. 설정의 `knowledge.sources` 가 원천이다.
 *
 * - files: prepare 가 base ref 에서 읽어 둔 문서(bundle.knowledgeDocuments)를 고른다.
 * - command: base ref 에서 꺼낸 설정 디렉터리에서 명령을 실행해 stdout 을 쓴다. 소스마다 한 번만 실행한다.
 * - mcp: 헤더의 환경변수를 치환해 MCP 서버 명세를 만든다. 연결은 백엔드가 한다.
 *
 * 쓰지 못한 소스는 required 면 UserError(E_EXTENSION_INVALID) 로 리뷰를 멈추고,
 * 아니면 알림을 남기고 그 소스 없이 계속한다.
 */

export interface KnowledgeProvider {
  /** 그 에이전트에 붙는 지식. */
  forAgent(agentName: string): Promise<AgentKnowledge>;
  /** 쓰지 못한 소스에 대한 알림 (kind: knowledge_unavailable). 소스당 하나. */
  notes(): Note[];
}

export type CommandRequest = {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdin: string;
  timeoutMs: number;
  /** 이만큼을 넘는 stdout 은 모으지 않아도 된다. 넘었는지만 알 수 있으면 된다. */
  maxStdoutBytes: number;
  /** 리뷰 전체의 취소 신호. 켜지면 명령을 곧바로 멈춘다. */
  signal: AbortSignal;
};

export type CommandResult =
  | { kind: 'exited'; code: number | null; signal: string | null; stdout: Buffer; stderr: string }
  | { kind: 'timeout'; stderr: string }
  /** 전체 신호가 켜져 멈췄다 (또는 시작하지 않았다). */
  | { kind: 'aborted'; stderr: string }
  /** 실행하지 못했다 (파일 없음, 권한 없음). */
  | { kind: 'error'; message: string };

export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>;

/** 로그에 남기는 stderr 의 앞부분 길이. */
const STDERR_LOG_CHARS = 2_000;

/**
 * 명령이 끝나고 그룹을 죽인 뒤 파이프가 닫히기를 기다리는 시간.
 * 보통은 파이프에 남은 출력을 다 읽자마자 닫힌다. 그룹을 벗어난 프로세스(setsid)가 파이프를 쥐고 있을 때만
 * 이만큼 기다리고 그때까지 받은 출력으로 끝낸다.
 */
const CLOSE_GRACE_MS = 1_000;

export function createKnowledgeProvider(input: {
  bundle: ContextBundle;
  env: Readonly<Record<string, string | undefined>>;
  maskSecret: (value: string) => void;
  log: (message: string) => void;
  /** 리뷰 전체의 제한 시간 신호. 켜지면 실행 중인 명령을 멈추고, 새 명령을 시작하지 않는다. */
  signal: AbortSignal;
  /** 명령 실행. 테스트에서 가짜를 넣는다. 기본 구현은 node:child_process 의 spawn 이다. */
  runCommand?: CommandRunner;
}): KnowledgeProvider {
  const { bundle, env, maskSecret, log, signal } = input;
  const runCommand = input.runCommand ?? spawnCommand;
  const unavailable = new Map<string, Note>();
  // 동시에 요청이 와도 한 번만 실행하도록 약속을 저장한다.
  const commandOutputs = new Map<
    string,
    Promise<AgentKnowledge['commandOutputs'][number] | null>
  >();
  const mcpServers = new Map<string, McpServerSpec | null>();

  /** 쓰지 못한 소스. required 면 리뷰를 멈춘다. */
  const fail = (source: { name: string; required: boolean }, why: string): null => {
    if (source.required) {
      throw new UserError(
        'E_EXTENSION_INVALID',
        `필수 지식 소스 '${source.name}' 를 쓰지 못했습니다: ${why}. 소스 설정을 고치거나 required 를 끄세요.`,
      );
    }
    log(`지식 소스 ${source.name}: 쓰지 못함 (${why})`);
    if (!unavailable.has(source.name)) {
      unavailable.set(source.name, {
        kind: 'knowledge_unavailable',
        // 사유는 위 로그에 있다.
        message: `팀 규칙 문서(지식 소스 \`${source.name}\`)를 읽지 못해 그 기준으로는 보지 못함.`,
      });
    }
    return null;
  };

  async function runSource(
    source: KnowledgeCommandSource,
  ): Promise<AgentKnowledge['commandOutputs'][number] | null> {
    const dir = bundle.trustedConfigDir;
    if (dir === null) return fail(source, '설정 디렉터리가 base ref 에 없습니다');
    const [first = '', ...args] = source.run;
    // `/` 가 없는 이름은 PATH 에서 찾는 명령, 절대 경로는 러너에 설치된 도구다.
    // 그 밖의 경로는 설정 디렉터리 기준이고 밖을 가리키면 안 된다 (`../`, `kb/../../x`).
    const file =
      isAbsolute(first) || !first.includes('/') ? first : insideDir(dir, first, source.name);

    const commandEnv: Record<string, string> = {};
    for (const name of [...SYSTEM_ENV_NAMES, ...source.env]) {
      const value = env[name];
      if (value !== undefined && value !== '') commandEnv[name] = value;
    }
    for (const name of source.env) {
      const value = commandEnv[name];
      if (value !== undefined) maskSecret(value);
    }

    const stdin = JSON.stringify({
      repo: { owner: bundle.repo.owner, name: bundle.repo.name },
      pr: {
        number: bundle.pr.number,
        title: bundle.pr.title,
        author: bundle.pr.author,
        baseRef: bundle.pr.baseRef,
        headRef: bundle.pr.headRef,
        headSha: bundle.pr.headSha,
      },
      files: bundle.files.filter((f) => f.excludedBy === null).map((f) => f.path),
      repoDir: bundle.repoDir,
    });

    log(`지식 소스 ${source.name}: 명령 실행 (${source.run.join(' ')})`);
    const result = await runCommand({
      file,
      args,
      cwd: dir,
      env: commandEnv,
      stdin,
      timeoutMs: source.timeoutSeconds * 1_000,
      maxStdoutBytes: source.maxBytes,
      signal,
    });
    if (result.kind !== 'error' && result.stderr.trim() !== '') {
      log(`지식 소스 ${source.name}: stderr\n${result.stderr.slice(0, STDERR_LOG_CHARS)}`);
    }
    if (result.kind === 'error')
      return fail(source, `명령을 실행하지 못했습니다 (${result.message})`);
    if (result.kind === 'timeout') {
      return fail(source, `명령이 ${source.timeoutSeconds}초 안에 끝나지 않았습니다`);
    }
    if (result.kind === 'aborted') {
      return fail(source, '전체 제한 시간에 닿아 명령을 멈췄습니다');
    }
    if (result.code !== 0) {
      const how = result.code === null ? `신호 ${result.signal}` : `종료 코드 ${result.code}`;
      return fail(source, `명령이 실패했습니다 (${how})`);
    }
    const truncated = result.stdout.length > source.maxBytes;
    const output = decodeUtf8(result.stdout.subarray(0, source.maxBytes), truncated);
    log(
      `지식 소스 ${source.name}: 출력 ${Buffer.byteLength(output, 'utf8')}바이트${truncated ? ' (잘림)' : ''}`,
    );
    return { source: source.name, output, truncated };
  }

  function commandOutput(
    source: KnowledgeCommandSource,
  ): Promise<AgentKnowledge['commandOutputs'][number] | null> {
    let pending = commandOutputs.get(source.name);
    if (pending === undefined) {
      pending = runSource(source);
      commandOutputs.set(source.name, pending);
    }
    return pending;
  }

  function mcpServer(source: KnowledgeMcpSource): McpServerSpec | null {
    if (mcpServers.has(source.name)) return mcpServers.get(source.name) ?? null;
    const missing = new Set<string>();
    const used: string[] = [];
    const headers = Object.fromEntries(
      Object.entries(source.headers).map(([key, value]) => [
        key,
        value.replace(ENV_REFERENCE_PATTERN, (_, name: string) => {
          const found = env[name];
          if (found === undefined || found === '') {
            missing.add(name);
            return '';
          }
          used.push(found);
          return found;
        }),
      ]),
    );
    let spec: McpServerSpec | null = null;
    if (missing.size > 0) {
      fail(source, `헤더에 쓸 환경변수가 없습니다 (${[...missing].join(', ')})`);
    } else {
      for (const value of used) maskSecret(value);
      spec = {
        name: source.name,
        url: source.url,
        headers,
        tools: source.tools,
        timeoutSeconds: source.timeoutSeconds,
      };
    }
    mcpServers.set(source.name, spec);
    return spec;
  }

  return {
    async forAgent(agentName) {
      const sources = knowledgeSourcesFor(agentName, bundle.config);
      const documents = sources.flatMap((source) =>
        source.type === 'files'
          ? bundle.knowledgeDocuments.filter((document) => document.source === source.name)
          : [],
      );
      const servers: McpServerSpec[] = [];
      const outputs: Array<Promise<AgentKnowledge['commandOutputs'][number] | null>> = [];
      for (const source of sources) {
        if (source.type === 'command') outputs.push(commandOutput(source));
        if (source.type === 'mcp') {
          const spec = mcpServer(source);
          if (spec !== null) servers.push(spec);
        }
      }
      const commandResults = (await Promise.all(outputs)).filter((output) => output !== null);
      return { documents, commandOutputs: commandResults, mcpServers: servers };
    },
    notes: () => [...unavailable.values()],
  };
}

/** 지식 소스가 쓰는 환경변수 이름: command 의 `env` 와 MCP 헤더가 참조하는 이름. 시크릿 가리개에 등록한다. */
export function knowledgeEnvNames(sources: readonly KnowledgeSource[]): string[] {
  return sources.flatMap((source) => {
    if (source.type === 'command') return source.env;
    if (source.type === 'mcp') {
      return Object.values(source.headers).flatMap((value) =>
        [...value.matchAll(ENV_REFERENCE_PATTERN)].map((match) => match[1] ?? ''),
      );
    }
    return [];
  });
}

/** 상대 경로인 명령을 설정 디렉터리 기준 절대 경로로 바꾼다. 밖을 가리키면 거부한다. */
function insideDir(dir: string, path: string, sourceName: string): string {
  const absolute = resolve(dir, path);
  const fromDir = relative(dir, absolute);
  if (fromDir === '..' || fromDir.startsWith(`..${sep}`) || isAbsolute(fromDir)) {
    throw new UserError(
      'E_EXTENSION_INVALID',
      `지식 소스 '${sourceName}' 의 명령 '${path}' 가 설정 디렉터리 밖을 가리킵니다. 명령은 설정 디렉터리 안에 두세요.`,
    );
  }
  return absolute;
}

/** 잘린 출력의 끝에 남은 깨진 UTF-8 글자는 뗀다. */
function decodeUtf8(bytes: Buffer, truncated: boolean): string {
  const text = bytes.toString('utf8');
  return truncated ? text.replace(/\uFFFD+$/, '') : text;
}

/**
 * 셸을 거치지 않고 실행한다. stdout 은 maxStdoutBytes + 1 바이트까지만 모은다.
 *
 * 명령을 새 프로세스 그룹으로 띄운다. 명령이 띄운 자식(손자)이 stdout 을 쥐고 있으면 직계 자식이 끝나도
 * close 가 오지 않는다. 그래서 결과는 직계 자식의 exit 로 정하고, 어떤 경로로 끝났든 그룹째 죽여
 * 남은 프로세스를 없앤다. exit 뒤에는 파이프에 남은 출력을 다 읽도록 close 를 CLOSE_GRACE_MS 까지 기다린다.
 * 제한 시간이나 취소 때는 close 를 기다리지 않고 끝낸다.
 */
function spawnCommand(request: CommandRequest): Promise<CommandResult> {
  if (request.signal.aborted) return Promise.resolve({ kind: 'aborted', stderr: '' });
  return new Promise((done) => {
    let settled = false;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      done(result);
    };
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';

    const child = spawn(request.file, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // 그룹이 이미 없거나(ESRCH) 신호를 보낼 수 없다. 결과는 이미 정해졌거나 따로 정한다.
      }
    };
    const closePipes = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stop = (kind: 'timeout' | 'aborted'): void => {
      killGroup();
      closePipes();
      finish({ kind, stderr });
    };
    const onAbort = (): void => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
    request.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      const room = request.maxStdoutBytes + 1 - stdoutBytes;
      if (room <= 0) return;
      const kept = chunk.subarray(0, room);
      stdout.push(kept);
      stdoutBytes += kept.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < STDERR_LOG_CHARS) stderr += chunk.toString('utf8');
    });
    // 명령이 stdin 을 읽지 않고 끝나면 EPIPE 가 난다. 결과는 종료 코드로 판단한다.
    child.stdin.on('error', () => {});
    child.stdin.end(request.stdin);

    child.on('error', (error) => finish({ kind: 'error', message: error.message }));
    child.on('exit', (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      // 그룹의 프로세스가 모두 죽으면 파이프의 쓰는 쪽이 닫혀, 남은 출력을 다 읽은 뒤 close 가 온다.
      killGroup();
      const exited = (): void => {
        clearTimeout(grace);
        closePipes();
        finish({ kind: 'exited', code, signal, stdout: Buffer.concat(stdout), stderr });
      };
      const grace = setTimeout(exited, CLOSE_GRACE_MS);
      child.once('close', exited);
    });
  });
}
