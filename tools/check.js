'use strict';
/* Быстрая проверка синтаксиса всех JS-файлов проекта + сборка бандла.
   Запуск: npm run check */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', '.github']);
const EXT = new Set(['.js', '.cjs', '.mjs']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (EXT.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

let failed = 0;
for (const file of walk(ROOT)) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    failed++;
    console.error(`FAIL ${path.relative(ROOT, file)}`);
    console.error(res.stderr.trim());
  }
}

try {
  const { buildBundle } = require('../launcher/bundle');
  const built = buildBundle(path.join(ROOT, 'inject'));
  // Бандл должен не только собираться, но и разбираться движком.
  new Function(built.code);
  console.log(`bundle ${built.id} ok (${(built.code.length / 1024).toFixed(1)} КБ)`);
} catch (e) {
  failed++;
  console.error('bundle check failed:', e.message);
}

if (failed) {
  console.error(`checked with ${failed} error(s)`);
  process.exit(1);
}
console.log('check ok');
