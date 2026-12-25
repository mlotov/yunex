/* Фоновая часть расширения Yunex.
 *
 * В Chromium это service worker, в Firefox — событийная страница (event page).
 * Логика намеренно маленькая и без долгоживущего состояния: обработчики
 * регистрируются синхронно на верхнем уровне, поэтому событие не теряется
 * после пробуждения фонового контекста. Настройки живут в storage.local и
 * расходятся по вкладкам через storage.onChanged без участия фона.
 */
import { createBrowserAdapter } from '../shared/browser-api.js';

const api = createBrowserAdapter(globalThis);

if (api) {
  api.onInstalled(() => {
    // Заголовок кнопки на панели; значения по умолчанию создавать не нужно —
    // их подставит createSettings, а первая же запись сохранит полный объект.
    api.actionSetTitle({ title: 'Yunex — антицензура для Яндекс Музыки' }).catch(() => {});
  });

  api.onMessage((message, sender) => {
    const data = message && typeof message === 'object' ? message : null;
    if (!data || typeof data.type !== 'string') return undefined;
    if (data.type === 'yunex:tab-state') {
      const tabId = Number(sender?.tab?.id);
      if (Number.isInteger(tabId) && tabId >= 0) {
        const enabled = data.enabled === true && data.connected === true;
        api
          .actionSetBadgeText({ tabId, text: enabled ? 'ON' : '' })
          .then(() => api.actionSetBadgeBackgroundColor({ tabId, color: '#ffdb4d' }))
          .then(() => api.actionSetBadgeTextColor({ tabId, color: '#111111' }))
          .catch(() => {});
      }
      return { ok: true };
    }
    return undefined;
  });
}
