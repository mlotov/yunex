/* Точка входа внедряемого бандла.
 *
 * Собирается esbuild в один IIFE (см. tools/build-inject.js) и исполняется в
 * MAIN world страницы Яндекс Музыки. Все модули получают зависимости явно;
 * глобальный `__YMU` — только публичный фасад для панели и инструментов.
 */
import core from './vendor/core.js';
import { createSettings } from './settings.js';
import { createCatalog } from './catalog.js';
import { createNative } from './native.js';
import { createFast } from './fast.js';
import { createPlayer } from './player.js';
import { installBoot } from './boot.js';
import { installUi } from './ui/index.js';

(function install() {
  const W = globalThis;
  if (W.__YMU?.booted) return;

  const settings = createSettings();
  const catalog = createCatalog({ settings });
  const native = createNative();
  const fast = createFast({ settings });
  const player = createPlayer({ core, catalog, fast });

  const Y = { settings, catalog, native, fast, player, core };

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
  Y.uiSearch = (query) => Y.ui.search(query);
  Y.uiPlay = (id) => Y.ui.play(id);
  Y.uiState = () => Y.ui.state();

  installBoot(Y);
})();
