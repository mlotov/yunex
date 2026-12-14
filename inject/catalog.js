/* Каталог восстановленных записей.
 *
 * Источники, правила валидации и слияние портированы из Yandex-Music-UnCensored.
 * Каждый источник обновляется по своему сроку давности; упавший источник
 * повторяется с растущей паузой, а здоровые файлы не перекачиваются.
 */
import * as C from './vendor/core.js';

const LEGACY = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/';
const V2 = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/';
const OWN = 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/';

const CACHE_KEY = 'ymu:catalog:v2';
const CACHE_VERSION = 4; // v4: репозиторий OWN переименован в Yunex-data/Yunex_data03
const CATALOG_TTL = 6 * 60 * 60 * 1000;
const NAMES_TTL = 24 * 60 * 60 * 1000;
const MIN_RETRY = 30_000;
const BACKOFF = [5, 15, 30, 60, 120, 360].map((m) => m * 60 * 1000);
const MAX_CATALOG = 2 * 1024 * 1024;
const MAX_NAMES = 4 * 1024 * 1024;

/**
 * @typedef {{url: string, kind: 'map'|'names'|'ownIndex'|'ownCatalog',
 *   parse: (value: any) => any, ttl: number, limit: number}} SourceDef
 */

/** @type {Record<string, SourceDef>} */
const SOURCES = {
  legacy: {
    url: LEGACY + 'list.json',
    kind: 'map',
    parse: C.catalog,
    ttl: CATALOG_TTL,
    limit: MAX_CATALOG,
  },
  v2: {
    url: V2 + 'list_v2.json',
    kind: 'map',
    parse: C.v2Catalog,
    ttl: CATALOG_TTL,
    limit: MAX_CATALOG,
  },
  legacyNames: {
    url: LEGACY + 'README.md',
    kind: 'names',
    parse: C.markdownNames,
    ttl: NAMES_TTL,
    limit: MAX_NAMES,
  },
  v2Names: {
    url: V2 + 'README.md',
    kind: 'names',
    parse: C.markdownNames,
    ttl: NAMES_TTL,
    limit: MAX_NAMES,
  },
  ownIndex: {
    url: OWN + 'index.json',
    kind: 'ownIndex',
    parse: C.projectIndex,
    ttl: CATALOG_TTL,
    limit: MAX_CATALOG,
  },
  ownCatalog: {
    url: OWN + 'catalog.json',
    kind: 'ownCatalog',
    parse: C.projectCatalog,
    ttl: CATALOG_TTL,
    limit: MAX_CATALOG,
  },
};

const SOURCE_KEYS = Object.keys(SOURCES);

/** @typedef {{updated: number, checked: number, failures: number}} SourceState */

function emptySourceState() {
  return /** @type {SourceState} */ ({ updated: 0, checked: 0, failures: 0 });
}

function emptyCache() {
  /** @type {Record<string, SourceState>} */
  const sources = {};
  for (const key of SOURCE_KEYS) sources[key] = emptySourceState();
  return {
    legacy: /** @type {Map<string, any>} */ (new Map()),
    v2: /** @type {Map<string, any>} */ (new Map()),
    names: /** @type {Map<string, any>} */ (new Map()),
    fallback: /** @type {Map<string, any>} */ (new Map()),
    entries: /** @type {Map<string, any>} */ (new Map()),
    searchItems: [],
    ownIndex: null,
    ownCatalog: null,
    ownState: 'unavailable',
    sources,
    updated: 0,
    checked: 0,
    error: '',
    // Счётчики для state()/summary(): считаются один раз в rebuild(),
    // а не reduce/spread по всем записям на каждый вызов (state() дёргается
    // из панели каждые ~1,5 с).
    count: 0,
    restored: 0,
    named: 0,
    ownMatched: 0,
  };
}

function objectMap(value) {
  return new Map(
    value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [],
  );
}

function mergeOwn(fallback, ownCatalog) {
  const entries = new Map(fallback);
  for (const [id, record] of ownCatalog?.parsed || []) entries.set(id, record);
  return entries;
}

/**
 * @param {any} options
 */
export function createCatalog(options) {
  const settings = options.settings;
  const fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const storage = options.storage ?? globalThis.localStorage;
  const now = options.now ?? Date.now;
  const listeners = new Set();

  let cache = /** @type {ReturnType<typeof emptyCache>|null} */ (null);
  /** @type {Map<string, string>|null} synthetic ID → исходный (не synthetic) ID */
  let syntheticIndex = null;
  let task = null;
  let attempted = 0;

  function emit(reason) {
    for (const fn of listeners) {
      try {
        fn(reason);
      } catch {
        /* обработчик UI не должен ломать каталог */
      }
    }
  }
  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function enabled() {
    return settings.all().enabled === true;
  }

  async function bounded(url, limit, timeout, cacheMode = 'default') {
    const valid = C.allowedUrl(url);
    if (!valid) throw Error('Источник не разрешён');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetchImpl(valid, {
        signal: ctrl.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: cacheMode,
      });
      if (!res.ok || C.allowedUrl(res.url) !== valid || !res.body)
        throw Error('Источник недоступен');
      if (Number(res.headers.get('content-length')) > limit) throw Error('Файл слишком большой');
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > limit) {
            await reader.cancel();
            throw Error('Файл слишком большой');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  async function text(url, limit) {
    return new TextDecoder().decode(await bounded(url, limit, 9000, 'no-cache'));
  }

  function externalRecords(map) {
    const valid = C.mergeCatalog(map, new Map());
    return new Map([...valid].filter(([, r]) => !r.url.startsWith(OWN)));
  }

  /** @param {string} key */
  async function fetchSource(key) {
    const def = SOURCES[key];
    if (def.kind === 'names') {
      const map = def.parse(await text(def.url, def.limit));
      if (!map.size) throw Error('Нет названий');
      return map;
    }
    const raw = JSON.parse(await text(def.url, def.limit));
    if (def.kind === 'ownIndex' || def.kind === 'ownCatalog') {
      return { raw, parsed: def.parse(raw), updated: now() };
    }
    const entries = externalRecords(def.parse(raw));
    if (!entries.size) throw Error('Пустой или неверный список');
    return entries;
  }

  function restoreSource(raw, parse) {
    if (!raw || !Number.isFinite(raw.updated) || raw.updated < 0) return null;
    try {
      return { raw: raw.raw, parsed: parse(raw.raw), updated: raw.updated };
    } catch {
      return null;
    }
  }

  function restoreCache() {
    try {
      const saved = JSON.parse(storage?.getItem(CACHE_KEY) || 'null');
      if (!saved || saved.version !== CACHE_VERSION || !Number.isFinite(saved.updated)) return null;
      const c = emptyCache();
      // v1 хранил готовые entries; v2 пересобирает их из исходных источников.
      const legacy = objectMap(saved.legacy);
      const v2 = objectMap(saved.v2);
      const names = objectMap(saved.names);
      c.legacy = legacy.size ? new Map([...C.mergeCatalog(legacy, new Map())]) : new Map();
      c.v2 = v2.size ? new Map([...C.mergeCatalog(new Map(), v2)]) : new Map();
      c.names = names;
      c.ownIndex = restoreSource(saved.ownIndex, C.projectIndex);
      c.ownCatalog = restoreSource(saved.ownCatalog, C.projectCatalog);
      c.updated = saved.updated;
      c.ownState =
        c.ownIndex && c.ownCatalog
          ? ['ready', 'partial', 'cached'].includes(saved.ownState)
            ? saved.ownState
            : 'cached'
          : c.ownIndex || c.ownCatalog
            ? 'cached'
            : 'unavailable';
      if (saved.sources && typeof saved.sources === 'object') {
        for (const key of SOURCE_KEYS) {
          const st = saved.sources[key];
          if (!st || typeof st !== 'object') continue;
          c.sources[key] = {
            updated: Number(st.updated) || 0,
            checked: Number(st.checked) || 0,
            failures: Number(st.failures) || 0,
          };
        }
      }
      rebuild(c);
      c.error = saved.error || '';
      return c;
    } catch {
      return null;
    }
  }

  function saveCache() {
    if (!cache) return;
    const buildPayload = (names) =>
      JSON.stringify({
        version: CACHE_VERSION,
        updated: cache.updated,
        error: cache.error,
        ownState: cache.ownState,
        sources: cache.sources,
        legacy: Object.fromEntries(cache.legacy),
        v2: Object.fromEntries(cache.v2),
        names,
        ownIndex: cache.ownIndex
          ? { raw: cache.ownIndex.raw, updated: cache.ownIndex.updated }
          : null,
        ownCatalog: cache.ownCatalog
          ? { raw: cache.ownCatalog.raw, updated: cache.ownCatalog.updated }
          : null,
      });
    // Суммарный размер источников может превышать квоту localStorage:
    // при неудачной записи урезаем справочник названий вдвое и повторяем,
    // а не теряем кэш целиком молча.
    let names = Object.fromEntries(cache.names);
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        storage?.setItem(CACHE_KEY, buildPayload(names));
        return;
      } catch {
        const size = Object.keys(names).length;
        if (!size) return;
        names = Object.fromEntries(Object.entries(names).slice(0, Math.floor(size / 2)));
      }
    }
  }

  function rebuild(c = cache) {
    if (!c) return;
    c.fallback = C.mergeCatalog(c.legacy, c.v2, c.names, new Map());
    c.entries = mergeOwn(c.fallback, c.ownCatalog);
    c.searchItems = C.buildSearchIndex([...c.entries.values()]);
    syntheticIndex = buildSyntheticIndex(c.entries);
    c.count = c.entries.size;
    c.restored = 0;
    c.named = 0;
    c.ownMatched = 0;
    const ownIds = c.ownIndex?.parsed?.ids;
    for (const r of c.entries.values()) {
      c.restored += Number(r.synthetic);
      if (r.title) c.named += 1;
      if (ownIds?.has(r.id)) c.ownMatched += 1;
    }
  }

  /** Нормализация названия/артиста для сопоставления synthetic ↔ оригинал. */
  function normKeyPart(v) {
    return String(v || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .replace(/\s+/g, ' ');
  }

  /**
   * Обратный индекс: synthetic ID → не synthetic ID с теми же
   * названием и артистом (при нескольких кандидатах — ближайшая длительность).
   * @param {Map<string, any>} entries
   */
  function buildSyntheticIndex(entries) {
    /** @type {Map<string, any[]>} */
    const byKey = new Map();
    for (const record of entries.values()) {
      if (!record || record.synthetic || !record.title) continue;
      const key = normKeyPart(record.title) + '|' + normKeyPart(record.artists);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(record);
    }
    /** @type {Map<string, string>} */
    const out = new Map();
    for (const record of entries.values()) {
      if (!record || !record.synthetic || !record.title) continue;
      const key = normKeyPart(record.title) + '|' + normKeyPart(record.artists);
      const candidates = byKey.get(key);
      if (!candidates || !candidates.length) continue;
      let best = candidates[0];
      const want = Number(record.durationMs) || 0;
      if (want > 0 && candidates.length > 1) {
        let bestDiff = Infinity;
        for (const c of candidates) {
          const diff = Math.abs((Number(c.durationMs) || 0) - want);
          if (diff < bestDiff) {
            bestDiff = diff;
            best = c;
          }
        }
      }
      if (best && best.id) out.set(String(record.id), String(best.id));
    }
    return out;
  }

  /**
   * Исходный трек для synthetic ID из базы, если находится по метаданным.
   * Синхронно: используется индикаторами и кнопкой версии в панели.
   * @param {string} syntheticId
   */
  function originalForSynthetic(syntheticId) {
    const key = String(syntheticId || '');
    if (!cache || !C.synthetic(key)) return null;
    if (!syntheticIndex) syntheticIndex = buildSyntheticIndex(cache.entries);
    return syntheticIndex.get(key) || null;
  }

  /** Пауза источника: TTL после успеха, растущий backoff после неудач. */
  function isFresh(state, ttl) {
    const failures = state.failures || 0;
    const wait = failures ? BACKOFF[Math.min(failures - 1, BACKOFF.length - 1)] : ttl;
    const last = Math.max(state.updated || 0, state.checked || 0);
    return now() - last < wait;
  }

  function dueSources(force) {
    return SOURCE_KEYS.filter((key) => force || !isFresh(cache.sources[key], SOURCES[key].ttl));
  }

  function hasDue() {
    return !!cache && dueSources(false).length > 0;
  }

  function ownErrorText(failed) {
    if (!failed.length) return '';
    return 'Некоторые источники недоступны; база загружена частично';
  }

  async function load(force = false) {
    // Принудительная загрузка во время летящей обычной не теряется:
    // ждём её и повторяем уже force (иначе Refresh молча отдавал текущий кэш).
    if (task) return force ? task.then(() => load(true)) : task;
    task = (async () => {
      if (!cache) cache = restoreCache() || emptyCache();
      const due = dueSources(force);
      if (!due.length) return cache;
      if (!force && now() - attempted < MIN_RETRY) return cache;
      attempted = now();

      const results = await Promise.allSettled(due.map((key) => fetchSource(key)));
      let refreshed = false;
      let ownFetched = 0;
      let ownTried = false;

      results.forEach((result, index) => {
        const key = due[index];
        const def = SOURCES[key];
        const state = cache.sources[key];
        const stamp = now();
        state.checked = stamp;
        if (result.status === 'fulfilled') {
          state.updated = stamp;
          state.failures = 0;
          refreshed = true;
          const value = result.value;
          if (def.kind === 'map') cache[key] = /** @type {Map<string, any>} */ (value);
          else if (def.kind === 'names') {
            for (const [id, name] of value) cache.names.set(id, name);
          } else {
            cache[key] = value;
          }
          if (def.kind === 'ownIndex' || def.kind === 'ownCatalog') {
            ownFetched++;
            ownTried = true;
          }
        } else {
          state.failures = (state.failures || 0) + 1;
          if (def.kind === 'ownIndex' || def.kind === 'ownCatalog') ownTried = true;
        }
      });

      if (refreshed) {
        cache.updated = now();
        rebuild();
      }

      if (ownTried) {
        cache.ownState =
          ownFetched === 2
            ? 'ready'
            : ownFetched === 1
              ? 'partial'
              : cache.ownIndex || cache.ownCatalog
                ? 'cached'
                : 'unavailable';
      }

      const failed = SOURCE_KEYS.filter((key) => cache.sources[key].failures > 0);
      const ownState = cache.ownState;
      const base =
        ownState === 'unavailable'
          ? 'Собственная база недоступна; используются резервные источники'
          : ownState === 'cached'
            ? 'Собственная база недоступна; используются сохранённые данные'
            : ownState === 'partial'
              ? 'Собственная база обновлена частично; доступные записи сохранены'
              : ownErrorText(failed);
      cache.error = base;
      cache.checked = now();
      saveCache();
      emit('load');
      return cache;
    })().finally(() => {
      task = null;
    });
    return task;
  }

  /** Отдаёт кэш сразу; устаревшие источники обновляет в фоне. */
  async function ensure() {
    if (!cache) cache = restoreCache() || emptyCache();
    if (!cache.entries.size) return load();
    if (hasDue() && !task) load().catch(() => {});
    return cache;
  }

  /**
   * @param {string} id
   * @param {{force?: boolean}} [options] force — per-track override плеера:
   *   отдать URL восстановленной версии даже при глобально выключенной антицензуре.
   */
  async function url(id, options) {
    if (!enabled() && !options?.force) return null;
    const cat = await ensure();
    const record = cat.entries.get(id);
    if (!record) return null;
    if (C.audioUrl(record.url)) return record.url;
    const fallback = cat.fallback.get(id)?.url;
    return fallback && C.audioUrl(fallback) ? fallback : null;
  }

  /**
   * Есть ли восстановленная версия для этого ID. Синхронно: индикаторы в
   * списках треков не должны ждать сеть на каждый кадр.
   * @param {string} key
   */
  function has(key) {
    return !!(cache && cache.entries.has(String(key)));
  }

  /** @param {string} key */
  function record(key) {
    return cache ? cache.entries.get(String(key)) || null : null;
  }

  function state() {
    return {
      ok: true,
      count: cache?.count || 0,
      restored: cache?.restored || 0,
      updated: cache?.updated || 0,
      error: cache?.error || '',
      ownState: cache?.ownState || 'unavailable',
      sources: cache
        ? SOURCE_KEYS.reduce((out, key) => {
            const st = cache.sources[key];
            out[key] = { updated: st.updated, failures: st.failures };
            return out;
          }, {})
        : {},
    };
  }

  async function summary(force = false) {
    const on = enabled();
    const cat = on ? (force ? await load(true) : await ensure()) : cache;
    const list = cat ? [...cat.entries.values()] : [];
    return {
      ok: true,
      enabled: on,
      count: cat?.count || 0,
      named: cat?.named || 0,
      restored: cat?.restored || 0,
      updated: cat?.updated || 0,
      error: cat?.error || '',
      ids: on ? list.map((r) => r.id) : [],
      ownIndexCount: cat?.ownIndex?.parsed?.count || 0,
      ownAudioCount: cat?.ownCatalog?.parsed?.size || 0,
      ownMatchedCount: cat?.ownMatched || 0,
      ownState: cat?.ownState || 'unavailable',
    };
  }

  /**
   * Поиск по каталогу с пагинацией.
   * @param {string} query
   * @param {{offset?: number, limit?: number}} [options]
   */
  async function search(query, options = {}) {
    if (typeof query !== 'string' || query.length > 320)
      return { ok: false, results: [], total: 0, error: 'Некорректный запрос' };
    if (!enabled()) return { ok: true, enabled: false, results: [], total: 0 };
    const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 50)));
    const cat = await ensure();
    if (!enabled()) return { ok: true, enabled: false, results: [], total: 0 };
    const matches = C.searchPrepared(cat.searchItems || [], query);
    return {
      ok: true,
      enabled: true,
      total: matches.length,
      offset,
      results: matches
        .slice(offset, offset + limit)
        .map(({ id, title, artists, synthetic, durationMs }) => ({
          id,
          title,
          artists,
          synthetic,
          durationMs,
        })),
    };
  }

  function init() {
    if (!enabled()) return Promise.resolve(cache);
    return load().catch(() => cache);
  }

  return {
    init,
    load,
    refresh: () => load(true),
    summary,
    state,
    search,
    url,
    has,
    record,
    originalForSynthetic,
    onChange,
  };
}
