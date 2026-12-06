/* Yunex settings: one localStorage-backed store shared by the injected modules. */
(() => {
  'use strict';
  if (globalThis.__YMU?.settings) return;

  const KEY = 'ymu:settings:v1';
  const DEFAULTS = Object.freeze({ enabled: true });

  let values = { ...DEFAULTS };
  const listeners = new Set();

  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const key of Object.keys(DEFAULTS)) {
        if (key in saved) values[key] = saved[key];
      }
    }
  } catch {}

  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(values)); } catch {}
  }

  function get(keys) {
    if (keys == null) return Promise.resolve({ ...values });
    const out = {};
    if (Array.isArray(keys)) for (const k of keys) out[k] = values[k];
    else if (typeof keys === 'string') out[keys] = values[keys];
    else if (typeof keys === 'object') for (const k of Object.keys(keys)) out[k] = values[k] === undefined ? keys[k] : values[k];
    return Promise.resolve(out);
  }

  function set(patch) {
    const changes = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in DEFAULTS) || values[k] === v) continue;
      changes[k] = { oldValue: values[k], newValue: v };
      values[k] = v;
    }
    if (!Object.keys(changes).length) return Promise.resolve({ ...values });
    persist();
    for (const fn of listeners) { try { fn(changes); } catch {} }
    return Promise.resolve({ ...values });
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  globalThis.__YMU = globalThis.__YMU || {};
  globalThis.__YMU.settings = { get, set, onChange, all: () => ({ ...values }), defaults: DEFAULTS };
})();
