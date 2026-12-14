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

const API = 'https://api.music.yandex.net';
const STATE_KEY = 'ymu:uncensored:playlist:v1';
const ADDED_KEY = 'ymu:uncensored:added:v1';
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

/**
 * Значение из localStorage клиента: обёртки вида `{value: …}` и голые строки.
 * @param {Storage|null|undefined} storage
 * @param {string} key
 */
function storedValue(storage, key) {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed.value == null ? '' : String(parsed.value);
      }
      return parsed == null ? '' : String(parsed);
    } catch {
      return String(raw);
    }
  } catch {
    return '';
  }
}

function uidFromStorage(storage) {
  for (const key of ['ymUid', '_ym_uid']) {
    const raw = readJson(storage, key);
    if (!raw) continue;
    const value = Number(typeof raw === 'object' ? raw.value : raw);
    if (Number.isSafeInteger(value) && value > 0) return value;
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

  /** @type {PlaylistState|null} */
  let state = restore();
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

  function restore() {
    const saved = readJson(storage, STATE_KEY);
    if (!saved) return null;
    const uid = Number(saved.uid) || 0;
    const kind = saved.kind == null ? '' : String(saved.kind);
    if (!uid || !kind) return null;
    return { uid, kind, cover: saved.cover === true, updated: Number(saved.updated) || 0 };
  }

  function persist(next) {
    const before = state ? state.uid + ':' + state.kind : '';
    state = next;
    next.updated = Date.now();
    verifiedAt = Date.now();
    try {
      storage?.setItem(STATE_KEY, JSON.stringify(next));
    } catch {
      /* приватный режим: состояние проживёт до перезапуска */
    }
    try {
      saveExternal(next);
    } catch {
      /* мост в приложение необязателен */
    }
    log('playlist state', next.uid, next.kind);
    if (before !== next.uid + ':' + next.kind) notify();
  }

  function clearState(reason = '') {
    if (!state && !storage?.getItem(STATE_KEY)) return;
    const prev = state;
    state = null;
    verifiedAt = 0;
    try {
      storage?.removeItem(STATE_KEY);
    } catch {
      /* не критично */
    }
    // Метки "уже добавлен" привязаны к конкретному плейлисту: после удаления
    // плейлиста они становятся ложными и блокируют повторное добавление.
    try {
      storage?.removeItem(ADDED_KEY);
    } catch {
      /* не критично */
    }
    try {
      saveExternal({ uid: 0, kind: '', cover: false, updated: Date.now() });
    } catch {
      /* необязательно */
    }
    log('playlist state cleared', reason, prev?.uid || 0, prev?.kind || '');
    notify('removed');
  }

  /** Состояние из приложения (Tauri) имеет приоритет над localStorage. */
  function applyExternal(value) {
    const uid = Number(value?.uid) || 0;
    const kind = value?.kind == null ? '' : String(value.kind);
    if (!uid || !kind) return;
    if (state && state.uid === uid && state.kind === kind) return;
    persist({ uid, kind, cover: !!value.cover, updated: Number(value.updated) || Date.now() });
  }

  function currentUid() {
    return uidFromStorage(storage);
  }

  /**
   * OAuth-токен клиента. Без заголовка Authorization запись в API отвечает
   * 401, хотя чтение по cookie проходит. Токен клиент хранит в localStorage
   * в ключе `oauth` (объект `{value, expires}`).
   */
  function oauthToken() {
    for (const key of ['oauth', '_ym_oauth', 'ymToken']) {
      const value = storedValue(storage, key);
      if (value) return value;
    }
    return '';
  }

  async function api(path, init) {
    const headers = Object.assign({}, init?.headers || {});
    const token = oauthToken();
    if (token) headers.authorization = `OAuth ${token}`;
    const res = await fetchImpl(API + path, {
      credentials: 'include',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      ...init,
      headers,
    });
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
   * Ищет уже существующий плейлист по названию: сохранённый ID мог потеряться
   * (переустановка, очистка localStorage), а второй такой плейлист не нужен.
   */
  async function findExisting(uid) {
    try {
      const data = await api(`/users/${uid}/playlists/list`);
      const list = Array.isArray(data?.result) ? data.result : [];
      const wanted = TITLE.toLowerCase();
      const match = list.find(
        (item) =>
          String(item?.title || '')
            .trim()
            .toLowerCase() === wanted,
      );
      const kind = match?.kind == null ? '' : String(match.kind);
      if (!kind) return '';
      const hasCover = match?.cover?.custom === true;
      persist({ uid, kind, cover: hasCover, updated: Date.now() });
      // У плейлиста со стандартной обложкой ставим фирменную.
      if (!hasCover && (await uploadCover(uid, kind))) {
        persist({ uid, kind, cover: true, updated: Date.now() });
      }
      log('playlist found', uid, kind);
      return kind;
    } catch (e) {
      log('playlist lookup failed', errorText(e));
      return '';
    }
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
    const uid = currentUid();
    if (!uid) {
      if (state) clearState('no-uid');
      return status();
    }
    if (state && state.uid !== uid) {
      clearState('uid-changed');
    }
    if (!state?.kind) return status();
    if (!force && Date.now() - verifiedAt < VERIFY_TTL) return status();
    // Один запрос за раз: таймер и открытие панели могут совпасть.
    if (syncing) return status();
    syncing = true;
    try {
      const kind = state.kind;
      const ok = await exists(uid, kind);
      // Пока шёл запрос, состояние могло измениться (другой аккаунт/плейлист).
      if (state?.kind !== kind || state?.uid !== uid) return status();
      if (ok === false) clearState('deleted-remotely');
      else if (ok === true) verifiedAt = Date.now();
    } finally {
      syncing = false;
    }
    return status();
  }

  /** Гарантирует существование плейлиста; возвращает его kind. */
  async function ensure(force = false) {
    const uid = currentUid();
    if (!uid) throw new Error('Не удалось определить аккаунт Яндекс Музыки');

    if (state && state.uid !== uid) {
      clearState('uid-changed');
    }

    if (!force && state && state.uid === uid && state.kind) {
      // Даже с сохранённым kind проверяем реальность плейлиста (TTL/ручное удаление).
      if (Date.now() - verifiedAt >= VERIFY_TTL) {
        const ok = await exists(uid, state.kind);
        if (ok === false) {
          clearState('deleted-remotely');
        } else if (ok === true) {
          verifiedAt = Date.now();
          return state.kind;
        } else {
          // Не удалось проверить (сеть/401) — используем кэш, но не помечаем свежим.
          return state.kind;
        }
      } else {
        return state.kind;
      }
    }

    const existing = await findExisting(uid);
    if (existing) return existing;
    return createPlaylist(uid);
  }

  function addedMap() {
    let rawText;
    try {
      rawText = storage?.getItem(ADDED_KEY) ?? null;
    } catch {
      rawText = null;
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
    const text = JSON.stringify(map);
    try {
      storage?.setItem(ADDED_KEY, text);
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
    const added = addedMap();
    if (!(String(id) in added)) return false;
    delete added[String(id)];
    saveAdded(added);
    return true;
  }

  function addedIds() {
    return Object.keys(addedMap());
  }

  function alreadyAdded(id) {
    return !!addedMap()[String(id)];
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
    const uid = currentUid();
    if (!uid || !state?.kind || state.uid !== uid) return false;
    const added = addedMap();
    const ids = Object.keys(added);
    if (!ids.length) return false;
    let fetched;
    try {
      fetched = await fetchPlaylist(uid, state.kind);
    } catch {
      return false;
    }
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
    const run = async () => {
      const id = String(input?.id || '');
      if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'Некорректный ID трека' };
      if (!alreadyAdded(id)) {
        return { ok: true, alreadyRemoved: true, playlistKind: state?.kind || '' };
      }
      const uid = currentUid();
      if (!uid) return { ok: false, error: 'Нужно войти в аккаунт Яндекс Музыки' };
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
          clearState('remove-404');
          return { ok: true, alreadyRemoved: true, playlistKind: '' };
        }
        return { ok: false, error: errorText(e) };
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

  async function download(url) {
    // input.url приходит от вызывающего: без allowlist-проверки сюда мог бы
    // уехать любой адрес. Каталог свою проверку уже делает — это второй рубеж.
    if (!audioUrl(url)) throw new Error('Недопустимый адрес аудио');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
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
    try {
      const res = await fetchImpl(url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: ctrl?.signal,
      });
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
          if (e?.name === 'AbortError') throw timeoutError();
          throw e;
        }
        if (!total) throw new Error('Пустой аудиофайл');
        return new Blob(chunks, {
          type: res.headers.get('content-type') || 'audio/mpeg',
        });
      }
      const blob = await res.blob();
      if (!blob.size) throw new Error('Пустой аудиофайл');
      if (blob.size > MAX_FILE) throw new Error('Файл слишком большой для загрузки');
      return blob;
    } catch (e) {
      if (e?.name === 'AbortError') throw timeoutError();
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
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
    const res = await fetchImpl(target, {
      method: 'POST',
      body: form,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!res.ok) throw new Error(`Загрузка не удалась (${res.status})`);
    log('track uploaded', record.id, trackId || '');
    return { trackId: trackId ? String(trackId) : '', name };
  }

  /**
   * Добавляет восстановленную версию трека в «Yunex Uncensored».
   * @param {{id: string, title?: string, artists?: string, url?: string, blob?: Blob}} input
   *   blob — предварительно скачанный вызывающим файл (параллельная
   *   предзагрузка при массовом добавлении); без него файл качается здесь.
   */
  function addTrack(input) {
    const run = async () => {
      const id = String(input?.id || '');
      if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'Некорректный ID трека' };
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
      }
      if (!url && !blob) return { ok: false, error: 'Нет восстановленной версии для этого трека' };
      if (alreadyAdded(id)) {
        return { ok: true, duplicate: true, playlistKind: state?.kind || '', trackId: '' };
      }
      const uid = currentUid();
      if (!uid) return { ok: false, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      let kind = await ensure();
      try {
        const result = await uploadTrack(uid, kind, { ...record, id, url }, blob);
        markAdded(id, result);
        return { ok: true, playlistKind: kind, ...result };
      } catch (e) {
        // Плейлист мог быть удалён между проверкой и загрузкой.
        if (e?.status === 404) {
          clearState('upload-404');
          kind = await ensure(true);
          const result = await uploadTrack(uid, kind, { ...record, id, url }, blob);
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

  /** Полностью сбрасывает локальные отметки «уже добавлен». */
  function clearAddedMarks() {
    try {
      storage?.removeItem(ADDED_KEY);
    } catch {
      /* не критично */
    }
    addedCacheRaw = null;
    addedCacheMap = null;
  }

  /**
   * Удаляет ВЕСЬ состав «Yunex Uncensored» на сервере (включая треки,
   * добавленные старой версией без локальных отметок) и сбрасывает отметки.
   * Удаление идёт чанками с головы списка с перечитыванием состава и
   * revision после каждого запроса: индексы после удаления сдвигаются,
   * а revision сервер требует актуальную. Сам плейлист не удаляется.
   */
  function clearAll() {
    const run = async () => {
      const uid = currentUid();
      if (!uid) return { ok: false, removed: 0, error: 'Нужно войти в аккаунт Яндекс Музыки' };
      if (!state?.kind || state.uid !== uid) {
        clearAddedMarks();
        return { ok: true, removed: 0, playlistKind: '' };
      }
      const kind = state.kind;
      const CHUNK = 100;
      let removed = 0;
      let prevCount = Infinity;
      try {
        for (let iter = 0; iter < 1000; iter++) {
          const fetched = await fetchPlaylist(uid, kind, true);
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
              clearState('clear-404');
              return { ok: true, removed, playlistKind: '' };
            }
            return { ok: false, removed, error: errorText(e) };
          }
          removed += to;
          tracksCache.at = 0;
        }
      } catch (e) {
        return { ok: false, removed, error: errorText(e) };
      }
      clearAddedMarks();
      tracksCache.at = 0;
      notify('track-removed');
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
    return {
      uid: currentUid(),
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
      return state ? { ...state } : null;
    },
  };
}
