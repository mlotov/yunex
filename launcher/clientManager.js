// @ts-check
'use strict';
/* Жизненный цикл клиента Яндекс Музыки: idle → launching → attached → injected.
 *
 * Watchdog не перезапускает клиент после того, как пользователь закрыл его
 * вручную, но раз в 10 секунд ищет уже запущенный отладочный порт и
 * переподключается, если цель CDP была пересоздана.
 */
const fs = require('fs');
const config = require('./config');
const { findClient } = require('./paths');
const {
  pickPort,
  waitForPage,
  startClient,
  isClientRunning,
  stopClient,
  clientVersion,
  writePort,
  findAttachablePort,
  sleep,
} = require('./client');

const State = Object.freeze({
  IDLE: 'idle',
  LAUNCHING: 'launching',
  ATTACHED: 'attached',
  INJECTED: 'injected',
  CLOSED: 'closed',
});

class ClientManager {
  /**
   * @param {{injector: any, log: Function, dataDir: string,
   *   exeOverride?: string, portOverride?: number,
   *   onStatus?: Function, onLaunched?: Function}} options
   */
  constructor(options) {
    this.injector = options.injector;
    this.log = options.log;
    this.dataDir = options.dataDir;
    this.exeOverride = options.exeOverride || '';
    this.portOverride = Number(options.portOverride) || 0;
    this.onStatus = options.onStatus || (() => {});
    this.onLaunched = options.onLaunched || (() => {});

    this.state = State.IDLE;
    this.port = 0;
    this.exe = null;
    this.version = '';
    this.catalog = '—';
    this.autoStarted = false;
    this.quitRequested = false;
    this.busy = false;
    this.idleLogged = false;
    this.ensureTask = null;
    this.tickTimer = null;
    this.lastAttachTry = 0;
    this.lastStatusQuery = 0;
    this.lastHref = '';
    this.lastStatusKey = '';
  }

  get connected() {
    return this.injector.connected;
  }

  setState(next) {
    if (this.state === next) return;
    this.log(`state ${this.state} → ${next}`);
    this.state = next;
    this.notifyStatus();
  }

  /** Трей и меню пересобираются только при реальном изменении состояния. */
  notifyStatus() {
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.lastStatusKey) return;
    this.lastStatusKey = key;
    this.onStatus(status);
  }

  status() {
    return {
      state: this.state,
      connected: this.connected,
      port: this.port,
      exe: this.exe || '',
      version: this.version,
      catalog: this.catalog,
    };
  }

  updateCatalog(catalog) {
    if (!catalog || typeof catalog !== 'object' || !catalog.ok) return;
    this.catalog = catalog.count ? `${catalog.count} записей` : 'пусто';
  }

  /** Запуск компаньона: один раз пытаемся открыть клиент. */
  async start() {
    this.autoStarted = true;
    return this.ensure();
  }

  ensure() {
    if (this.ensureTask) return this.ensureTask;
    this.ensureTask = this.ensureInner().finally(() => {
      this.ensureTask = null;
    });
    return this.ensureTask;
  }

  async ensureInner() {
    if (this.connected) return true;
    if (await this.attachExisting()) return true;

    if (!this.exe) {
      const override = this.exeOverride && fs.existsSync(this.exeOverride) ? this.exeOverride : '';
      this.exe = override || findClient();
    }
    if (!this.exe) {
      this.log('client not found');
      this.setState(State.CLOSED);
      return false;
    }
    if (!this.version) {
      this.version = await clientVersion(this.exe);
      if (this.version) this.log('client version', this.version);
    }
    if (await isClientRunning(this.exe)) {
      this.log('client is running without debug port; restarting');
      await stopClient(this.exe);
      await sleep(1200);
    }

    this.port = this.portOverride || (await pickPort());
    if (!this.port) {
      this.log('no free debug port');
      this.setState(State.CLOSED);
      return false;
    }

    this.setState(State.LAUNCHING);
    this.log('starting client:', this.exe, 'port', String(this.port));
    let pid;
    try {
      ({ pid } = startClient(this.exe, this.port));
    } catch (e) {
      this.log('start failed:', e.message);
      this.setState(State.CLOSED);
      return false;
    }
    writePort(this.dataDir, this.port, pid);

    const page = await waitForPage(this.port, config.WAIT_PAGE_MS);
    if (!page) {
      this.log('page target not found');
      this.setState(State.CLOSED);
      return false;
    }
    await this.attach(page, this.port);
    this.onLaunched();
    return this.connected;
  }

  async attachExisting() {
    const found = await findAttachablePort({ dataDir: this.dataDir });
    if (!found) return false;
    this.log('found running client on port', String(found.port));
    await this.attach(found.page, found.port);
    return this.connected;
  }

  async attach(page, port) {
    this.port = port;
    writePort(this.dataDir, port, 0);
    this.lastHref = page.url || '';
    this.setState(State.ATTACHED);
    try {
      await this.injector.attach(page.webSocketDebuggerUrl, this.lastHref);
    } catch (e) {
      this.log('CDP attach failed:', e.message);
      this.setState(State.CLOSED);
      return false;
    }
    this.log('client ready, URL', this.lastHref);
    this.setState(State.INJECTED);
    this.notifyStatus();
    return true;
  }

  async restart() {
    this.log('restart requested');
    this.injector.detach();
    this.setState(State.IDLE);
    if (!this.exe) this.exe = this.exeOverride || findClient();
    if (this.exe) await stopClient(this.exe);
    this.autoStarted = true;
    await sleep(1500);
    return this.ensure();
  }

  async openPanel() {
    if (!(await this.ensure())) return false;
    try {
      return await this.injector.evaluate(
        'window.__YMU&&window.__YMU.uiOpen?window.__YMU.uiOpen():false',
      );
    } catch (e) {
      this.log('open panel failed:', e.message);
      return false;
    }
  }

  async refreshCatalog() {
    if (!(await this.ensure())) return false;
    try {
      return await this.injector.evaluate(
        `window.__YMU&&window.__YMU.catalog?window.__YMU.catalog.refresh().then(function(s){return {ok:true,count:s?[...s.entries.keys()].length:0}}):{ok:false}`,
        { awaitPromise: true },
      );
    } catch (e) {
      this.log('catalog refresh failed:', e.message);
      return false;
    }
  }

  async getPageSettings() {
    if (!this.connected) return null;
    try {
      return await this.injector.evaluate(
        'window.__YMU&&window.__YMU.settings?window.__YMU.settings.all():null',
      );
    } catch {
      return null;
    }
  }

  async setPageSetting(patch) {
    if (!this.connected) return false;
    try {
      return await this.injector.evaluate(
        `window.__YMU&&window.__YMU.settings?window.__YMU.settings.set(${JSON.stringify(patch)}):false`,
        { awaitPromise: true },
      );
    } catch (e) {
      this.log('settings update failed:', e.message);
      return false;
    }
  }

  startWatchdog() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => {
      this.tick().catch((e) => this.log('tick error:', e.message));
    }, config.WATCHDOG_MS);
    this.tick().catch(() => {});
  }

  async tick() {
    if (this.busy || this.quitRequested) return;
    this.busy = true;
    try {
      if (!this.connected) {
        if (this.ensureTask) return;
        // Клиент запускаем автоматически только один раз — при старте компаньона.
        // Если пользователь закрыл Яндекс Музыку, не воскрешаем её.
        if (!this.autoStarted) {
          this.autoStarted = true;
          this.idleLogged = false;
          await this.ensure();
          return;
        }
        if (Date.now() - this.lastAttachTry >= config.REATTACH_MS) {
          this.lastAttachTry = Date.now();
          if (await this.attachExisting()) return;
        }
        if (!this.idleLogged) {
          this.idleLogged = true;
          this.log('client is closed; waiting for manual launch');
          this.setState(State.CLOSED);
        }
        return;
      }
      this.autoStarted = true;
      this.idleLogged = false;
      if (Date.now() - this.lastStatusQuery < config.STATUS_EVERY_MS) return;
      this.lastStatusQuery = Date.now();

      const st = await this.injector.state();
      if (!st) return;
      if (st.href && st.href !== this.lastHref) {
        this.lastHref = st.href;
        this.log('navigation ->', st.href);
      }
      if (!st.ready || !st.booted) {
        this.setState(State.ATTACHED);
        await this.injector.inject('watchdog');
        return;
      }
      this.updateCatalog(st.catalog);
      this.setState(State.INJECTED);
      this.notifyStatus();
    } finally {
      this.busy = false;
    }
  }

  async diagnostics() {
    const page = this.connected ? await this.injector.diagnostics().catch(() => null) : null;
    return {
      app: 'Yunex',
      state: this.state,
      connected: this.connected,
      port: this.port,
      exe: this.exe,
      version: this.version,
      catalog: this.catalog,
      page,
    };
  }

  shutdown() {
    this.quitRequested = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.injector.detach();
  }
}

module.exports = { ClientManager, State };
