// @ts-check
'use strict';
/* Настройки самого приложения (не страницы): файл JSON в userData. */
const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({
  /** Запускать Яндекс Музыку при старте Yunex. */
  startClientWithApp: true,
  /** Показывать системное уведомление после подключения. */
  notifications: true,
  /** Автозапуск Yunex при входе в Windows. */
  autoStart: false,
  /** Проверять новые релизы на GitHub (не чаще раза в сутки). */
  checkUpdates: false,
});

/**
 * @param {{file: string, log?: Function}} options
 */
function createAppSettings(options) {
  const file = options.file;
  const log = options.log || (() => {});
  const values = { ...DEFAULTS };

  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const key of Object.keys(DEFAULTS)) {
        if (typeof saved[key] === typeof DEFAULTS[key]) values[key] = saved[key];
      }
    }
  } catch {
    /* первый запуск или повреждённый файл */
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(values, null, 2), 'utf8');
    } catch (e) {
      log('settings save failed:', e.message);
    }
  }

  function set(patch) {
    let changed = false;
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULTS) || typeof value !== typeof DEFAULTS[key]) continue;
      if (values[key] === value) continue;
      values[key] = value;
      changed = true;
    }
    if (changed) save();
    return { ...values };
  }

  return { all: () => ({ ...values }), get: (key) => values[key], set, file, defaults: DEFAULTS };
}

module.exports = { createAppSettings, DEFAULTS };
