'use strict';
/* Сборка переносимой папки: копирует Electron и файлы приложения в build/Yunex.
   Запуск: node tools/pack.js */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const OUT = path.join(ROOT, 'build', 'Yunex');

function copy(src, dest) {
  fs.cpSync(src, dest, { recursive: true, dereference: true });
}

function main() {
  if (!fs.existsSync(path.join(DIST, 'electron.exe'))) {
    throw new Error('electron dist not found: run node node_modules/electron/install.js');
  }
  fs.rmSync(path.join(ROOT, 'build'), { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  copy(DIST, OUT);

  const resources = path.join(OUT, 'resources');
  fs.rmSync(path.join(resources, 'app.asar'), { force: true });
  const appDir = path.join(resources, 'app');
  fs.mkdirSync(appDir, { recursive: true });

  for (const name of ['main.js', 'launcher', 'inject', 'assets', 'README.md']) {
    copy(path.join(ROOT, name), path.join(appDir, name));
  }

  const pkg = {
    name: 'yunex',
    version: require(path.join(ROOT, 'package.json')).version,
    description: 'Yunex',
    main: 'main.js',
    private: true,
    dependencies: { ws: require('ws/package.json').version },
  };
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');

  const wsDir = path.join(appDir, 'node_modules', 'ws');
  fs.mkdirSync(path.dirname(wsDir), { recursive: true });
  copy(path.join(ROOT, 'node_modules', 'ws'), wsDir);

  const exe = path.join(OUT, 'electron.exe');
  const target = path.join(OUT, 'Yunex.exe');
  fs.renameSync(exe, target);

  fs.writeFileSync(
    path.join(OUT, 'Запустить Yunex.cmd'),
    '@echo off\r\nstart "" "%~dp0Yunex.exe"\r\n',
    'utf8',
  );

  console.log('portable build:', target);
}

try {
  main();
} catch (e) {
  console.error('pack failed:', e.message);
  process.exit(1);
}
