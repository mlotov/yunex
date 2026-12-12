/* Точка входа внедряемого бандла.
 *
 * Собирается esbuild в один IIFE (см. tools/build-inject.js) и исполняется в
 * MAIN world страницы Яндекс Музыки. Все модули получают зависимости явно;
 * глобальный `__YMU` — только публичный фасад для панели и инструментов.
 */
import { createSettings } from './settings.js';
import { createCatalog } from './catalog.js';
import { createNative } from './native.js';
import { createFast } from './fast.js';
import { createPlayer } from './player.js';
import { createPlaylist } from './playlist.js';
import { createCensor } from './censor.js';
import { createReport } from './report.js';
import { startHeartbeat } from './heartbeat.js';
import { installBoot } from './boot.js';
import { installUi } from './ui/index.js';

(function install() {
  const W = globalThis;
  if (W.__YMU?.booted) return;

  const settings = createSettings();
  const catalog = createCatalog({ settings });
  const native = createNative();
  const fast = createFast({ settings });
  const player = createPlayer({ catalog, fast });
  const playlist = createPlaylist({ catalog });

  const Y = { settings, catalog, native, fast, player, playlist };

  // Публичный фасад не перечисляется в Object.keys(window) и не мешает
  // остальным скриптам страницы.
  Object.defineProperty(W, '__YMU', {
    value: Y,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  Y.ui = installUi(Y);
  Y.uiOpen = () => Y.ui.open();
  Y.uiState = () => Y.ui.state();

  // Heartbeat останавливается вместе со штатной выгрузкой, чтобы не
  // переподключаться уже после неё (запускается ниже, после censor).
  let stopHeartbeat = () => {};

  /** Полная выгрузка: патчи, точки, бейджи и скрипт страницы. */
  Y.unmount = () => {
    try {
      stopHeartbeat();
      Y.report?.stop();
      Y.censor?.stop();
      Y.ui?.unmount?.();
      playlist.unmount?.();
      document.querySelectorAll('[data-ymu],[data-ymu-track]').forEach((n) => {
        n.removeAttribute('data-ymu');
        n.removeAttribute('data-ymu-track');
      });
      document.querySelectorAll('.ymu-cbadge').forEach((n) => n.remove());
      document.getElementById('ymu-host')?.remove();
      document.getElementById('ymu-style')?.remove();
      document.getElementById('ymu-censor-style')?.remove();
    } catch {
      /* best effort */
    }
  };

  Y.censor = createCensor({
    catalog,
    settings,
    playlist,
    player,
    native,
    onStatus: (text, error) => Y.ui?.toast?.(text, error),
  });
  Y.censor.start();

  // Пункт «Сообщить о цензуре» в меню ⋯ Яндекс Музыки.
  Y.report = createReport({
    native,
    onStatus: (text, error) => Y.ui?.toast?.(text, error),
  });
  Y.report.start();

  stopHeartbeat = startHeartbeat(Y);

  installBoot(Y);

  // Маркер живой сборки: ставится только после успешной установки. Инжектор
  // сравнивает его со своим id и перезагружает страницу, если код старее.
  const bundleId = W.__YUNEX_BUNDLE_ID__;
  if (bundleId) {
    try {
      Object.defineProperty(W, '__YMU_BUNDLE__', { value: bundleId, configurable: true });
    } catch {
      /* маркер не влияет на работу интерфейса */
    }
  }
})();
