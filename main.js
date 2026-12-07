'use strict';
/* Yunex: запускает клиент Яндекс Музыки с отладочным портом и встраивает
   в его страницу восстановление цензурированных треков. */
const fs = require('fs');
const path = require('path');
const { app, Tray, Menu, nativeImage, dialog } = require('electron');

const { findClient } = require('./launcher/paths');
const {
  pickPort, waitForPage, startClient, killClient, isClientRunning,
  findAttachablePort, sleep
} = require('./launcher/client');
const { Cdp } = require('./launcher/cdp');
const { buildBundle } = require('./launcher/bundle');

const ROOT = __dirname;
const INJECT_DIR = path.join(ROOT, 'inject');
const LOG_FILE = () => path.join(app.getPath('userData'), 'yunex.log');
const EXE_OVERRIDE = process.env.YMU_EXE || '';
const PORT_OVERRIDE = Number(process.env.YMU_PORT) || 0;

let tray = null;
let cdp = null;
let port = 0;
let clientExe = null;
let bundle = '';
let bundleId = '';
let reloadAt = 0;
let connecting = null;
let tickTimer = null;
let busy = false;
let lastHref = '';
const lastStatus = { client: 'не запущен', catalog: '—' };
let quitRequested = false;
let autoStartDone = false;
let idleLogged = false;

/* ---------- logging ---------- */
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}`;
  console.log(line);
  try {
    const file = LOG_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + '\n');
  } catch {}
}
function trimLog() {
  try {
    const file = LOG_FILE();
    if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) fs.writeFileSync(file, '');
  } catch {}
}
function setTooltip(text) {
  try { tray?.setToolTip(text); } catch {}
}

/* ---------- bundle ---------- */
function buildAgentBundle() {
  return buildBundle(INJECT_DIR);
}

/* ---------- CDP attach ---------- */
async function attach() {
  if (cdp && !cdp.closed) return cdp;
  if (connecting) return connecting;
  connecting = (async () => {
    const found = await findAttachablePort();
    if (!found) return null;
    port = found.port;
    const page = found.page || await waitForPage(port, 20000);
    if (!page) return null;
    const client = new Cdp(page.webSocketDebuggerUrl);
    await client.open();
    await client.send('Page.enable').catch(() => {});
    if (cdp && cdp !== client) { try { cdp.close(); } catch {} }
    cdp = client;
    client.onClose(() => {
      log('CDP closed');
      if (cdp === client) cdp = null;
    });
    log('CDP attached on port', String(port));
    await inject('attach');
    return client;
  })().finally(() => { connecting = null; });
  return connecting;
}

async function inject(reason) {
  if (!cdp || cdp.closed || !bundle) return false;
  try {
    const current = await cdp.evaluate('window.__YMU_BUNDLE__||0');
    if (current === bundleId) return true;
    if (current) {
      // В странице уже живёт другая (старая) сборка: без перезагрузки новая не применится.
      if (Date.now() - reloadAt < 15000) return false;
      reloadAt = Date.now();
      log('bundle changed, reloading client page');
      // ignoreCache:true заставлял заново качать весь веб-интерфейс Яндекс Музыки (JS/CSS/шрифты/картинки)
      // после каждого обновления Yunex; кэш клиента здесь безопасен.
      await cdp.send('Page.reload', { ignoreCache: false });
      await sleep(4500);
      return inject(reason + ':reload');
    }
    await cdp.evaluate(bundle, { returnByValue: false });
    log('injected (' + reason + ')');
    return true;
  } catch (e) {
    log('inject failed:', e.message);
    return false;
  }
}

/* ---------- client lifecycle ---------- */
let ensureTask = null;

function ensureClient() {
  if (ensureTask) return ensureTask;
  ensureTask = ensureClientInner().finally(() => { ensureTask = null; });
  return ensureTask;
}

async function ensureClientInner() {
  if (cdp && !cdp.closed) return true;

  const attached = await attach();
  if (attached) { setStatus(); return true; }

  clientExe = EXE_OVERRIDE && fs.existsSync(EXE_OVERRIDE) ? EXE_OVERRIDE : findClient();
  if (!clientExe) {
    log('client not found');
    setTooltip('Yunex: клиент Яндекс Музыки не найден');
    return false;
  }
  if (isClientRunning()) {
    log('client is running without debug port; restarting');
    killClient();
    await sleep(1600);
  }

  port = PORT_OVERRIDE || await pickPort();
  if (!port) { log('no free debug port'); return false; }

  log('starting client:', clientExe, 'port', String(port));
  try { startClient(clientExe, port); } catch (e) { log('start failed:', e.message); return false; }

  const page = await waitForPage(port, 45000);
  if (!page) { log('page target not found'); return false; }
  const client = new Cdp(page.webSocketDebuggerUrl);
  try { await client.open(); } catch (e) { log('CDP open failed:', e.message); return false; }
  await client.send('Page.enable').catch(() => {});
  cdp = client;
  lastHref = page.url || '';
  client.onClose(() => {
    log('CDP closed');
    if (cdp === client) cdp = null;
  });
  log('client ready, URL', lastHref);
  setStatus();
  await inject('launch');
  return true;
}

async function restartClient() {
  log('restart requested');
  try { cdp?.close(); } catch {}
  cdp = null;
  killClient();
  await sleep(1800);
  await ensureClient();
}

/* ---------- watchdog ---------- */
function setStatus() {
  lastStatus.client = cdp && !cdp.closed ? 'подключён' : 'не подключён';
  setTooltip(`Yunex\nКлиент: ${lastStatus.client}\nБаза: ${lastStatus.catalog}`);
}

async function tick() {
  if (busy || quitRequested) return;
  busy = true;
  try {
    if (!cdp || cdp.closed) {
      cdp = null;
      // Клиент запускаем автоматически только один раз — при старте компаньона.
      // Если пользователь закрыл Яндекс Музыку крестиком, не воскрешаем её.
      if (!autoStartDone) {
        autoStartDone = true;
        idleLogged = false;
        await ensureClient();
      } else {
        if (!idleLogged) { idleLogged = true; log('client is closed; waiting for manual launch'); }
        setStatus();
      }
      return;
    }
    autoStartDone = true;
    idleLogged = false;
    let state = null;
    try {
      // Один вызов вместо трёх: адрес, готовность и состояние базы.
      state = await cdp.evaluate(`(function(){
        try{return {
          href:location.href,
          ready:!!window.__YMU,
          booted:!!(window.__YMU&&window.__YMU.booted),
          catalog:window.__YMU&&window.__YMU.catalog?window.__YMU.catalog.state():null
        }}
        catch(e){return null}
      })()`);
    } catch (e) {
      log('evaluate failed:', e.message);
      try { cdp.close(); } catch {}
      cdp = null;
      return;
    }
    if (!state) return;
    if (state.href !== lastHref) {
      lastHref = state.href;
      log('navigation ->', state.href);
      await sleep(350);
    }
    if (!state.ready || !state.booted) {
      await inject('watchdog');
      return;
    }

    if (state.catalog && typeof state.catalog === 'object' && state.catalog.ok) {
      lastStatus.catalog = state.catalog.count ? `${state.catalog.count} записей` : 'пусто';
    }
    setStatus();
  } finally {
    busy = false;
  }
}

function startTicker() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(() => { tick().catch((e) => log('tick error:', e.message)); }, 2500);
  tick().catch(() => {});
}

/* ---------- tray ---------- */
function buildTray() {
  const iconPath = path.join(ROOT, 'assets', 'icon.png');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip('Yunex');

  const menu = Menu.buildFromTemplate([
    { label: 'Открыть панель', click: () => openPanel() },
    { label: 'Обновить базу', click: () => refreshCatalog() },
    { type: 'separator' },
    { label: 'Перезапустить клиент', click: () => { restartClient().catch((e) => log('restart error:', e.message)); } },
    { label: 'Статус', click: () => showStatus() },
    { type: 'separator' },
    { label: 'Выход', click: () => shutdown() }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => openPanel());
}

async function openPanel() {
  const ok = await ensureClient();
  if (!ok) return;
  try {
    await cdp.evaluate(`window.__YMU&&window.__YMU.uiOpen?window.__YMU.uiOpen():false`);
  } catch (e) { log('open panel failed:', e.message); }
}

async function refreshCatalog() {
  if (!await ensureClient()) return;
  try {
    await cdp.evaluate(`window.__YMU&&window.__YMU.catalog?window.__YMU.catalog.refresh().then(function(s){return {ok:true,count:s?[...s.entries.keys()].length:0}}):{ok:false}`, { awaitPromise: true });
  } catch (e) { log('catalog refresh failed:', e.message); }
}

function showStatus() {
  const text = [
    `Клиент: ${lastStatus.client}`,
    `Порт отладки: ${port || '—'}`,
    `Путь: ${clientExe || '—'}`,
    `База: ${lastStatus.catalog}`,
    `CDP: ${cdp && !cdp.closed ? 'активен' : 'нет'}`,
    `Лог: ${LOG_FILE()}`
  ].join('\n');
  dialog.showMessageBox({ type: 'info', title: 'Yunex', message: 'Состояние', detail: text, buttons: ['OK'] }).catch(() => {});
}

function shutdown() {
  quitRequested = true;
  if (tickTimer) clearInterval(tickTimer);
  try { cdp?.close(); } catch {}
  try { tray?.destroy(); } catch {}
  app.quit();
}

/* ---------- app ---------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { openPanel().catch(() => {}); });

  app.on('window-all-closed', (e) => { /* живём в трее */ });

  app.whenReady().then(async () => {
    trimLog();
    log('Yunex starting', app.getVersion());
    try { const built = buildAgentBundle(); bundle = built.code; bundleId = built.id; } catch (e) { log('bundle build failed:', e.message); }
    buildTray();
    setStatus();
    startTicker();
  }).catch((e) => log('startup failed:', e.message));

  app.on('before-quit', () => { quitRequested = true; });
}
