// @ts-check
'use strict';
/* Управление процессом клиента Яндекс Музыки и его отладочным портом.
 *
 * Все обращения к Windows асинхронные: раньше `execFileSync` + PowerShell
 * блокировали главный процесс до 15 секунд (трей «замирал»).
 */
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const config = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        windowsHide: true,
        timeout: config.CLIENT_STOP_WAIT_MS + 11000,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        ...options,
      },
      (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' }),
    );
  });
}

const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";

function powershell(script) {
  if (process.platform !== 'win32')
    return Promise.resolve({ err: new Error('not windows'), stdout: '', stderr: '' });
  return run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script,
  ]);
}

async function jsonList(port, timeout = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) return null;
    const list = await res.json();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function pageTarget(list) {
  if (!Array.isArray(list)) return null;
  return (
    list.find((t) => t.type === 'page' && /^music-application:/i.test(t.url || '')) ||
    list.find((t) => t.type === 'page' && /yandex|music/i.test(t.url || '')) ||
    null
  );
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

/** Случайный свободный порт: не фиксированный 9333. */
async function pickPort() {
  for (let i = 0; i < config.PORT_TRIES; i++) {
    const port = crypto.randomInt(config.PORT_MIN, config.PORT_MAX + 1);
    if (await portFree(port)) return port;
  }
  // Крайний случай: старый диапазон, лишь бы не оставить пользователя без отладки.
  for (let port = config.LEGACY_PORT_MIN; port < config.LEGACY_PORT_MAX; port++) {
    if (await portFree(port)) return port;
  }
  return 0;
}

async function waitForPage(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = pageTarget(await jsonList(port));
    if (page) return page;
    await sleep(400);
  }
  return null;
}

function startClient(exe, port) {
  const child = spawn(exe, [`--remote-debugging-port=${port}`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid };
}

/** Запущен ли именно этот исполняемый файл (точное сравнение пути). */
async function isClientRunning(exe) {
  if (!exe) return false;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$exe=${psQuote(exe)}`,
    '$p=@(Get-Process | Where-Object { $_.Path -eq $exe })',
    "if ($p.Count -gt 0) { '1' } else { '0' }",
  ].join('; ');
  const { err, stdout } = await powershell(script);
  if (err) return false;
  return stdout.trim().endsWith('1');
}

/**
 * Аккуратно закрыть клиент: сначала CloseMainWindow, затем Stop-Process.
 * Затрагиваются только процессы с точно этим путём exe.
 * @returns {Promise<boolean>}
 */
async function stopClient(exe) {
  if (!exe) return false;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$exe=${psQuote(exe)}`,
    '$p=@(Get-Process | Where-Object { $_.Path -eq $exe })',
    "if ($p.Count -eq 0) { 'stopped'; exit 0 }",
    'foreach ($x in $p) { [void]$x.CloseMainWindow() }',
    'for ($i=0; $i -lt 27; $i++) {',
    '  Start-Sleep -Milliseconds 150',
    `  $q=@(Get-Process | Where-Object { $_.Path -eq $exe })`,
    "  if ($q.Count -eq 0) { 'closed'; exit 0 }",
    '}',
    `$q=@(Get-Process | Where-Object { $_.Path -eq $exe })`,
    'if ($q.Count -gt 0) { $q | Stop-Process -Force; "killed" }',
  ].join('; ');
  const { err, stdout } = await powershell(script);
  return !err && /^(stopped|closed|killed)$/.test(stdout.trim());
}

/** Версия клиента из метаданных exe (для диагностики). */
async function clientVersion(exe) {
  if (!exe) return '';
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$f=Get-Item -LiteralPath ${psQuote(exe)}`,
    'if ($f) { $f.VersionInfo.FileVersion }',
  ].join('; ');
  const { err, stdout } = await powershell(script);
  if (err) return '';
  return stdout.trim().slice(0, 80);
}

function portFile(dataDir) {
  return path.join(dataDir, config.PORT_FILE);
}

/** Каталог данных Yunex без Electron (для tools/*). */
function defaultDataDir() {
  if (process.env.YMU_DATA) return process.env.YMU_DATA;
  if (process.env.APPDATA) return path.join(process.env.APPDATA, config.DATA_DIR_NAME);
  return '';
}

function writePort(dataDir, port, pid) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(portFile(dataDir), JSON.stringify({ port, pid, ts: Date.now() }), 'utf8');
  } catch {
    /* порт-файл нужен только инструментам */
  }
}

function readPortFile(dataDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(portFile(dataDir), 'utf8'));
    if (!Number.isInteger(saved.port)) return 0;
    if (saved.port < 1 || saved.port > 65535) return 0;
    if (!Number.isFinite(saved.ts) || Date.now() - saved.ts > 24 * 60 * 60 * 1000) return 0;
    return saved.port;
  } catch {
    return 0;
  }
}

/**
 * Найти уже запущенный клиент с отладочным портом.
 * Сначала порт-файл (быстро), затем старый диапазон 9333–9399.
 * @param {{dataDir?: string, legacy?: boolean}} [options]
 */
async function findAttachablePort(options = {}) {
  if (options.dataDir) {
    const saved = readPortFile(options.dataDir);
    if (saved) {
      const page = pageTarget(await jsonList(saved, 800));
      if (page) return { port: saved, page };
    }
  }
  if (options.legacy === false) return null;
  for (let port = config.LEGACY_PORT_MIN; port < config.LEGACY_PORT_MAX; port++) {
    const list = await jsonList(port, 300);
    if (!list) continue;
    const page = pageTarget(list);
    if (page && /^music-application:/i.test(page.url || '')) return { port, page };
  }
  return null;
}

module.exports = {
  sleep,
  jsonList,
  pageTarget,
  portFree,
  pickPort,
  waitForPage,
  startClient,
  isClientRunning,
  stopClient,
  clientVersion,
  writePort,
  readPortFile,
  findAttachablePort,
  defaultDataDir,
};
