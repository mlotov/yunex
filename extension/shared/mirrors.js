/* Синхронные зеркала состояния MAIN-мира для ISOLATED-панели.
 *
 * UI вызывает Y.catalog.state()/has()/record(), Y.playlist.status()/has(),
 * Y.native.state(), Y.player.trackOverride() синхронно на каждом кадре.
 * Эти зеркала держат последние снимки из MAIN и обновляются событиями моста,
 * а все действия/запросы уходят асинхронными RPC.
 */
import {
  cleanCatalogState,
  cleanNativeState,
  cleanOverrides,
  cleanPlaylistSnapshot,
  cleanRecord,
  cleanSettingsSnapshot,
  ID_RE,
  isPlainObject,
} from './protocol.js';

const EMPTY_CATALOG = Object.freeze({
  ok: true,
  count: 0,
  restored: 0,
  updated: 0,
  error: '',
  ownState: 'unavailable',
  sources: {},
});

function notifyAll(listeners, ...args) {
  for (const fn of listeners) {
    try {
      fn(...args);
    } catch {
      /* подписчик не должен ломать зеркало */
    }
  }
}

/**
 * @param {{rpc: (method: string, params?: any, opts?: any) => Promise<any>, state?: any}} options
 */
export function createCatalogMirror(options) {
  const rpc = options.rpc;
  let state = cleanCatalogState(options.state) || { ...EMPTY_CATALOG };
  /** @type {Map<string, any>} */
  const records = new Map();
  /** @type {Map<string, string>} */
  const originals = new Map();
  const listeners = new Set();
  /** @type {Set<string>} */
  const pendingLookups = new Set();

  function setState(next) {
    const clean = cleanCatalogState(next);
    if (!clean) return false;
    const changed = JSON.stringify(clean) !== JSON.stringify(state);
    state = clean;
    return changed;
  }

  function rememberRecord(rec) {
    const clean = cleanRecord(rec);
    if (!clean) return null;
    records.set(clean.id, clean);
    return clean;
  }

  function rememberLookup(id, originalId) {
    if (typeof originalId === 'string' && ID_RE.test(originalId)) originals.set(id, originalId);
    else originals.delete(id);
  }

  async function lookup(id) {
    const key = String(id ?? '');
    if (!ID_RE.test(key) || pendingLookups.has(key)) return null;
    pendingLookups.add(key);
    try {
      const r = await rpc('catalog.lookup', { id: key });
      if (!isPlainObject(r)) return null;
      if (r.ok === true) {
        if (r.record) rememberRecord(r.record);
        else records.delete(key);
        rememberLookup(key, r.originalId);
      }
      return r;
    } catch {
      return null;
    } finally {
      pendingLookups.delete(key);
    }
  }

  function applyEvent(data) {
    if (!isPlainObject(data)) return;
    setState(data.state);
    const known = new Set([...records.keys(), ...originals.keys()]);
    for (const id of known) void lookup(id);
    notifyAll(listeners, 'load');
  }

  async function search(query, searchOptions = {}) {
    const text = typeof query === 'string' ? query : String(query ?? '');
    const offset = Math.max(0, Math.trunc(Number(searchOptions.offset) || 0));
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(searchOptions.limit) || 50)));
    const r = await rpc('catalog.search', { query: text, offset, limit });
    const out = {
      ok: r?.ok === true,
      total: Math.max(0, Math.trunc(Number(r?.total) || 0)),
      offset: Math.max(0, Math.trunc(Number(r?.offset) || offset)),
      results: Array.isArray(r?.results) ? r.results.map(rememberRecord).filter(Boolean) : [],
    };
    if (r?.enabled === false) out.enabled = false;
    if (typeof r?.error === 'string' && r.error) out.error = r.error;
    if (isPlainObject(r?.lookups)) {
      for (const [id, value] of Object.entries(r.lookups)) {
        if (!ID_RE.test(id)) continue;
        rememberLookup(id, isPlainObject(value) ? value.originalId : null);
      }
    }
    return out;
  }

  async function refresh() {
    const r = await rpc('catalog.refresh');
    if (r?.state && setState(r.state)) notifyAll(listeners, 'refresh');
    return r;
  }

  async function url(id, urlOptions = {}) {
    const key = String(id ?? '');
    if (!ID_RE.test(key)) return null;
    const r = await rpc('catalog.url', { id: key, force: urlOptions?.force === true });
    return typeof r === 'string' && r ? r : null;
  }

  function has(id) {
    return records.has(String(id ?? ''));
  }

  function record(id) {
    return records.get(String(id ?? '')) || null;
  }

  function originalForSynthetic(id) {
    return originals.get(String(id ?? '')) || null;
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    state: () => ({ ...state, sources: { ...state.sources } }),
    has,
    record,
    originalForSynthetic,
    onChange,
    search,
    refresh,
    url,
    lookup,
    applyEvent,
    setState,
    rememberRecord,
  };
}

/** @param {{rpc: (method: string, params?: any, opts?: any) => Promise<any>, initial?: any}} options */
export function createPlaylistMirror(options) {
  const rpc = options.rpc;
  let snapshot = cleanPlaylistSnapshot(options.initial) || {
    uid: 0,
    kind: '',
    cover: false,
    title: 'Yunex Uncensored',
    added: 0,
    ids: [],
  };
  let added = new Set(snapshot.ids);
  let lastKey = JSON.stringify(snapshot);
  const listeners = new Set();

  function apply(data) {
    const next = cleanPlaylistSnapshot(data);
    if (!next) return false;
    const key = JSON.stringify(next);
    snapshot = next;
    added = new Set(next.ids);
    if (key === lastKey) return false;
    lastKey = key;
    notifyAll(listeners, 'changed');
    return true;
  }

  async function addTrack(record) {
    const clean = cleanRecord(record);
    if (!clean) return { ok: false, error: 'Некорректный ID трека' };
    return rpc('playlist.addTrack', { record: clean });
  }

  async function removeTrack(record) {
    const id = String(record?.id ?? '');
    if (!ID_RE.test(id)) return { ok: false, error: 'Некорректный ID трека' };
    return rpc('playlist.removeTrack', { id });
  }

  async function sync(force = false) {
    return rpc('playlist.sync', { force: force === true });
  }

  async function clearAll() {
    return rpc('playlist.clearAll', {});
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    status: () => ({
      uid: snapshot.uid,
      kind: snapshot.kind,
      cover: snapshot.cover,
      title: snapshot.title,
      added: snapshot.added,
    }),
    has: (id) => added.has(String(id ?? '')),
    addTrack,
    removeTrack,
    sync,
    clearAll,
    apply,
    onChange,
  };
}

/**
 * @param {{rpc: Function, before?: () => Promise<any>, initial?: any}} options
 */
export function createNativeMirror(options) {
  const rpc = options.rpc;
  const before = typeof options.before === 'function' ? options.before : () => Promise.resolve();
  const ready = () =>
    Promise.resolve()
      .then(before)
      .catch(() => {});
  let current = cleanNativeState(options.initial);

  function state() {
    return current ? { ...current } : null;
  }

  async function play(list, index) {
    const cleanList = (Array.isArray(list) ? list : []).map(cleanRecord).filter(Boolean);
    if (!cleanList.length) return { ok: false, error: 'Нет треков для воспроизведения' };
    const at = Math.max(0, Math.min(cleanList.length - 1, Math.trunc(Number(index) || 0)));
    // В MAIN уходит то же окно в 200 треков, что строит нативный play():
    // длинный список не упирается в лимит протокола и не гоняет лишние данные.
    const start = Math.max(0, Math.min(at - 100, Math.max(0, cleanList.length - 200)));
    const windowed = cleanList.slice(start, start + 200);
    await ready();
    try {
      const r = await rpc('native.play', { list: windowed, index: at - start });
      return isPlainObject(r) ? r : { ok: false, error: 'Плеер не ответил' };
    } catch (e) {
      return { ok: false, error: String(e?.message || e || 'Не удалось запустить трек') };
    }
  }

  async function toggle() {
    await ready();
    try {
      return (await rpc('native.toggle', {})) === true;
    } catch {
      return false;
    }
  }

  function pause() {
    void ready()
      .then(() => rpc('native.pause', {}))
      .catch(() => {});
  }

  function seek(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return;
    void ready()
      .then(() => rpc('native.seek', { seconds: value }))
      .catch(() => {});
  }

  function volume(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    const clamped = Math.min(1, Math.max(0, v));
    void ready()
      .then(() => rpc('native.volume', { value: clamped }))
      .catch(() => {});
  }

  async function reload() {
    await ready();
    try {
      return (await rpc('native.reload', {})) === true;
    } catch {
      return false;
    }
  }

  return {
    state,
    play,
    toggle,
    pause,
    seek,
    volume,
    reload,
    status: () => ({ found: !!current }),
    apply(next) {
      current = cleanNativeState(next);
    },
  };
}

/** @param {{rpc: Function, initial?: any}} options */
export function createPlayerMirror(options) {
  const rpc = options.rpc;
  const overrides = new Map();
  let pending = Promise.resolve();

  function apply(data) {
    overrides.clear();
    const clean = cleanOverrides(isPlainObject(data) ? data.overrides : {});
    for (const [id, value] of Object.entries(clean)) overrides.set(id, value);
  }
  apply(options.initial);

  function trackOverride(id) {
    const key = String(id ?? '');
    return overrides.has(key) ? overrides.get(key) : null;
  }

  function setTrackOverride(id, value) {
    const key = String(id ?? '');
    if (!ID_RE.test(key)) return null;
    const next = value === true ? true : value === false ? false : null;
    const previous = overrides.has(key) ? overrides.get(key) : null;
    if (next === null) overrides.delete(key);
    else overrides.set(key, next);
    pending = pending
      .then(() => rpc('player.setOverride', { id: key, value: next }))
      .then(
        (r) => {
          if (!r || r.ok !== true) return;
          const effective = r.override === true || r.override === false ? r.override : null;
          const current = overrides.has(key) ? overrides.get(key) : null;
          if (current !== next) return;
          if (effective === null) overrides.delete(key);
          else overrides.set(key, effective);
        },
        () => {
          const current = overrides.has(key) ? overrides.get(key) : null;
          if (current !== next) return;
          if (previous === null) overrides.delete(key);
          else overrides.set(key, previous);
        },
      )
      .catch(() => {});
    return trackOverride(key);
  }

  function flush() {
    return pending;
  }

  return { trackOverride, setTrackOverride, flush, apply };
}

/** Быстрые зеркала-обёртки для остальных модулей Y. */
export function createFastProxy(rpc) {
  return {
    prewarm(url) {
      void rpc('fast.prewarm', { url: String(url ?? '') }).catch(() => {});
    },
    async alive(url) {
      try {
        const r = await rpc('fast.alive', { url: String(url ?? '') });
        return r === true ? true : r === false ? false : null;
      } catch {
        return null;
      }
    },
    async resolve(url) {
      const raw = String(url ?? '');
      try {
        const r = await rpc('fast.resolve', { url: raw });
        return typeof r === 'string' && r ? r : raw;
      } catch {
        return raw;
      }
    },
  };
}

export { cleanSettingsSnapshot };
