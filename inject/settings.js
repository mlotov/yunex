/* Настройки Yunex, общие для всех внедряемых модулей.
 *
 * Хранятся в localStorage страницы клиента. Значения проверяются по типам:
 * испорченное значение из прошлой версии не должно ломать запуск.
 *
 * Кроме скаляров здесь живут исключения антицензуры (треки и артисты, для
 * которых подмена выключена): они тоже только локальные, наружу отдаётся
 * лишь их количество (`excludedCount` в `all()`) для окна статуса.
 */

const SETTINGS_KEY = 'ymu:settings:v1';

/**
 * @typedef {Object} SettingsValues
 * @property {boolean} enabled
 * @property {boolean} mirrors
 * @property {boolean} badges
 * @property {boolean} downloads
 */

const MAX_EXCLUSIONS = 500;

/** @type {Readonly<SettingsValues>} */
export const DEFAULTS = Object.freeze({
  enabled: true,
  /** Сторонние GitHub-зеркала видят IP и ID треков — по умолчанию выключены. */
  mirrors: false,
  /** Индикаторы цензуры и кнопка добавления в «Yunex Uncensored». */
  badges: true,
  /** Скачивание восстановленных записей по явному действию — только opt-in. */
  downloads: false,
});

const TYPES = {
  enabled: 'boolean',
  mirrors: 'boolean',
  badges: 'boolean',
  downloads: 'boolean',
};

/** Нормализация имени артиста для исключений (как в поиске каталога). */
export function normalizeArtistName(v) {
  return String(v ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

function validTrackId(v) {
  return typeof v === 'string' && /^\d{1,20}$/.test(v);
}

function cleanIdList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const item of v) {
    if (!validTrackId(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_EXCLUSIONS) break;
  }
  return out;
}

function cleanArtistList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const item of v) {
    const name = normalizeArtistName(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_EXCLUSIONS) break;
  }
  return out;
}

function normalizeSaved(saved) {
  const out = {
    values: /** @type {SettingsValues} */ ({ ...DEFAULTS }),
    excludedTracks: /** @type {string[]} */ ([]),
    excludedArtists: /** @type {string[]} */ ([]),
  };
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const name of Object.keys(DEFAULTS)) {
      const value = saved[name];
      if (typeof value !== TYPES[name]) continue;
      out.values[name] = value;
    }
    out.excludedTracks = cleanIdList(saved.excludedTracks);
    out.excludedArtists = cleanArtistList(saved.excludedArtists);
  }
  return out;
}

function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Части строки артистов (несколько исполнителей через запятую). */
function artistParts(artists) {
  const raw = String(artists ?? '');
  const parts = raw
    .split(',')
    .map((p) => normalizeArtistName(p))
    .filter(Boolean);
  const whole = normalizeArtistName(raw);
  if (whole && !parts.includes(whole)) parts.push(whole);
  return parts;
}

/**
 * @param {{storage?: Storage, key?: string}} [options]
 */
export function createSettings(options = {}) {
  const storage = options.storage ?? globalThis.localStorage;
  const key = options.key ?? SETTINGS_KEY;

  /** @type {SettingsValues} */
  const values = { ...DEFAULTS };
  /** @type {string[]} */
  let excludedTracks = [];
  /** @type {string[]} */
  let excludedArtists = [];
  /** @type {Set<(changes: Record<string, {oldValue: unknown, newValue: unknown}>) => void>} */
  const listeners = new Set();

  let rawSaved = null;
  try {
    rawSaved = storage?.getItem(key) || null;
    const saved = JSON.parse(rawSaved || 'null');
    const normalized = normalizeSaved(saved);
    Object.assign(values, normalized.values);
    excludedTracks = normalized.excludedTracks;
    excludedArtists = normalized.excludedArtists;
  } catch {
    // Повреждённое значение не затираем молча следующим persist():
    // оригинальная строка уходит в соседний ключ-бэкап.
    if (rawSaved) {
      try {
        storage?.setItem(key + ':corrupt-backup', rawSaved);
      } catch {
        /* хранилище недоступно — бэкап необязателен */
      }
    }
  }

  function persist() {
    try {
      storage?.setItem(key, JSON.stringify({ ...values, excludedTracks, excludedArtists }));
    } catch {
      /* quota/private mode */
    }
  }

  function emit(changes) {
    for (const fn of listeners) {
      try {
        fn(changes);
      } catch {
        /* чужой обработчик не должен ломать настройки */
      }
    }
  }

  function all() {
    return { ...values, excludedCount: excludedTracks.length + excludedArtists.length };
  }

  /** @param {Partial<SettingsValues>} patch */
  function set(patch) {
    const changes = {};
    for (const [name, value] of Object.entries(patch || {})) {
      if (!(name in DEFAULTS) || typeof value !== TYPES[name]) continue;
      if (values[name] === value) continue;
      changes[name] = { oldValue: values[name], newValue: value };
      values[name] = value;
    }
    if (!Object.keys(changes).length) return Promise.resolve(all());
    persist();
    emit(changes);
    return Promise.resolve(all());
  }

  function exclusions() {
    return { tracks: [...excludedTracks], artists: [...excludedArtists] };
  }

  function isTrackExcluded(id) {
    return validTrackId(String(id ?? '')) && excludedTracks.includes(String(id));
  }

  function isExcluded(record) {
    if (!record || typeof record !== 'object') return false;
    if (isTrackExcluded(record.id)) return true;
    if (!excludedArtists.length) return false;
    return artistParts(record.artists).some((name) => excludedArtists.includes(name));
  }

  /** @returns {boolean} итоговое состояние исключения трека */
  function setTrackExcluded(id, on) {
    const key2 = String(id ?? '');
    if (!validTrackId(key2)) return false;
    const has = excludedTracks.includes(key2);
    const before = [...excludedTracks];
    if (on && !has && excludedTracks.length < MAX_EXCLUSIONS) {
      excludedTracks.push(key2);
    } else if (!on && has) {
      excludedTracks = excludedTracks.filter((t) => t !== key2);
    } else {
      return has;
    }
    persist();
    emit({ excludedTracks: { oldValue: before, newValue: [...excludedTracks] } });
    return excludedTracks.includes(key2);
  }

  /** @returns {boolean} итоговое состояние исключения артиста */
  function setArtistExcluded(name, on) {
    const norm = normalizeArtistName(name);
    if (!norm) return false;
    const has = excludedArtists.includes(norm);
    if (on && !has && excludedArtists.length < MAX_EXCLUSIONS) {
      excludedArtists.push(norm);
    } else if (!on && has) {
      excludedArtists = excludedArtists.filter((a) => a !== norm);
    } else {
      return has;
    }
    persist();
    emit({ excludedArtists: { oldValue: has, newValue: on } });
    return excludedArtists.includes(norm);
  }

  function clearExclusions() {
    if (!excludedTracks.length && !excludedArtists.length) return;
    excludedTracks = [];
    excludedArtists = [];
    persist();
    emit({ excludedTracks: { oldValue: true, newValue: false } });
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /**
   * Принять снимок настроек извне (другая вкладка, popup, MAIN-мир).
   * Не пишет в storage: владелец хранилища уже сохранил значение.
   * @param {any} raw объект или JSON-строка
   */
  function replace(raw) {
    let saved = raw;
    if (typeof raw === 'string') {
      try {
        saved = JSON.parse(raw || 'null');
      } catch {
        return all();
      }
    }
    const next = normalizeSaved(saved);
    /** @type {Record<string, {oldValue: unknown, newValue: unknown}>} */
    const changes = {};
    for (const name of Object.keys(DEFAULTS)) {
      if (values[name] === next.values[name]) continue;
      changes[name] = { oldValue: values[name], newValue: next.values[name] };
      values[name] = next.values[name];
    }
    if (!sameList(excludedTracks, next.excludedTracks)) {
      const before = [...excludedTracks];
      excludedTracks = next.excludedTracks;
      changes.excludedTracks = { oldValue: before, newValue: [...excludedTracks] };
    }
    if (!sameList(excludedArtists, next.excludedArtists)) {
      const before = [...excludedArtists];
      excludedArtists = next.excludedArtists;
      changes.excludedArtists = { oldValue: before, newValue: [...excludedArtists] };
    }
    if (Object.keys(changes).length) emit(changes);
    return all();
  }

  return {
    set,
    replace,
    onChange,
    all,
    exclusions,
    isExcluded,
    isTrackExcluded,
    setTrackExcluded,
    setArtistExcluded,
    clearExclusions,
  };
}
