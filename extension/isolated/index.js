/* ISOLATED-мир расширения Yunex.
 *
 * Владеет настройками и закреплёнными (browser.storage.local), монтирует
 * Shadow DOM панель, общается с popup/background и через валидированный
 * postMessage-мост вызывает операции MAIN-мира. Здесь нет доступа к токенам
 * и page-хукам: только снимки состояния и RPC.
 */
import { installUi } from '../../inject/ui/index.js';
import { createSettings } from '../../inject/settings.js';
import { createLibrary } from '../../inject/library.js';
import { createBridgeClient } from '../shared/bridge.js';
import { createBrowserAdapter } from '../shared/browser-api.js';
import { createExtensionStorage } from '../shared/storage.js';
import { ID_RE, settingsSnapshot } from '../shared/protocol.js';
import {
  createCatalogMirror,
  createFastProxy,
  createNativeMirror,
  createPlayerMirror,
  createPlaylistMirror,
} from '../shared/mirrors.js';

const SETTINGS_KEY = 'ymu:settings:v1';
const LIBRARY_KEY = 'ymu:library:v1';
const REPO_URL = 'https://github.com/mlotov/yunex';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot() {
  const api = createBrowserAdapter(globalThis);
  if (!api || !globalThis.location?.origin) return;

  const storage = createExtensionStorage(api);
  try {
    await storage.load();
  } catch {
    /* storage.local недоступен — стартуем с дефолтов */
  }

  const settings = createSettings({ storage: /** @type {any} */ (storage), key: SETTINGS_KEY });
  const library = createLibrary({ storage: /** @type {any} */ (storage), key: LIBRARY_KEY });
  const manifest = api.getManifest();
  const version = String(manifest.version || '');

  // UI читает версию и обработчик «Проверить обновления» из globalThis.
  const host = /** @type {any} */ (globalThis);
  host.__YUNEX_VERSION__ = version;
  host.__yunexCheckUpdates = () => {
    void api.openTab(REPO_URL + '/releases/latest');
  };

  const bridge = createBridgeClient({ win: window, origin: location.origin });
  const rpc = (method, params, opts) => bridge.request(method, params, opts);

  const catalog = createCatalogMirror({ rpc });
  const playlist = createPlaylistMirror({ rpc });
  const player = createPlayerMirror({ rpc });
  const native = createNativeMirror({ rpc, before: () => player.flush() });
  const fast = createFastProxy(rpc);

  let connected = false;
  let ui = null;
  let pendingToasts = [];
  let lastSettingsKey = '';

  function statusData() {
    return {
      connected,
      version,
      settings: settings.all(),
      exclusions: settings.exclusions(),
      catalog: catalog.state(),
      playlist: playlist.status(),
      native: native.state(),
    };
  }

  function sendTabState() {
    if (!connected) return;
    const s = settings.all();
    api
      .sendMessage({
        type: 'yunex:tab-state',
        enabled: s.enabled === true,
        connected: true,
        count: catalog.state().count || 0,
      })
      .catch(() => {});
  }

  function pushSettings() {
    if (!connected) return;
    const snapshot = settingsSnapshot(settings);
    const key = JSON.stringify(snapshot);
    if (key === lastSettingsKey) return;
    lastSettingsKey = key;
    rpc('settings.apply', { settings: snapshot }).catch(() => {});
  }

  // Изменения из popup/других вкладок приходят через storage.onChanged.
  api.onStorageChanged((changes) => {
    if (!changes || typeof changes !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(changes, SETTINGS_KEY)) {
      const change = changes[SETTINGS_KEY];
      storage.applyChange(SETTINGS_KEY, change?.newValue);
      settings.replace(change?.newValue === undefined ? null : change.newValue);
    }
    if (Object.prototype.hasOwnProperty.call(changes, LIBRARY_KEY)) {
      const change = changes[LIBRARY_KEY];
      storage.applyChange(LIBRARY_KEY, change?.newValue);
      library.replace(change?.newValue === undefined ? null : change.newValue);
    }
  });

  settings.onChange(() => {
    pushSettings();
    sendTabState();
  });

  bridge.onEvent((event, data) => {
    switch (event) {
      case 'catalog.changed':
        catalog.applyEvent(data);
        sendTabState();
        break;
      case 'playlist.changed':
        playlist.apply(data);
        break;
      case 'player.changed':
        player.apply(data);
        break;
      case 'native.state': {
        const prevId = native.state()?.id || '';
        native.apply(data);
        const id = data?.id || '';
        if (id && id !== prevId && ID_RE.test(id)) void catalog.lookup(id);
        break;
      }
      case 'toast':
        if (ui && typeof ui.toast === 'function') ui.toast(data.text, data.error === true);
        else pendingToasts.push(data);
        break;
    }
  });

  // Попап общается с активной вкладкой через runtime-сообщения.
  api.onMessage((message) => {
    const type = message && typeof message === 'object' ? message.type : '';
    if (type === 'yunex:get-status') return { ok: true, data: statusData() };
    if (type === 'yunex:refresh-catalog') {
      if (!connected) {
        return {
          ok: false,
          error: 'Yunex ещё не подключился к странице. Обновите страницу Яндекс Музыки.',
        };
      }
      return catalog.refresh().then(
        () => ({ ok: true, data: statusData() }),
        (e) => ({ ok: false, error: String(e?.message || e) }),
      );
    }
    return undefined;
  });

  // Рукопожатие с MAIN: hello повторяется, пока MAIN-мир не ответит.
  async function connect() {
    let delay = 80;
    for (let attempt = 0; attempt < 14; attempt++) {
      try {
        const ack = await rpc('hello', { settings: settingsSnapshot(settings) }, { timeout: 3000 });
        if (ack && ack.ok) return ack;
      } catch {
        /* MAIN ещё не поднялся */
      }
      await sleep(delay);
      delay = Math.min(800, Math.round(delay * 1.5));
    }
    return null;
  }

  const ack = await connect();
  if (ack) {
    connected = true;
    catalog.applyEvent({ state: ack.catalog });
    playlist.apply(ack.playlist);
    player.apply({ overrides: ack.overrides || {} });
    native.apply(ack.nativeState);
    lastSettingsKey = JSON.stringify(settingsSnapshot(settings));
    if (ack.nativeState?.id && ID_RE.test(ack.nativeState.id)) {
      void catalog.lookup(ack.nativeState.id);
    }
    sendTabState();
  }

  const censor = {
    refresh: () => {
      rpc('censor.refresh', {}).catch(() => {});
    },
    status: () => ({ running: connected }),
  };

  const Y = { settings, library, catalog, native, fast, player, playlist, censor };
  try {
    ui = installUi(Y);
    Y.ui = ui;
    for (const item of pendingToasts) ui.toast?.(item.text, item.error === true);
    pendingToasts = [];
  } catch (error) {
    console.error('[Yunex] panel failed', error);
  }
}

boot().catch((error) => {
  console.error('[Yunex] isolated init failed', error);
});
