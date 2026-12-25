/* Протокол моста MAIN ↔ ISOLATED для браузерных расширений Yunex.
 *
 * Мост работает только через window.postMessage. Любое входящее сообщение
 * проверяется по источнику/origin (в bridge.js), маркеру, каналу, белому
 * списку методов/событий и форме параметров. Валидаторы собирают новые
 * объекты только из известных полей: лишние поля и прототипы отбрасываются,
 * OAuth-токен через мост не передаётся никогда.
 */
import { audioUrl } from '../../inject/vendor/core.js';
import { normalizeArtistName } from '../../inject/settings.js';

export const BRIDGE_MARK = 'yunex-bridge-v1';
export const CHANNEL_RE = /^[a-f0-9]{16,64}$/i;
export const ID_RE = /^\d{1,20}$/;
export const MAX_RECORDS = 2000;
export const MAX_EXCLUSIONS = 500;
export const MAX_ADDED_IDS = 5000;
export const MAX_OVERRIDES = 5000;

const DEFAULT_TIMEOUT = 10_000;
const TIMEOUTS = {
  hello: 4000,
  'catalog.refresh': 60_000,
  'playlist.addTrack': 240_000,
  'playlist.removeTrack': 120_000,
  'playlist.clearAll': 240_000,
  'playlist.sync': 60_000,
  'native.play': 15_000,
  'native.reload': 15_000,
};

const ok = (value) => ({ ok: true, value });
const fail = (error) => ({ ok: false, error });

export function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) return true;
  // В Firefox content script объекты из мира страницы приходят через Xray:
  // их прототип — Object.prototype страницы, а не песочницы. Классовые
  // экземпляры (Date, Map, пользовательские классы) так не проходят.
  try {
    if (
      proto &&
      typeof proto === 'object' &&
      !Array.isArray(proto) &&
      Object.getPrototypeOf(proto) === null
    ) {
      return Object.prototype.toString.call(v) === '[object Object]';
    }
  } catch {
    /* недоступный прототип — не плоский объект */
  }
  return false;
}

export function cleanChannel(v) {
  return typeof v === 'string' && CHANNEL_RE.test(v) ? v : null;
}

export function cleanId(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) v = String(v);
  return typeof v === 'string' && ID_RE.test(v) ? v : null;
}

function cleanText(v, max) {
  return typeof v === 'string'
    ? v
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

function finiteNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** @param {any} v */
export function cleanRecord(v) {
  if (!isPlainObject(v)) return null;
  const id = cleanId(v.id);
  if (!id) return null;
  const duration = Number(v.durationMs);
  return {
    id,
    title: cleanText(v.title, 200),
    artists: cleanText(v.artists, 200),
    synthetic: v.synthetic === true,
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : 0,
  };
}

/** Снимок настроек для передачи MAIN-миру (без служебных полей). */
export function settingsSnapshot(settings) {
  const all = settings.all();
  const ex = settings.exclusions ? settings.exclusions() : { tracks: [], artists: [] };
  return cleanSettingsSnapshot({
    enabled: all.enabled === true,
    mirrors: all.mirrors === true,
    badges: all.badges === true,
    downloads: all.downloads === true,
    excludedTracks: ex.tracks,
    excludedArtists: ex.artists,
  });
}

export function cleanSettingsSnapshot(v) {
  if (!isPlainObject(v)) return null;
  const excludedTracks = [];
  const seenTracks = new Set();
  if (Array.isArray(v.excludedTracks)) {
    for (const item of v.excludedTracks) {
      const id = cleanId(item);
      if (!id || seenTracks.has(id)) continue;
      seenTracks.add(id);
      excludedTracks.push(id);
      if (excludedTracks.length >= MAX_EXCLUSIONS) break;
    }
  }
  const excludedArtists = [];
  const seenArtists = new Set();
  if (Array.isArray(v.excludedArtists)) {
    for (const item of v.excludedArtists) {
      const name = normalizeArtistName(item);
      if (!name || seenArtists.has(name)) continue;
      seenArtists.add(name);
      excludedArtists.push(name);
      if (excludedArtists.length >= MAX_EXCLUSIONS) break;
    }
  }
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : true,
    mirrors: typeof v.mirrors === 'boolean' ? v.mirrors : false,
    badges: typeof v.badges === 'boolean' ? v.badges : true,
    downloads: typeof v.downloads === 'boolean' ? v.downloads : false,
    excludedTracks,
    excludedArtists,
  };
}

export function cleanCatalogState(v) {
  if (!isPlainObject(v)) return null;
  const sources = {};
  if (isPlainObject(v.sources)) {
    for (const [key, st] of Object.entries(v.sources).slice(0, 20)) {
      if (typeof key !== 'string' || key.length > 40 || !isPlainObject(st)) continue;
      sources[key] = {
        updated: Math.max(0, Math.trunc(finiteNumber(st.updated, 0, 1e15, 0))),
        failures: Math.max(0, Math.trunc(finiteNumber(st.failures, 0, 1e6, 0))),
      };
    }
  }
  const own = cleanText(v.ownState, 20);
  return {
    ok: true,
    count: Math.max(0, Math.trunc(finiteNumber(v.count, 0, 1e9, 0))),
    restored: Math.max(0, Math.trunc(finiteNumber(v.restored, 0, 1e9, 0))),
    updated: Math.max(0, Math.trunc(finiteNumber(v.updated, 0, 1e15, 0))),
    error: cleanText(v.error, 300),
    ownState: ['ready', 'partial', 'cached', 'unavailable'].includes(own) ? own : 'unavailable',
    sources,
  };
}

export function cleanPlaylistSnapshot(v) {
  if (!isPlainObject(v)) return null;
  const ids = [];
  const seen = new Set();
  if (Array.isArray(v.ids)) {
    for (const item of v.ids) {
      const id = cleanId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= MAX_ADDED_IDS) break;
    }
  }
  return {
    uid: Math.max(0, Math.trunc(finiteNumber(v.uid, 0, 1e15, 0))),
    kind: cleanText(v.kind, 64),
    cover: v.cover === true,
    title: cleanText(v.title, 100) || 'Yunex Uncensored',
    added: Math.max(0, Math.trunc(finiteNumber(v.added, 0, 1e6, 0))),
    ids,
  };
}

export function cleanNativeState(v) {
  if (v === null || v === undefined) return null;
  if (!isPlainObject(v)) return null;
  return {
    status: cleanText(v.status, 40),
    playing: v.playing === true,
    id: cleanId(v.id) || '',
    title: cleanText(v.title, 200),
    artists: cleanText(v.artists, 200),
    position: finiteNumber(v.position, 0, 1e9, 0),
    duration: finiteNumber(v.duration, 0, 1e9, 0),
    volume: finiteNumber(v.volume, 0, 1, 1),
  };
}

export function cleanOverrides(v) {
  const out = {};
  if (!isPlainObject(v)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(v)) {
    const id = cleanId(key);
    if (!id || typeof value !== 'boolean') continue;
    out[id] = value;
    count++;
    if (count >= MAX_OVERRIDES) break;
  }
  return out;
}

function cleanAudioUrlParam(v) {
  if (typeof v !== 'string' || v.length > 4096) return null;
  return audioUrl(v) ? v : null;
}

function noParams(p) {
  if (p === undefined || p === null) return ok({});
  if (!isPlainObject(p)) return fail('Некорректные параметры');
  return ok({});
}

function idParams(p) {
  if (!isPlainObject(p)) return fail('Некорректные параметры');
  const id = cleanId(p.id);
  if (!id) return fail('Некорректный ID трека');
  return ok({ id });
}

function settingsParams(p) {
  if (!isPlainObject(p)) return fail('Некорректные параметры');
  const settings = cleanSettingsSnapshot(p.settings);
  if (!settings) return fail('Некорректные настройки');
  return ok({ settings });
}

const REQUEST_VALIDATORS = Object.freeze({
  hello: settingsParams,
  'settings.apply': settingsParams,
  'catalog.search': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    if (typeof p.query !== 'string' || p.query.length > 320) return fail('Некорректный запрос');
    const offset = Math.max(0, Math.trunc(finiteNumber(p.offset, 0, 1e9, 0)));
    const limit = Math.min(100, Math.max(1, Math.trunc(finiteNumber(p.limit, 1, 100, 50))));
    return ok({ query: p.query, offset, limit });
  },
  'catalog.refresh': noParams,
  'catalog.url': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const id = cleanId(p.id);
    if (!id) return fail('Некорректный ID трека');
    return ok({ id, force: p.force === true });
  },
  'catalog.lookup': idParams,
  'native.play': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    if (!Array.isArray(p.list) || !p.list.length || p.list.length > MAX_RECORDS)
      return fail('Некорректный список треков');
    const list = [];
    for (const item of p.list) {
      const rec = cleanRecord(item);
      if (!rec) return fail('Некорректная запись трека');
      list.push(rec);
    }
    const index = Math.trunc(finiteNumber(p.index, 0, list.length - 1, 0));
    return ok({ list, index });
  },
  'native.toggle': noParams,
  'native.pause': noParams,
  'native.seek': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const seconds = Number(p.seconds);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 1e6)
      return fail('Некорректная позиция');
    return ok({ seconds });
  },
  'native.volume': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const value = Number(p.value);
    if (!Number.isFinite(value) || value < 0 || value > 1) return fail('Некорректная громкость');
    return ok({ value });
  },
  'native.reload': noParams,
  'fast.prewarm': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const url = cleanAudioUrlParam(p.url);
    return url ? ok({ url }) : fail('Недопустимый адрес аудио');
  },
  'fast.resolve': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const url = cleanAudioUrlParam(p.url);
    return url ? ok({ url }) : fail('Недопустимый адрес аудио');
  },
  'fast.alive': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const url = cleanAudioUrlParam(p.url);
    return url ? ok({ url }) : fail('Недопустимый адрес аудио');
  },
  'player.setOverride': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const id = cleanId(p.id);
    if (!id) return fail('Некорректный ID трека');
    if (p.value !== null && typeof p.value !== 'boolean') return fail('Некорректное значение');
    return ok({ id, value: p.value });
  },
  'playlist.addTrack': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные параметры');
    const record = cleanRecord(p.record);
    if (!record) return fail('Некорректная запись трека');
    return ok({ record });
  },
  'playlist.removeTrack': idParams,
  'playlist.sync': (p) => {
    if (!isPlainObject(p) && p !== undefined && p !== null) return fail('Некорректные параметры');
    return ok({ force: isPlainObject(p) && p.force === true });
  },
  'playlist.clearAll': noParams,
  'censor.refresh': noParams,
});

const EVENT_VALIDATORS = Object.freeze({
  'catalog.changed': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные данные каталога');
    const state = cleanCatalogState(p.state);
    return state ? ok({ state }) : fail('Некорректные данные каталога');
  },
  'playlist.changed': (p) => {
    const snapshot = cleanPlaylistSnapshot(p);
    return snapshot ? ok(snapshot) : fail('Некорректные данные плейлиста');
  },
  'native.state': (p) => {
    if (p === null) return ok(null);
    const state = cleanNativeState(p);
    return state ? ok(state) : fail('Некорректное состояние плеера');
  },
  'player.changed': (p) => {
    if (!isPlainObject(p)) return fail('Некорректные данные плеера');
    return ok({ overrides: cleanOverrides(p.overrides) });
  },
  toast: (p) => {
    if (!isPlainObject(p)) return fail('Некорректное уведомление');
    const text = cleanText(p.text, 300);
    return text ? ok({ text, error: p.error === true }) : fail('Пустое уведомление');
  },
});

export const METHODS = Object.freeze(Object.keys(REQUEST_VALIDATORS));
export const EVENTS = Object.freeze(Object.keys(EVENT_VALIDATORS));

export function requestTimeout(method) {
  return Object.prototype.hasOwnProperty.call(TIMEOUTS, method)
    ? TIMEOUTS[method]
    : DEFAULT_TIMEOUT;
}

function validateMethodParams(method, params) {
  if (typeof method !== 'string') return fail('Некорректный метод');
  if (!Object.prototype.hasOwnProperty.call(REQUEST_VALIDATORS, method))
    return fail('Неизвестный метод');
  return REQUEST_VALIDATORS[method](params);
}

/** Исходящий запрос клиента: нормализует параметры перед отправкой. */
export function validateOutgoingRequest(data) {
  if (!isPlainObject(data) || data.mark !== BRIDGE_MARK || data.dir !== 'req')
    return fail('Некорректный конверт');
  const channel = cleanChannel(data.channel);
  if (!channel) return fail('Некорректный канал');
  if (!Number.isInteger(data.id) || data.id <= 0) return fail('Некорректный id');
  const checked = validateMethodParams(data.method, data.params);
  if (!checked.ok) return checked;
  return ok({
    mark: BRIDGE_MARK,
    channel,
    dir: 'req',
    id: data.id,
    method: data.method,
    params: checked.value,
  });
}

/** Входящий запрос на стороне MAIN: полная проверка конверта и параметров. */
export function parseRequest(data) {
  if (!isPlainObject(data) || data.mark !== BRIDGE_MARK || data.dir !== 'req')
    return fail('Некорректный конверт');
  const channel = cleanChannel(data.channel);
  if (!channel) return fail('Некорректный канал');
  if (!Number.isInteger(data.id) || data.id <= 0) return fail('Некорректный id');
  const reply = { channel, id: data.id };
  const checked = validateMethodParams(data.method, data.params);
  if (!checked.ok) return { ok: false, error: checked.error, reply };
  return ok({ channel, id: data.id, method: data.method, params: checked.value });
}

/** Входящее событие на стороне ISOLATED. */
export function parseEvent(data) {
  if (!isPlainObject(data) || data.mark !== BRIDGE_MARK || data.dir !== 'evt')
    return fail('Некорректный конверт');
  const channel = cleanChannel(data.channel);
  if (!channel) return fail('Некорректный канал');
  if (
    typeof data.event !== 'string' ||
    !Object.prototype.hasOwnProperty.call(EVENT_VALIDATORS, data.event)
  )
    return fail('Неизвестное событие');
  const checked = EVENT_VALIDATORS[data.event](data.data);
  if (!checked.ok) return fail(checked.error);
  return ok({ channel, event: data.event, data: checked.value });
}

/** Исходящее событие MAIN: нормализует payload. */
export function validateOutgoingEvent(data) {
  if (!isPlainObject(data) || data.mark !== BRIDGE_MARK || data.dir !== 'evt')
    return fail('Некорректный конверт');
  const channel = cleanChannel(data.channel);
  if (!channel) return fail('Некорректный канал');
  if (
    typeof data.event !== 'string' ||
    !Object.prototype.hasOwnProperty.call(EVENT_VALIDATORS, data.event)
  )
    return fail('Неизвестное событие');
  const checked = EVENT_VALIDATORS[data.event](data.data);
  if (!checked.ok) return fail(checked.error);
  return ok({
    mark: BRIDGE_MARK,
    channel,
    dir: 'evt',
    event: data.event,
    data: checked.value,
  });
}

const INVALID = Symbol('invalid');
const MIRROR_RE =
  /^https:\/\/(?:raw\.githubusercontent\.com|gh-proxy\.com|gh-proxy\.org|ghfast\.top|testingcf\.jsdelivr\.net)\/[^\s]{1,2000}$/;

function cleanCounter(v) {
  return Math.max(0, Math.trunc(finiteNumber(v, 0, 1e9, 0)));
}

function cleanAudioResult(v) {
  if (typeof v !== 'string' || v.length > 2048) return null;
  if (audioUrl(v) || MIRROR_RE.test(v)) return v;
  return null;
}

function cleanSearchResponse(v) {
  if (!isPlainObject(v) || typeof v.ok !== 'boolean') return INVALID;
  const results = [];
  if (Array.isArray(v.results)) {
    for (const item of v.results.slice(0, 100)) {
      const rec = cleanRecord(item);
      if (rec) results.push(rec);
    }
  }
  const lookups = {};
  if (isPlainObject(v.lookups)) {
    for (const [key, value] of Object.entries(v.lookups).slice(0, 100)) {
      const id = cleanId(key);
      if (!id) continue;
      lookups[id] = { originalId: isPlainObject(value) ? cleanId(value.originalId) : null };
    }
  }
  const out = {
    ok: v.ok,
    total: cleanCounter(v.total),
    offset: cleanCounter(v.offset),
    results,
    lookups,
  };
  if (v.enabled === false) out.enabled = false;
  if (typeof v.error === 'string' && v.error) out.error = cleanText(v.error, 300);
  return out;
}

function cleanPlaylistOp(v) {
  if (!isPlainObject(v) || typeof v.ok !== 'boolean') return INVALID;
  const out = { ok: v.ok };
  if (typeof v.error === 'string' && v.error) out.error = cleanText(v.error, 300);
  for (const key of ['duplicate', 'alreadyRemoved', 'aborted']) {
    if (typeof v[key] === 'boolean') out[key] = v[key];
  }
  for (const key of ['removed', 'trackId']) out[key] = v[key];
  if (typeof v.playlistKind === 'string') out.playlistKind = cleanText(v.playlistKind, 64);
  if (typeof v.removed === 'number') out.removed = cleanCounter(v.removed);
  else delete out.removed;
  if (typeof v.trackId !== 'string') delete out.trackId;
  else out.trackId = cleanText(v.trackId, 40);
  return out;
}

/** Строгая проверка результата ответа MAIN по методу запроса. */
const RESPONSE_VALIDATORS = Object.freeze({
  hello: (v) => {
    if (!isPlainObject(v) || v.ok !== true) return INVALID;
    const catalog = cleanCatalogState(v.catalog);
    const playlist = cleanPlaylistSnapshot(v.playlist);
    if (!catalog || !playlist) return INVALID;
    return {
      ok: true,
      catalog,
      playlist,
      overrides: cleanOverrides(v.overrides),
      nativeState: cleanNativeState(v.nativeState),
    };
  },
  'settings.apply': (v) => (isPlainObject(v) && v.ok === true ? { ok: true } : INVALID),
  'catalog.search': cleanSearchResponse,
  'catalog.lookup': (v) => {
    if (!isPlainObject(v) || typeof v.ok !== 'boolean') return INVALID;
    return { ok: v.ok, record: cleanRecord(v.record), originalId: cleanId(v.originalId) };
  },
  'catalog.url': (v) => (v === null || v === undefined ? null : audioUrl(v) ? v : null),
  'catalog.refresh': (v) => {
    if (!isPlainObject(v) || v.ok !== true) return INVALID;
    const state = cleanCatalogState(v.state);
    return state ? { ok: true, state } : INVALID;
  },
  'native.play': (v) => {
    if (!isPlainObject(v) || typeof v.ok !== 'boolean') return INVALID;
    const out = { ok: v.ok };
    if (typeof v.error === 'string' && v.error) out.error = cleanText(v.error, 300);
    return out;
  },
  'native.toggle': (v) => (typeof v === 'boolean' ? v : INVALID),
  'native.reload': (v) => (typeof v === 'boolean' ? v : INVALID),
  'native.pause': (v) => (v === true ? true : INVALID),
  'native.seek': (v) => (v === true ? true : INVALID),
  'native.volume': (v) => (v === true ? true : INVALID),
  'fast.prewarm': (v) => (v === true ? true : INVALID),
  'fast.alive': (v) => (v === true || v === false || v === null ? v : INVALID),
  'fast.resolve': cleanAudioResult,
  'player.setOverride': (v) => {
    if (!isPlainObject(v) || typeof v.ok !== 'boolean') return INVALID;
    return {
      ok: v.ok,
      override: v.override === true || v.override === false ? v.override : null,
    };
  },
  'playlist.addTrack': cleanPlaylistOp,
  'playlist.removeTrack': cleanPlaylistOp,
  'playlist.clearAll': cleanPlaylistOp,
  'playlist.sync': (v) => cleanPlaylistSnapshot(v),
  'censor.refresh': (v) => (v === true ? true : INVALID),
});

export function parseResponse(data, channel, method) {
  if (
    !isPlainObject(data) ||
    data.mark !== BRIDGE_MARK ||
    data.dir !== 'res' ||
    data.channel !== channel
  )
    return fail('Некорректный ответ');
  if (!Number.isInteger(data.id) || data.id <= 0) return fail('Некорректный id ответа');
  if (data.ok === true) {
    const validator = Object.prototype.hasOwnProperty.call(RESPONSE_VALIDATORS, method)
      ? RESPONSE_VALIDATORS[method]
      : null;
    if (!validator) return fail('Неизвестный метод ответа');
    const result = validator(data.result);
    if (result === INVALID) return fail('Некорректный ответ');
    return ok({ id: data.id, ok: true, result });
  }
  if (data.ok === false)
    return ok({ id: data.id, ok: false, error: cleanText(data.error, 300) || 'Ошибка моста' });
  return fail('Некорректный статус ответа');
}
