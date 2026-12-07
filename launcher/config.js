// @ts-check
'use strict';
/* Константы приложения: таймауты, порты, лимиты. */

module.exports = Object.freeze({
  APP_NAME: 'Yunex',
  DATA_DIR_NAME: 'yunex',

  // Отладочный порт выбирается случайным из диапазона ephemeral-портов,
  // а не фиксированного 9333: сканирование локалхостом всё ещё возможно,
  // но перебор всех 16k портов для чужого процесса заметно дороже.
  PORT_MIN: 49152,
  PORT_MAX: 65535,
  PORT_TRIES: 20,
  // Старый диапазон: нужен инструментам и для совместимости с 0.2.0.
  LEGACY_PORT_MIN: 9333,
  LEGACY_PORT_MAX: 9400,

  WATCHDOG_MS: 5000,
  REATTACH_MS: 10000,
  STATUS_EVERY_MS: 10000,
  WAIT_PAGE_MS: 45000,
  WAIT_ATTACH_MS: 20000,
  RELOAD_COOLDOWN_MS: 15000,
  CLIENT_STOP_WAIT_MS: 4000,

  LOG_MAX_BYTES: 2 * 1024 * 1024,
  LOG_FILE: 'yunex.log',
  PORT_FILE: 'port.json',

  BUNDLE_TITLE: 'Yunex',
});
