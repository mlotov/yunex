/* Плейлист «Yunex Uncensored».
 *
 * Восстановленные версии треков живут только во внешней базе, поэтому в
 * Яндекс Музыке их можно хранить лишь как загруженные пользователем файлы
 * (UGC). Сценарий:
 *   1) найти uid и сохранённый kind плейлиста;
 *   2) при необходимости создать плейлист и поставить обложку Yunex;
 *   3) получить адрес загрузки, отдать файл и дождаться обработки.
 *
 * Всё выполняется в странице клиента: cookie авторизации уже на месте, а
 * временные файлы на диск не пишутся вовсе — аудио идёт из памяти в FormData.
 */
import { audioUrl } from './vendor/core.js';
import { normalizeArtistName } from './settings.js';

const API = 'https://api.music.yandex.ru';
const STATE_KEY = 'ymu:uncensored:playlist:v1';
const ADDED_KEY = 'ymu:uncensored:added:v1';
const STATE_PREFIX = 'ymu:uncensored:playlist:v2:';
const ADDED_PREFIX = 'ymu:uncensored:added:v2:';
const stateKey = (uid) => STATE_PREFIX + String(uid);
const addedKey = (uid) => ADDED_PREFIX + String(uid);
const TITLE = 'Yunex Uncensored';
const MAX_FILE = 120 * 1024 * 1024;
/** Потолок загрузки файла для upload: зависшее зеркало не должно вешать очередь. */
const DOWNLOAD_TIMEOUT_MS = 180 * 1000;
const ADDED_TTL = 30 * 24 * 60 * 60 * 1000;

/** @typedef {{uid: number, kind: string, cover: boolean, updated: number}} PlaylistState */

function readJson(storage, key) {
  try {
    const value = JSON.parse(storage?.getItem(key) || 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function parseUid(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }
  if (typeof value !== 'string') return 0;
  const text = value.trim();
  if (!/^\d{1,20}$/.test(text)) return 0;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** Значение UID из строки клиента: обёртка `{value: …}`, JSON-строка или число. */
function parseUidValue(raw) {
  if (!raw) return 0;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = raw;
  }
  const value =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.value : parsed;
  return parseUid(value);
}

/** Cookie клиента по имени (значение может быть percent-encoded JSON). */
function cookieValue(doc, name) {
  let cookie;
  try {
    cookie = doc?.cookie || '';
  } catch {
    return '';
  }
  for (const part of String(cookie).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return '';
}

/**
 * Текущий клиент хранит UID аккаунта в cookie `ymUid` (`containerStorage`
 * пишет туда `{value: uid}`), а не в localStorage.
 */
function uidFromCookie(doc) {
  return parseUidValue(cookieValue(doc, 'ymUid'));
}

function uidFromStorage(storage) {
  for (const key of ['ymUid', '_ym_uid']) {
    let raw;
    try {
      raw = storage?.getItem(key);
    } catch {
      continue;
    }
    const uid = parseUidValue(raw);
    if (uid) return uid;
  }
  return 0;
}

function safeName(record) {
  const artist = String(record?.artists || 'Yunex')
    .split(',')[0]
    .trim();
  const title = String(record?.title || record?.id || 'track').trim();
  const base = `${artist} — ${title}`
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return `${base || 'Yunex track'}.mp3`;
}

function errorText(value) {
  if (!value) return 'Неизвестная ошибка';
  if (typeof value === 'string') return value;
  return String(value.message || value.error || value.name || JSON.stringify(value)).slice(0, 300);
}

/**
 * @param {{catalog: any, storage?: Storage, fetchImpl?: typeof fetch,
 *   document?: Document, saveExternal?: (state: PlaylistState) => void,
 *   log?: (...args: any[]) => void}} options
 */
export function createPlaylist(options) {
  const catalog = options.catalog;
  const storage = options.storage ?? globalThis.localStorage;
  const doc = options.document ?? globalThis.document;
  const fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const saveExternal = options.saveExternal ?? (() => {});
  const log = options.log ?? (() => {});

  let loadedUid = currentUid();
  /** @type {PlaylistState|null} */
  let state = restoreStateFor(loadedUid);
  let queue = Promise.resolve();
  let verifiedAt = 0;
  // Проверка «плейлист ещё существует» — лёгкий запрос списка плейлистов,
  // поэтому её можно делать часто: ручное удаление в клиенте замечается
  // почти сразу, а не через минуту.
  const VERIFY_TTL = 10 * 1000;
  let syncing = false;
  /** @type {Set<(reason: string) => void>} */
  const listeners = new Set();

  // Кэш addedMap: раньше каждый has()/status() перечитывал и перепарсивал
  // весь JSON из localStorage (has() дёргается на каждую строку списка).
  // Ключ кэша — исходная строка из стораджа: чужие изменения заметны сразу.
  let addedCacheRaw = null;
  /** @type {Record<string, {ts: number, trackId: string, name: string}>|null} */
  let addedCacheMap = null;

  /** Подписка на смену самого плейлиста (создан/удалён/сменился аккаунт). */
  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function notify(reason = 'changed') {
    for (const fn of listeners) {
      try {
        fn(reason);
      } catch {
        /* подписчик не должен ломать состояние плейлиста */
      }
    }
  }

  function readSavedState(key, uid) {
    const saved = readJson(storage, key);
    if (!saved) return null;
    const savedUid = Number(saved.uid) || 0;
    const kind = saved.kind == null ? '' : String(saved.kind);
    if (!savedUid || savedUid !== uid || !kind) return null;
    return { uid, kind, cover: saved.cover === true, updated: Number(saved.updated) || 0 };
  }

  /** Состояние аккаунта: сначала собственный ключ v2, затем совместимый v1. */
  function restoreStateFor(uid) {
    if (!uid) return null;
    return readSavedState(stateKey(uid), uid) || readSavedState(STATE_KEY, uid);
  }

  /**
   * Переключает активное состояние при смене аккаунта в localStorage.
   * Чужой kind/отметки никогда не остаются в текущем представлении.
   */
  function ensureAccount() {
    const uid = currentUid();
    if (uid === loadedUid) return uid;
    loadedUid = uid;
    state = uid ? restoreStateFor(uid) : null;
    verifiedAt = 0;
    addedCacheRaw = null;
    addedCacheMap = null;
    tracksCache.at = 0;
    return uid;
  }

  function persist(next) {
    const normalized = {
      uid: Number(next?.uid) || 0,
      kind: next?.kind == null ? '' : String(next.kind),
      cover: next?.cover === true,
      updated: Date.now(),
    };
    if (!normalized.uid || !normalized.kind) return;
    const active = normalized.uid === loadedUid;
    const before = active && state ? state.uid + ':' + state.kind : '';
    if (active) {
      state = normalized;
      verifiedAt = Date.now();
    }
    try {
      storage?.setItem(stateKey(normalized.uid), JSON.stringify(normalized));
    } catch {
      /* приватный режим: состояние проживёт до перезапуска */
    }
    if (active) {
      // Совместимое зеркало v1: по нему мигрируют старые установки и его
      // проверяют существующие тесты. Источник истины — ключ v2 с UID.
      try {
        storage?.setItem(STATE_KEY, JSON.stringify(normalized));
      } catch {
        /* приватный режим */
      }
      try {
        saveExternal(normalized);
      } catch {
        /* мост в приложение необязателен */
      }
      log('playlist state', normalized.uid, normalized.kind);
      if (before !== normalized.uid + ':' + normalized.kind) notify();
    }
  }

  function clearState(reason = '', targetUid = 0) {
    const uid = Number(targetUid) || state?.uid || loadedUid || 0;
    if (!uid) return;
    const prev = state && state.uid === uid ? state : null;
    const legacy = readJson(storage, STATE_KEY);
    const legacyOurs = !!legacy && (Number(legacy.uid) || 0) === uid;
    let hadOwn;
    try {
      hadOwn = storage?.getItem(stateKey(uid)) != null;
    } catch {
      hadOwn = false;
    }
    if (!prev && !legacyOurs && !hadOwn) return;
    if (loadedUid === uid) {
      state = null;
      verifiedAt = 0;
    }
    try {
      storage?.removeItem(stateKey(uid));
      if (legacyOurs) storage?.removeItem(STATE_KEY);
    } catch {
      /* не критично */
    }
    // Метки "уже добавлен" привязаны к конкретному плейлисту этого UID.
    clearAddedMarks(uid);
    if (legacyOurs) {
      try {
        storage?.removeItem(ADDED_KEY);
      } catch {
        /* не критично */
      }
    }
    if (loadedUid === uid) {
      try {
        saveExternal({ uid: 0, kind: '', cover: false, updated: Date.now() });
      } catch {
        /* необязательно */
      }
    }
    log('playlist state cleared', reason, uid, prev?.kind || '');
    notify('removed');
  }

  /** Состояние из приложения (Tauri) имеет приоритет над localStorage. */
  function applyExternal(value) {
    const uid = Number(value?.uid) || 0;
    const kind = value?.kind == null ? '' : String(value.kind);
    if (!uid || !kind) return;
    if (uid !== ensureAccount()) return;
    if (state && state.uid === uid && state.kind === kind) return;
    persist({ uid, kind, cover: !!value.cover, updated: Number(value.updated) || Date.now() });
  }

  function currentUid() {
    return uidFromCookie(doc) || uidFromStorage(storage);
  }

  async function api(path, init) {
    let res;
    try {
      res = await fetchImpl(API + path, {
        credentials: 'include',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        ...init,
      });
    } catch (e) {
      throw new Error(`Нет связи с API Яндекс Музыки: ${errorText(e)}`, { cause: e });
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* ответ не JSON — тело не нужно */
    }
    if (!res.ok) {
      const err = /** @type {Error & {status?: number}} */ (
        new Error(
          res.status === 401
            ? 'Нужно войти в аккаунт Яндекс Музыки'
            : `Яндекс Музыка ответила ${res.status}`,
        )
      );
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** Обложка: рисуем фирменные волны Yunex прямо на canvas. */
  async function coverBlob() {
    const canvas = doc.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#0c0c0c';
    ctx.fillRect(0, 0, 512, 512);
    const bars = [140, 220, 320, 170, 280, 120];
    const gap = 26;
    const width = 34;
    const total = bars.length * width + (bars.length - 1) * gap;
    let x = (512 - total) / 2;
    for (const height of bars) {
      const grad = ctx.createLinearGradient(0, 256 - height / 2, 0, 256 + height / 2);
      grad.addColorStop(0, '#ffe033');
      grad.addColorStop(1, '#ffcc00');
      ctx.fillStyle = grad;
      const r = width / 2;
      const y = 256 - height / 2;
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + width, y, x + width, y + height, r);
      ctx.arcTo(x + width, y + height, x, y + height, r);
      ctx.arcTo(x, y + height, x, y, r);
      ctx.arcTo(x, y, x + width, y, r);
      ctx.closePath();
      ctx.fill();
      x += width + gap;
    }
    ctx.fillStyle = '#ffcc00';
    ctx.font = '600 42px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Yunex', 256, 448);
    return new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), 'image/png');
      } catch {
        resolve(null);
      }
    });
  }

  async function uploadCover(uid, kind) {
    try {
      const blob = await coverBlob();
      if (!blob || typeof FormData !== 'function') return false;
      // Клиент принимает multipart с полем file; на всякий случай пробуем image.
      for (const field of ['file', 'image']) {
        try {
          const form = new FormData();
          form.append(field, blob, 'yunex-cover.png');
          await api(`/users/${uid}/playlists/${kind}/cover/upload`, { method: 'POST', body: form });
          return true;
        } catch (e) {
          log('cover upload failed', field, errorText(e));
        }
      }
    } catch (e) {
      // Обложка необязательна: без canvas в среде плейлист всё равно создаётся.
      log('cover render failed', errorText(e));
    }
    return false;
  }

  async function createPlaylist(uid) {
    // visibility обязателен: без него API отвечает 400. Держим плейлист
    // приватным — это личная коллекция восстановленных версий.
    const query = new URLSearchParams({
      title: TITLE,
      description: 'Восстановленные версии треков, добавленные Yunex',
      visibility: 'private',
    });
    const data = await api(`/users/${uid}/playlists/create?${query}`, { method: 'POST' });
    const playlist = data?.result || data;
    const kind = playlist?.kind == null ? '' : String(playlist.kind);
    if (!kind) throw new Error('Яндекс Музыка не вернула ID нового плейлиста');
    const next = { uid, kind, cover: false, updated: Date.now() };
    persist(next);
    log('playlist created', uid, kind);
    if (await uploadCover(uid, kind)) persist({ ...next, cover: true });
    return kind;
  }

  /**
   * Ищет уже существующий плейлист по названию. Возвращает три состояния:
   * найден (`found` + kind), подтверждённо отсутствует (`missing`) или
   * проверить не удалось (`unknown` + понятная ошибка). Создавать плейлист
   * можно только после `missing`: 5xx/429/сеть/битый ответ не доказывают,
   * что плейлиста нет.
   */
  async function findExisting(uid) {
    let data;
    try {
      data = await api(`/users/${uid}/playlists/list`);
    } catch (e) {
      log('playlist lookup failed', errorText(e));
      return { status: 'unknown', error: errorText(e) };
    }
    const list = Array.isArray(data?.result) ? data.result : null;
    if (!list) {
      log('playlist lookup malformed');
      return {
        status: 'unknown',
        error: 'Яндекс Музыка вернула некорректный список плейлистов — повторите попытку',
      };
    }
    const wanted = TITLE.toLowerCase();
    const matches = list.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        String(item.title || '')
          .trim()
          .toLowerCase() === wanted,
    );
    if (!matches.length) return { status: 'missing' };
    const match = matches.find(
      (item) =>
        item.kind != null && typeof item.kind !== 'object' && String(item.kind).trim() !== '',
    );
    if (!match) {
      return {
        status: 'unknown',
        error: 'В списке плейлистов нет ID подходящего плейлиста — повторите попытку',
      };
    }
    const kind = String(match.kind);
    const hasCover = match.cover?.custom === true;
    persist({ uid, kind, cover: hasCover, updated: Date.now() });
    // У плейлиста со стандартной обложкой ставим фирменную (только если
    // аккаунт всё ещё тот же: фоновая операция не должна менять чужой UI).
    if (
      !hasCover &&
      currentUid() === uid &&
      state?.uid === uid &&
      state.kind === kind &&
      (await uploadCover(uid, kind))
    ) {
      persist({ uid, kind, cover: true, updated: Date.now() });
    }
    log('playlist found', uid, kind);
    return { status: 'found', kind };
  }

  /**
   * Существует ли плейлист. Читаем список плейлистов (он компактный), а не
   * сам плейлист с треками: проверка выполняется регулярно.
   */
  async function exists(uid, kind) {
    try {
      const data = await api(`/users/${uid}/playlists/list`);
      const list = Array.isArray(data?.result) ? data.result : null;
      if (!list) return null;
      const wanted = String(kind);
      return list.some((item) => String(item?.kind ?? '') === wanted);
    } catch {
      return null; // временная ошибка сети/авторизации — не удаляем состояние
    }
  }

  /**
   * Проверяет, что сохранённый плейлист всё ещё существует на сервере.
   * При ручном удалении плейлиста в Яндекс Музыке локальное состояние
   * становится мусорным (например kind=1005) — его нужно сбросить.
   */
  async function sync(force = false) {
    const uid = ensureAccount();
    if (!uid || !state?.kind) return status();
    if (!force && Date.now() - verifiedAt < VERIFY_TTL) return status();
    // Один запрос за раз: таймер и открытие панели могут совпасть.
    if (syncing) return status();
    syncing = true;
    try {
      const kind = state.kind;
      const ok = await exists(uid, kind);
      if (currentUid() !== uid) {
        ensureAccount();
        return status();
      }
      // Пока шёл запрос, состояние могло измениться (другой аккаунт/плейлист).
      if (state?.kind !== kind || state?.uid !== uid) return status();
      if (ok === false) clearState('deleted-remotely', uid);
      else if (ok === true) verifiedAt = Date.now();
    } finally {
      syncing = false;
    }
    return status();
  }

  /** Гарантирует существование плейлиста; возвращает его kind. */
  async function ensure(force = false) {
    const uid = ensureAccount();
    if (!uid) throw new Error('Не удалось определить аккаунт Яндекс Музыки');
    const st = state && state.uid === uid ? state : null;

    if (!force && st?.kind) {
      // Даже с сохранённым kind проверяем реальность плейлиста (TTL/ручное удаление).
      if (Date.now() - verifiedAt >= VERIFY_TTL) {
        const ok = await exists(uid, st.kind);
        if (currentUid() !== uid) {
          ensureAccount();
          throw new Error('Аккаунт сменился — повторите добавление');
        }
        if (ok === false) {
          clearState('deleted-remotely', uid);
        } else if (ok === true) {
          verifiedAt = Date.now();
          return st.kind;
        } else {
          // Не удалось проверить (сеть/401) — используем кэш, но не помечаем свежим.
          return st.kind;
        }
      } else {
        return st.kind;
      }
    }

    const existing = await findExisting(uid);
    if (currentUid() !== uid) {
      ensureAccount();
      throw new Error('Аккаунт сменился — повторите добавление');
    }
    if (existing.status === 'found') return existing.kind;
    if (existing.status === 'unknown') {
      const cached = state && state.uid === uid && state.kind ? state.kind : '';
      if (cached && !force) return cached;
      throw new Error(existing.error || 'Не удалось проверить список плейлистов — повторите');
    }
    const kind = await createPlaylist(uid);
    if (currentUid() !== uid) {
      ensureAccount();
      throw new Error('Аккаунт сменился — повторите добавление');
    }
    return kind;
  }

  /**
   * Старые глобальные отметки переносим только когда сохранённое состояние
   * явно принадлежит текущему UID. После переноса legacy-ключ удаляется,
   * чтобы следующий аккаунт не получил чужие отметки.
   */
  function migrateLegacyAdded(uid) {
    let own;
    try {
      own = storage?.getItem(addedKey(uid)) ?? null;
    } catch {
      own = null;
    }
    if (own != null) return own;
    // v2-состояние этого UID тоже явно подтверждает принадлежность отметок.
    const ownState = readJson(storage, stateKey(uid));
    let owner = Number(ownState?.uid) || 0;
    let hasState = !!ownState && owner === uid && String(ownState.kind || '');
    if (!hasState) {
      const legacyState = readJson(storage, STATE_KEY);
      owner = Number(legacyState?.uid) || 0;
      hasState = !!legacyState && owner === uid && String(legacyState.kind || '');
    }
    if (!hasState) return null;
    let legacy;
    try {
      legacy = storage?.getItem(ADDED_KEY) ?? null;
    } catch {
      legacy = null;
    }
    if (legacy == null) return null;
    try {
      storage?.setItem(addedKey(uid), legacy);
    } catch {
      /* хранилище недоступно для записи — прочитаем legacy как есть */
    }
    let copied;
    try {
      copied = storage?.getItem(addedKey(uid)) ?? null;
    } catch {
      copied = null;
    }
    if (copied != null) {
      try {
        storage?.removeItem(ADDED_KEY);
      } catch {
        /* уже удалено */
      }
      return copied;
    }
    return legacy;
  }

  function addedMap() {
    const uid = ensureAccount();
    let rawText = null;
    if (uid) {
      try {
        rawText = storage?.getItem(addedKey(uid)) ?? null;
        if (rawText == null) rawText = migrateLegacyAdded(uid);
      } catch {
        rawText = null;
      }
    }
    if (addedCacheMap && addedCacheRaw === rawText) return { ...addedCacheMap };
    let raw;
    try {
      const parsed = JSON.parse(rawText || 'null');
      raw = parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      raw = null;
    }
    const now = Date.now();
    /** @type {Record<string, {ts: number, trackId: string, name: string}>} */
    const out = {};
    if (raw) {
      for (const [key, value] of Object.entries(raw)) {
        if (!/^\d{1,20}$/.test(key)) continue;
        // Старый формат: чистый timestamp. Новый: {ts, trackId, name} —
        // ugc-id загрузки и имя файла нужны для удаления и самолечения.
        const rec =
          value && typeof value === 'object'
            ? {
                ts: Number(value.ts) || 0,
                trackId: /^\d{1,20}$/.test(String(value.trackId || ''))
                  ? String(value.trackId)
                  : '',
                name: String(value.name || '').slice(0, 200),
              }
            : { ts: Number(value) || 0, trackId: '', name: '' };
        if (rec.ts && now - rec.ts < ADDED_TTL) out[key] = rec;
      }
    }
    addedCacheRaw = rawText;
    addedCacheMap = out;
    return { ...out };
  }

  function saveAdded(map) {
    const uid = ensureAccount();
    if (!uid) return;
    const text = JSON.stringify(map);
    try {
      storage?.setItem(addedKey(uid), text);
      addedCacheRaw = text;
      addedCacheMap = map;
    } catch {
      /* переполнение не должно ломать добавление */
      addedCacheRaw = null;
      addedCacheMap = null;
    }
  }

  /**
   * @param {string} id
   * @param {{trackId?: string, name?: string}} [meta]
   */
  function markAdded(id, meta = {}) {
    if (!ensureAccount()) return;
    const added = addedMap();
    const prev = added[String(id)];
    added[String(id)] = {
      ts: Date.now(),
      trackId: meta.trackId || prev?.trackId || '',
      name: meta.name || prev?.name || '',
    };
    saveAdded(added);
  }

  function unmarkAdded(id) {
    if (!ensureAccount()) return false;
    const added = addedMap();
    if (!(String(id) in added)) return false;
    delete added[String(id)];
    saveAdded(added);
    return true;
  }

  function addedIds() {
    if (!ensureAccount()) return [];
    return Object.keys(addedMap());
  }

  function alreadyAdded(id) {
    if (!ensureAccount()) return false;
    return !!addedMap()[String(id)];
  }

  /** Сбрасывает локальные отметки только указанного (по умолчанию текущего) аккаунта. */
  function clearAddedMarks(uid = loadedUid) {
    const target = Number(uid) || ensureAccount();
    if (!target) return;
    try {
      storage?.removeItem(addedKey(target));
      const ownState = readJson(storage, stateKey(target));
      const legacyState = readJson(storage, STATE_KEY);
      const legacyOurs =
        (!!ownState && (Number(ownState.uid) || 0) === target) ||
        (!!legacyState && (Number(legacyState.uid) || 0) === target);
      if (legacyOurs) storage?.removeItem(ADDED_KEY);
    } catch {
      /* не критично */
    }
    if (target === loadedUid) {
      addedCacheRaw = null;
      addedCacheMap = null;
    }
  }

  /* ── состав плейлиста на сервере: удаление и самолечение ── */

  /** @type {{at: number, uid: number, kind: string, tracks: any[], revision: number}} */
  let tracksCache = { at: 0, uid: 0, kind: '', tracks: [], revision: 1 };
  const TRACKS_TTL = 30 * 1000;

  async function fetchPlaylist(uid, kind, force = false) {
    if (
      !force &&
      tracksCache.uid === uid &&
      tracksCache.kind === String(kind) &&
      Date.now() - tracksCache.at < TRACKS_TTL
    ) {
      return tracksCache;
    }
    const data = await api(`/users/${uid}/playlists/${encodeURIComponent(kind)}`);
    const root = data?.result && typeof data.result === 'object' ? data.result : data;
    tracksCache = {
      at: Date.now(),
      uid,
      kind: String(kind),
      tracks: Array.isArray(root?.tracks) ? root.tracks : [],
      revision: Number(root?.revision) || 1,
    };
    return tracksCache;
  }

  /** Нормализация для сравнения с составом плейлиста — общая со settings. */
  function normKey(v) {
    return normalizeArtistName(v);
  }

  /**
   * Индекс записи в составе плейлиста: по ugc-id загрузки, затем по имени
   * файла, затем (если сервер отдал названия) по «Артист — Название».
   * Матч по одному названию не используем: чужой трек с тем же именем
   * удалять нельзя. Несколько совпадений — неоднозначно (-2): трек на месте,
   * но какой именно — неизвестно; вызывающие не должны путать это с -1
   * («не найден»). -1 — не найдена (или состав без названий проверить нельзя).
   * @param {any[]} tracks
   * @param {{trackId?: string, name?: string}|undefined} meta
   * @param {any} record
   */
  function entryIndex(tracks, meta, record) {
    if (meta?.trackId) {
      const byId = tracks.findIndex((e) => String(e?.id ?? '') === String(meta.trackId));
      if (byId >= 0) return byId;
    }
    const wanted = new Set();
    if (meta?.name) wanted.add(normKey(String(meta.name).replace(/\.mp3$/i, '')));
    if (record?.title) {
      const artist = String(record.artists || '')
        .split(',')[0]
        .trim();
      if (artist) wanted.add(normKey(`${artist} — ${record.title}`));
    }
    if (!wanted.size) return -1;
    let found = -1;
    for (let i = 0; i < tracks.length; i++) {
      const entry = tracks[i];
      const title = entry?.title ?? entry?.name;
      if (typeof title === 'string' && title && wanted.has(normKey(title))) {
        if (found >= 0) return -2; // неоднозначно: какой из двух — неизвестно
        found = i;
      }
    }
    return found;
  }

  /** Можно ли вообще опознать трек в составе: есть ugc-id/имя или сервер отдал названия. */
  function verifiable(tracks, meta) {
    return !!(
      meta?.trackId ||
      meta?.name ||
      tracks.some((e) => e && typeof e.title === 'string' && e.title)
    );
  }

  /**
   * Сверка локальных отметок с фактическим составом на сервере: трек,
   * удалённый вручную в клиенте, возвращается из состояния «уже добавлен».
   * Вызывается из boot по таймеру; один запрос на TRACKS_TTL.
   */
  async function healAdded() {
    const uid = ensureAccount();
    if (!uid || !state?.kind) return false;
    const kind = state.kind;
    const added = addedMap();
    const ids = Object.keys(added);
    if (!ids.length) return false;
    let fetched;
    try {
      fetched = await fetchPlaylist(uid, kind);
    } catch {
      return false;
    }
    if (currentUid() !== uid) {
      ensureAccount();
      return false;
    }
    if (state?.uid !== uid || state?.kind !== kind) return false;
    let changed = false;
    for (const id of ids) {
      const meta = added[id];
      if (!verifiable(fetched.tracks, meta)) continue;
      // -2 (несколько одинаковых) — трек на месте: отметку не трогаем.
      if (entryIndex(fetched.tracks, meta, catalog?.record?.(id)) === -1) {
        unmarkAdded(id);
        changed = true;
      }
    }
    if (changed) {
      tracksCache.at = 0;
      notify('track-removed');
    }
    return changed;
  }

  /**
   * Убирает трек из «Yunex Uncensored» на сервере (diff-delete по индексу)
   * и снимает локальную отметку. Треки, добавленные старой версией без
   * ugc-id, опознать по составу нельзя — тогда честная ошибка.
   * @param {{id: string}} input
   */
  function removeTrack(input) {
    const queuedUid = ensureAccount();
    const run = async () => {
      const id = String(input?.id || '');
      if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'Некорректный ID трека' };
      const uid = queuedUid;
      if (!uid) return { ok: false, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      if (ensureAccount() !== uid) {
        return { ok: false, error: 'Аккаунт сменился — удаление не применено к текущему аккаунту' };
      }
      if (!alreadyAdded(id)) {
        return {
          ok: true,
          alreadyRemoved: true,
          playlistKind: state?.uid === uid ? state.kind || '' : '',
        };
      }
      if (!state?.kind || state.uid !== uid) {
        unmarkAdded(id);
        return { ok: true, alreadyRemoved: true, playlistKind: '' };
      }
      const kind = state.kind;
      const meta = addedMap()[id];
      const record = catalog?.record?.(id) || input;
      let fetched;
      try {
        fetched = await fetchPlaylist(uid, kind, true);
      } catch (e) {
        return { ok: false, error: errorText(e) };
      }
      if (currentUid() !== uid) {
        ensureAccount();
        return { ok: false, error: 'Аккаунт сменился — удаление не применено к текущему аккаунту' };
      }
      if (!verifiable(fetched.tracks, meta)) {
        return {
          ok: false,
          error: 'Этот трек добавлен старой версией Yunex — уберите его вручную в плейлисте',
        };
      }
      const index = entryIndex(fetched.tracks, meta, record);
      if (index === -2) {
        return {
          ok: false,
          error: 'В плейлисте несколько одинаковых записей — уберите нужный трек вручную',
        };
      }
      if (index < 0) {
        // Уже убран вручную в клиенте: локальная отметка просто устарела.
        unmarkAdded(id);
        tracksCache.at = 0;
        notify('track-removed');
        return { ok: true, alreadyRemoved: true, playlistKind: kind };
      }
      // API изменения плейлиста: form-поля kind/revision/diff, diff — JSON-строка операций.
      const body = new URLSearchParams({
        kind: String(kind),
        revision: String(fetched.revision || 1),
        diff: JSON.stringify([{ op: 'delete', from: index, to: index + 1 }]),
      });
      try {
        await api(`/users/${uid}/playlists/${encodeURIComponent(kind)}/change`, {
          method: 'POST',
          body,
        });
      } catch (e) {
        if (e?.status === 404) {
          if (currentUid() !== uid) {
            ensureAccount();
            return { ok: false, error: 'Аккаунт сменился — состояние не изменено' };
          }
          clearState('remove-404', uid);
          return { ok: true, alreadyRemoved: true, playlistKind: '' };
        }
        return { ok: false, error: errorText(e) };
      }
      if (currentUid() !== uid) {
        ensureAccount();
        return { ok: false, error: 'Аккаунт сменился — отметка не изменена' };
      }
      unmarkAdded(id);
      tracksCache.at = 0;
      notify('track-removed');
      return { ok: true, removed: true, playlistKind: kind };
    };
    const task = queue.then(run, run).catch((e) => ({ ok: false, error: errorText(e) }));
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async function download(url, opts = {}) {
    // input.url приходит от вызывающего: без allowlist-проверки сюда мог бы
    // уехать любой адрес. Каталог свою проверку уже делает — это второй рубеж.
    if (!audioUrl(url)) throw new Error('Недопустимый адрес аудио');
    const external = opts?.signal;
    const abortedError = () => {
      const err = /** @type {Error & {aborted?: boolean}} */ (new Error('Загрузка отменена'));
      err.aborted = true;
      return err;
    };
    if (external?.aborted) throw abortedError();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onExternalAbort = () => {
      try {
        ctrl?.abort();
      } catch {
        /* уже завершено */
      }
    };
    if (external?.addEventListener)
      external.addEventListener('abort', onExternalAbort, { once: true });
    const timer = ctrl
      ? setTimeout(() => {
          try {
            ctrl.abort();
          } catch {
            /* уже завершено */
          }
        }, DOWNLOAD_TIMEOUT_MS)
      : 0;
    const timeoutError = () => new Error('Загрузка восстановленной версии прервана по таймауту');
    const abortReason = () => (external?.aborted ? abortedError() : timeoutError());
    try {
      let res;
      try {
        res = await fetchImpl(url, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal: ctrl?.signal,
        });
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        throw new Error(
          `Не удалось скачать восстановленную версию: ${errorText(e)}. ` +
            'Обновите страницу (F5) и проверьте, что расширение включено.',
          { cause: e },
        );
      }
      if (!res.ok) throw new Error('Не удалось скачать восстановленную версию');
      const size = Number(res.headers.get('content-length')) || 0;
      if (size > MAX_FILE) throw new Error('Файл слишком большой для загрузки');
      // Тело читаем потоково с пределом: res.blob() без content-length мог
      // скачать файл любого размера в память, а без таймаута — зависнуть
      // навсегда вместе со всей очередью добавления.
      if (typeof res.body?.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value?.length || 0;
            if (total > MAX_FILE) {
              try {
                await reader.cancel();
              } catch {
                /* тело уже закрыто */
              }
              throw new Error('Файл слишком большой для загрузки');
            }
            if (value) chunks.push(value);
          }
        } catch (e) {
          if (e?.name === 'AbortError') throw abortReason();
          throw e;
        }
        if (external?.aborted) throw abortedError();
        if (!total) throw new Error('Пустой аудиофайл');
        return new Blob(chunks, {
          type: res.headers.get('content-type') || 'audio/mpeg',
        });
      }
      const blob = await res.blob();
      if (external?.aborted) throw abortedError();
      if (!blob.size) throw new Error('Пустой аудиофайл');
      if (blob.size > MAX_FILE) throw new Error('Файл слишком большой для загрузки');
      return blob;
    } catch (e) {
      if (e?.name === 'AbortError') throw abortReason();
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      if (external?.removeEventListener) {
        external.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async function uploadTrack(uid, kind, record, blob) {
    // Готовый Blob (предзагрузка вызывающим параллельно со сбором списка)
    // пропускает повторное скачивание внутри очереди.
    const fileBlob = blob || (await download(record.url));
    const name = safeName(record);
    const query = new URLSearchParams({
      uid: String(uid),
      'playlist-id': `${uid}:${kind}`,
      path: name,
    });
    const data = await api(`/loader/upload-url?${query}`, { method: 'POST' });
    const root = data?.result && typeof data.result === 'object' ? data.result : data;
    const target = root?.['post-target'];
    const trackId = root?.['ugc-track-id'];
    if (typeof target !== 'string' || !/^https?:\/\//.test(target)) {
      throw new Error(
        root?.result === 'TOO_MANY_FILES'
          ? 'В аккаунте слишком много загруженных файлов'
          : 'Яндекс Музыка не выдала адрес загрузки',
      );
    }
    const form = new FormData();
    form.append('file', fileBlob, name);
    const post = () =>
      fetchImpl(target, {
        method: 'POST',
        body: form,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    let res;
    try {
      res = await post();
    } catch (e) {
      // Обрыв соединения (Failed to fetch / ERR_CONNECTION_RESET) часто разовый:
      // повтор в тот же upload-target безопасен, ugc-track-id уже выдан, а
      // повторная загрузка того же файла отвечает 409 ALREADY_UPLOADED.
      try {
        res = await post();
      } catch (retryError) {
        throw new Error(`Не удалось отправить файл в Яндекс Музыку: ${errorText(e)}`, {
          cause: retryError,
        });
      }
    }
    if (res.status === 409) {
      const text = await res.text().catch(() => '');
      if (!/ALREADY_UPLOADED/i.test(text)) throw new Error('Загрузка не удалась (409)');
    } else if (!res.ok) {
      throw new Error(`Загрузка не удалась (${res.status})`);
    }
    log('track uploaded', record.id, trackId || '');
    return { trackId: trackId ? String(trackId) : '', name };
  }

  function abortError() {
    const err = /** @type {Error & {aborted?: boolean}} */ (new Error('Операция отменена'));
    err.aborted = true;
    return err;
  }

  /**
   * @param {{id: string, title?: string, artists?: string, url?: string, blob?: Blob}} input
   *   blob — предварительно скачанный вызывающим файл (параллельная
   *   предзагрузка при массовом добавлении); без него файл качается здесь.
   * @param {{signal?: AbortSignal, onUploadStart?: () => void}} [options]
   */
  function addTrack(input, options = {}) {
    // UID фиксируется при постановке в очередь: задача старого аккаунта не
    // должна уехать в новый, если аккаунт сменился до её выполнения.
    const queuedUid = ensureAccount();
    const signal = options?.signal;
    const isCancelled = () => signal?.aborted === true;
    const accountChanged = () => ensureAccount() !== queuedUid;
    const run = async () => {
      if (isCancelled()) return { ok: false, aborted: true, error: 'Операция отменена' };
      const id = String(input?.id || '');
      if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'Некорректный ID трека' };
      if (!queuedUid) return { ok: false, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      if (accountChanged()) {
        return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
      }
      const record = catalog?.record?.(id) || input;
      // Предзагруженный Blob принимаем только целиком (duck-typing: чужой
      // объект сюда не должен просочиться, размер и slice обязательны).
      const blob =
        input?.blob &&
        typeof input.blob === 'object' &&
        Number(input.blob.size) > 0 &&
        typeof input.blob.slice === 'function'
          ? input.blob
          : null;
      let url = input?.url || record?.url;
      if (!url && catalog?.url) {
        try {
          url = await catalog.url(id);
        } catch {
          /* адрес восстановленной версии недоступен */
        }
        if (isCancelled()) return { ok: false, aborted: true, error: 'Операция отменена' };
        if (accountChanged()) {
          return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
        }
      }
      if (!url && !blob) return { ok: false, error: 'Нет восстановленной версии для этого трека' };
      if (alreadyAdded(id)) {
        return {
          ok: true,
          duplicate: true,
          playlistKind: state?.uid === queuedUid ? state.kind || '' : '',
          trackId: '',
        };
      }
      const uid = currentUid();
      if (!uid) return { ok: false, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      if (uid !== queuedUid) {
        ensureAccount();
        return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
      }
      let kind = await ensure();
      if (isCancelled()) return { ok: false, aborted: true, error: 'Операция отменена' };
      if (accountChanged()) {
        return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
      }
      const uploadOnce = async () => {
        if (isCancelled()) throw abortError();
        if (accountChanged()) throw new Error('Аккаунт сменился — добавление остановлено');
        options?.onUploadStart?.();
        return uploadTrack(uid, kind, { ...record, id, url }, blob);
      };
      try {
        const result = await uploadOnce();
        if (accountChanged()) {
          return { ok: false, error: 'Аккаунт сменился — трек не отмечен в текущем аккаунте' };
        }
        markAdded(id, result);
        return { ok: true, playlistKind: kind, ...result };
      } catch (e) {
        if (/** @type {any} */ (e)?.aborted) {
          return { ok: false, aborted: true, error: 'Операция отменена' };
        }
        // Плейлист мог быть удалён между проверкой и загрузкой.
        if (/** @type {any} */ (e)?.status === 404) {
          if (accountChanged()) {
            return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
          }
          clearState('upload-404', uid);
          kind = await ensure(true);
          if (isCancelled()) return { ok: false, aborted: true, error: 'Операция отменена' };
          if (accountChanged()) {
            return { ok: false, error: 'Аккаунт сменился — добавление остановлено' };
          }
          const result = await uploadOnce();
          if (accountChanged()) {
            return { ok: false, error: 'Аккаунт сменился — трек не отмечен в текущем аккаунте' };
          }
          markAdded(id, result);
          return { ok: true, playlistKind: kind, ...result };
        }
        throw e;
      }
    };
    const task = queue.then(run, run).catch((e) => ({ ok: false, error: errorText(e) }));
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * Удаляет ВЕСЬ состав «Yunex Uncensored» на сервере (включая треки,
   * добавленные старой версией без локальных отметок) и сбрасывает отметки.
   * Удаление идёт чанками с головы списка с перечитыванием состава и
   * revision после каждого запроса: индексы после удаления сдвигаются,
   * а revision сервер требует актуальную. Сам плейлист не удаляется.
   */
  function clearAll() {
    const queuedUid = ensureAccount();
    const run = async () => {
      const uid = queuedUid;
      if (!uid) return { ok: false, removed: 0, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      if (ensureAccount() !== uid) {
        return { ok: false, removed: 0, error: 'Аккаунт сменился — очистка не применена' };
      }
      if (!state?.kind || state.uid !== uid) {
        clearAddedMarks(uid);
        return { ok: true, removed: 0, playlistKind: '' };
      }
      const kind = state.kind;
      const CHUNK = 100;
      let removed = 0;
      let prevCount = Infinity;
      try {
        for (let iter = 0; iter < 1000; iter++) {
          const fetched = await fetchPlaylist(uid, kind, true);
          if (ensureAccount() !== uid) {
            return {
              ok: false,
              removed,
              error: 'Аккаунт сменился — очистка остановлена',
            };
          }
          const total = fetched.tracks.length;
          if (!total) break;
          if (total >= prevCount) {
            return { ok: false, removed, error: 'Сервер не уменьшил состав плейлиста' };
          }
          prevCount = total;
          const to = Math.min(total, CHUNK);
          const body = new URLSearchParams({
            kind: String(kind),
            revision: String(fetched.revision || 1),
            diff: JSON.stringify([{ op: 'delete', from: 0, to }]),
          });
          try {
            await api(`/users/${uid}/playlists/${encodeURIComponent(kind)}/change`, {
              method: 'POST',
              body,
            });
          } catch (e) {
            if (/** @type {any} */ (e)?.status === 404) {
              clearState('clear-404', uid);
              return { ok: true, removed, playlistKind: '' };
            }
            return { ok: false, removed, error: errorText(e) };
          }
          if (ensureAccount() !== uid) {
            return {
              ok: false,
              removed,
              error: 'Аккаунт сменился — очистка остановлена',
            };
          }
          removed += to;
          tracksCache.at = 0;
        }
      } catch (e) {
        return { ok: false, removed, error: errorText(e) };
      }
      clearAddedMarks(uid);
      tracksCache.at = 0;
      if (ensureAccount() === uid) notify('track-removed');
      return { ok: true, removed, playlistKind: kind };
    };
    const task = queue.then(run, run).catch((e) => ({
      ok: false,
      removed: 0,
      error: errorText(e),
    }));
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  function status() {
    ensureAccount();
    return {
      uid: loadedUid,
      kind: state?.kind || '',
      cover: state?.cover === true,
      title: TITLE,
      added: Object.keys(addedMap()).length,
    };
  }

  return {
    ensure,
    sync,
    addTrack,
    removeTrack,
    clearAll,
    healAdded,
    has: alreadyAdded,
    addedIds,
    downloadBlob: download,
    status,
    applyExternal,
    onChange,
    get state() {
      ensureAccount();
      return state ? { ...state } : null;
    },
  };
}
