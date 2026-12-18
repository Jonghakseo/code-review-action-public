/**
 * 리뷰를 게시할 GitHub App 을 만든다 (App manifest 흐름).
 *
 * 기본 `GITHUB_TOKEN` 으로 게시하면 리뷰어가 `github-actions[bot]` 이다. 이 계정은 리뷰어로 다시 요청할 수 없다.
 * 전용 App 으로 게시하면 PR 의 Reviewers 에 그 App 이 남고, "Re-request review" 로 재리뷰를 요청할 수 있다.
 *
 * 하는 일:
 * 1. 로컬 서버를 띄우고 주소를 출력한다. 그 주소를 브라우저로 열면 GitHub 의 "Create GitHub App" 확인 화면으로 간다.
 * 2. 사람이 확인 화면에서 만들기를 누르면 GitHub 가 이 서버로 돌아온다 (일회용 코드와 함께).
 * 3. 코드를 App 의 자격 증명으로 바꾼다. 개인 키(PEM)는 화면에 쓰지 않고 `--repo` 로 준 저장소의 시크릿에 바로 넣는다.
 *    - 시크릿 CODE_REVIEW_APP_PRIVATE_KEY, 변수 CODE_REVIEW_APP_CLIENT_ID
 * 4. App 의 이름, 봇 로그인, 설치 주소를 JSON 한 줄로 출력하고 끝낸다.
 *
 * 그 뒤에 할 일은 사람 몫이다: 설치 주소에서 App 을 저장소에 설치한다.
 *
 * 사용법:
 *   node scripts/create-github-app.ts --name my-code-review --repo owner/app [--repo owner/other]
 *     --name       App 이름. GitHub 전체에서 겹치면 안 된다. 봇 로그인은 `<이름의 slug>[bot]` 이 된다.
 *     --org        조직 소유로 만들 때 조직 로그인. 비우면 로그인한 사용자의 App 으로 만든다.
 *     --repo       시크릿과 변수를 넣을 저장소. 여러 번 줄 수 있다. `gh` 로 넣으므로 `gh auth login` 이 돼 있어야 한다.
 *     --key-file   개인 키를 이 파일에도 쓴다 (권한 600). 다른 곳에 옮긴 뒤 지운다.
 *     --port       로컬 서버 포트. 비우면 빈 포트를 쓴다.
 *
 * 의존성이 없다. Node 내장 기능과 `gh` 만 쓴다.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

export const PRIVATE_KEY_SECRET = 'CODE_REVIEW_APP_PRIVATE_KEY';
export const CLIENT_ID_VARIABLE = 'CODE_REVIEW_APP_CLIENT_ID';

/**
 * App 이 갖는 권한. 리뷰 게시에 필요한 것만 둔다.
 * - pull_requests: write  리뷰, 줄 코멘트, 답글, 판정 철회, 건너뜀 알림
 * - contents: write       해결된 스레드 닫기 (GitHub 는 pull_requests: write 만으로는 닫기를 거부한다).
 *                         설정을 base 브랜치에서 읽는 데도 쓴다. 워크플로가 토큰을 만들 때 더 좁힐 수 있다.
 * 웹훅은 받지 않는다. 리뷰는 저장소의 워크플로가 일으킨다.
 */
export function buildManifest(input: {
  name: string;
  redirectUrl: string;
}): Record<string, unknown> {
  return {
    name: input.name,
    url: 'https://github.com/',
    description: 'AI 코드 리뷰를 게시하는 계정 (code-review-action).',
    hook_attributes: { url: 'https://example.com/webhook-not-used', active: false },
    redirect_url: input.redirectUrl,
    public: false,
    default_permissions: { pull_requests: 'write', contents: 'write', metadata: 'read' },
    default_events: [],
  };
}

/** GitHub 의 App 만들기 화면으로 manifest 를 보내는 페이지. 열리면 바로 보낸다. */
export function renderStartPage(input: {
  action: string;
  manifest: Record<string, unknown>;
}): string {
  const attr = (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html>
<meta charset="utf-8">
<title>GitHub App 만들기</title>
<form id="f" method="post" action="${attr(input.action)}">
  <input type="hidden" name="manifest" value="${attr(JSON.stringify(input.manifest))}">
  <button type="submit">GitHub 에서 App 만들기</button>
</form>
<script>document.getElementById('f').submit()</script>`;
}

type Conversion = {
  id: number;
  slug: string;
  name: string;
  client_id: string;
  pem: string;
  html_url: string;
};

/** 실행하고 표준 입력으로 값을 넘긴다. 값은 인자나 출력에 나오지 않는다. */
function run(command: string, args: readonly string[], stdin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${command} ${args.slice(0, 3).join(' ')} 실패 (${code}): ${stderr.trim()}`),
        );
    });
    child.stdin.end(stdin);
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      name: { type: 'string' },
      org: { type: 'string' },
      repo: { type: 'string', multiple: true },
      'key-file': { type: 'string' },
      port: { type: 'string' },
    },
  });
  const name = values.name;
  if (name === undefined || name.trim() === '') {
    throw new Error('--name 이 필요하다. 예: --name my-code-review');
  }
  const repos = values.repo ?? [];
  for (const repo of repos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`--repo 는 owner/name 꼴이다: ${repo}`);
  }

  const state = randomBytes(16).toString('hex');
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(Number(values.port ?? 0), '127.0.0.1', resolve),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('서버 주소를 알 수 없다');
  const origin = `http://127.0.0.1:${address.port}`;
  const target =
    values.org === undefined
      ? 'https://github.com/settings/apps/new'
      : `https://github.com/organizations/${encodeURIComponent(values.org)}/settings/apps/new`;

  process.stdout.write(`브라우저로 열 주소: ${origin}/\n`);

  const conversion = await new Promise<Conversion>((resolve, reject) => {
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', origin);
      const html = (status: number, body: string) => {
        response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
        response.end(
          `<!doctype html><meta charset="utf-8"><title>GitHub App</title><p>${body}</p>`,
        );
      };
      if (url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(
          renderStartPage({
            action: `${target}?state=${state}`,
            manifest: buildManifest({ name, redirectUrl: `${origin}/callback` }),
          }),
        );
        return;
      }
      if (url.pathname !== '/callback') {
        html(404, '없는 주소다.');
        return;
      }
      const code = url.searchParams.get('code');
      if (url.searchParams.get('state') !== state || code === null || !/^[\w-]+$/.test(code)) {
        html(400, 'state 나 code 가 맞지 않는다. 처음부터 다시 한다.');
        return;
      }
      // 코드는 한 번만 쓸 수 있고 한 시간 뒤에 죽는다. 인증 없이 App 의 자격 증명으로 바꾼다.
      fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      })
        .then(async (result) => {
          if (!result.ok) throw new Error(`코드 교환 실패: HTTP ${result.status}`);
          const data = (await result.json()) as Conversion;
          html(200, `App <b>${data.slug}</b> 을 만들었다. 이 탭은 닫아도 된다.`);
          resolve(data);
        })
        .catch((error: unknown) => {
          html(500, '코드를 App 의 자격 증명으로 바꾸지 못했다. 터미널의 오류를 본다.');
          reject(error);
        });
    });
  }).finally(() => server.close());

  // 개인 키는 표준 입력으로만 넘긴다. 출력하지 않는다.
  for (const repo of repos) {
    await run('gh', ['secret', 'set', PRIVATE_KEY_SECRET, '--repo', repo], conversion.pem);
    await run(
      'gh',
      ['variable', 'set', CLIENT_ID_VARIABLE, '--repo', repo, '--body', conversion.client_id],
      '',
    );
  }
  if (values['key-file'] !== undefined) {
    await writeFile(values['key-file'], conversion.pem, { mode: 0o600 });
  }

  process.stdout.write(
    `${JSON.stringify({
      id: conversion.id,
      slug: conversion.slug,
      name: conversion.name,
      botLogin: `${conversion.slug}[bot]`,
      clientId: conversion.client_id,
      settingsUrl: conversion.html_url,
      installUrl: `https://github.com/apps/${conversion.slug}/installations/new`,
      secretsWrittenTo: repos,
    })}\n`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`[error] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
