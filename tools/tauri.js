#!/usr/bin/env node
// Сборка Tauri-версии Yunex: бандл страницы + cargo.
//
// Зачем скрипт, а не просто `cargo build`: toolchain ставится per-user
// (rustup + MinGW в %USERPROFILE%), поэтому PATH приходится дополнять
// заранее. Скрипт ничего не устанавливает: если cargo нет — понятная ошибка.
//
//   node tools/tauri.js build     # релизный exe в src-tauri/target/release
//   node tools/tauri.js run       # запуск debug-сборки
//   node tools/tauri.js check     # cargo check без линковки
//   node tools/tauri.js bundle    # NSIS-установщик (нужен tauri-cli)

'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC_TAURI = path.join(ROOT, 'src-tauri');
const HOME = os.homedir();

/** Дополняет PATH: сначала MinGW, затем cargo, потом всё остальное. */
function envWithToolchain() {
  const parts = [
    path.join(HOME, '.local', 'mingw64', 'bin'),
    path.join(HOME, '.cargo', 'bin'),
  ].filter((dir) => fs.existsSync(dir));
  const env = { ...process.env };
  env.PATH = [...parts, env.PATH || env.Path || ''].join(path.delimiter);
  return env;
}

function cargoExecutable() {
  const local = path.join(HOME, '.cargo', 'bin', 'cargo.exe');
  return fs.existsSync(local) ? local : 'cargo';
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    cwd: SRC_TAURI,
    env: envWithToolchain(),
    shell: false,
    ...options,
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function buildInject() {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'build-inject.js')], {
    stdio: 'inherit',
    cwd: ROOT,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** Расхождение версий в манифестах ломает релиз молча — проверяем до сборки. */
function checkVersion() {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'check-version.js')], {
    stdio: 'inherit',
    cwd: ROOT,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const command = process.argv[2] || 'build';
const extra = process.argv.slice(3);

if (!fs.existsSync(path.join(SRC_TAURI, 'Cargo.toml'))) {
  console.error('src-tauri/Cargo.toml не найден: запускать из корня репозитория.');
  process.exit(1);
}

switch (command) {
  case 'run':
    buildInject();
    run(cargoExecutable(), ['run', ...extra]);
    break;
  case 'check':
    buildInject();
    run(cargoExecutable(), ['check', ...extra]);
    break;
  case 'bundle':
    checkVersion();
    buildInject();
    run(cargoExecutable(), ['tauri', 'build', ...extra]);
    break;
  case 'build':
  default:
    checkVersion();
    buildInject();
    run(cargoExecutable(), ['build', '--release', ...extra]);
    break;
}
