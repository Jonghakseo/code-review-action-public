import type { Command } from './commands/types.ts';
import { isUserError, UserError } from './core/errors.ts';
import { explainGitHubError } from './github/explain.ts';
import { createActionsHost, createLocalHost } from './host/index.ts';
import type { Host } from './host/types.ts';

/**
 * 명령 모듈은 필요할 때 불러온다. publish 를 돌리는데 에이전트 SDK 를 읽지 않게 하고,
 * core 설치(런타임 워크스페이스와 선택 의존성 없음, bootstrap.mjs)에서도 prepare·publish 가 돌게 한다.
 */
export type CommandLoaders = Readonly<Record<string, () => Promise<{ command: Command }>>>;

const COMMANDS: CommandLoaders = {
  prepare: () => import('./commands/prepare.ts'),
  review: () => import('./commands/review.ts'),
  publish: () => import('./commands/publish.ts'),
  feedback: () => import('./commands/feedback.ts'),
  'codex-auth': () => import('./commands/codex-auth.ts'),
  doctor: () => import('./commands/doctor.ts'),
  local: () => import('./commands/local.ts'),
};

export type CliIo = {
  env: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

export type ParsedArgs = {
  command: string | null;
  inputs: Record<string, string>;
  help: boolean;
  /** 명령 이름 뒤에 남은 위치 인자. 받지 않으므로 있으면 오류다. */
  extra: string[];
};

/** `<명령> [--이름 값 | --이름=값 | --플래그]...`. 값 없는 플래그는 'true' 다. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { command: null, inputs: {}, help: false, extra: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        parsed.inputs[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        parsed.inputs[arg.slice(2)] = next;
        i++;
      } else {
        parsed.inputs[arg.slice(2)] = 'true';
      }
    } else if (parsed.command === null) {
      parsed.command = arg;
    } else {
      parsed.extra.push(arg);
    }
  }
  return parsed;
}

const USAGE = '[--이름 값 | --이름=값 | --플래그]...';

function renderCommand(name: string, command: Command): string[] {
  return [
    `  ${name}  ${command.summary}`,
    ...command.inputs.map((input) => {
      const fallback = input.default ? ` (기본: ${input.default})` : '';
      return `      --${input.name}  ${input.description}${fallback}`;
    }),
  ];
}

/** 명령 하나의 도움말. */
async function renderCommandHelp(name: string, load: CommandLoaders[string]): Promise<string> {
  const { command } = await load();
  return `${[`사용법: node src/cli.ts ${name} ${USAGE}`, '', ...renderCommand(name, command)].join('\n')}\n`;
}

/** 모든 명령의 도움말. */
async function renderHelp(commands: CommandLoaders): Promise<string> {
  const lines = [`사용법: node src/cli.ts <명령> ${USAGE}`, '', '명령:'];
  for (const [name, load] of Object.entries(commands)) {
    lines.push(...renderCommand(name, (await load()).command));
  }
  return `${lines.join('\n')}\n`;
}

function commandList(commands: CommandLoaders): string {
  return `명령: ${Object.keys(commands).join(', ')}. 도움말은 --help.\n`;
}

/**
 * 명령이 받지 않는 옵션이 있으면 멈춘다.
 * 오타(`--mod full`)를 조용히 무시하면 기본값으로 돌고, 사용자는 옵션이 먹었다고 믿는다.
 */
function assertKnownOptions(name: string, command: Command, inputs: ParsedArgs['inputs']): void {
  const known = command.inputs.map((input) => input.name);
  const unknown = Object.keys(inputs).filter((option) => !known.includes(option));
  if (unknown.length === 0) return;
  const accepted = known.map((option) => `--${option}`).join(', ') || '없음';
  throw new UserError(
    'E_INPUT_INVALID',
    `모르는 옵션이다: ${unknown.map((option) => `--${option}`).join(', ')}. ` +
      `${name} 가 받는 옵션: ${accepted}. 설명은 node src/cli.ts ${name} --help.`,
  );
}

/** UserError 가 아닌 예외. GitHub 오류면 고칠 곳을 짚는 안내를 앞에 붙인다. 원래 오류는 그대로 남긴다. */
function describeUnexpected(error: unknown): string {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  const hint = explainGitHubError(error);
  return hint === null ? detail : `${hint}\n${detail}`;
}

/** 명령을 실행하고 종료 코드를 돌려준다. 입출력과 명령 목록을 바꿔 끼울 수 있다. */
export async function runCli(
  argv: readonly string[],
  io: CliIo,
  commands: CommandLoaders = COMMANDS,
): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === null) {
    io.stdout(await renderHelp(commands));
    return 0;
  }
  const load = commands[args.command];
  if (!load) {
    io.stderr(`모르는 명령이다: ${args.command}\n${commandList(commands)}`);
    return 1;
  }
  if (args.help) {
    io.stdout(await renderCommandHelp(args.command, load));
    return 0;
  }
  if (args.extra.length > 0) {
    io.stderr(`알 수 없는 인자다: ${args.extra.join(' ')}. 입력은 --이름 값 으로 준다.\n`);
    return 1;
  }

  const host: Host =
    io.env.GITHUB_ACTIONS === 'true'
      ? createActionsHost()
      : createLocalHost({ inputs: args.inputs, env: io.env }, io);
  try {
    const { command } = await load();
    assertKnownOptions(args.command, command, args.inputs);
    await command.run(host);
    return 0;
  } catch (error) {
    host.error(isUserError(error) ? `[${error.code}] ${error.message}` : describeUnexpected(error));
    return 1;
  }
}

export function main(argv: readonly string[]): Promise<number> {
  return runCli(argv, {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
