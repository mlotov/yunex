import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

test('extension build: chromium и firefox, манифесты, бандлы и ZIP', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'build-extension.js'), 'all'], {
    cwd: ROOT,
    stdio: 'pipe',
  });

  for (const browser of ['chromium', 'firefox']) {
    const dir = path.join(DIST, browser);
    for (const file of [
      'manifest.json',
      'main.js',
      'isolated.js',
      'background.js',
      'popup.js',
      'popup.html',
      'popup.css',
      'rules/csp.json',
      'icons/32.png',
      'icons/128.png',
    ]) {
      assert.ok(fs.existsSync(path.join(dir, file)), `${browser}: нет ${file}`);
    }
    for (const file of ['main.js', 'isolated.js', 'background.js', 'popup.js']) {
      const code = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.ok(code.length > 200, `${browser}: пустой ${file}`);
      // Бандл должен разбираться движком и не содержать import/export.
      assert.doesNotThrow(() => new Function(code), `${browser}: ${file} не парсится`);
      assert.equal(/^\s*(import|export)\s/m.test(code), false, `${browser}: ${file} содержит ESM`);
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, VERSION);
    assert.deepEqual(manifest.content_scripts[0].world, 'MAIN');
    assert.equal(manifest.content_scripts[0].run_at, 'document_start');
    assert.equal(manifest.content_scripts[1].world, undefined);
    assert.ok(manifest.permissions.includes('storage'));
    assert.ok(manifest.permissions.includes('declarativeNetRequest'));
    assert.ok(manifest.host_permissions.includes('https://music.yandex.ru/*'));
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.equal(manifest.declarative_net_request.rule_resources[0].path, 'rules/csp.json');

    const rules = JSON.parse(fs.readFileSync(path.join(dir, 'rules', 'csp.json'), 'utf8'));
    assert.equal(rules[0].action.type, 'modifyHeaders');
    assert.equal(rules[0].condition.resourceTypes[0], 'main_frame');

    const html = fs.readFileSync(path.join(dir, 'popup.html'), 'utf8');
    assert.match(html, /src="popup\.js"/);
    assert.match(html, /href="popup\.css"/);
    assert.match(html, /https:\/\/github\.com\/mlotov\/yunex/);
    for (const match of html.matchAll(/(?:src|href)="(icons\/[^"]+)"/g)) {
      assert.ok(fs.existsSync(path.join(dir, match[1])), `${browser}: нет ${match[1]}`);
    }

    if (browser === 'chromium') {
      assert.equal(manifest.background.service_worker, 'background.js');
      assert.equal(manifest.background.scripts, undefined);
      assert.equal(manifest.minimum_chrome_version, '111');
    } else {
      assert.deepEqual(manifest.background.scripts, ['background.js']);
      assert.equal(manifest.background.service_worker, undefined);
      assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '128.0');
      assert.ok(manifest.browser_specific_settings.gecko.id);
    }

    const zipFile = path.join(DIST, `yunex-${browser}-${VERSION}.zip`);
    assert.ok(fs.existsSync(zipFile), `нет ZIP ${zipFile}`);
    const zip = fs.readFileSync(zipFile);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.ok(zip.includes(Buffer.from('manifest.json')));
    assert.ok(zip.includes(Buffer.from('main.js')));
    // В архиве нет исходников, тестов и Tauri/Rust.
    assert.equal(zip.includes(Buffer.from('Cargo.toml')), false);
    assert.equal(zip.includes(Buffer.from('src-tauri')), false);
  }
});
