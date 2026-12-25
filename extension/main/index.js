/* MAIN-мир расширения Yunex.
 *
 * Здесь живут только хуки страницы и сетевые/аккаунтные операции:
 * каталог, подмена file-info, мост к плееру Sonata, быстрые зеркала,
 * плейлист «Yunex Uncensored» и ⚡-индикаторы. Настройки приходят снимком
 * из ISOLATED-мира (единственного владельца storage.local).
 */
import { createSettings } from '../../inject/settings.js';
import { createCatalog } from '../../inject/catalog.js';
import { createNative } from '../../inject/native.js';
import { createFast } from '../../inject/fast.js';
import { createPlayer } from '../../inject/player.js';
import { createPlaylist } from '../../inject/playlist.js';
import { createCensor } from '../../inject/censor.js';
import { installBoot } from '../../inject/boot.js';
import { createBridgeServer } from '../shared/bridge.js';

const NO_STORAGE = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

function recordForBridge(rec) {
  if (!rec || typeof rec !== 'object') return null;
  return {
    id: String(rec.id || ''),
    title: String(rec.title || ''),
    artists: String(rec.artists || ''),
    synthetic: rec.synthetic === true,
    durationMs: Number(rec.durationMs) || 0,
  };
}

function installMain() {
  const W = globalThis;
  if (!W.location?.origin) return;

  // MAIN-мир не пишет настройки сам: replace() принимает снимок из ISOLATED.
  const settings = createSettings({ storage: /** @type {any} */ (NO_STORAGE) });
  const catalog = createCatalog({ settings });
  const native = createNative();
  const fast = createFast({ settings });
  const player = createPlayer({ catalog, fast, settings });
  const playlist = createPlaylist({ catalog });

  /** @type {any} */
  let censor = null;

  function playlistSnapshot() {
    let status = { uid: 0, kind: '', cover: false, title: 'Yunex Uncensored', added: 0 };
    let ids = [];
    try {
      status = playlist.status?.() || status;
      ids = playlist.addedIds?.() || [];
    } catch {
      /* плейлист ещё не готов */
    }
    return { ...status, ids };
  }

  function overrideSnapshot() {
    try {
      return player.trackOverrides?.() || {};
    } catch {
      return {};
    }
  }

  function safeNativeState() {
    try {
      return native.state() || null;
    } catch {
      return null;
    }
  }

  function originalIdOf(id) {
    try {
      return catalog.originalForSynthetic(id) || null;
    } catch {
      return null;
    }
  }

  /** @type {(text: string, error?: boolean) => void} */
  let censorToast = () => {};
  censor = createCensor({
    catalog,
    settings,
    playlist,
    player,
    native,
    onStatus: (text, error) => censorToast(text, error === true),
  });

  const server = createBridgeServer({
    win: W,
    origin: W.location.origin,
    handler: async (method, params) => {
      switch (method) {
        case 'hello':
          settings.replace(params.settings);
          // После ответа на hello досылаем свежие снимки: init/load каталога и
          // восстановление плейлиста могут завершиться уже после привязки канала.
          W.setTimeout(() => {
            pushCatalog();
            pushPlaylist(true);
            pollNative(true);
          }, 60);
          return {
            ok: true,
            catalog: catalog.state(),
            playlist: playlistSnapshot(),
            overrides: overrideSnapshot(),
            nativeState: safeNativeState(),
          };
        case 'settings.apply':
          settings.replace(params.settings);
          return { ok: true };
        case 'catalog.search': {
          const r = await catalog.search(params.query, {
            offset: params.offset,
            limit: params.limit,
          });
          /** @type {Record<string, {originalId: string|null}>} */
          const lookups = {};
          if (Array.isArray(r?.results)) {
            for (const rec of r.results) {
              if (!rec || rec.synthetic !== true) continue;
              const originalId = originalIdOf(rec.id);
              lookups[rec.id] = { originalId: originalId ? String(originalId) : null };
            }
          }
          return { ...r, lookups };
        }
        case 'catalog.lookup': {
          const rec = catalog.record(params.id);
          const originalId = rec?.synthetic === true ? originalIdOf(params.id) : null;
          return {
            ok: true,
            record: recordForBridge(rec),
            originalId: originalId ? String(originalId) : null,
          };
        }
        case 'catalog.url':
          return (await catalog.url(params.id, { force: params.force === true })) || null;
        case 'catalog.refresh':
          await catalog.refresh();
          return { ok: true, state: catalog.state() };
        case 'native.play': {
          const r = await native.play(params.list, params.index);
          pollNative(true);
          return r;
        }
        case 'native.toggle': {
          const r = await native.toggle();
          pollNative(true);
          return r === true;
        }
        case 'native.pause':
          native.pause();
          pollNative(true);
          return true;
        case 'native.seek':
          native.seek(params.seconds);
          pollNative(true);
          return true;
        case 'native.volume':
          native.volume(params.value);
          pollNative(true);
          return true;
        case 'native.reload': {
          const r = await native.reload();
          pollNative(true);
          return r === true;
        }
        case 'fast.prewarm':
          void Promise.resolve()
            .then(() => fast.prewarm(params.url))
            .catch(() => {});
          return true;
        case 'fast.alive': {
          const r = await fast.alive(params.url);
          return r === true ? true : r === false ? false : null;
        }
        case 'fast.resolve': {
          const r = await fast.resolve(params.url);
          return typeof r === 'string' ? r : params.url;
        }
        case 'player.setOverride': {
          const effective = player.setTrackOverride(params.id, params.value);
          server.emit('player.changed', { overrides: overrideSnapshot() });
          return {
            ok: true,
            override: effective === true || effective === false ? effective : null,
          };
        }
        case 'playlist.addTrack': {
          const r = await playlist.addTrack(params.record);
          pushPlaylist(true);
          return r;
        }
        case 'playlist.removeTrack': {
          const r = await playlist.removeTrack({ id: params.id });
          pushPlaylist(true);
          return r;
        }
        case 'playlist.sync': {
          const r = await playlist.sync(params.force === true);
          pushPlaylist(true);
          return r;
        }
        case 'playlist.clearAll': {
          const r = await playlist.clearAll();
          pushPlaylist(true);
          return r;
        }
        case 'censor.refresh':
          censor?.refresh?.();
          return true;
        default:
          throw new Error('Неизвестный метод моста');
      }
    },
  });

  function pushCatalog() {
    if (!server.isConnected()) return;
    server.emit('catalog.changed', { state: catalog.state() });
  }

  let lastPlaylistKey = '';
  function pushPlaylist(force = false) {
    if (!server.isConnected()) return;
    const snapshot = playlistSnapshot();
    const key = JSON.stringify(snapshot);
    if (!force && key === lastPlaylistKey) return;
    lastPlaylistKey = key;
    server.emit('playlist.changed', snapshot);
  }

  censorToast = (text, error) => {
    server.emit('toast', { text: String(text || ''), error: error === true });
    pushPlaylist();
  };

  playlist.onChange?.(() => pushPlaylist(true));
  catalog.onChange?.(() => pushCatalog());

  let lastNativeKey = '';
  function pollNative(force = false) {
    if (!server.isConnected()) return;
    const state = safeNativeState();
    const key = state ? JSON.stringify(state) : 'null';
    if (!force && key === lastNativeKey) return;
    lastNativeKey = key;
    server.emit('native.state', state);
  }

  const timers = [
    W.setInterval(() => pollNative(false), 400),
    // Плейлист меняется и в обход моста (⚡-бейджи страницы, ручное удаление
    // в Яндекс Музыке, смена аккаунта), поэтому сверяем снимок раз в секунду.
    W.setInterval(() => pushPlaylist(false), 1000),
  ];
  W.addEventListener('pagehide', () => {
    for (const timer of timers) W.clearInterval(timer);
  });

  censor.start();

  const Y = { settings, catalog, native, fast, player, playlist, censor };
  try {
    installBoot(Y);
  } catch (error) {
    console.error('[Yunex] boot failed', error);
  }
  Promise.resolve(catalog.init()).then(pushCatalog, pushCatalog);
}

try {
  installMain();
} catch (error) {
  console.error('[Yunex] main init failed', error);
}
