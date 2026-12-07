// @ts-check
'use strict';
/* Yunex: запускает клиент Яндекс Музыки с отладочным портом и встраивает
 * в его страницу восстановление цензурированных треков.
 *
 * main.js — только сборка приложения: логирование, трей, жизненный цикл.
 * Логика клиента — launcher/clientManager.js, CDP — launcher/injector.js.
 */
const path = require('path');
const { app, dialog, clipboard, Notification, globalShortcut, shell } = require('electron');

const config = require('./launcher/config');
const { initLog, log, logPath } = require('./launcher/log');
const { createAppSettings } = require('./launcher/appSettings');
const { buildBundle } = require('./launcher/bundle');
const { Injector } = require('./launcher/injector');
const { ClientManager } = require('./launcher/clientManager');
const { createTray } = require('./launcher/tray');

const ROOT = __dirname;
const EXE_OVERRIDE = process.env.YMU_EXE || '';
const PORT_OVERRIDE = Number(process.env.YMU_PORT) || 0;

let trayApi = null;
let manager = null;
let appSettings = null;
let quitting = false;

function dataDir() {
  return app.getPath('userData');
}

function applyAutoStart(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: process.defaultApp ? [app.getAppPath()] : [],
    });
  } catch (e) {
    log('autostart failed:', e.message);
  }
}

function notify(body) {
  try {
    if (!appSettings?.get('notifications')) return;
    if (!Notification.isSupported()) return;
    new Notification({ title: 'Yunex', body, silent: true }).show();
  } catch {
    /* уведомления не критичны */
  }
}

const { compareVersions, fetchLatestRelease } = require('./launcher/updates');

/**
 * Проверка релизов на GitHub.
 * Автоматическая — только при включённой настройке; ручная (кнопка/трей) — всегда.
 * @param {boolean} [manual]
 */
async function checkForUpdates(manual = false) {
  if (!manual && !appSettings?.get('checkUpdates')) return;
  try {
    const latest = await fetchLatestRelease();
    const current = app.getVersion();
    const diff = compareVersions(latest.version, current);
    log('update check:', current, '→ GitHub', latest.version);
    if (diff > 0) {
      if (manual) await offerUpdate(latest);
      else notify(`Доступна версия ${latest.version}: ${latest.url}`);
      return;
    }
    if (manual) {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Yunex',
        message:
          diff === 0 ? `Установлена последняя версия ${current}` : `Установлена версия ${current}`,
        detail:
          diff === 0
            ? 'Обновление не требуется.'
            : `На GitHub опубликована ${latest.version}, ваша сборка новее.`,
        buttons: ['OK'],
      });
    }
  } catch (e) {
    log('update check failed:', e.message);
    if (manual) {
      await dialog.showMessageBox({
        type: 'error',
        title: 'Yunex',
        message: 'Не удалось проверить обновления',
        detail: `${e.message}\n\nПроверьте подключение к сети или откройте страницу релизов вручную.`,
        buttons: ['OK'],
      });
    }
  }
}

/** Предложить скачать новую версию и открыть страницу релиза. */
async function offerUpdate(latest) {
  const res = await dialog.showMessageBox({
    type: 'info',
    title: 'Yunex',
    message: `Доступна версия ${latest.version}`,
    detail: `Сейчас установлена ${app.getVersion()}.\nОткрыть страницу загрузки установщика?`,
    buttons: ['Скачать', 'Позже'],
    defaultId: 0,
    cancelId: 1,
  });
  if (res.response === 0) {
    try {
      await shell.openExternal(latest.url);
    } catch (e) {
      log('open release page failed:', e.message);
    }
  }
}

function scheduleUpdateChecks() {
  setTimeout(() => checkForUpdates().catch(() => {}), 30 * 1000).unref?.();
  setInterval(() => checkForUpdates().catch(() => {}), 24 * 60 * 60 * 1000).unref?.();
}

function formatStatus(diag) {
  const page = diag.page || {};
  const catalog = page.catalog || {};
  return [
    `Состояние: ${diag.state}`,
    `CDP: ${diag.connected ? 'активен' : 'нет'}${diag.port ? `, порт ${diag.port}` : ''}`,
    `Клиент: ${diag.exe || '—'}${diag.version ? ` (${diag.version})` : ''}`,
    `База: ${diag.catalog}${catalog.error ? ` — ${catalog.error}` : ''}`,
    `Плеер: ${page.player ? `хуков ${page.player.hooked}` : '—'}`,
    `Бандл: ${page.bundle || '—'}${page.webpack ? ', webpack найден' : ''}`,
    `Лог: ${logPath()}`,
  ].join('\n');
}

async function showStatus() {
  const diag = await manager.diagnostics();
  dialog
    .showMessageBox({
      type: 'info',
      title: 'Yunex',
      message: 'Состояние',
      detail: formatStatus(diag),
      buttons: ['OK', 'Скопировать диагностику'],
      defaultId: 0,
      cancelId: 0,
    })
    .then((res) => {
      if (res.response === 1) copyDiagnostics();
    })
    .catch(() => {});
}

async function copyDiagnostics() {
  const diag = await manager.diagnostics();
  const text = [
    `Yunex ${app.getVersion()} · Electron ${process.versions.electron} · Node ${process.versions.node}`,
    new Date().toISOString(),
    '',
    formatStatus(diag),
    '',
    JSON.stringify(diag, null, 2),
  ].join('\n');
  clipboard.writeText(text);
  notify('Диагностика скопирована в буфер обмена');
}

function buildApp() {
  const bundle = buildBundle(path.join(ROOT, 'inject'));
  log('bundle built', bundle.id, String(bundle.code.length) + ' bytes');

  const injector = new Injector({
    bundle,
    log,
    onInjected: () => {
      trayApi?.syncFromPage();
    },
    onCheckUpdates: () => checkForUpdates(true),
  });

  manager = new ClientManager({
    injector,
    log,
    dataDir: dataDir(),
    exeOverride: EXE_OVERRIDE,
    portOverride: PORT_OVERRIDE,
    onStatus: (status) => {
      trayApi?.update(status);
      trayApi?.rebuild();
    },
    onLaunched: () => notify('Яндекс Музыка подключена — панель Yunex доступна в клиенте'),
  });

  appSettings = createAppSettings({
    file: path.join(dataDir(), 'settings.json'),
    log,
  });
  applyAutoStart(appSettings.get('autoStart'));
  scheduleUpdateChecks();

  trayApi = createTray({
    manager,
    settings: appSettings,
    log,
    actions: {
      openPanel: () => manager.openPanel().catch((e) => log('open panel failed:', e.message)),
      refreshCatalog: () =>
        manager.refreshCatalog().catch((e) => log('refresh failed:', e.message)),
      restart: () => manager.restart().catch((e) => log('restart failed:', e.message)),
      showStatus: () => showStatus(),
      copyDiagnostics: () => copyDiagnostics(),
      shutdown: () => shutdown(),
      toggleStartWithApp: (value) => appSettings.set({ startClientWithApp: value }),
      toggleAutoStart: (value) => {
        appSettings.set({ autoStart: value });
        applyAutoStart(value);
      },
      toggleCheckUpdates: (value) => {
        appSettings.set({ checkUpdates: value });
        if (value) checkForUpdates(true).catch(() => {});
      },
      checkUpdates: () =>
        checkForUpdates(true).catch((e) => log('update check failed:', e.message)),
    },
  });

  manager.startWatchdog();
  if (appSettings.get('startClientWithApp')) {
    manager.start().catch((e) => log('start failed:', e.message));
  } else {
    manager.autoStarted = true;
  }

  try {
    if (
      globalShortcut.register('CommandOrControl+Shift+Y', () => {
        manager.openPanel().catch(() => {});
      })
    ) {
      log('hotkey registered: Ctrl+Shift+Y');
    }
  } catch (e) {
    log('hotkey failed:', e.message);
  }
}

function shutdown() {
  if (quitting) return;
  quitting = true;
  manager?.shutdown();
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* ничего не зарегистрировано */
  }
  try {
    trayApi?.tray.destroy();
  } catch {
    /* трей уже уничтожен */
  }
  app.quit();
}

process.on('unhandledRejection', (reason) => {
  log('unhandledRejection:', reason instanceof Error ? reason.stack : reason);
});
process.on('uncaughtException', (error) => {
  log('uncaughtException:', error instanceof Error ? error.stack : error);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.yunex.desktop');

  app.on('second-instance', () => {
    manager?.openPanel().catch(() => {});
  });

  app.on('window-all-closed', () => {
    /* живём в трее */
  });

  app.on('before-quit', () => {
    quitting = true;
    manager?.shutdown();
  });

  app
    .whenReady()
    .then(() => {
      initLog(path.join(dataDir(), config.LOG_FILE), { limit: config.LOG_MAX_BYTES });
      log('Yunex starting', app.getVersion(), process.platform, process.arch);
      buildApp();
    })
    .catch((e) => {
      log('startup failed:', e.message);
      dialog.showErrorBox('Yunex', 'Не удалось запустить: ' + e.message);
    });
}
