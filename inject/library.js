/* Локальная библиотека панели: только закреплённые треки. Всё хранится
 * только в localStorage страницы клиента — ничего не отправляется наружу
 * (никакой телеметрии). Недавних и истории запросов здесь нет.
 *
 * Записи треков хранятся усечёнными ({id,title,artists,synthetic,
 * durationMs}): каталог может обновиться, а закреплённый трек должен
 * оставаться доступным из вкладки «Закреплённые» панели.
 */

const LIBRARY_KEY = 'ymu:library:v1';
const MAX_PINNED = 50;

/**
 * @typedef {Object} LibraryRecord
 * @property {string} id
 * @property {string} title
 * @property {string} artists
 * @property {boolean} synthetic
 * @property {number} durationMs
 */

function cleanText(v, max) {
  return String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Привести произвольную запись к хранимому виду; null — не годна. */
export function sanitizeLibraryRecord(v) {
  if (!v || typeof v !== 'object') return null;
  const id = String(v.id ?? '');
  if (!/^\d{1,20}$/.test(id)) return null;
  const duration = Number(v.durationMs);
  return {
    id,
    title: cleanText(v.title, 200),
    artists: cleanText(v.artists, 200),
    synthetic: v.synthetic === true,
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : 0,
  };
}

function cleanRecordList(v, max) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const item of v) {
    const rec = sanitizeLibraryRecord(item);
    if (!rec || seen.has(rec.id)) continue;
    seen.add(rec.id);
    out.push(rec);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Имя файла для скачивания записи: «Артист - Название.mp3» с санитизацией
 * запрещённых в Windows символов.
 * @param {{title?: string, artists?: string}} record
 */
export function downloadFileName(record) {
  const base = [record?.artists, record?.title]
    .map((p) => cleanText(p, 120))
    .filter(Boolean)
    .join(' - ')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 140)
    .trim();
  return (base || 'Yunex track') + '.mp3';
}

/**
 * @param {{storage?: Storage, key?: string}} [options]
 */
export function createLibrary(options = {}) {
  const storage = options.storage ?? globalThis.localStorage;
  const key = options.key ?? LIBRARY_KEY;

  /** @type {{pinned: LibraryRecord[]}} */
  let state = { pinned: [] };

  try {
    const saved = JSON.parse(storage?.getItem(key) || 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      // Старые поля queries/recent из сохранённого JSON игнорируются.
      state = { pinned: cleanRecordList(saved.pinned, MAX_PINNED) };
    }
  } catch {
    /* повреждённые данные игнорируем */
  }

  function persist() {
    try {
      storage?.setItem(key, JSON.stringify(state));
    } catch {
      /* quota/private mode: библиотека просто не сохранится */
    }
  }

  function pinned() {
    return state.pinned.map((r) => ({ ...r }));
  }

  function isPinned(id) {
    return state.pinned.some((r) => r.id === String(id ?? ''));
  }

  /** @returns {boolean} итоговое состояние закрепления */
  function togglePinned(record) {
    const rec = sanitizeLibraryRecord(record);
    if (!rec) return false;
    if (isPinned(rec.id)) {
      state.pinned = state.pinned.filter((r) => r.id !== rec.id);
      persist();
      return false;
    }
    state.pinned = cleanRecordList([rec, ...state.pinned], MAX_PINNED);
    persist();
    return true;
  }

  function clearPinned() {
    state.pinned = [];
    persist();
  }

  /** Принять список закреплённых извне, не перезаписывая storage. */
  function replace(raw) {
    let saved = raw;
    if (typeof raw === 'string') {
      try {
        saved = JSON.parse(raw || 'null');
      } catch {
        return;
      }
    }
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      state = { pinned: cleanRecordList(saved.pinned, MAX_PINNED) };
    } else if (saved === null) {
      state = { pinned: [] };
    }
  }

  return {
    pinned,
    isPinned,
    togglePinned,
    clearPinned,
    replace,
  };
}
