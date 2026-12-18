import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type CommandLoaders, parseArgs, runCli } from './cli.ts';
import type { Host } from './host/types.ts';

function captureIo(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      env,
      stdout: (t: string) => void out.push(t),
      stderr: (t: string) => void err.push(t),
    },
  };
}

function fakeCommands(
  run: (host: Host) => Promise<void>,
  inputNames: readonly string[] = [],
): CommandLoaders {
  const inputs = inputNames.map((name) => ({ name, description: name }));
  return {
    fake: async () => ({ command: { name: 'fake', summary: '가짜', inputs, run } }),
  };
}

describe('parseArgs', () => {
  test('--이름 값, --이름=값, 값 없는 플래그를 입력으로 읽는다', () => {
    assert.deepEqual(parseArgs(['publish', '--result-dir', 'out', '--mode=full', '--dry-run']), {
      command: 'publish',
      inputs: { 'result-dir': 'out', mode: 'full', 'dry-run': 'true' },
      help: false,
      extra: [],
    });
  });

  test('플래그 뒤에 다른 옵션이 오면 플래그는 true 다', () => {
    assert.deepEqual(parseArgs(['doctor', '--live', '--config-dir', 'cfg']).inputs, {
      live: 'true',
      'config-dir': 'cfg',
    });
  });

  test('--이름= 은 빈 값이다', () => {
    assert.deepEqual(parseArgs(['prepare', '--repo-path=']).inputs, { 'repo-path': '' });
  });

  test('--help 를 알아본다', () => {
    assert.equal(parseArgs(['prepare', '--help']).help, true);
  });
});

describe('runCli', () => {
  test('명령 없이 부르면 도움말을 보여 주고 0 이다', async () => {
    const { out, io } = captureIo();
    assert.equal(await runCli([], io), 0);
    const help = out.join('');
    for (const name of ['prepare', 'review', 'publish', 'feedback', 'doctor', 'local']) {
      assert.match(help, new RegExp(`^  ${name}  `, 'm'));
    }
    assert.match(help, /--result-dir/);
  });

  test('명령 뒤에 --help 를 주면 그 명령의 도움말만 보여 주고 0 이다', async () => {
    const { out, io } = captureIo();
    assert.equal(await runCli(['publish', '--help'], io), 0);
    const help = out.join('');
    assert.match(help, /node src\/cli\.ts publish/);
    assert.match(help, /--result-dir/);
    assert.match(help, /--skip-reason/);
    assert.doesNotMatch(help, /^ {2}prepare {2}/m);
    assert.doesNotMatch(help, /--base/);
  });

  test('모르는 명령에 --help 를 주면 목록을 보여 주고 1 이다', async () => {
    const { err, io } = captureIo();
    assert.equal(await runCli(['nope', '--help'], io), 1);
    assert.match(err.join(''), /모르는 명령이다: nope/);
  });

  test('모르는 명령이면 목록을 보여 주고 1 이다', async () => {
    const { err, io } = captureIo();
    assert.equal(await runCli(['nope'], io), 1);
    assert.match(err.join(''), /모르는 명령이다: nope/);
    assert.match(err.join(''), /prepare, review, publish/);
  });

  test('UserError 는 코드와 함께 찍고 1 이다', async () => {
    const { err, io } = captureIo({});
    assert.equal(await runCli(['prepare'], io), 1);
    assert.match(err.join(''), /^\[error\] \[E_INPUT_INVALID\] 저장소를 알 수 없다/m);
  });

  test('그 밖의 예외는 스택과 함께 찍고 1 이다', async () => {
    const { err, io } = captureIo({});
    const commands = fakeCommands(async () => {
      throw new Error('터졌다');
    });
    assert.equal(await runCli(['fake'], io, commands), 1);
    assert.match(err.join(''), /^\[error\] Error: 터졌다\n\s+at /m);
  });

  test('성공하면 0 이고 입력은 옵션에서 온다', async () => {
    const { io } = captureIo({});
    let seen = '';
    const commands = fakeCommands(
      async (host) => {
        seen = host.input('name');
      },
      ['name'],
    );
    assert.equal(await runCli(['fake', '--name', '값'], io, commands), 0);
    assert.equal(seen, '값');
  });

  test('모르는 옵션이면 실행하지 않고, 받는 옵션을 알려 주고 1 이다', async () => {
    const { err, io } = captureIo({});
    let ran = false;
    const commands = fakeCommands(async () => {
      ran = true;
    }, ['mode', 'base']);
    // 오타를 조용히 무시하면 기본값으로 돌고, 사용자는 옵션이 먹었다고 믿는다.
    assert.equal(await runCli(['fake', '--mod', 'full', '--base=main'], io, commands), 1);
    assert.equal(ran, false);
    assert.match(err.join(''), /^\[error\] \[E_INPUT_INVALID\] 모르는 옵션이다: --mod\./m);
    assert.match(err.join(''), /fake 가 받는 옵션: --mode, --base\./);
  });

  test('실제 명령도 모르는 옵션을 거부한다', async () => {
    const { err, io } = captureIo({});
    assert.equal(await runCli(['prepare', '--repo', 'a/b', '--bogus', '1'], io), 1);
    assert.match(err.join(''), /모르는 옵션이다: --bogus\./);
  });

  test('GitHub 오류에는 고칠 곳을 짚는 안내가 앞에 붙고, 원래 오류도 남는다', async () => {
    const { err, io } = captureIo({});
    const commands = fakeCommands(async () => {
      throw Object.assign(new Error('Not Found - https://docs.github.com/rest'), {
        name: 'HttpError',
        status: 404,
        request: { method: 'GET', url: 'https://api.github.com/repos/a/b/pulls/1' },
      });
    });
    assert.equal(await runCli(['fake'], io, commands), 1);
    const text = err.join('');
    assert.match(text, /^\[error\] GitHub 요청이 실패했다 \(404 GET \/repos\/a\/b\/pulls\/1\)\. /m);
    assert.match(text, /repo, pr-number 입력과 토큰의 권한을 확인한다/);
    assert.match(text, /Not Found - https:\/\/docs\.github\.com\/rest/);
  });

  test('남는 위치 인자가 있으면 1 이다', async () => {
    const { err, io } = captureIo({});
    assert.equal(await runCli(['prepare', 'extra'], io), 1);
    assert.match(err.join(''), /알 수 없는 인자다: extra/);
  });

  test('로그로 나가는 토큰은 가려진다', async () => {
    const { err, io } = captureIo({ GITHUB_TOKEN: 'ghs_secret' });
    // 토큰을 등록한 뒤에 난 오류의 메시지에 토큰 값이 섞여도 가려진다.
    assert.equal(await runCli(['publish', '--result-dir', 'r', '--repo', 'ghs_secret'], io), 1);
    assert.doesNotMatch(err.join(''), /ghs_secret/);
  });
});
