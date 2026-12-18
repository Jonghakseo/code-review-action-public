import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGitHubMermaidVersion } from './github-version.ts';

const PAGE =
  '<link href="/static/assets/mermaid-20b4.css"><script src="/static/assets/mermaidMarkdown-20b4b27cacbfaf2217dc.js">';
// 2026-12-16 의 번들에서 버전이 있는 자리다.
const BUNDLE =
  'T.innerHTML=S,A.insertBefore(T,B);try{await C.renderer.draw(e,t,"12.3.0",C)}catch(a){throw a}';

test('GitHub 의 mermaid 번들에서 버전을 읽는다', async () => {
  const urls: string[] = [];
  const version = await readGitHubMermaidVersion(async (url) => {
    urls.push(url);
    return url.endsWith('.js') ? BUNDLE : PAGE;
  });
  assert.equal(version, '12.3.0');
  assert.deepEqual(urls, [
    'https://viewscreen.githubusercontent.com/markdown/mermaid?docs_host=https%3A%2F%2Fdocs.github.com',
    'https://viewscreen.githubusercontent.com/static/assets/mermaidMarkdown-20b4b27cacbfaf2217dc.js',
  ]);
});

test('페이지나 번들의 모양이 바뀌었거나 요청이 실패하면 null 이다', async () => {
  assert.equal(await readGitHubMermaidVersion(async () => '<html></html>'), null);
  assert.equal(
    await readGitHubMermaidVersion(async (url) => (url.endsWith('.js') ? 'no version' : PAGE)),
    null,
  );
  assert.equal(
    await readGitHubMermaidVersion(async () => {
      throw new Error('network');
    }),
    null,
  );
});
