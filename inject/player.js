/* Подмена file-info плеера Яндекс Музыки на восстановленный источник.
 *
 * Ответ ресурса: v2 — {fileInfo, responseTime, url}; legacy — {downloadInfo…,
 * responseTime, url}. Патчим только ресурсы file-info; остальной загрузчик
 * клиента не трогаем.
 */
import { id as trackId } from './vendor/core.js';

/**
 * @param {{catalog: any, fast: any, settings?: any,
 *   window?: any, document?: Document}} options
 */
export function createPlayer(options) {
  const catalogApi = options.catalog;
  const fast = options.fast;
  const settings = options.settings ?? null;
  const win = options.window ?? globalThis;
  const doc = options.document ?? globalThis.document;

  if (win.__fkBrowserInstalled) return win.__fkBrowserInstalled;

  let catalog = new Set();
  let enabled = false;
  /** Per-track переопределения: id → true (всегда восстановленная) / false (всегда оригинал). */
  const overrides = new Map();
  let req = null;
  let scans = 0;
  let hooked = 0;
  let lastKey = '';
  /** proto → оригиналы для восстановления в unmount (WeakSet восстанавливать не умеет). */
  const patched = new Map();
  const inspected = new WeakSet();
  let stopped = false;
  let tickTimer = 0;

  function nativeId(key) {
    return !!key && catalog.has(key);
  }

  function applyCatalog(ids, on) {
    enabled = on === true;
    catalog = new Set(
      Array.isArray(ids)
        ? ids.filter((x) => typeof x === 'string' && /^\d{1,20}$/.test(x)).slice(0, 30000)
        : [],
    );
    // Per-track «всегда восстановленная» обязана пережить перестановку каталога,
    // даже если глобальная антицензура сейчас выключена.
    for (const [id, active] of overrides) if (active) catalog.add(id);
  }

  /**
   * Исключён трек/артист в настройках страницы? Синтетические записи (их нет
   * в каталоге Яндекса) исключением не блокируются: их нечем заменить.
   * @param {string} key
   */
  function isExcludedRec(key) {
    try {
      if (typeof settings?.isExcluded !== 'function') return false;
      const rec = catalogApi?.record ? catalogApi.record(String(key)) : null;
      if (rec?.synthetic) return false;
      return settings.isExcluded({ id: String(key), artists: rec?.artists || '' }) === true;
    } catch {
      return false;
    }
  }

  /**
   * Действующее состояние антицензуры для трека.
   * Приоритет: явный per-track override > исключение пользователя > глобальный тогл.
   * @param {string} key
   */
  function effectiveEnabled(key) {
    const o = overrides.get(String(key));
    if (o !== undefined) return o;
    if (isExcludedRec(key)) return false;
    return enabled;
  }

  /** @param {string} key Возвращает true/false, либо null без явного override. */
  function trackOverride(key) {
    const k = trackId(key) || String(key || '');
    return overrides.has(k) ? overrides.get(k) : null;
  }

  /**
   * @param {string} key
   * @param {boolean|null} on true — всегда восстановленная версия, false — оригинал,
   *   null — снять override (действует глобальное состояние).
   */
  function setTrackOverride(key, on) {
    const k = trackId(key) || String(key || '').trim();
    if (!/^\d{1,20}$/.test(k)) return null;
    if (on == null) overrides.delete(k);
    else {
      overrides.set(k, on === true);
      if (on === true) catalog.add(k);
    }
    return trackOverride(k);
  }

  function replacement(key) {
    if (!catalog.has(key) || !effectiveEnabled(key)) return Promise.resolve(null);
    if (!catalogApi?.url) return Promise.resolve(null);
    return Promise.resolve(catalogApi.url(key, { force: !enabled }))
      .then((url) => (url && fast ? fast.resolve(url) : url))
      .catch(() => null);
  }

  function playableInfo(key, url, quality) {
    return {
      trackId: String(key),
      realId: String(key),
      quality: quality || 'nq',
      codec: 'mp3',
      bitrate: 320,
      transport: 'raw',
      gain: false,
      urls: [url],
      url,
      r128: { i: 0, tp: 0 },
    };
  }

  function patch(proto) {
    if (!proto || patched.has(proto) || typeof proto.getFileInfo !== 'function') return;
    const native = proto.getFileInfo;
    const source = String(native);
    // Только ресурсы file-info; загрузчик и прочие getFileInfo не трогаем.
    if (!/resources\/v2\/file-info|get-file-info/.test(source)) return;
    const v2 = /resources\/v2\/file-info/.test(source);
    const originalBatch =
      typeof proto.getFileInfoBatch === 'function' ? proto.getFileInfoBatch : null;

    const single = async function (...args) {
      const request = args[0] || {};
      const key = trackId(request.trackId);
      if (key) lastKey = key;
      if (nativeId(key)) {
        let url = null;
        try {
          url = await replacement(key);
        } catch {
          /* fallback к нативному ответу */
        }
        if (url) {
          const info = playableInfo(key, url, request.quality);
          // Контракт ресурса: v2 кладёт downloadInfo в fileInfo, legacy
          // разворачивает downloadInfo из ответа get-file-info.
          if (v2) return { fileInfo: info, responseTime: 0, url: '' };
          return { downloadInfo: info, responseTime: 0, url: '' };
        }
      }
      return Reflect.apply(native, this, args);
    };

    try {
      proto.getFileInfo = single;
      if (proto.getFileInfo !== single) return;
      patched.set(proto, { single: native, batch: originalBatch });
      hooked++;
    } catch {
      return;
    }

    if (originalBatch) {
      const batch = async function (...args) {
        const request = args[0] || {};
        // Сайт шлёт trackIds строкой «id,id», старые вызовы — массивом.
        const rawIds = Array.isArray(request.trackIds)
          ? request.trackIds
          : typeof request.trackIds === 'string'
            ? request.trackIds.split(',')
            : [];
        const ids = rawIds
          .map((x) => trackId(typeof x === 'string' ? x.trim() : x))
          .filter(Boolean);
        if (ids.length === 1) lastKey = ids[0];
        if (!ids.some((k) => nativeId(k) && effectiveEnabled(k)))
          return Reflect.apply(originalBatch, this, args);
        // Оригинальный batch и замены восстановленных треков идут параллельно:
        // раньше замены ждали ответа Яндекс API, и предзагрузка следующего
        // трека задерживалась на его время целиком.
        const self = this;
        const originalPromise = Promise.resolve().then(() =>
          Reflect.apply(originalBatch, self, args),
        );
        const replacementsPromise = Promise.all(
          ids.map(async (key) => {
            if (!nativeId(key)) return null;
            const url = await replacement(key).catch(() => null);
            return url ? [key, url] : null;
          }),
        );
        let result;
        try {
          result = await originalPromise;
        } catch (e) {
          const urls = new Map((await replacementsPromise).filter(Boolean));
          const infos = [...urls.entries()].map(([key, url]) =>
            playableInfo(key, url, request.quality),
          );
          if (!infos.length) throw e;
          return v2 ? { fileInfos: infos } : { downloadInfos: infos, responseTime: 0, url: '' };
        }
        const field = v2 ? 'fileInfos' : 'downloadInfos';
        const list = result && Array.isArray(result[field]) ? result[field] : null;
        if (!list) return result;
        const urls = new Map((await replacementsPromise).filter(Boolean));
        if (!urls.size) return result;
        // Нативные записи сохраняют порядок и метаданные; восстановленные
        // заменяют свою запись на месте (без дублей), а отсутствующие в ответе
        // дописываются в конце в порядке запроса.
        let changed = false;
        const seen = new Set();
        const next = [];
        for (const entry of list) {
          const key = trackId(entry && entry.trackId);
          if (key) {
            if (seen.has(key)) {
              changed = true;
              continue;
            }
            seen.add(key);
          }
          const url = key ? urls.get(key) : undefined;
          if (url) {
            changed = true;
            next.push(playableInfo(key, url, request.quality));
          } else {
            next.push(entry);
          }
        }
        for (const [key, url] of urls) {
          if (seen.has(key)) continue;
          seen.add(key);
          changed = true;
          next.push(playableInfo(key, url, request.quality));
        }
        return changed ? { ...result, [field]: next } : result;
      };
      try {
        proto.getFileInfoBatch = batch;
      } catch {
        /* proto мог быть заморожен */
      }
    }
  }

  function examine(value) {
    try {
      if (typeof value === 'function') {
        patch(value.prototype);
        return;
      }
      if (value && typeof value === 'object')
        for (const v of Object.values(value)) if (typeof v === 'function') patch(v.prototype);
    } catch {
      /* чужой модуль */
    }
  }

  function findRuntime() {
    const chunks = win.webpackChunk_N_E;
    if (
      !req &&
      Array.isArray(chunks) &&
      typeof chunks.push === 'function' &&
      chunks.push !== Array.prototype.push
    ) {
      try {
        const length = chunks.length;
        chunks.push([[Symbol('fk-browser-runtime')], {}, (r) => (req = r)]);
        if (chunks.length > length) chunks.pop();
      } catch {
        /* runtime ещё не готов */
      }
    }
    if (!req?.m) return;
    for (const [key, factory] of Object.entries(req.m)) {
      if (typeof factory !== 'function' || inspected.has(factory)) continue;
      if (!/get-file-info|resources\/v2\/file-info|getFileInfoBatch/.test(String(factory))) {
        inspected.add(factory);
        continue;
      }
      try {
        examine(req(key));
        inspected.add(factory);
      } catch {
        /* модуль ещё не инициализирован */
      }
    }
  }

  // Последний элемент <audio> штатного плеера (он не в DOM, поэтому ловим play()).
  const mediaProto = win.HTMLMediaElement?.prototype;
  const originalPlay = mediaProto && typeof mediaProto.play === 'function' ? mediaProto.play : null;
  const originalPause =
    mediaProto && typeof mediaProto.pause === 'function' ? mediaProto.pause : null;
  let lastMedia = null;
  let patchedPlay = null;
  if (originalPlay) {
    try {
      patchedPlay = function (...args) {
        try {
          if (String(this.tagName).toUpperCase() === 'AUDIO') lastMedia = this;
        } catch {
          /* не медиа-элемент */
        }
        return Reflect.apply(originalPlay, this, args);
      };
      mediaProto.play = patchedPlay;
    } catch {
      /* прототип защищён */
      patchedPlay = null;
    }
  }
  function pauseNative() {
    if (!lastMedia || lastMedia.paused) return;
    try {
      Reflect.apply(originalPause, lastMedia, []);
    } catch {
      /* элемент отключён */
    }
  }

  // Ошибка загрузки аудио через зеркало: сбрасываем выбор, следующий трек
  // выберет зеркало заново.
  const onMediaError = (e) => {
    const t = /** @type {Element|null} */ (e.target);
    if (t && String(t.tagName).toUpperCase() === 'AUDIO') {
      try {
        fast?.invalidate();
      } catch {
        /* нет зеркала */
      }
    }
  };
  try {
    doc.addEventListener('error', onMediaError, true);
  } catch {
    /* нет document */
  }

  function tick() {
    if (stopped) return;
    try {
      if (enabled || overrides.size) findRuntime();
    } catch {
      /* runtime сменился */
    }
    scans++;
    tickTimer = win.setTimeout(tick, scans < 50 ? 200 : hooked ? 10_000 : 2500);
  }
  tick();

  const api = {
    setCatalog: applyCatalog,
    trackOverride,
    trackOverrides: () => Object.fromEntries(overrides),
    setTrackOverride,
    pauseNative,
    status: () => ({
      enabled,
      count: catalog.size,
      overrides: overrides.size,
      hooked,
      trackId: lastKey,
      media: !!lastMedia,
      src: lastMedia ? String(lastMedia.currentSrc || lastMedia.src || '') : '',
    }),
    refresh: () => {
      try {
        findRuntime();
      } catch {
        /* runtime сменился */
      }
    },
    resolve: (key) => replacement(String(key)),
    /**
     * Полная выгрузка: останавливаем tick, возвращаем оригинальные
     * getFileInfo/getFileInfoBatch и play на прототипах и снимаем
     * маркер, чтобы повторное внедрение патчило заново.
     */
    unmount: () => {
      stopped = true;
      try {
        win.clearTimeout?.(tickTimer);
      } catch {
        /* таймер уже завершён */
      }
      tickTimer = 0;
      try {
        doc.removeEventListener?.('error', onMediaError, true);
      } catch {
        /* нет document */
      }
      for (const [proto, orig] of patched) {
        try {
          proto.getFileInfo = orig.single;
          if (orig.batch) proto.getFileInfoBatch = orig.batch;
        } catch {
          /* прототип мог быть заморожен после патча */
        }
      }
      patched.clear();
      hooked = 0;
      if (patchedPlay && mediaProto && mediaProto.play === patchedPlay && originalPlay) {
        try {
          mediaProto.play = originalPlay;
        } catch {
          /* прототип защищён */
        }
      }
      try {
        delete win.__fkBrowserInstalled;
      } catch {
        /* маркер не критичен */
      }
    },
  };
  Object.defineProperty(win, '__fkBrowserInstalled', { value: api, configurable: true });
  return api;
}
