import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAppSettings, DEFAULTS } = require('../launcher/appSettings.js');
const { buildBundle } = require('../launcher/bundle.js');
const { pageTarget, portFree, pickPort } = require('../launcher/client.js');
const { compareVersions, fetchLatestRelease } = require('../launcher/updates.js');
const config = require('../launcher/config.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yunex-test-'));
}

test('appSettings: значения по умолчанию, типы и сохранение', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  const a = createAppSettings({ file });
  assert.deepEqual(a.all(), { ...DEFAULTS });

  a.set({ notifications: false, startClientWithApp: 'yes' });
  assert.equal(a.get('notifications'), false);
  assert.equal(a.get('startClientWithApp'), true);

  const b = createAppSettings({ file });
  assert.equal(b.get('notifications'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('appSettings: повреждённый файл не ломает запуск', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{oops');
  const s = createAppSettings({ file });
  assert.deepEqual(s.all(), { ...DEFAULTS });
  fs.rmSync(dir, { recursive: true, force: true });
});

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
