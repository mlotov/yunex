// @ts-check
'use strict';
/* Подключение к странице клиента по CDP, внедрение бандла и сбор диагностики.
 *
 * Внедрение идёт через Page.addScriptToEvaluateOnNewDocument (срабатывает до
 * кода приложения на каждой навигации) + события Page.*; опрос раз в 2.5 с
 * больше не нужен. Runtime.enable даёт консоль и исключения страницы в лог.
 */
const { Cdp } = require('./cdp');
const config = require('./config');

function describeArg(arg) {
  if (!arg) return '';
  if ('value' in arg) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  if (arg.description) return arg.description;
  return arg.type || '';
}

function describeException(details) {
  const d = details?.exception;
  const text = d?.description || details?.text || d?.value || 'unknown exception';
  return String(text).split('\n').slice(0, 6).join(' | ').slice(0, 800);
}

class Injector {
  /**
   * @param {{bundle: {id: string, code: string}, log: Function,
   *   onInjected?: () => void, onCheckUpdates?: () => void}} options
   */
  constructor(options) {
    this.bundle = options.bundle;
    this.log = options.log;
    this.onInjected = options.onInjected || (() => {});
    this.onCheckUpdates = options.onCheckUpdates || (() => {});
    /** @type {InstanceType<typeof import('./cdp').Cdp>|null} */
    this.cdp = null;
    this.scriptId = null;
    this.lastReload = 0;
    this.pageUrl = '';
  }

  get connected() {
    return !!this.cdp && !this.cdp.closed;
  }

  async attach(webSocketDebuggerUrl, pageUrl = '') {
    if (this.connected) return this.cdp;
    const cdp = new Cdp(webSocketDebuggerUrl);
    await cdp.open();
    this.cdp = cdp;
    this.pageUrl = pageUrl;
    cdp.onClose(() => {
      if (this.cdp === cdp) {
        this.cdp = null;
        this.scriptId = null;
        this.log('CDP closed');
      }
    });
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Runtime.enable').catch(() => {});
    // Кнопка панели «Проверить версию» вызывает эту функцию из страницы.
    await cdp.send('Runtime.addBinding', { name: '__yunexCheckUpdates' }).catch(() => {});
    this.wireEvents(cdp);
    await this.registerBundle();
    await this.inject('attach');
    return cdp;
  }

  wireEvents(cdp) {
    cdp.on('Page.loadEventFired', () => {
      this.inject('load').catch((e) => this.log('inject on load failed:', e.message));
    });
    cdp.on('Page.frameNavigated', (p) => {
      if (p?.frame?.parentId) return; // iframe
      this.pageUrl = p?.frame?.url || this.pageUrl;
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const args = Array.isArray(p?.args) ? p.args : [];
      const text = args.map(describeArg).join(' ');
      const yunex = text.includes('[Yunex]') || text.includes('[YMU]');
      if (!yunex && p?.type !== 'error' && p?.type !== 'assert') return;
      this.log(`[page:${p?.type || 'log'}]`, text.slice(0, 2000));
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      this.log('[page:exception]', describeException(p?.exceptionDetails));
    });
    cdp.on('Runtime.bindingCalled', (p) => {
      if (p?.name !== '__yunexCheckUpdates') return;
      this.log('check updates requested from panel');
      Promise.resolve()
        .then(() => this.onCheckUpdates())
        .catch((e) => this.log('update check failed:', e.message));
    });
  }

  /** Ставит бандл на выполнение в каждом новом документе. */
  async registerBundle() {
    if (!this.connected) return;
    if (this.scriptId) {
      await this.cdp
        .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.scriptId })
        .catch(() => {});
      this.scriptId = null;
    }
    let res;
    try {
      res = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: this.bundle.code,
        runImmediately: true,
      });
    } catch {
      // Старые сборки Chromium не знают runImmediately — бандл внедрим вручную.
      res = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: this.bundle.code,
      });
    }
    this.scriptId = res?.identifier || null;
  }

  async evaluate(expression, opts = {}) {
    if (!this.connected) return null;
    return this.cdp.evaluate(expression, opts);
  }

  async inject(reason) {
    if (!this.connected) return false;
    try {
      const current = await this.evaluate('window.__YMU_BUNDLE__||0');
      if (current === this.bundle.id) {
        this.onInjected();
        return true;
      }
      if (current) {
        // В странице живёт другая (старая) сборка: без перезагрузки новая не применится.
        if (Date.now() - this.lastReload < config.RELOAD_COOLDOWN_MS) return false;
        this.lastReload = Date.now();
        this.log('bundle changed, reloading client page');
        // ignoreCache:false — не заставляем клиент заново качать весь веб-интерфейс.
        await this.cdp.send('Page.reload', { ignoreCache: false });
        return false;
      }
      await this.evaluate(this.bundle.code, { returnByValue: false });
      this.log('injected (' + reason + ')');
      this.onInjected();
      return true;
    } catch (e) {
      this.log('inject failed:', e.message);
      return false;
    }
  }

  /** Компактное состояние для watchdog. */
  async state() {
    return this.evaluate(`(function(){
      try{return {
        href:location.href,
        ready:!!window.__YMU,
        booted:!!(window.__YMU&&window.__YMU.booted),
        catalog:window.__YMU&&window.__YMU.catalog?window.__YMU.catalog.state():null
      }}
      catch(e){return null}
    })()`);
  }

  /** Полная диагностика по запросу пользователя. */
  async diagnostics() {
    return this.evaluate(`(function(){
      try{
        var Y=window.__YMU;
        return {
          href:location.href,
          bundle:window.__YMU_BUNDLE__||0,
          ready:!!Y,
          booted:!!(Y&&Y.booted),
          webpack:!!window.webpackChunk_N_E,
          catalog:Y&&Y.catalog?Y.catalog.state():null,
          player:Y&&Y.player?Y.player.status():null,
          native:Y&&Y.native&&Y.native.status?Y.native.status():null,
          fast:Y&&Y.fast?Y.fast.status():null,
          ui:Y&&Y.uiState?Y.uiState():null,
          settings:Y&&Y.settings?Y.settings.all():null,
          userAgent:navigator.userAgent
        };
      }catch(e){return {error:String(e&&e.message||e)}}
    })()`);
  }

  detach() {
    try {
      this.cdp?.close();
    } catch {
      /* уже закрыт */
    }
    this.cdp = null;
    this.scriptId = null;
  }
}

module.exports = { Injector };
