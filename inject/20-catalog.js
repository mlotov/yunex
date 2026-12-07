/* YMU catalog: restores the extension's catalog pipeline inside the desktop page.
   Sources, validation and merge rules are ported from Yandex-Music-UnCensored. */
(() => {
  'use strict';
  if (globalThis.__YMU?.catalog) return;
  const C = globalThis.FKBrowserCore;
  if (!C) return;

  const LEGACY = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/';
  const V2 = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/';
  const OWN = 'https://raw.githubusercontent.com/Mag1c3R/Yandex-Music-UnCensored-Data/refs/heads/main/';
  const CACHE_KEY = 'ymu:catalog:v1';
  const CACHE_VERSION = 1;
  const TTL = 6 * 60 * 60 * 1000;
  // Пауза между повторами при частичном/неудачном обновлении растёт: 5 мин -> 15 -> 30 -> 1 ч -> 2 ч -> 6 ч.
  // Раньше при любой недоступности одного источника все 6 файлов перекачивались каждые 5 минут.
  const BACKOFF = [5, 15, 30, 60, 120, 360].map((m) => m * 60 * 1000);
  const MAX_CATALOG = 2 * 1024 * 1024;

  let cache = null;
  let task = null;
  let attempted = 0;
  const listeners = new Set();

  function emit(reason) {
    for (const fn of listeners) { try { fn(reason); } catch {} }
  }
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function enabled() { return globalThis.__YMU.settings.all().enabled === true; }

  async function bounded(url, limit, timeout, cacheMode = 'default') {
    const valid = C.allowedUrl(url);
    if (!valid) throw Error('Источник не разрешён');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(valid, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: cacheMode });
      if (!res.ok || C.allowedUrl(res.url) !== valid || !res.body) throw Error('Источник недоступен');
      if (Number(res.headers.get('content-length')) > limit) throw Error('Файл слишком большой');
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > limit) { await reader.cancel(); throw Error('Файл слишком большой'); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return bytes;
    } finally { clearTimeout(timer); }
  }
  async function text(url) { return new TextDecoder().decode(await bounded(url, MAX_CATALOG, 9000, 'no-cache')); }

  function externalRecords(map) {
    const valid = C.mergeCatalog(map, new Map());
    return new Map([...valid].filter(([, r]) => !r.url.startsWith(OWN)));
  }
  async function source(url, parse) {
    const entries = externalRecords(parse(JSON.parse(await text(url))));
    if (!entries.size) throw Error('Пустой или неверный список');
    return entries;
  }
  async function names(url) {
    const map = C.markdownNames(await text(url));
    if (!map.size) throw Error('Нет названий');
    return map;
  }
  async function projectSource(file, parse) {
    const raw = JSON.parse(await text(OWN + file));
    const parsed = parse(raw);
    return { raw, parsed, updated: Date.now() };
  }
  function restoreProject(saved, parse) {
    if (!saved || !Number.isFinite(saved.updated) || saved.updated < 0) return null;
    try { return { raw: saved.raw, parsed: parse(saved.raw), updated: saved.updated }; } catch { return null; }
  }
  function objectMap(value) {
    return new Map(value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : []);
  }
  function mergeOwn(fallback, ownCatalog) {
    const entries = new Map(fallback);
    for (const [id, record] of ownCatalog?.parsed || []) entries.set(id, record);
    return entries;
  }

  function ttlOf(c) {
    if (!c.partial) return TTL;
    return BACKOFF[Math.min(Math.max((c.failures || 1) - 1, 0), BACKOFF.length - 1)];
  }
  // checked — время последней ПОПЫТКИ (даже неудачной), updated — последней удачной.
  function isFresh(c) { return !!c && Date.now() - Math.max(c.checked || 0, c.updated || 0) < ttlOf(c); }

  // Для url()/search()/summary(): отдаём кэш сразу, а если он устарел — обновляем
  // в фоне. Раньше эти вызовы ждали сеть и сами запускали перекачку всех источников.
  async function ensure() {
    if (!cache) cache = restoreCache();
    if (!cache) return load();
    if (!isFresh(cache) && !task) load().catch(() => {});
    return cache;
  }

  function restoreCache() {
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (!saved || !Number.isFinite(saved.updated) || saved.version !== CACHE_VERSION) return null;
      const fallback = C.mergeCatalog(objectMap(saved.fallback), new Map());
      const entries = C.mergeCatalog(objectMap(saved.entries), new Map());
      const ownIndex = restoreProject(saved.ownIndex, C.projectIndex);
      const ownCatalog = restoreProject(saved.ownCatalog, C.projectCatalog);
      let ownState = 'unavailable';
      if (ownIndex || ownCatalog) ownState = ['ready', 'partial', 'cached'].includes(saved.ownState) ? saved.ownState : 'cached';
      if (ownState === 'ready' && (!ownIndex || !ownCatalog)) ownState = 'partial';
      return {
        fallback, entries, ownIndex, ownCatalog, ownState,
        updated: ownState !== 'unavailable' ? saved.updated : 0,
        error: saved.error || '',
        checked: Number.isFinite(saved.checked) ? saved.checked : saved.updated,
        failures: Number.isFinite(saved.failures) ? saved.failures : 0,
        partial: saved.partial === true || ownState !== 'ready'
      };
    } catch { return null; }
  }

  function saveCache() {
    if (!cache) return;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        version: CACHE_VERSION,
        updated: cache.updated,
        error: cache.error,
        checked: cache.checked || 0,
        failures: cache.failures || 0,
        partial: cache.partial,
        ownState: cache.ownState,
        entries: Object.fromEntries(cache.entries),
        fallback: Object.fromEntries(cache.fallback),
        ownIndex: cache.ownIndex ? { raw: cache.ownIndex.raw, updated: cache.ownIndex.updated } : null,
        ownCatalog: cache.ownCatalog ? { raw: cache.ownCatalog.raw, updated: cache.ownCatalog.updated } : null
      }));
    } catch {}
  }

  async function load(force = false) {
    if (task) return task;
    task = (async () => {
      if (!cache) cache = restoreCache();
      if (!force && isFresh(cache)) return cache;
      if (!force && Date.now() - attempted < 60_000) return cache || { entries: new Map(), fallback: new Map(), updated: 0, error: 'Повторная попытка через минуту', ownState: 'unavailable' };
      attempted = Date.now();
      const [old, extended, oldNames, newNames, ownIndexResult, ownCatalogResult] = await Promise.allSettled([
        source(LEGACY + 'list.json', C.catalog),
        source(V2 + 'list_v2.json', C.v2Catalog),
        names(LEGACY + 'README.md'),
        names(V2 + 'README.md'),
        projectSource('index.json', C.projectIndex),
        projectSource('catalog.json', C.projectCatalog)
      ]);
      const legacy = old.status === 'fulfilled' ? old.value : cache?.fallback || new Map();
      const v2 = extended.status === 'fulfilled' ? extended.value : new Map();
      const ownIndex = ownIndexResult.status === 'fulfilled' ? ownIndexResult.value : cache?.ownIndex || null;
      const ownCatalog = ownCatalogResult.status === 'fulfilled' ? ownCatalogResult.value : cache?.ownCatalog || null;
      const ownSuccess = Number(ownIndexResult.status === 'fulfilled') + Number(ownCatalogResult.status === 'fulfilled');
      const ownState = ownSuccess === 2 ? 'ready' : ownSuccess === 1 ? 'partial' : ownIndex || ownCatalog ? 'cached' : 'unavailable';
      const allNames = new Map();
      for (const [id, r] of cache?.entries || []) if (r.title) allNames.set(id, { title: r.title, artists: r.artists });
      if (oldNames.status === 'fulfilled') for (const [id, r] of oldNames.value) allNames.set(id, r);
      if (newNames.status === 'fulfilled') for (const [id, r] of newNames.value) allNames.set(id, r);
      const fallback = C.mergeCatalog(legacy, v2, allNames, new Map());
      const entries = mergeOwn(fallback, ownCatalog);
      const partial = [old, extended, oldNames, newNames, ownIndexResult, ownCatalogResult].some((x) => x.status === 'rejected');
      const refreshed = [old, extended, ownCatalogResult].some((x) => x.status === 'fulfilled');
      const error = ownState === 'unavailable' ? 'Собственная база недоступна; используются резервные источники'
        : ownState === 'cached' ? 'Собственная база недоступна; используются сохранённые данные'
        : ownState === 'partial' ? 'Собственная база обновлена частично; доступные записи сохранены'
        : partial ? 'Некоторые источники недоступны; база загружена частично' : '';
      const failures = partial ? (cache?.failures || 0) + 1 : 0;
      cache = { fallback, entries, ownIndex, ownCatalog, ownState, updated: refreshed ? Date.now() : cache?.updated || 0, checked: Date.now(), failures, error, partial };
      saveCache();
      emit('load');
      return cache;
    })().finally(() => { task = null; });
    return task;
  }

  async function url(id) {
    if (!enabled()) return null;
    const cat = await ensure();
    const record = cat.entries?.get(id);
    if (!record) return null;
    if (C.audioUrl(record.url)) return record.url;
    const fallback = cat.fallback.get(id)?.url;
    return fallback && C.audioUrl(fallback) ? fallback : null;
  }

  function state() {
    let restored = 0;
    if (cache) for (const r of cache.entries.values()) restored += Number(r.synthetic);
    return {
      ok: true, count: cache ? cache.entries.size : 0, restored,
      updated: cache?.updated || 0, error: cache?.error || '',
      ownState: cache?.ownState || 'unavailable'
    };
  }

  async function summary(force = false) {
    const on = enabled();
    const cat = on ? (force ? await load(true) : await ensure()) : cache;
    const list = cat ? [...cat.entries.values()] : [];
    let restored = 0;
    for (const r of list) restored += Number(r.synthetic);
    const index = cat?.ownIndex?.parsed;
    const approved = cat?.ownCatalog?.parsed;
    const ownMatchedCount = index ? list.reduce((n, r) => n + Number(index.ids.has(r.id)), 0) : 0;
    return {
      ok: true, enabled: on, count: list.length, named: list.filter((r) => r.title).length,
      restored, updated: cat?.updated || 0, error: cat?.error || '',
      ids: on ? list.map((r) => r.id) : [],
      ownIndexCount: index?.count || 0, ownAudioCount: approved?.size || 0, ownMatchedCount,
      ownState: cat?.ownState || 'unavailable'
    };
  }

  async function search(query) {
    if (typeof query !== 'string' || query.length > 320) return { ok: false, results: [], total: 0, error: 'Некорректный запрос' };
    if (!enabled()) return { ok: true, enabled: false, results: [], total: 0 };
    const cat = await ensure();
    if (!enabled()) return { ok: true, enabled: false, results: [], total: 0 };
    const matches = C.searchIndex([...(cat.entries?.values() || [])], query);
    return {
      ok: true, enabled: true, total: matches.length,
      results: matches.slice(0, 60).map(({ id, title, artists, synthetic, durationMs }) => ({ id, title, artists, synthetic, durationMs }))
    };
  }

  async function init() {
    if (!enabled()) return;
    load().catch(() => {});
  }

  globalThis.__YMU = globalThis.__YMU || {};
  globalThis.__YMU.catalog = { init, load, refresh: () => load(true), summary, state, search, url, onChange };
})();
