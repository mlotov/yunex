'use strict';
const { spawn, execFileSync } = require('child_process');
const net = require('net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jsonList(port, timeout = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) return null;
    const list = await res.json();
    return Array.isArray(list) ? list : null;
  } catch { return null; }
}

function pageTarget(list) {
  if (!Array.isArray(list)) return null;
  return list.find((t) => t.type === 'page' && /^music-application:/i.test(t.url || '')) ||
    list.find((t) => t.type === 'page' && /yandex|music/i.test(t.url || '')) || null;
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function pickPort() {
  for (let port = 9333; port < 9400; port++) {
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
    windowsHide: false
  });
  child.unref();
  return child.pid;
}

function killClient() {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-Process | Where-Object { $_.Path -like '*YandexMusic*' } | Stop-Process -Force"
    ], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    return true;
  } catch { return false; }
}

function isClientRunning() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$p = Get-Process | Where-Object { $_.Path -like '*YandexMusic*' }; if ($p) { '1' } else { '0' }"
    ], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    return out.trim().endsWith('1');
  } catch { return false; }
}

async function findAttachablePort() {
  for (let port = 9333; port < 9400; port++) {
    const list = await jsonList(port, 350);
    if (!list) continue;
    const page = pageTarget(list);
    if (page && /^music-application:/i.test(page.url || '')) return { port, page };
  }
  return null;
}

module.exports = {
  pickPort, waitForPage, startClient, killClient, isClientRunning, findAttachablePort, sleep
};
