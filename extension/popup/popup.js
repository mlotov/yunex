/* Popup расширения Yunex.
 *
 * Настройки читает и пишет напрямую в browser.storage.local через общий
 * createSettings: вкладки подхватывают изменения событием storage.onChanged.
 * Статус и обновление каталога запрашиваются у content script активной
 * вкладки Яндекс Музыки (или всех открытых вкладок сервиса).
 */
import { createBrowserAdapter } from '../shared/browser-api.js';
import { createExtensionStorage } from '../shared/storage.js';
import { createSettings } from '../../inject/settings.js';

const SETTINGS_KEY = 'ymu:settings:v1';
const MUSIC_URL = 'https://music.yandex.ru/*';
const SWITCHES = {
  enabled: 'swEnabled',
  badges: 'swBadges',
  mirrors: 'swMirrors',
  downloads: 'swDownloads',
};

const $ = (id) => document.getElementById(id);

async function getMusicTabs(api) {
  try {
    const tabs = await api.tabsQuery({ url: MUSIC_URL });
    if (Array.isArray(tabs) && tabs.length) return tabs;
  } catch {
    /* нет доступа к списку вкладок — пробуем активную */
  }
  try {
    const active = await api.tabsQuery({ active: true, currentWindow: true });
    return Array.isArray(active) ? active : [];
  } catch {
    return [];
  }
}

async function askTabs(api, tabs, message) {
  const results = await Promise.allSettled(
    tabs.map((tab) =>
      Number.isInteger(tab?.id)
        ? api.tabsSendMessage(tab.id, message)
        : Promise.reject(new Error('Нет активной вкладки')),
    ),
  );
  return results.map((r) => (r.status === 'fulfilled' ? r.value : null));
}

async function main() {
  const api = createBrowserAdapter(globalThis);
  if (!api) return;

  const storage = createExtensionStorage(api);
  try {
    await storage.load();
  } catch {
    /* storage.local недоступен — работаем на значениях по умолчанию */
  }
  const settings = createSettings({ storage: /** @type {any} */ (storage), key: SETTINGS_KEY });
  const manifest = api.getManifest();
  $('version').textContent = 'v' + String(manifest.version || '—');

  let busy = false;
  let noteTimer = 0;

  function setNote(text, error = false) {
    const note = $('note');
    note.textContent = text || '';
    note.classList.toggle('err', error === true);
    clearTimeout(noteTimer);
    if (text) noteTimer = setTimeout(() => setNote(''), 6000);
  }

  function renderSettings() {
    const s = settings.all();
    for (const [key, id] of Object.entries(SWITCHES)) {
      const button = $(id);
      button.setAttribute('aria-checked', String(s[key] === true));
    }
    const mirrorsHint = $('hintMirrors');
    mirrorsHint.textContent =
      s.mirrors === true ? 'Сторонний прокси видит IP и ID треков' : 'Аудио напрямую с GitHub';
    mirrorsHint.classList.toggle('warn', s.mirrors === true);
    $('hintDownloads').textContent =
      s.downloads === true
        ? 'Пункт «Скачать» появится в меню ⋯ у трека'
        : 'Кнопка «Скачать» в меню трека. По умолчанию выключено';
  }

  function setStatus(state, text, data) {
    const box = $('status');
    box.dataset.state = state;
    $('statusText').textContent = text;
    const catalog = data?.catalog || null;
    const playlist = data?.playlist || null;
    const native = data?.native || null;
    $('statCatalog').textContent =
      catalog && Number.isFinite(Number(catalog.count)) ? String(catalog.count) : '—';
    $('statPlaylist').textContent =
      playlist && Number.isFinite(Number(playlist.added)) ? String(playlist.added) : '—';
    $('statTrack').textContent =
      native && native.title
        ? (native.playing ? '▶ ' : '') +
          native.title +
          (native.artists ? ' · ' + native.artists : '')
        : '';
  }

  async function refreshStatus() {
    if (busy) return;
    const tabs = await getMusicTabs(api);
    if (!tabs.length) {
      setStatus('idle', 'Откройте music.yandex.ru', null);
      return;
    }
    const replies = await askTabs(api, tabs, { type: 'yunex:get-status' });
    const first = replies.find((r) => r && r.ok === true && r.data);
    if (!first) {
      setStatus('wait', 'Обновите страницу Яндекс Музыки', null);
      return;
    }
    const data = first.data;
    if (data.connected !== true) {
      setStatus('wait', 'Yunex подключается к странице…', data);
      return;
    }
    if (data.catalog?.error) {
      setStatus('wait', 'Каталог загружен частично', data);
      return;
    }
    setStatus('ok', 'Подключено к Яндекс Музыке', data);
  }

  async function refreshCatalog() {
    if (busy) return;
    busy = true;
    const button = /** @type {HTMLButtonElement} */ ($('refresh'));
    button.disabled = true;
    const label = button.textContent;
    button.textContent = 'Обновляю…';
    try {
      const tabs = await getMusicTabs(api);
      if (!tabs.length) {
        setNote('Откройте music.yandex.ru и повторите', true);
        return;
      }
      const replies = await askTabs(api, tabs, { type: 'yunex:refresh-catalog' });
      const ok = replies.find((r) => r && r.ok === true);
      if (ok) {
        setNote('Каталог обновлён');
      } else {
        const failed = replies.find((r) => r && r.ok === false && r.error);
        setNote(failed?.error || 'Не удалось обновить каталог', true);
      }
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = label;
      await refreshStatus();
    }
  }

  for (const [key, id] of Object.entries(SWITCHES)) {
    $(id).addEventListener('click', async () => {
      const next = settings.all()[key] !== true;
      renderSettings();
      await settings.set({ [key]: next });
      renderSettings();
      void refreshStatus();
    });
  }
  $('refresh').addEventListener('click', () => {
    void refreshCatalog();
  });

  api.onStorageChanged((changes) => {
    if (!changes || typeof changes !== 'object') return;
    if (!Object.prototype.hasOwnProperty.call(changes, SETTINGS_KEY)) return;
    const change = changes[SETTINGS_KEY];
    storage.applyChange(SETTINGS_KEY, change?.newValue);
    settings.replace(change?.newValue === undefined ? null : change.newValue);
    renderSettings();
  });

  renderSettings();
  await refreshStatus();
  // Пока popup открыт, статус обновляется не чаще раза в 1.5 с.
  setInterval(() => {
    if (!busy) void refreshStatus();
  }, 1500);
}

main().catch((error) => {
  console.error('[Yunex] popup failed', error);
  const text = $('statusText');
  if (text) text.textContent = 'Ошибка расширения — откройте консоль popup';
});
