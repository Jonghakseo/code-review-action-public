import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildManifest, renderStartPage } from './create-github-app.ts';

test('manifest 는 리뷰 게시에 필요한 권한만 요청하고 웹훅을 받지 않는다', () => {
  const manifest = buildManifest({
    name: 'my-code-review',
    redirectUrl: 'http://127.0.0.1:4000/callback',
  });
  assert.deepEqual(manifest.default_permissions, {
    pull_requests: 'write',
    contents: 'write',
    metadata: 'read',
  });
  assert.deepEqual(manifest.default_events, []);
  assert.equal(manifest.public, false);
  assert.equal((manifest.hook_attributes as { active: boolean }).active, false);
  assert.equal(manifest.redirect_url, 'http://127.0.0.1:4000/callback');
});

test('시작 페이지는 manifest 를 폼 값으로 안전하게 싣는다', () => {
  const manifest = buildManifest({ name: 'a "quoted" <name> & more', redirectUrl: 'http://x/cb' });
  const page = renderStartPage({
    action: 'https://github.com/settings/apps/new?state=abc',
    manifest,
  });
  // 값의 따옴표와 꺾쇠가 속성 밖으로 새지 않는다.
  const value = /name="manifest" value="([^"]*)"/.exec(page)?.[1];
  assert.ok(value !== undefined);
  assert.doesNotMatch(value, /</);
  const decoded = value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
  assert.deepEqual(JSON.parse(decoded), manifest);
  assert.match(page, /action="https:\/\/github\.com\/settings\/apps\/new\?state=abc"/);
});
