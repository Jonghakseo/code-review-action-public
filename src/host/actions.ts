import * as core from '@actions/core';
import type { Host } from './types.ts';

/** 잡 요약은 스텝마다 1MiB 를 넘으면 GitHub 가 받지 않는다. 잘렸다는 안내가 들어갈 여유를 둔다. */
export const SUMMARY_LIMIT_BYTES = 1024 * 1024 - 1024;

const TRUNCATED_NOTE = '\n\n> 잡 요약 크기 제한(1MiB)을 넘어 뒷부분을 잘랐다.\n';

/**
 * 이미 usedBytes 만큼 쓴 잡 요약에 덧붙일 글. 한도를 넘으면 잘라서 안내를 붙이고,
 * 더 쓸 자리가 없으면 null 이다.
 */
export function fitSummary(markdown: string, usedBytes: number, limitBytes: number): string | null {
  const room = limitBytes - usedBytes;
  if (Buffer.byteLength(markdown) <= room) return markdown;
  const noteBytes = Buffer.byteLength(TRUNCATED_NOTE);
  if (room <= noteBytes) return null;
  return truncateUtf8(markdown, room - noteBytes) + TRUNCATED_NOTE;
}

/** UTF-8 바이트 수로 자른다. 문자 중간에서 끊지 않는다. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text).subarray(0, maxBytes);
  // 끊긴 다중 바이트 문자의 조각은 U+FFFD 로 디코딩된다. 그 조각을 버린다.
  return bytes.toString('utf8').replace(/\uFFFD+$/, '');
}

/**
 * 그대로 표준 출력에 쓰는 글(core.info)에서 워크플로 명령을 무력화한다.
 * 러너는 줄의 앞 공백을 떼고 `::` 나 옛 형식 `##[` 로 시작하면 명령으로 읽는다 (`::stop-commands::`, `::add-mask::` 등).
 * 두 글자 사이에 U+200B 를 넣는다. 화면에는 같게 보인다.
 * debug, notice, warning, error, group 은 @actions/core 가 `::명령::` 뒤에 줄바꿈을 이스케이프해 한 줄로 쓰므로 해당 없다.
 */
export function neutralizeWorkflowCommands(text: string): string {
  return text.replace(/^([^\S\n]*)(?:(::)|##\[)/gm, (_, space: string, colons?: string) =>
    colons === undefined ? `${space}#\u200b#[` : `${space}:\u200b:`,
  );
}

/** GitHub Actions 안에서 쓰는 Host. 입력은 `INPUT_*` 환경변수에서 온다. */
export function createActionsHost(): Host {
  let summaryBytes = 0;
  return {
    kind: 'actions',
    env: process.env,
    input: (name) => core.getInput(name),
    output: (name, value) => core.setOutput(name, value),
    debug: (message) => core.debug(message),
    info: (message) => core.info(neutralizeWorkflowCommands(message)),
    notice: (message) => core.notice(message),
    warning: (message) => core.warning(message),
    error: (message) => core.error(message),
    group: (title, run) => core.group(title, run),
    maskSecret: (value) => core.setSecret(value),
    async appendSummary(markdown) {
      if (!process.env.GITHUB_STEP_SUMMARY) {
        core.info(neutralizeWorkflowCommands(markdown));
        return;
      }
      const text = fitSummary(markdown, summaryBytes, SUMMARY_LIMIT_BYTES);
      if (text === null) {
        core.warning('잡 요약 크기 제한(1MiB)을 넘어 요약을 더 쓰지 않았다.');
        return;
      }
      await core.summary.addRaw(text, true).write();
      summaryBytes += Buffer.byteLength(text) + 1;
    },
  };
}
