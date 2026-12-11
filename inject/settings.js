/* Настройки Yunex, общие для всех внедряемых модулей.
 *
 * Хранятся в localStorage страницы клиента. Значения проверяются по типам:
 * испорченное значение из прошлой версии не должно ломать запуск.
 */

const SETTINGS_KEY = 'ymu:settings:v1';

/** @typedef {{enabled: boolean, mirrors: boolean, badges: boolean}} SettingsValues */

/** @type {Readonly<SettingsValues>} */
export const DEFAULTS = Object.freeze({
  enabled: true,
  /** Сторонние GitHub-зеркала видят IP и ID треков — по умолчанию выключены. */
  mirrors: false,
  /** Индикаторы цензуры и кнопка добавления в «Yunex Uncensored». */
  badges: true,
});

const TYPES = { enabled: 'boolean', mirrors: 'boolean', badges: 'boolean' };

/**
 * @param {{storage?: Storage, key?: string}} [options]
 */
export function createSettings(options = {}) {
  const storage = options.storage ?? globalThis.localStorage;
  const key = options.key ?? SETTINGS_KEY;

  /** @type {SettingsValues} */
  const values = { ...DEFAULTS };
  /** @type {Set<(changes: Record<string, {oldValue: unknown, newValue: unknown}>) => void>} */
  const listeners = new Set();

  try {
    const saved = JSON.parse(storage?.getItem(key) || 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const name of Object.keys(DEFAULTS)) {
        const value = saved[name];
        if (typeof value === TYPES[name]) values[name] = value;
      }
    }
  } catch {
    /* повреждённые настройки игнорируем */
  }

  function persist() {
    try {
      storage?.setItem(key, JSON.stringify(values));
    } catch {
      /* quota/private mode */
    }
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
    if (!Object.keys(changes).length) return Promise.resolve({ ...values });
    persist();
    for (const fn of listeners) {
      try {
        fn(changes);
      } catch {
        /* чужой обработчик не должен ломать настройки */
      }
    }
    return Promise.resolve({ ...values });
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { set, onChange, all: () => ({ ...values }) };
}
