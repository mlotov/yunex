#!/usr/bin/env node
'use strict';
/* Smoke-цикл страницы клиента: инъекция → проверка → выгрузка → перезагрузка.
 *
 *   npm run smoke
 *   node tools/smoke.js --exe "C:\...\YandexMusic.exe"   # запустить клиент самому
 *
 * Без --exe цепляется к уже запущенному клиенту с отладочным портом
 * (обычно его поднимает приложение Yunex; порт ищется по port.json).
 * С --exe клиент запускается на случайном порту файлом-«владельцем» smoke
 * и закрывается в конце. В обоих случаях проверяется, что бандл:
 *   1) ставится и поднимает панель (хост [data-fk-restore-root], __YMU, маркер сборки);
 *   2) даёт рабочие API каталога и плеера, включая per-track override;
 *   3) полностью снимается через __YMU.unmount() без остатков в DOM;
 *   4) после перезагрузки страницы бандл либо переинжектится приложением,
 *      либо ставится вручную и снова проходит проверку.
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { Cdp } = require('./lib/cdp');
const {
  findAttachablePort,
  defaultDataDir,
  pickPort,
  startClient,
  waitForPage,
  writePort,
  stopClient,
  sleep,
} = require('./lib/client');
const { buildBundle } = require('./lib/bundle');

const ROOT = path.join(__dirname, '..');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] || '' : '';
}

let currentStep = 'инициализация';

function step(name) {
  currentStep = name;
  console.log('… ' + name);
}

function ok(name) {
  console.log('✓ ' + name);
}

async function poll(fn, timeoutMs, intervalMs = 400) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      lastError = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    'таймаут за ' +
      timeoutMs +
      ' мс' +
      (lastError ? ' (последняя ошибка: ' + lastError.message + ')' : ''),
  );
}

const STATE_EXPR = `(() => {
  const Y = window.__YMU;
  if (!Y) return { installed: false };
  let catalogOk = false;
  try { catalogOk = Y.catalog.state().ok === true; } catch {}
  return {
    installed: true,
    booted: Y.booted === true,
    host: !!document.querySelector('[data-fk-restore-root]'),
    bundle: window.__YMU_BUNDLE__ || '',
    catalogOk,
    playerApi:
      typeof Y.player?.setTrackOverride === 'function' &&
      typeof Y.player?.trackOverride === 'function',
    catalogApi: typeof Y.catalog?.originalForSynthetic === 'function',
  };
})()`;

async function readState(cdp) {
  return cdp.evaluate(STATE_EXPR);
}

function assertInstalled(state, label) {
  if (!state?.installed) throw new Error(label + ': __YMU не установлен');
  if (!state.host) throw new Error(label + ': нет хоста панели ([data-fk-restore-root])');
  if (!state.catalogOk) throw new Error(label + ': каталог не отвечает');
  if (!state.playerApi) throw new Error(label + ': нет per-track override API плеера');
  if (!state.catalogApi) throw new Error(label + ': нет catalog.originalForSynthetic');
}

async function unmountAndCheck(cdp) {
  await cdp.evaluate('window.__YMU && window.__YMU.unmount()');
  const hostGone = await poll(
    async () => !(await cdp.evaluate("!!document.querySelector('[data-fk-restore-root]')")),
    8000,
  );
  if (!hostGone) throw new Error('хост панели остался после unmount');
}

(async () => {
  step('сборка свежего бандла страницы');
  const build = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'build-inject.js')], {
    stdio: 'inherit',
    cwd: ROOT,
  });
  if (build.status !== 0) throw new Error('build:inject завершился с кодом ' + build.status);
  const bundle = buildBundle(path.join(ROOT, 'inject'));
  ok('бандл ' + bundle.id + ' (' + (bundle.code.length / 1024).toFixed(1) + ' КБ)');

  const exe = argValue('--exe') || process.env.YMU_CLIENT_EXE || '';
  const dataDir = defaultDataDir();
  let found = await findAttachablePort({ dataDir });
  let startedByUs = false;

  if (!found && exe) {
    step('запуск клиента по --exe');
    const port = await pickPort();
    if (!port) throw new Error('не нашёлся свободный порт');
    const { pid } = startClient(exe, port);
    writePort(dataDir, port, pid);
    const page = await waitForPage(port, 60000);
    if (!page) throw new Error('страница клиента не поднялась за 60 секунд');
    found = { port, page };
    startedByUs = true;
    ok('клиент запущен (pid ' + pid + ', порт ' + port + ')');
  }
  if (!found) {
    throw new Error(
      'клиент с отладочным портом не найден: запустите Yunex/клиент или укажите --exe <путь>',
    );
  }

  const cdp = new Cdp(found.page.webSocketDebuggerUrl);
  try {
    step('подключение по CDP (порт ' + found.port + ')');
    await cdp.open();
    ok('CDP подключён');

    step('инъекция бандла');
    await cdp.evaluate(bundle.code);
    const state = await poll(async () => {
      const s = await readState(cdp);
      return s?.installed && s?.host ? s : null;
    }, 20000);
    assertInstalled(state, 'после инъекции');
    if (state.bundle !== bundle.id) {
      throw new Error('маркер сборки: ожидался ' + bundle.id + ', получен ' + state.bundle);
    }
    ok('бандл установлен, панель и API на месте' + (state.booted ? '' : ' (boot ещё идёт)'));

    step('повторная инъекция того же бандла (guard по маркеру)');
    await cdp.evaluate(bundle.code);
    const hostCount = await cdp.evaluate(
      "document.querySelectorAll('[data-fk-restore-root]').length",
    );
    if (hostCount !== 1) throw new Error('хостов панели: ' + hostCount + ' (ожидался 1)');
    ok('дубль отсечён, хост один');

    step('выгрузка unmount');
    await unmountAndCheck(cdp);
    ok('хост снят');
    await cdp.evaluate(bundle.code);
    // Переустановка после unmount — проектное поведение: unmount снимает
    // маркеры (__YMU/__YMU_BUNDLE__), и тот же бандл ставится заново на той
    // же странице (инжектор полагается на это после выгрузки). Проверяем,
    // что повторная установка проходит чисто и хост ровно один.
    const reinstalled = await poll(
      async () => {
        const s = await readState(cdp);
        return s?.installed && s?.host ? s : null;
      },
      20000,
      500,
    );
    assertInstalled(reinstalled, 'после переустановки на той же странице');
    const hostCount2 = await cdp.evaluate(
      "document.querySelectorAll('[data-fk-restore-root]').length",
    );
    if (hostCount2 !== 1) throw new Error('хостов панели после переустановки: ' + hostCount2);
    ok('после unmount бандл чисто переустановлен, хост один');

    step('перезагрузка страницы');
    try {
      await cdp.send('Page.reload', {}, 10000);
    } catch {
      /* навигация может оборвать ответ — ниже поллим состояние */
    }
    let afterReload = null;
    try {
      // Переинжекция приложением ставит маркер сразу, а хост панели
      // монтируется только на DOMContentLoaded — ждём именно хост.
      afterReload = await poll(
        async () => {
          const s = await readState(cdp);
          return s?.installed && s?.host ? s : null;
        },
        20000,
        500,
      );
    } catch {
      afterReload = null;
    }
    if (afterReload?.installed) {
      assertInstalled(afterReload, 'после перезагрузки (переинжекция приложением)');
      ok('приложение переинжектило бандл после перезагрузки');
    } else {
      step('ручная повторная инъекция после перезагрузки');
      await cdp.evaluate(bundle.code);
      const s = await poll(async () => {
        const st = await readState(cdp);
        return st?.installed && st?.host ? st : null;
      }, 20000);
      assertInstalled(s, 'после перезагрузки и ручной инъекции');
      if (s.bundle !== bundle.id) {
        throw new Error('маркер сборки после перезагрузки: ' + s.bundle);
      }
      ok('бандл повторно установлен после перезагрузки');
    }

    step('финальная выгрузка');
    await unmountAndCheck(cdp);
    ok('хост снят, страница чистая');
  } finally {
    cdp.close();
    if (startedByUs) {
      step('остановка запущенного smoke клиента');
      await stopClient(exe);
      ok('клиент остановлен');
    }
  }

  console.log('\nsmoke ok');
  process.exit(0);
})().catch((e) => {
  console.error('\nFAILED на этапе «' + currentStep + '»: ' + e.message);
  process.exit(1);
});
