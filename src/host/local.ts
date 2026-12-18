import type { Host } from './types.ts';

export type LocalHostOptions = {
  inputs: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string | undefined>>;
};

/** 로컬 Host 가 글을 내보내는 곳. 테스트에서 바꿔 끼운다. */
export type LocalHostIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

const processIo: LocalHostIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/**
 * 터미널에서 쓰는 Host. 입력은 inputs 에서 온다 (CLI 옵션을 파싱한 것).
 * 로그는 표준 오류로, 잡 요약은 표준 출력으로 쓴다. output 은 debug 로만 남긴다.
 * maskSecret 으로 등록한 값은 이 Host 가 내보내는 모든 글에서 `***` 로 가린다.
 */
export function createLocalHost(options: LocalHostOptions, io: LocalHostIo = processIo): Host {
  const secrets: string[] = [];
  const mask = (text: string): string =>
    secrets.reduce((acc, secret) => acc.split(secret).join('***'), text);
  const log = (prefix: string) => (message: string) => io.stderr(mask(`[${prefix}] ${message}\n`));
  const debug = log('debug');

  return {
    kind: 'local',
    env: options.env ?? process.env,
    input: (name) => (options.inputs[name] ?? '').trim(),
    output: (name, value) => debug(`output ${name}=${value}`),
    debug,
    info: log('info'),
    notice: log('notice'),
    warning: log('warn'),
    error: log('error'),
    async group(title, run) {
      io.stderr(mask(`[group] ${title}\n`));
      return run();
    },
    maskSecret(value) {
      if (value === '' || secrets.includes(value)) return;
      secrets.push(value);
      // 긴 값부터 가려야 한 값이 다른 값의 일부일 때 조각이 남지 않는다.
      secrets.sort((a, b) => b.length - a.length);
    },
    async appendSummary(markdown) {
      io.stdout(mask(`${markdown}\n`));
    },
  };
}
