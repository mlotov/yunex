#!/usr/bin/env node
'use strict';
/* Сверка версий приложения во всех манифестах.
 *
 * Версия живёт в трёх местах: package.json, src-tauri/tauri.conf.json и
 * src-tauri/Cargo.toml ([package].version). Расхождение даёт «версию из
 * конфига» в UI при чужой версии в бинарнике и ломает проверку обновлений,
 * поэтому сборка обязана падать до компиляции.
 *
 *   node tools/check-version.js            # только сверка манифестов
 *   node tools/check-version.js v0.3.0     # + сверка с тегом релиза
 *
 * Запуск: npm run check:version [-- vX.Y.Z]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

function cargoVersion() {
  const text = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  // [package] — первая секция файла, version в ней идёт раньше зависимостей.
  const m = text.match(/^\s*version\s*=\s*"([^"]+)"/m);
  return m ? m[1] : '';
}

function normalize(v) {
  return String(v || '')
    .trim()
    .replace(/^v/, '');
}

const sources = [
  ['package.json', normalize(readJson('package.json').version)],
  ['src-tauri/tauri.conf.json', normalize(readJson('src-tauri/tauri.conf.json').version)],
  ['src-tauri/Cargo.toml', normalize(cargoVersion())],
];

const tagArg = process.argv.slice(2).find((a) => !a.startsWith('--')) || '';
const tagFlag = process.argv.find((a) => a.startsWith('--tag='));
const tag = normalize(tagFlag ? tagFlag.slice('--tag='.length) : tagArg);
if (tag) sources.push(['git tag', tag]);

let failed = false;
for (const [name, version] of sources) {
  const valid = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version);
  console.log(
    `${(name + ':').padEnd(28)} ${version || '(пусто)'}${valid ? '' : '  ← некорректная версия'}`,
  );
  if (!valid) failed = true;
}

const versions = new Set(sources.map(([, v]) => v));
if (versions.size > 1) {
  console.error('Версии расходятся: ' + [...versions].join(', '));
  console.error('Выровняйте package.json, src-tauri/tauri.conf.json и src-tauri/Cargo.toml.');
  failed = true;
}

if (failed) process.exit(1);
console.log('check-version ok: ' + sources[0][1]);
