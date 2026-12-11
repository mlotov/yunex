import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildBundle } = require('../tools/lib/bundle.js');
const { pageTarget, portFree, pickPort } = require('../tools/lib/client.js');
const { compareVersions, fetchLatestRelease } = require('../tools/lib/updates.js');
const config = require('../tools/lib/config.js');

test('buildBundle: id стабилен, код разбирается движком', () => {
  const a = buildBundle(path.join(process.cwd(), 'inject'));
  const b = buildBundle(path.join(process.cwd(), 'inject'));
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{12}$/);
  assert.match(a.code, /__YMU_BUNDLE__/);
  assert.doesNotThrow(() => new Function(a.code));
});

test('pageTarget выбирает страницу music-application', () => {
  assert.equal(
    pageTarget([
      { type: 'page', url: 'devtools://devtools' },
      { type: 'page', url: 'music-application://desktop/index.html' },
    ]).url,
    'music-application://desktop/index.html',
  );
  assert.equal(pageTarget([{ type: 'page', url: 'about:blank' }]), null);
});

test('порт выбирается из диапазона и свободен', async () => {
  const port = await pickPort();
  const random = port >= config.PORT_MIN && port <= config.PORT_MAX;
  const legacy = port >= config.LEGACY_PORT_MIN && port < config.LEGACY_PORT_MAX;
  assert.ok(random || legacy, `unexpected port ${port}`);
  assert.equal(await portFree(port), true);
});
test('compareVersions: семантика версий', () => {
  assert.equal(compareVersions('0.2.1', '0.2.0'), 1);
  assert.equal(compareVersions('v0.2.1', '0.2.1'), 0);
  assert.equal(compareVersions('0.2', '0.2.0'), 0);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
  assert.equal(compareVersions('0.2.1-beta', '0.2.1'), 0);
});

test('fetchLatestRelease: разбирает релиз GitHub и проверяет ошибки', async () => {
  const ok = await fetchLatestRelease({
    fetchImpl: async (url) => {
      assert.match(url, /api\.github\.com\/repos\/mlotov\/yunex\/releases\/latest/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.2.2',
          name: 'Yunex 0.2.2',
          html_url: 'https://github.com/mlotov/yunex/releases/tag/v0.2.2',
        }),
      };
    },
  });
  assert.equal(ok.version, '0.2.2');
  assert.equal(ok.url, 'https://github.com/mlotov/yunex/releases/tag/v0.2.2');

  await assert.rejects(
    fetchLatestRelease({
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
    }),
    /HTTP 403/,
  );

  await assert.rejects(
    fetchLatestRelease({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    }),
    /tag_name/,
  );
});
