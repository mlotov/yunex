/* Панель Yunex в Shadow DOM.
 *
 * Не подменяет каталог и DOM Яндекс Музыки: только собственный изолированный
 * узел поверх интерфейса. Палитра и поведение — как у клиента: тёмные
 * поверхности, жёлтый акцент, зелёный только как статус «включено».
 */
import styles from './styles.css';
import { glyph, iconButton, logo, el } from './dom.js';
import { formatTime, formatDuration, compactCount, dateText, highlightMatches } from './format.js';
import { createDrag } from './drag.js';
import { audioUrl } from '../vendor/core.js';
import { downloadFileName } from '../library.js';
import { createAliveTracker } from '../aliveState.js';
import { switchTrackVersion, playOriginalVersion } from '../versionSwitch.js';

const MAX_QUERY = 160;
const PAGE_SIZE = 50;
const DEBOUNCE_MS = 250;

/**
 * @param {any} Y общий объект Yunex (settings, catalog, native, fast, playlist)
 */
export function installUi(Y) {
  let host = null;
  let ui = null;
  let drag = null;
  let enabled = false;
  let opened = false;
  let dismissed = false;
  let lastRoute = '';
  let lastSiteQuery = '';
  let lastDirectId = '';
  let querySeq = 0;
  let playSeq = 0;
  let debounce = 0;
  let currentId = '';
  let playingRow = null;
  let activeQuery = '';
  let lastVolume = 1;
  let lastResults = [];
  let resultTotal = 0;
  let loadedCount = 0;
  let moreBusy = false;
  let kbIndex = -1;
  let toastTimer = 0;
  let controlsTimer = 0;
  let syncTimer = 0;
  let unmounted = false;
  let headKey = '';
  let unbindKeys = null;
  let unbindGlobals = null;
  let offPlaylist = null;
  /* Проверки живости: подтверждённо мёртвые (404/410) кэшируются ограниченно,
   * неопределённый ответ повторяется с backoff, параллельные пробы дедуплицируются. */
  const alive = createAliveTracker();
  let downloadAbort = null;
  let activeTab = 'all';
  let rowMenuFor = '';
  /* Кнопка «Удалить» весь плейлист в настройках: двухшаговое подтверждение */
  let plDeleteArmed = false;
  let plDeleteTimer = 0;
  let plDeleteBusy = false;

  const clean = (v) =>
    String(v ?? '')
      .trim()
      .slice(0, MAX_QUERY);
  const isId = (v) => /^\d{1,20}$/.test(String(v ?? ''));

  /* ── вспомогательное ─────────────────────────────────────── */

  function routeInfo() {
    try {
      const u = new URL(location.href);
      const match = u.pathname.match(/(?:^|\/)track\/(\d{1,20})(?:\/|$)/);
      if (/^\/search(?:\/|$)/.test(u.pathname))
        return {
          query: clean(
            u.searchParams.get('text') ??
              u.searchParams.get('query') ??
              u.searchParams.get('q') ??
              '',
          ),
          id: '',
        };
      return { query: '', id: match?.[1] || '' };
    } catch {
      return { query: '', id: '' };
    }
  }

  function isSearchField(n) {
    if (!(n instanceof HTMLInputElement) || n.disabled || n.readOnly) return false;
    if (['password', 'email', 'tel', 'url', 'number', 'hidden'].includes(n.type)) return false;
    const hint = [
      n.type,
      n.getAttribute('role'),
      n.name,
      n.id,
      n.getAttribute('placeholder'),
      n.getAttribute('aria-label'),
      n.getAttribute('data-testid'),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return (
      /search|поиск|искать/.test(hint) ||
      (/^\/search(?:\/|$)/.test(location.pathname) && (n.name === 'text' || n.name === 'q'))
    );
  }

  // Форматтеры и подсветка живут в format.js (покрыты юнит-тестами);
  // здесь только адаптер к DOM страницы.
  const highlight = (text, query) =>
    highlightMatches(text, query, {
      createElement: (tag) => document.createElement(tag),
      createTextNode: (t) => document.createTextNode(t),
    });

  /* ── состояние и заголовок ──────────────────────────────── */

  function setStatus(text, error = false) {
    if (!ui?.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('error', error);
  }

  function setPlayStatus(text, error = false) {
    if (!ui?.playStatus) return;
    ui.playStatus.textContent = text;
    ui.playStatus.classList.toggle('error', error);
  }

  /** Запись в текстовый узел только при изменении. */
  function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
  }

  function updateHead() {
    if (!ui?.subtitleText) return;
    const on = Y.settings.all().enabled === true;
    const cat = (() => {
      try {
        return Y.catalog.state();
      } catch {
        return null;
      }
    })();
    const count = cat?.count || 0;
    const pl = Y.playlist?.status?.() || null;
    let text;
    if (!on) text = 'Антицензура выключена';
    else if (pl?.kind) text = 'Yunex Uncensored · ' + (pl.added || 0) + ' треков';
    else if (count) text = 'База: ' + count.toLocaleString('ru-RU') + ' записей';
    else text = 'Загрузка базы…';
    // Функция вызывается по таймеру: без сравнения каждая итерация
    // переписывала бы текст и классы, вызывая пересчёт стилей.
    const key = (on ? '1' : '0') + '|' + text;
    if (key === headKey) return;
    headKey = key;
    ui.subtitleText.textContent = text;
    ui.dot.className = 'dot' + (on ? ' on' : ' warn');
    if (ui.launcher) {
      ui.launcher.dataset.on = String(on);
      ui.launchDot?.classList.toggle('on', on);
      ui.launchDot?.classList.toggle('warn', !on);
      ui.antiState.textContent = on ? 'Вкл' : 'Выкл';
    }
  }

  function updateLauncher(n) {
    n = Math.max(0, Number(n) || 0);
    if (!ui) return;
    ui.launchCount.hidden = !n;
    ui.launchCount.textContent = compactCount(n);
    ui.resultCount.hidden = !n;
    ui.resultCount.textContent = n.toLocaleString('ru-RU');
    ui.launcher.setAttribute(
      'aria-label',
      n ? 'Yunex — найдено ' + n + ' восстановленных треков' : 'Yunex — восстановленные треки',
    );
    ui.launcher.title = n
      ? 'Yunex — ' + n + ' восстановленных треков · клик — открыть'
      : 'Yunex · клик — открыть, потяни — переместить';
  }

  function showToast(text, error = false, action = null) {
    if (!ui?.toast) return;
    clearTimeout(toastTimer);
    ui.toastText.textContent = text;
    ui.toast.classList.toggle('error', error);
    ui.toast.querySelector('.toast-icon').textContent = error ? '!' : '✓';
    if (ui.toastAction) {
      if (action) {
        ui.toastAction.hidden = false;
        ui.toastAction.textContent = action.label || 'Действие';
        ui.toastAction.onclick = () => {
          hideToast();
          try {
            action.onClick?.();
          } catch {
            /* действие тоста не должно ломать панель */
          }
        };
      } else {
        ui.toastAction.hidden = true;
        ui.toastAction.onclick = null;
      }
    }
    ui.toast.classList.remove('hidden');
    toastTimer = setTimeout(
      () => ui?.toast.classList.add('hidden'),
      action ? 6000 : error ? 7000 : 4500,
    );
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (ui?.toast) ui.toast.classList.add('hidden');
  }

  function showEmpty(
    show,
    primary = 'Запись не найдена',
    secondary = 'Попробуй другое название, исполнителя или ID.',
    icon = '♪',
  ) {
    if (!ui) return;
    ui.empty.hidden = !show;
    ui.emptyTitle.textContent = primary;
    ui.emptyBody.textContent = secondary;
    ui.emptyIcon.textContent = icon;
  }

  function showSkeleton(show) {
    if (!ui?.skeleton) return;
    ui.skeleton.hidden = !show;
    if (show) {
      ui.skeleton.replaceChildren();
      for (let i = 0; i < 4; i++) {
        const row = el('div', 'sk-row');
        row.append(el('div', 'sk circle'));
        const text = el('div');
        text.append(el('div', 'sk line'), el('div', 'sk line short'));
        row.append(text);
        ui.skeleton.append(row);
      }
    }
  }

  function setOpened(on) {
    opened = Boolean(on);
    ui.panel.hidden = !opened;
    ui.launcher.setAttribute('aria-expanded', String(opened));
    if (opened) {
      requestAnimationFrame(() => drag?.place());
      // Состояние плейлиста могло измениться, пока панель была закрыта:
      // проверяем сразу, не дожидаясь таймера.
      Promise.resolve(Y.playlist?.sync?.(true))
        .catch(() => {})
        .finally(() => {
          if (!unmounted) {
            updateHead();
            syncSettings();
            refreshResultBadges();
          }
        });
    }
  }

  function selectPlayer(show) {
    // stopAudio может дёрнуть выбор плеера уже после unmount (ui === null) —
    // без гарда это давало TypeError в консоль страницы.
    if (!ui) return;
    ui.now.hidden = !show;
    ui.panel.classList.toggle('with-player', show);
  }

  /* ── плеер ──────────────────────────────────────────────── */

  function nativeState() {
    try {
      return Y.native?.state() || null;
    } catch {
      return null;
    }
  }

  function setRow(button, active, playing) {
    if (!button) return;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    const title = button.dataset.trackTitle || 'трек';
    if (active) {
      glyph(button, playing ? 'pause' : 'play');
      button.setAttribute('aria-label', (playing ? 'Пауза: ' : 'Воспроизвести: ') + title);
    } else {
      glyph(button, 'play');
      button.setAttribute('aria-label', 'Воспроизвести: ' + title);
    }
  }

  function updateControls() {
    if (!ui) return;
    const s = nativeState();
    // Штатный плеер ушёл на другой трек (запуск из UI ЯМ / «Моей волны» или
    // автопереход очереди): currentId панели устарел, иначе строка светится
    // «играет» дальше, а seek/время следуют за чужим треком. Сравнение по ID
    // безопасно и для synthetic: native.play кладёт в meta тот же record.id.
    if (s && currentId && isId(s.id) && String(s.id) !== String(currentId)) {
      const nid = String(s.id);
      if (playingRow) setRow(playingRow, false, false);
      playingRow = null;
      const btn = ui.list
        ? [...ui.list.querySelectorAll('.play')].find((b) => b.dataset.trackId === nid)
        : null;
      if (btn) {
        // Трек из результатов панели (ручной запуск в ЯМ или автопереход
        // очереди) — переносим «играет» на него.
        currentId = nid;
        markActive(btn);
        selectPlayer(true);
      } else {
        // Чужой трек: снимаем «играет» с панели, плеер не трогаем
        // (resetPlayer без pause — в отличие от stopAudio).
        currentId = '';
        selectPlayer(false);
      }
    }
    const available = Boolean(enabled && s && currentId);
    const playing = Boolean(available && s.playing);
    ui.playerControls.hidden = !available;
    ui.mainPlay.disabled = !available;
    glyph(ui.mainPlay, playing ? 'pause' : 'play');
    ui.mainPlay.setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
    ui.mainPlay.setAttribute('aria-pressed', String(playing));
    if (playingRow) setRow(playingRow, true, playing);
    const total = available ? Number(s.duration) || 0 : 0;
    const current = available ? Number(s.position) || 0 : 0;
    const seekable = total > 0;
    ui.seek.disabled = !seekable;
    const seekValue = seekable
      ? String(Math.round(Math.min(1, Math.max(0, current / total)) * 1000))
      : '0';
    if (ui.seek.value !== seekValue) ui.seek.value = seekValue;
    setText(ui.timeCurrent, formatTime(current));
    setText(ui.timeTotal, seekable ? formatTime(total) : '0:00');
    const volume = available && Number.isFinite(Number(s.volume)) ? Number(s.volume) : lastVolume;
    const muted = volume === 0;
    const volumeValue = String(Math.round(Math.max(0, Math.min(1, volume)) * 100));
    if (ui.volume.value !== volumeValue) ui.volume.value = volumeValue;
    glyph(ui.mute, muted ? 'volume-mute' : 'volume');
    ui.mute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
    ui.mute.setAttribute('aria-pressed', String(muted));
    if (available && s.title) setText(ui.nowName, s.title + (s.artists ? ' · ' + s.artists : ''));
    ui.eq.hidden = !playing;
    // Переключатель версии: виден для треков, запущенных из панели (есть currentId).
    const vs = currentId ? versionToggleState() : null;
    if (ui.versionToggle) {
      ui.versionToggle.hidden = !vs;
      if (vs) {
        setText(ui.versionToggle, vs.restored ? 'Восстановленная версия' : 'Оригинал трека');
        ui.versionToggle.setAttribute('aria-pressed', String(vs.restored));
        ui.versionToggle.classList.toggle('restored', vs.restored);
        ui.versionToggle.title = vs.restored
          ? 'Сейчас играет восстановленная версия. Нажмите, чтобы вернуть оригинал.'
          : 'Сейчас играет оригинал. Нажмите, чтобы вернуть восстановленную версию.';
      }
    }
    // Кнопки «Не та запись»/«Не играет» для текущего трека панели.
    if (ui.nowBroken) {
      let showBroken = false;
      if (currentId) {
        try {
          showBroken = Y.catalog?.has?.(currentId) === true;
        } catch {
          showBroken = false;
        }
      }
      ui.nowBroken.hidden = !showBroken;
    }
  }

  async function toggleAudio() {
    if (!enabled || !currentId) return;
    const seq = playSeq;
    try {
      await Y.native.toggle();
    } catch {
      /* плеер не готов */
    }
    if (seq === playSeq && enabled) setTimeout(updateControls, 120);
  }

  function seekAudio() {
    if (!enabled || !currentId) return;
    const s = nativeState();
    const total = s ? Number(s.duration) || 0 : 0;
    const v = Number(ui.seek.value);
    if (!total || !Number.isFinite(v)) return;
    try {
      Y.native.seek((total * Math.min(1000, Math.max(0, v))) / 1000);
    } catch {
      /* плеер не готов */
    }
    updateControls();
  }

  function setVolume() {
    if (!enabled) return;
    const value = Number(ui.volume.value);
    if (!Number.isFinite(value)) return;
    const v = Math.max(0, Math.min(100, value)) / 100;
    try {
      Y.native.volume(v);
      if (v > 0) lastVolume = v;
    } catch {
      /* плеер не готов */
    }
    updateControls();
  }

  function toggleMute() {
    if (!enabled) return;
    const s = nativeState();
    const cur = s && Number.isFinite(Number(s.volume)) ? Number(s.volume) : lastVolume;
    try {
      Y.native.volume(cur > 0 ? 0 : lastVolume || 1);
      if (cur > 0) lastVolume = cur;
    } catch {
      /* плеер не готов */
    }
    updateControls();
  }

  function stopAudio(message = '', keepNow = false) {
    playSeq++;
    currentId = '';
    if (playingRow) setRow(playingRow, false, false);
    playingRow = null;
    try {
      Y.native?.pause();
    } catch {
      /* плеер уже закрыт */
    }
    selectPlayer(keepNow);
    updateControls();
    if (message) setPlayStatus(message);
  }

  function markActive(button) {
    if (playingRow && playingRow !== button) setRow(playingRow, false, false);
    playingRow = button;
    if (button) setRow(button, true, true);
  }

  /** Греет соединение и первые байты трека в фоне: старт по клику быстрее. */
  function warmRecord(record) {
    if (!record?.id || !Y.fast?.prewarm || !Y.catalog?.url) return;
    Promise.resolve()
      .then(() => Y.catalog.url(String(record.id)))
      .then((url) => {
        if (url) void Y.fast.prewarm(url);
      })
      .catch(() => {});
  }

  function markRowDead(row, tag) {
    if (row) row.classList.add('unavailable');
    if (tag) {
      tag.textContent = 'недоступен';
      tag.classList.add('dead');
      tag.title = 'Источник не отвечает (404): запись недоступна, можно сообщить кнопкой ⋯';
    }
  }

  /**
   * Подтверждённая проверка живости источника строки. Помечаем «недоступен»
   * только при определённом ответе пробы (fast.alive === false); сетевые
   * сбои, HTML и таймауты (null) запись не порочат и перепроверяются позже.
   */
  function checkRecordAlive(record, row, tag) {
    const id = String(record?.id || '');
    if (!id) return;
    if (typeof Y.fast?.alive !== 'function' || typeof Y.catalog?.url !== 'function') return;
    if (!alive.begin(id)) return;
    Promise.resolve()
      .then(() => Y.catalog.url(id))
      .then(async (url) => {
        if (!url) {
          alive.finish(id, null);
          return;
        }
        const ok = await Y.fast.alive(url);
        alive.finish(id, ok === true ? true : ok === false ? false : null);
        if (ok === false) markRowDead(row, tag);
      })
      .catch(() => {
        alive.finish(id, null);
      });
  }

  async function play(record, button) {
    if (!enabled || !isId(record.id)) return;
    if (currentId === record.id) {
      await toggleAudio();
      return;
    }
    // Подтверждённо мёртвые записи в очередь не попадают (явный клик по
    // самой записи — попадает: пользователь мог захотеть проверить).
    const playable = (lastResults.length ? lastResults : [record]).filter(
      (x) => String(x.id) === String(record.id) || !alive.isDead(String(x.id)),
    );
    const list = playable.length ? playable : [record];
    let index = list.findIndex((x) => String(x.id) === String(record.id));
    if (index < 0) index = 0;
    stopAudio();
    const seq = playSeq;
    currentId = record.id;
    markActive(button);
    selectPlayer(true);
    ui.nowName.textContent = record.title + (record.artists ? ' · ' + record.artists : '');
    setPlayStatus('Открываем в плеере Яндекс Музыки…');
    warmRecord(record);
    const r = await Y.native.play(list, index);
    if (seq !== playSeq || !enabled) return;
    if (!r || !r.ok) {
      stopAudio('', true);
      setPlayStatus(r?.error || 'Не удалось запустить трек.', true);
      showToast(r?.error || 'Не удалось запустить трек — запись битая?', true, {
        label: 'Сообщить',
        onClick: () => {
          void Y.report?.submitBroken?.('unplayable', record);
        },
      });
      return;
    }
    // Следующий трек очереди греем заранее: переход между треками без ожидания.
    const next = list[index + 1];
    if (next) warmRecord(next);
    setPlayStatus('Играет в Яндекс Музыке · поток');
    setTimeout(updateControls, 150);
  }

  /* ── результаты ─────────────────────────────────────────── */

  function isSyntheticId(id) {
    return /^6000000\d{8}$/.test(String(id || ''));
  }

  /**
   * Состояние переключателя «версия трека» для текущего трека панели.
   * synthetic → переход на найденный оригинал; обычный → per-track override плеера.
   */
  function versionToggleState() {
    if (!currentId) return null;
    let rec = null;
    try {
      rec = Y.catalog?.record?.(currentId) || null;
    } catch {
      /* каталог недоступен */
    }
    if (isSyntheticId(currentId) || rec?.synthetic === true) {
      let originalId = null;
      try {
        originalId = Y.catalog?.originalForSynthetic?.(currentId) || null;
      } catch {
        /* каталог недоступен */
      }
      if (!originalId) return null;
      return { mode: 'synthetic', restoredId: currentId, originalId, restored: true };
    }
    let hasRestored = !!rec;
    if (!hasRestored) {
      try {
        hasRestored = Y.catalog?.has?.(currentId) === true;
      } catch {
        /* каталог недоступен */
      }
    }
    if (!hasRestored) return null;
    const o = Y.player?.trackOverride?.(currentId);
    const restored = o == null ? enabled : o === true;
    return { mode: 'track', restoredId: currentId, originalId: currentId, restored };
  }

  async function toggleVersion() {
    const vs = versionToggleState();
    if (!vs || !isId(currentId)) return;
    if (vs.mode === 'synthetic') {
      let orig = null;
      try {
        orig = Y.catalog?.record?.(vs.originalId) || null;
      } catch {
        /* каталог недоступен */
      }
      const record = {
        id: String(orig?.id || vs.originalId),
        title: String(orig?.title || ''),
        artists: String(orig?.artists || ''),
        durationMs: Number(orig?.durationMs) || 0,
      };
      // Оригинал обязан играть именно оригиналом, а не восстановленной версией.
      stopAudio();
      const seq = playSeq;
      currentId = record.id;
      selectPlayer(true);
      ui.nowName.textContent = record.title + (record.artists ? ' · ' + record.artists : '');
      setPlayStatus('Открываем оригинал в плеере Яндекс Музыки…');
      const r = await playOriginalVersion({
        player: Y.player,
        native: Y.native,
        originalId: vs.originalId,
        record,
      });
      if (seq !== playSeq || unmounted) return;
      if (!r.ok) {
        stopAudio('', true);
        setPlayStatus(r.error || 'Не удалось запустить оригинал трека.', true);
        return;
      }
      setPlayStatus('Играет оригинал трека');
      showToast('Оригинал трека');
      setTimeout(updateControls, 150);
      return;
    }
    const next = !vs.restored;
    const ok = await switchTrackVersion({
      player: Y.player,
      native: Y.native,
      id: vs.restoredId,
      next,
    });
    if (!ok) {
      showToast('Не удалось переключить версию', true);
      setPlayStatus('Не удалось переключить версию трека', true);
      updateControls();
      return;
    }
    showToast(next ? 'Восстановленная версия' : 'Оригинал трека');
    setPlayStatus(next ? 'Играет восстановленная версия' : 'Играет оригинал трека');
    updateControls();
  }

  async function addFromRow(record, button) {
    if (!Y.playlist?.addTrack) {
      showToast('Плейлист доступен только в приложении Yunex', true);
      return;
    }
    if (button.dataset.state === 'busy') return;
    // ✓ кликабельна: повторный клик убирает трек из плейлиста.
    if (button.dataset.state === 'added' || Y.playlist?.has?.(record.id) === true) {
      await removeFromRow(record, button);
      return;
    }
    button.dataset.state = 'busy';
    button.textContent = '◌';
    const result = await Y.playlist.addTrack(record);
    if (result?.ok) {
      button.dataset.state = 'added';
      button.textContent = '✓';
      button.title = 'В Yunex Uncensored — нажмите, чтобы убрать';
      button.setAttribute('aria-label', 'Убрать «' + record.title + '» из Yunex Uncensored');
      if (result.duplicate) {
        showToast('Трек уже в Yunex Uncensored');
      } else {
        showToast('Добавлено в Yunex Uncensored', false, {
          label: 'Отменить',
          onClick: () => removeFromRow(record, button, { quiet: true }),
        });
      }
    } else {
      button.dataset.state = 'error';
      button.textContent = '+';
      showToast(result?.error || 'Не удалось добавить трек', true);
    }
    // Значки в списках и плеер-баре должны показать тот же результат.
    Y.censor?.refresh?.();
    updateHead();
    syncSettings();
  }

  /** Убирает трек из Yunex Uncensored кнопкой ✓ в строке результата. */
  async function removeFromRow(record, button, opts = {}) {
    if (typeof Y.playlist?.removeTrack !== 'function') {
      showToast('Удаление из плейлиста недоступно в этой версии', true);
      return;
    }
    if (button && button.dataset.state === 'busy') return;
    if (button) {
      button.dataset.state = 'busy';
      button.textContent = '◌';
    }
    const result = await Y.playlist.removeTrack({ id: record.id });
    if (result?.ok) {
      if (button) {
        button.dataset.state = 'idle';
        button.textContent = '+';
        button.title = 'Добавить в Yunex Uncensored';
        button.setAttribute('aria-label', 'Добавить «' + record.title + '» в Yunex Uncensored');
      }
      if (!opts.quiet) {
        showToast(
          result.alreadyRemoved
            ? 'Трек уже убран из Yunex Uncensored'
            : 'Убрано из Yunex Uncensored',
          false,
          {
            label: 'Вернуть',
            onClick: () => addFromRow(record, button),
          },
        );
      }
    } else {
      if (button) {
        button.dataset.state = 'error';
        button.textContent = '+';
      }
      showToast(result?.error || 'Не удалось убрать трек', true);
    }
    Y.censor?.refresh?.();
    updateHead();
    syncSettings();
    refreshResultBadges();
  }

  /** Статус «добавлено» в результатах поиска всегда сверяем с плейлистом. */
  function refreshResultBadges() {
    if (!ui?.list) return;
    for (const button of ui.list.querySelectorAll('.add-row')) {
      const id = button.dataset.trackId;
      if (!id) continue;
      const added = Y.playlist?.has?.(id) === true;
      if (added) {
        if (button.dataset.state === 'added') continue;
        button.dataset.state = 'added';
        button.textContent = '✓';
        button.title = 'В Yunex Uncensored — нажмите, чтобы убрать';
        button.setAttribute(
          'aria-label',
          'Убрать «' + (button.dataset.trackTitle || 'трек') + '» из Yunex Uncensored',
        );
      } else if (button.dataset.state === 'added' || !button.dataset.state) {
        button.dataset.state = 'idle';
        button.textContent = '+';
        const title = button.dataset.trackTitle || 'трек';
        button.title = 'Добавить в Yunex Uncensored';
        button.setAttribute('aria-label', 'Добавить «' + title + '» в Yunex Uncensored');
      }
    }
  }

  /* ── меню строки и скачивание ───────────────────────────── */

  function closeRowMenu() {
    if (ui?.rowMenu) ui.rowMenu.hidden = true;
    rowMenuFor = '';
  }

  function refreshPinButtons() {
    if (!ui?.list) return;
    for (const b of ui.list.querySelectorAll('.pin-row')) {
      const pinned = Y.library?.isPinned?.(b.dataset.trackId) === true;
      b.classList.toggle('pinned', pinned);
      b.setAttribute('aria-pressed', String(pinned));
      b.title = pinned ? 'Открепить с домашнего экрана' : 'Закрепить на домашнем экране';
    }
  }

  /** Запись текущего трека панели для отчётов о битой записи. */
  function currentRecordForReport() {
    if (!currentId) return null;
    const fromList = lastResults.find((x) => String(x.id) === String(currentId));
    let rec;
    try {
      rec = Y.catalog?.record?.(currentId) || null;
    } catch {
      rec = null;
    }
    return { ...(fromList || {}), ...(rec || {}), id: String(currentId) };
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /**
   * Скачивание восстановленной записи по явному действию пользователя.
   * Доступно только при включённом тогле «Скачивание» в настройках; адрес
   * валидируется белым списком до выбора зеркала, файл целиком в памяти
   * (лимит 120 МБ), при отмене ничего не сохраняется.
   */
  async function downloadRecord(record) {
    if (downloadAbort) {
      showToast('Скачивание уже идёт');
      return;
    }
    let raw;
    try {
      raw = (await Y.catalog?.url?.(record.id)) || '';
    } catch {
      raw = '';
    }
    if (!raw || !audioUrl(raw)) {
      showToast('Нет прямого адреса аудио для этого трека', true);
      return;
    }
    let url;
    try {
      url = (await Y.fast?.resolve?.(raw)) || raw;
    } catch {
      url = raw;
    }
    const fileName = downloadFileName(record);
    const ctrl = new AbortController();
    downloadAbort = ctrl;
    setPlayStatus('Скачивание: ' + fileName);
    showToast('Скачивание: ' + fileName, false, {
      label: 'Отменить загрузку',
      onClick: () => ctrl.abort(),
    });
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('Сервер аудио ответил ' + res.status);
      const total = Number(res.headers.get('content-length')) || 0;
      if (total > 120 * 1024 * 1024) throw new Error('Файл слишком большой');
      if (!res.body?.getReader) {
        const blob = await res.blob();
        if (blob.size > 120 * 1024 * 1024) throw new Error('Файл слишком большой');
        saveBlob(blob, fileName);
      } else {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        let lastPct = -1;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          if (received > 120 * 1024 * 1024) throw new Error('Файл слишком большой');
          if (total) {
            const pct = Math.floor((received / total) * 100);
            if (pct !== lastPct) {
              lastPct = pct;
              setPlayStatus('Скачивание: ' + pct + '%');
            }
          }
        }
        saveBlob(
          new Blob(chunks, { type: res.headers.get('content-type') || 'audio/mpeg' }),
          fileName,
        );
      }
      showToast('Скачано: ' + fileName);
      setPlayStatus('Скачивание завершено');
    } catch (e) {
      if (e?.name === 'AbortError') {
        showToast('Скачивание отменено');
        setPlayStatus('Скачивание отменено');
      } else {
        showToast('Не удалось скачать: ' + (e?.message || e), true);
        setPlayStatus('Не удалось скачать запись', true);
      }
    } finally {
      if (downloadAbort === ctrl) downloadAbort = null;
    }
  }

  /** Контекстное меню строки результата: закреп, исключения, битые записи, скачивание. */
  function openRowMenu(record, anchor) {
    if (!ui?.rowMenu || !anchor) return;
    const menu = ui.rowMenu;
    menu.replaceChildren();
    const item = (label, handler) => {
      const b = el('button', 'row-menu-item', label);
      b.type = 'button';
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeRowMenu();
        try {
          void handler();
        } catch {
          /* пункт меню не должен ломать панель */
        }
      });
      menu.append(b);
    };
    const pinned = Y.library?.isPinned?.(record.id) === true;
    item(pinned ? 'Открепить' : 'Закрепить', () => {
      const now = Y.library?.togglePinned?.(record) === true;
      showToast(now ? 'Трек закреплён на домашнем экране' : 'Трек откреплён');
      refreshPinButtons();
      if (!activeQuery) void search('', { force: true });
    });
    if (!record.synthetic && typeof Y.settings?.setTrackExcluded === 'function') {
      const exTrack = Y.settings.isTrackExcluded?.(record.id) === true;
      item(exTrack ? 'Снова подменять этот трек' : 'Не подменять этот трек', () => {
        const now = Y.settings.setTrackExcluded(record.id, !exTrack);
        showToast(
          now ? 'Подмена выключена для этого трека' : 'Подмена снова включена для этого трека',
        );
      });
      const firstArtist = String(record.artists || '')
        .split(',')[0]
        .trim();
      if (firstArtist) {
        const exArtist = Y.settings.isExcluded?.({ artists: firstArtist }) === true;
        item(
          exArtist
            ? 'Снова подменять артиста «' + firstArtist + '»'
            : 'Не подменять артиста «' + firstArtist + '»',
          () => {
            const now = Y.settings.setArtistExcluded(firstArtist, !exArtist);
            showToast(
              now
                ? 'Подмена выключена для артиста «' + firstArtist + '»'
                : 'Подмена снова включена для артиста «' + firstArtist + '»',
            );
          },
        );
      }
    }
    item('Не та запись', () => Y.report?.submitBroken?.('wrong', record));
    item('Не играет', () => Y.report?.submitBroken?.('unplayable', record));
    if (Y.settings?.all?.().downloads === true) {
      item('Скачать', () => downloadRecord(record));
    }
    const r = anchor.getBoundingClientRect();
    menu.hidden = false;
    const mw = menu.offsetWidth || 220;
    const mh = menu.offsetHeight || 180;
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8)) + 'px';
    let top = r.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
    menu.style.top = top + 'px';
    rowMenuFor = record.id;
  }

  function appendResults(results) {
    const list = Array.isArray(results) ? results : [];
    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx];
      if (!item || !isId(item.id)) continue;
      const rec = {
        id: String(item.id),
        title: clean(item.title) || 'Трек ' + item.id,
        artists: clean(Array.isArray(item.artists) ? item.artists.join(', ') : item.artists),
        synthetic: item.synthetic === true,
        durationMs: item.durationMs,
      };
      const row = el('div', 'row');
      row.setAttribute('role', 'option');
      const button = iconButton('play', 'play', 'Воспроизвести ' + rec.title);
      const track = el('div', 'track');
      const name = el('span', 'track-name');
      name.append(highlight(rec.title, activeQuery));
      const artist = el('span', 'artist');
      artist.append(highlight(rec.artists || 'Неизвестный исполнитель', activeQuery));
      const meta = el('div', 'meta');
      const tag = el(
        'span',
        'tag' + (rec.synthetic ? ' synthetic' : ''),
        rec.synthetic ? 'восстановлен' : 'из базы',
      );
      button.dataset.trackTitle = rec.title;
      button.dataset.trackId = rec.id;
      button.setAttribute('aria-pressed', 'false');
      tag.title = rec.synthetic
        ? 'Восстановленная запись из внешней базы, не часть каталога Яндекса'
        : 'Альтернативная версия из внешней базы';
      name.title = rec.title;
      artist.title = rec.artists;
      track.append(name, artist);
      const time = formatDuration(rec.durationMs);
      const add = el('button', 'add-row', '+');
      add.type = 'button';
      add.dataset.trackId = rec.id;
      add.dataset.trackTitle = rec.title;
      add.title = 'Добавить в Yunex Uncensored';
      add.setAttribute('aria-label', 'Добавить «' + rec.title + '» в Yunex Uncensored');
      if (Y.playlist?.has?.(rec.id)) {
        add.dataset.state = 'added';
        add.textContent = '✓';
        add.title = 'В Yunex Uncensored — нажмите, чтобы убрать';
        add.setAttribute('aria-label', 'Убрать «' + rec.title + '» из Yunex Uncensored');
      }
      add.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        addFromRow(rec, add);
      });
      const pinnedNow = Y.library?.isPinned?.(rec.id) === true;
      const pin = el('button', 'pin-row' + (pinnedNow ? ' pinned' : ''), '★');
      pin.type = 'button';
      pin.dataset.trackId = rec.id;
      pin.setAttribute('aria-pressed', String(pinnedNow));
      pin.title = pinnedNow ? 'Открепить с домашнего экрана' : 'Закрепить на домашнем экране';
      pin.setAttribute(
        'aria-label',
        (pinnedNow ? 'Открепить «' : 'Закрепить «') + rec.title + '» на домашнем экране',
      );
      pin.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const now = Y.library?.togglePinned?.(rec) === true;
        pin.classList.toggle('pinned', now);
        pin.setAttribute('aria-pressed', String(now));
        pin.title = now ? 'Открепить с домашнего экрана' : 'Закрепить на домашнем экране';
        showToast(now ? 'Трек закреплён на домашнем экране' : 'Трек откреплён');
        if (!activeQuery) void search('', { force: true });
      });
      const menuBtn = el('button', 'menu-row', '⋯');
      menuBtn.type = 'button';
      menuBtn.dataset.trackId = rec.id;
      menuBtn.title = 'Ещё: исключить, сообщить о битой записи, скачать';
      menuBtn.setAttribute('aria-label', 'Ещё действия для «' + rec.title + '»');
      menuBtn.setAttribute('aria-haspopup', 'menu');
      menuBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (rowMenuFor === rec.id && ui.rowMenu && !ui.rowMenu.hidden) closeRowMenu();
        else openRowMenu(rec, menuBtn);
      });
      const actions = el('div', 'row-actions');
      actions.append(pin, add, menuBtn);
      meta.append(tag);
      if (time) meta.append(el('span', 'duration', time));
      meta.append(actions);
      if (alive.isDead(rec.id)) markRowDead(row, tag);
      row.append(button, track, meta);
      lastResults.push(rec);
      ui.list.append(row);
      if (currentId === rec.id) {
        if (playingRow && playingRow !== button) setRow(playingRow, false, false);
        playingRow = button;
        setRow(button, true, true);
      }
      button.addEventListener('click', () => play(rec, button));
      // Наведение/фокус греют соединение и начало файла: клик стартует без ожидания сети.
      const warmRow = () => {
        warmRecord(rec);
        checkRecordAlive(rec, row, tag);
      };
      row.addEventListener('pointerenter', warmRow);
      row.addEventListener('focusin', warmRow);
      // Первые строки проверяем на живость сразу при рендере.
      if (idx < 8) checkRecordAlive(rec, row, tag);
    }
    // Первые строки греем сразу при рендере: клик обычно следует раньше,
    // чем успевает отработать прогрев по наведению на медленной сети.
    for (const rec of list.slice(0, 8)) warmRecord(rec);
  }

  function renderResults(results) {
    ui.list.replaceChildren();
    lastResults = [];
    kbIndex = -1;
    appendResults(Array.isArray(results) ? results : []);
    const first = ui.list.querySelector('.row');
    if (first) first.setAttribute('aria-selected', 'false');
  }

  function resultStatus() {
    if (!resultTotal) return activeQuery ? 'Ничего не найдено' : 'Каталог пуст';
    if (loadedCount < resultTotal) return 'Показано ' + loadedCount + ' из ' + resultTotal;
    return 'Результаты из локальной базы';
  }

  function updateMoreButton() {
    if (!ui?.more) return;
    const left = Math.max(0, resultTotal - loadedCount);
    ui.more.hidden = left <= 0 || !enabled;
    if (left > 0) ui.more.textContent = 'Показать ещё ' + Math.min(PAGE_SIZE, left);
  }

  /** Опции каталога: поиск всегда по всей базе, фильтров в панели нет. */
  function searchOptions(offset) {
    return { offset, limit: PAGE_SIZE };
  }

  /** Вкладка «Закреплённые»: локальный список, запрос фильтрует по названию/артисту/ID. */
  function pinnedRecords(query) {
    const pinned = Y.library?.pinned?.() || [];
    const q = String(query || '')
      .trim()
      .toLowerCase();
    if (!q) return pinned;
    return pinned.filter((r) =>
      (String(r.title || '') + ' ' + String(r.artists || '') + ' ' + String(r.id || ''))
        .toLowerCase()
        .includes(q),
    );
  }

  function setTab(tab) {
    activeTab = tab === 'pinned' ? 'pinned' : 'all';
    const all = activeTab === 'all';
    ui?.tabAll?.classList.toggle('active', all);
    ui?.tabPinned?.classList.toggle('active', !all);
    ui?.tabAll?.setAttribute('aria-selected', String(all));
    ui?.tabPinned?.setAttribute('aria-selected', String(!all));
  }

  async function search(q, { automatic = false, force = false } = {}) {
    q = clean(q);
    if (!enabled || (!opened && !automatic)) return;
    clearTimeout(debounce);
    if (!force && activeQuery === q && ui.list.childElementCount > 0) {
      if (automatic && !dismissed) setOpened(true);
      return;
    }
    activeQuery = q;
    const seq = ++querySeq;
    setStatus('Поиск в базе…');
    showEmpty(false);
    showSkeleton(true);
    ui.list.replaceChildren();
    resultTotal = 0;
    loadedCount = 0;
    lastResults = [];
    if (ui.more) ui.more.hidden = true;
    updateLauncher(0);
    // Вкладка «Закреплённые»: только локальные ★-записи, без сети.
    if (activeTab === 'pinned') {
      const pinned = pinnedRecords(q);
      showSkeleton(false);
      resultTotal = pinned.length;
      loadedCount = pinned.length;
      if (pinned.length) {
        renderResults(pinned);
        setStatus(q ? 'Закреплённые по запросу' : 'Закреплённые');
        showEmpty(false);
      } else {
        setStatus(q ? 'Среди закреплённых не найдено' : 'Нет закреплённых треков');
        showEmpty(
          true,
          q ? 'Не найдено среди закреплённых' : 'Закреплённых пока нет',
          q
            ? 'Попробуй другой запрос или вкладку «Все».'
            : 'Нажми ★ у трека в результатах — он появится здесь.',
        );
      }
      updateLauncher(resultTotal);
      updateMoreButton();
      updateHead();
      return;
    }
    let r;
    try {
      r = await Y.catalog.search(q, searchOptions(0));
    } catch (e) {
      r = { ok: false, error: String(e?.message || e) };
    }
    if (seq !== querySeq || !enabled) return;
    showSkeleton(false);
    if (!r?.ok) {
      setStatus(r?.error || 'База недоступна.', true);
      showEmpty(true, 'Не удалось выполнить поиск', 'Проверь соединение и повтори запрос.', '!');
      return;
    }
    const rows = Array.isArray(r.results) ? r.results : [];
    resultTotal = Math.max(rows.length, Number.isFinite(r.total) ? r.total : 0);
    loadedCount = rows.length;
    renderResults(rows);
    updateLauncher(resultTotal);
    setStatus(resultStatus());
    updateMoreButton();
    showEmpty(
      !resultTotal,
      q ? 'Запись не найдена' : 'Нет доступных записей',
      q ? 'Попробуй другое название, исполнителя или ID.' : 'Обнови базу и повтори поиск.',
      '♪',
    );
    if (automatic && resultTotal > 0 && rows.length > 0 && !dismissed) setOpened(true);
    updateHead();
  }

  async function loadMore() {
    if (moreBusy || loadedCount >= resultTotal || !ui?.more) return;
    moreBusy = true;
    const seq = querySeq;
    const q = activeQuery;
    ui.more.disabled = true;
    ui.more.textContent = 'Загружаю…';
    try {
      const r = await Y.catalog.search(q, searchOptions(loadedCount));
      if (seq !== querySeq || !enabled) return;
      if (!r?.ok) throw new Error(r?.error || 'Не удалось загрузить ещё');
      const rows = Array.isArray(r.results) ? r.results : [];
      if (Number.isFinite(r.total)) resultTotal = Math.max(resultTotal, r.total);
      appendResults(rows);
      loadedCount += rows.length;
      if (!rows.length) resultTotal = loadedCount;
      setStatus(resultStatus());
      updateMoreButton();
    } catch (e) {
      setStatus(String(e?.message || e), true);
    } finally {
      moreBusy = false;
      ui.more.disabled = false;
      updateMoreButton();
    }
  }

  function queueSearch(q, automatic = false, force = false) {
    clearTimeout(debounce);
    querySeq++;
    debounce = setTimeout(() => search(q, { automatic, force }), DEBOUNCE_MS);
  }

  function manualOpen(allowEmpty = false) {
    dismissed = false;
    setOpened(true);
    if (!enabled) {
      ui.input.value = '';
      updateLauncher(0);
      ui.list.replaceChildren();
      showSkeleton(false);
      resultTotal = 0;
      loadedCount = 0;
      lastResults = [];
      if (ui.more) ui.more.hidden = true;
      setStatus('Антицензура выключена');
      showEmpty(
        true,
        'Антицензура выключена',
        'Включи тумблер выше — база загрузится автоматически.',
        '○',
      );
      ui.input.focus({ preventScroll: true });
      return;
    }
    const route = routeInfo();
    const q = clean(ui.input.value) || (!allowEmpty ? route.id : '') || route.query;
    ui.input.value = q;
    ui.clear.hidden = !q;
    search(q, { force: true });
    ui.input.focus({ preventScroll: true });
  }

  function syncSite(force = false) {
    if (!enabled) return;
    const href = location.href;
    if (!force && href === lastRoute) return;
    lastRoute = href;
    const route = routeInfo();
    lastDirectId = route.id;
    ui.route.hidden = !lastDirectId;
    if (route.query !== lastSiteQuery || force) {
      lastSiteQuery = route.query;
      if (route.query) {
        ui.input.value = route.query;
        ui.clear.hidden = false;
        queueSearch(route.query, true, true);
      } else if (opened && force) queueSearch(ui.input.value, false, true);
      else {
        clearTimeout(debounce);
        querySeq++;
        updateLauncher(0);
        activeQuery = '';
        ui.list.replaceChildren();
        showSkeleton(false);
        if (opened) {
          setStatus('Введи название или артиста');
          showEmpty(false);
        }
      }
    }
  }

  function resetPlayer() {
    playSeq++;
    currentId = '';
    if (playingRow) setRow(playingRow, false, false);
    playingRow = null;
    selectPlayer(false);
    updateControls();
  }

  function applyEnabled(on) {
    on = on === true;
    const was = enabled;
    enabled = on;
    if (host) {
      host.hidden = false;
      host.style.removeProperty('display');
    }
    updateHead();
    if (!enabled) {
      clearTimeout(debounce);
      querySeq++;
      activeQuery = '';
      if (ui) {
        updateLauncher(0);
        ui.list.replaceChildren();
        showSkeleton(false);
        resultTotal = 0;
        loadedCount = 0;
        lastResults = [];
        if (ui.more) ui.more.hidden = true;
        resetPlayer();
        setStatus('Антицензура выключена');
        showEmpty(false);
      }
      return;
    }
    if (!was) syncSite(true);
  }

  /* ── настройки ─────────────────────────────────────────── */

  function settingRow(title, hint, control) {
    const row = el('div', 'set-row');
    const text = el('div', 'set-text');
    text.append(el('strong', null, title), el('span', 'set-hint', hint));
    row.append(text, control);
    return { row, hintEl: text.querySelector('.set-hint') };
  }

  function switchButton(label) {
    const b = el('button', 'sw');
    b.type = 'button';
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', 'false');
    b.setAttribute('aria-pressed', 'false');
    b.setAttribute('aria-label', label);
    return b;
  }

  function buildSettings() {
    const sheet = el('div', 'settings-sheet');
    sheet.hidden = true;
    sheet.setAttribute('aria-label', 'Настройки Yunex');
    const head = el('div', 'sheet-head');
    const back = iconButton('icon-btn', 'back', 'Назад');
    const title = el('h3', 'sheet-title', 'Настройки');
    head.append(back, title);

    const body = el('div', 'sheet-body');

    /* Антицензура */
    const secAnti = el('section', 'section');
    secAnti.append(el('h4', 'section-title', 'Антицензура'));
    const swAnti = switchButton('Антицензура');
    swAnti.classList.add('anti');
    const rowAnti = settingRow(
      'Антицензура',
      'Подменять цензурированные треки восстановленными',
      swAnti,
    );
    const swBadges = switchButton('Индикаторы в списках');
    const rowBadges = settingRow(
      'Индикаторы в списках',
      '⚡ рядом с цензурными треками и кнопка добавления',
      swBadges,
    );
    const swMirrors = switchButton('Зеркала');
    const rowMirrors = settingRow('Зеркала для аудио', 'Аудио напрямую с GitHub', swMirrors);
    secAnti.append(rowAnti.row, rowBadges.row, rowMirrors.row);

    /* База */
    const secBase = el('section', 'section');
    secBase.append(el('h4', 'section-title', 'База треков'));
    const statCount = el('div', 'stat-line');
    statCount.append(el('span', null, 'Записей'), el('b', null, '—'));
    const statUpdated = el('div', 'stat-line');
    statUpdated.append(el('span', null, 'Обновлена'), el('b', null, '—'));
    const statError = el('p', 'set-hint');
    statError.style.margin = '4px 0 2px';
    const btnRow = el('div', 'btn-row');
    const refresh = el('button', 'btn primary', 'Обновить базу');
    refresh.type = 'button';
    btnRow.append(refresh);
    secBase.append(statCount, statUpdated, statError, btnRow);

    /* Плейлист */
    const secPlaylist = el('section', 'section');
    secPlaylist.append(el('h4', 'section-title', 'Плейлист'));
    const plLine = el('div', 'stat-line');
    plLine.append(el('span', null, 'Yunex Uncensored'), el('b', null, 'не создан'));
    const plHint = el(
      'p',
      'set-hint',
      'Нажми ⚡ рядом с цензурным треком — плейлист создастся сам.',
    );
    plHint.style.margin = '4px 0 2px';
    const plBadge = el('span', 'pl-badge', 'готов');
    plBadge.hidden = true;
    const plRow = el('div', 'pl-row');
    const plDelete = el('button', 'btn pl-del', 'Удалить');
    plDelete.type = 'button';
    plDelete.hidden = true;
    plDelete.title = 'Удалить все треки из плейлиста «Yunex Uncensored»';
    plDelete.setAttribute('aria-label', plDelete.title);
    plRow.append(plBadge, plDelete);
    secPlaylist.append(plLine, plHint, plRow);

    /* Приложение */
    const secApp = el('section', 'section');
    secApp.append(el('h4', 'section-title', 'Приложение'));
    const versionLine = el('div', 'stat-line');
    versionLine.append(el('span', null, 'Версия Yunex'), el('b', null, '—'));
    const check = el('button', 'btn', 'Проверить обновления');
    check.type = 'button';
    const appRow = el('div', 'btn-row');
    appRow.append(check);
    const swDownloads = switchButton('Скачивание');
    const rowDownloads = settingRow(
      'Скачивание',
      'Кнопка в меню строки трека. По умолчанию выключено',
      swDownloads,
    );
    secApp.append(versionLine, appRow, rowDownloads.row);

    /* Закреплённые */
    const secHistory = el('section', 'section');
    secHistory.append(el('h4', 'section-title', 'Закреплённые'));
    const histLine = el('div', 'stat-line');
    histLine.append(el('span', null, 'Закреплённых'), el('b', null, '—'));
    const histBtns = el('div', 'btn-row');
    const clearPinned = el('button', 'btn', 'Очистить закреплённые');
    clearPinned.type = 'button';
    histBtns.append(clearPinned);
    secHistory.append(histLine, histBtns);

    /* Исключения антицензуры */
    const secExcl = el('section', 'section');
    secExcl.append(el('h4', 'section-title', 'Исключения антицензуры'));
    const exclHint = el(
      'p',
      'set-hint',
      'Треки и артисты, для которых подмена выключена. Добавить можно из меню ⋯ строки трека.',
    );
    exclHint.style.margin = '4px 0 2px';
    const exclList = el('div', 'excl-list');
    const exclBtns = el('div', 'btn-row');
    const exclClear = el('button', 'btn', 'Сбросить все исключения');
    exclClear.type = 'button';
    exclBtns.append(exclClear);
    secExcl.append(exclHint, exclList, exclBtns);

    body.append(secAnti, secBase, secPlaylist, secHistory, secExcl, secApp);
    sheet.append(head, body);

    back.addEventListener('click', () => toggleSettings(false));
    swAnti.addEventListener('click', () => Y.settings.set({ enabled: !Y.settings.all().enabled }));
    swBadges.addEventListener('click', () => Y.settings.set({ badges: !Y.settings.all().badges }));
    swMirrors.addEventListener('click', () =>
      Y.settings.set({ mirrors: !Y.settings.all().mirrors }),
    );
    swDownloads.addEventListener('click', () =>
      Y.settings.set({ downloads: !Y.settings.all().downloads }),
    );
    clearPinned.addEventListener('click', () => {
      Y.library?.clearPinned?.();
      showToast('Закреплённые очищены');
      syncSettings();
      refreshPinButtons();
      if (!activeQuery) void search('', { force: true });
    });
    exclClear.addEventListener('click', () => {
      Y.settings?.clearExclusions?.();
      showToast('Исключения сброшены');
      syncSettings();
    });
    plDelete.addEventListener('click', async () => {
      if (plDeleteBusy) return;
      if (!plDeleteArmed) {
        plDeleteArmed = true;
        plDelete.textContent = 'Точно удалить всё?';
        plDelete.classList.add('armed');
        if (plDeleteTimer) globalThis.clearTimeout(plDeleteTimer);
        plDeleteTimer = globalThis.setTimeout(() => disarmPlDelete(), 4000);
        return;
      }
      disarmPlDelete();
      plDeleteBusy = true;
      plDelete.disabled = true;
      plDelete.textContent = 'Удаление…';
      try {
        const r = await Y.playlist.clearAll();
        if (r?.ok) {
          showToast(r.removed ? `Плейлист очищен: удалено ${r.removed}` : 'Плейлист уже пуст');
        } else {
          showToast('Не удалось очистить плейлист' + (r?.error ? `: ${r.error}` : ''), true);
        }
      } catch {
        showToast('Не удалось очистить плейлист', true);
      }
      plDeleteBusy = false;
      plDelete.disabled = false;
      plDelete.textContent = 'Удалить';
      syncSettings();
      updateHead();
    });
    refresh.addEventListener('click', () => refreshBase(refresh));
    check.addEventListener('click', () => {
      const fn = /** @type {any} */ (globalThis).__yunexCheckUpdates;
      if (typeof fn === 'function') {
        fn('panel');
        setStatus('Проверяю версию…');
        showToast('Запрос на проверку версии отправлен');
      } else {
        setStatus('Проверка версии доступна только в приложении Yunex');
      }
    });

    return {
      sheet,
      back,
      swAnti,
      swBadges,
      swMirrors,
      rowMirrors,
      swDownloads,
      rowDownloads,
      histLine,
      exclList,
      exclHint,
      exclClear,
      statCount,
      statUpdated,
      statError,
      plLine,
      plHint,
      plBadge,
      plRow,
      plDelete,
      versionLine,
      refresh,
    };
  }

  /** Сброс двухшагового подтверждения кнопки «Удалить» весь плейлист. */
  function disarmPlDelete() {
    plDeleteArmed = false;
    if (plDeleteTimer) {
      globalThis.clearTimeout(plDeleteTimer);
      plDeleteTimer = 0;
    }
    const btn = ui?.settings?.plDelete;
    if (btn && !plDeleteBusy) {
      btn.textContent = 'Удалить';
      btn.classList.remove('armed');
    }
  }

  function syncSettings() {
    if (!ui?.settings) return;
    const s = Y.settings.all();
    ui.settings.swAnti.setAttribute('aria-pressed', String(s.enabled === true));
    ui.settings.swAnti.setAttribute('aria-checked', String(s.enabled === true));
    ui.settings.swBadges.setAttribute('aria-pressed', String(s.badges === true));
    ui.settings.swBadges.setAttribute('aria-checked', String(s.badges === true));
    ui.settings.swMirrors.setAttribute('aria-pressed', String(s.mirrors === true));
    ui.settings.swMirrors.setAttribute('aria-checked', String(s.mirrors === true));
    ui.settings.rowMirrors.hintEl.textContent = s.mirrors
      ? 'Сторонний прокси видит IP и ID треков'
      : 'Аудио напрямую с GitHub';
    ui.settings.rowMirrors.hintEl.classList.toggle('warn', s.mirrors === true);
    ui.settings.swDownloads?.setAttribute('aria-pressed', String(s.downloads === true));
    ui.settings.swDownloads?.setAttribute('aria-checked', String(s.downloads === true));
    if (ui.settings.rowDownloads) {
      ui.settings.rowDownloads.hintEl.textContent = s.downloads
        ? 'Пункт «Скачать» в меню ⋯ строки; при включённых зеркалах аудио идёт через сторонний прокси'
        : 'Кнопка в меню строки трека. По умолчанию выключено';
      ui.settings.rowDownloads.hintEl.classList.toggle('warn', s.downloads === true);
    }
    if (ui.settings.histLine) {
      const pinnedN = Y.library?.pinned?.().length || 0;
      ui.settings.histLine.lastElementChild.textContent = String(pinnedN);
    }
    // Исключения: список с удалением по одному; пусто — подсказка вместо списка.
    if (ui.settings.exclList) {
      const ex = Y.settings?.exclusions?.() || { tracks: [], artists: [] };
      const total = ex.tracks.length + ex.artists.length;
      ui.settings.exclList.replaceChildren();
      ui.settings.exclClear.hidden = total === 0;
      if (ui.settings.exclHint) {
        ui.settings.exclHint.hidden = total > 0;
      }
      const addExclItem = (label, removeLabel, onRemove) => {
        const row = el('div', 'excl-item');
        const text = el('span', 'excl-name', label);
        const del = el('button', 'excl-del', '×');
        del.type = 'button';
        del.title = removeLabel;
        del.setAttribute('aria-label', removeLabel);
        del.addEventListener('click', () => {
          onRemove();
          syncSettings();
        });
        row.append(text, del);
        ui.settings.exclList.append(row);
      };
      for (const id of ex.tracks) {
        addExclItem('Трек ' + id, 'Снова подменять трек ' + id, () =>
          Y.settings.setTrackExcluded(id, false),
        );
      }
      for (const name of ex.artists) {
        addExclItem(name, 'Снова подменять артиста «' + name + '»', () =>
          Y.settings.setArtistExcluded(name, false),
        );
      }
    }
    let cat = null;
    try {
      cat = Y.catalog.state();
    } catch {
      /* каталог недоступен */
    }
    ui.settings.statCount.lastElementChild.textContent = cat
      ? Number(cat.count || 0).toLocaleString('ru-RU')
      : '—';
    ui.settings.statUpdated.lastElementChild.textContent = dateText(cat?.updated);
    ui.settings.statError.textContent = cat?.error || '';
    ui.settings.statError.hidden = !cat?.error;

    const pl = Y.playlist?.status?.();
    ui.settings.plLine.lastElementChild.textContent = pl?.kind || 'не создан';
    ui.settings.plBadge.hidden = !pl?.kind;
    if (ui.settings.plRow) ui.settings.plRow.hidden = !pl?.kind;
    if (ui.settings.plDelete) ui.settings.plDelete.hidden = !pl?.kind;
    disarmPlDelete();
    ui.settings.plHint.textContent = pl?.kind
      ? 'ID сохранён: ' + pl.kind + ' · добавлено ' + pl.added
      : 'Нажми ⚡ рядом с цензурным треком — плейлист создастся сам.';
    ui.settings.versionLine.lastElementChild.textContent = ui.version || '—';

    ui.anti.setAttribute('aria-pressed', String(s.enabled === true));
    ui.anti.setAttribute('aria-checked', String(s.enabled === true));
  }

  function toggleSettings(open) {
    if (!ui?.settings) return;
    const show = typeof open === 'boolean' ? open : ui.settings.sheet.hidden;
    ui.settings.sheet.hidden = !show;
    ui.settingsBtn.setAttribute('aria-expanded', String(show));
    if (show) {
      syncSettings();
      ui.settings.back.focus({ preventScroll: true });
    } else {
      ui.settingsBtn.focus({ preventScroll: true });
    }
  }

  async function refreshBase(button) {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Обновление…';
    try {
      await Y.catalog.refresh();
      alive.reset();
      showToast('База обновлена');
    } catch {
      showToast('Не удалось обновить базу', true);
    }
    button.disabled = false;
    button.textContent = label;
    syncSettings();
    updateHead();
  }

  /* ── сборка DOM ────────────────────────────────────────── */

  function buildToolbar(onSettings) {
    const bar = el('div', 'toolbar');
    const anti = el('button', 'anti-toggle');
    anti.type = 'button';
    anti.setAttribute('aria-pressed', 'false');
    anti.setAttribute('role', 'switch');
    anti.setAttribute('aria-label', 'Антицензура');
    const sw = el('span', 'switch');
    sw.setAttribute('aria-hidden', 'true');
    const label = el('span', 'anti-label', 'Антицензура');
    const state = el('span', 'anti-state', 'Вкл');
    anti.append(sw, label, state);
    anti.addEventListener('click', () => Y.settings.set({ enabled: !Y.settings.all().enabled }));

    const settings = iconButton('icon-btn settings-btn', 'settings', 'Настройки');
    settings.setAttribute('aria-expanded', 'false');
    settings.title = 'Настройки, база и плейлист';
    settings.addEventListener('click', onSettings);
    bar.append(anti, settings);
    return { bar, anti, antiState: state, settings };
  }

  function mount() {
    if (unmounted || host || !document.documentElement) return;
    host = el('div');
    host.dataset.fkRestoreRoot = 'true';
    host.hidden = true;
    host.style.setProperty('display', 'none', 'important');
    const root = host.attachShadow({ mode: 'closed' });
    const style = el('style', null, styles);

    const launcher = el('button', 'launcher');
    launcher.type = 'button';
    launcher.draggable = false;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.setAttribute('aria-label', 'Yunex — восстановленные треки');
    launcher.title = 'Yunex · клик — открыть, потяни — переместить';
    const mark = logo('mark');
    const launchDot = el('span', 'launch-dot');
    const launchCount = el('span', 'launch-count');
    launchCount.hidden = true;
    launcher.append(mark, launchDot, launchCount);

    const panel = el('section', 'panel');
    panel.hidden = true;
    panel.setAttribute('aria-label', 'Yunex — восстановленные треки');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');

    const header = el('header', 'panel-head');
    const identity = el('div', 'identity');
    const brand = logo('brandmark');
    const headText = el('div', 'head-text');
    const title = el('h2', 'title', 'Yunex');
    const subtitle = el('p', 'subtitle');
    const dot = el('span', 'dot');
    const subtitleText = el('span', null, 'Антицензура включена');
    subtitle.append(dot, subtitleText);
    headText.append(title, subtitle);
    identity.append(brand, headText);
    const close = el('button', 'icon-btn close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Свернуть');
    close.title = 'Свернуть (Esc)';
    close.append(el('span', 'close-symbol', '×'));
    header.append(identity, close);

    const settings = buildSettings();
    const toolbar = buildToolbar(() => toggleSettings());

    const form = el('form', 'search');
    const searchWrap = el('div', 'search-wrap');
    const searchIcon = el('span', 'search-icon');
    searchIcon.setAttribute('aria-hidden', 'true');
    const input = el('input', 'field');
    const clear = el('button', 'clear', '×');
    clear.type = 'button';
    clear.hidden = true;
    clear.setAttribute('aria-label', 'Очистить поиск');
    input.type = 'search';
    input.maxLength = MAX_QUERY;
    input.placeholder = 'Трек, артист или ID';
    input.setAttribute('aria-label', 'Поиск в базе');
    searchWrap.append(searchIcon, input, clear);
    form.append(searchWrap);

    const route = el('button', 'route', 'Найти текущий трек по ID');
    route.type = 'button';
    route.hidden = true;

    const tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Разделы панели');
    const tabAll = el('button', 'tab active', 'Все');
    tabAll.type = 'button';
    tabAll.setAttribute('role', 'tab');
    tabAll.setAttribute('aria-selected', 'true');
    const tabPinned = el('button', 'tab', 'Закреплённые');
    tabPinned.type = 'button';
    tabPinned.setAttribute('role', 'tab');
    tabPinned.setAttribute('aria-selected', 'false');
    tabs.append(tabAll, tabPinned);

    const resultsBar = el('div', 'resultsbar');
    const status = el('div', 'status', 'Введи название или артиста');
    const resultCount = el('span', 'result-count');
    status.setAttribute('aria-live', 'polite');
    resultCount.hidden = true;
    resultCount.setAttribute('aria-label', 'Число результатов');
    resultsBar.append(status, resultCount);

    const skeleton = el('div', 'skeleton');
    skeleton.hidden = true;

    const list = el('div', 'list');
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Результаты поиска');

    const more = el('button', 'more');
    more.type = 'button';
    more.hidden = true;
    more.textContent = 'Показать ещё ' + PAGE_SIZE;

    const empty = el('div', 'empty');
    const emptyIcon = el('div', 'empty-icon', '♪');
    const emptyTitle = el('strong');
    const emptyBody = el('span');
    empty.hidden = true;
    empty.append(emptyIcon, emptyTitle, emptyBody);

    const now = el('div', 'now');
    const nowHead = el('div', 'now-head');
    const nowInfo = el('div', 'now-info');
    const nowKicker = el('p', 'now-kicker');
    const eq = el('span', 'eq');
    eq.append(el('i'), el('i'), el('i'));
    eq.hidden = true;
    const kickerText = el('span', null, 'ПЛЕЕР ЯНДЕКС МУЗЫКИ');
    nowKicker.append(eq, kickerText);
    const nowName = el('p', 'now-name');
    const playStatus = el('p', 'play-status');
    const stop = iconButton('stop', 'stop', 'Остановить');
    const versionToggle = el('button', 'now-version', 'Восстановленная версия');
    versionToggle.type = 'button';
    versionToggle.hidden = true;
    now.hidden = true;
    playStatus.setAttribute('aria-live', 'polite');
    nowInfo.append(nowKicker, nowName);
    nowHead.append(nowInfo, versionToggle, stop);
    const playerControls = el('div', 'player-controls');
    const mainPlay = iconButton('main-play', 'play', 'Воспроизвести');
    const timeline = el('div', 'timeline');
    const seek = el('input', 'seek');
    const time = el('div', 'time');
    const timeCurrent = el('span', 'time-current', '0:00');
    const timeTotal = el('span', 'time-total', '0:00');
    const volumeGroup = el('div', 'volume-group');
    const mute = iconButton('control-icon mute', 'volume', 'Выключить звук');
    const volumePanel = el('div', 'volume-panel');
    const volume = el('input', 'volume');
    mainPlay.disabled = true;
    mainPlay.setAttribute('aria-pressed', 'false');
    seek.type = 'range';
    seek.min = '0';
    seek.max = '1000';
    seek.step = '1';
    seek.value = '0';
    seek.disabled = true;
    seek.setAttribute('aria-label', 'Позиция воспроизведения');
    time.append(timeCurrent, timeTotal);
    timeline.append(seek, time);
    volume.type = 'range';
    volume.min = '0';
    volume.max = '100';
    volume.step = '1';
    volume.value = '100';
    volume.setAttribute('aria-label', 'Громкость');
    volumePanel.append(volume);
    mute.setAttribute('aria-pressed', 'false');
    volumeGroup.append(mute, volumePanel);
    playerControls.append(mainPlay, timeline, volumeGroup);
    playerControls.hidden = true;

    const nowBroken = el('div', 'now-broken');
    nowBroken.hidden = true;
    const brokenWrong = el('button', 'now-broken-btn', 'Не та запись');
    brokenWrong.type = 'button';
    const brokenUnplayable = el('button', 'now-broken-btn', 'Не играет');
    brokenUnplayable.type = 'button';
    brokenWrong.title = 'Сообщить, что под этим названием лежит другая запись';
    brokenUnplayable.title = 'Сообщить, что аудио не воспроизводится';
    nowBroken.append(brokenWrong, brokenUnplayable);
    brokenWrong.addEventListener('click', () => {
      const rec = currentRecordForReport();
      if (rec) void Y.report?.submitBroken?.('wrong', rec);
    });
    brokenUnplayable.addEventListener('click', () => {
      const rec = currentRecordForReport();
      if (rec) void Y.report?.submitBroken?.('unplayable', rec);
    });
    now.append(nowHead, playStatus, nowBroken, playerControls);

    const toast = el('div', 'toast hidden');
    toast.setAttribute('role', 'status');
    const toastAction = el('button', 'toast-action', '');
    toastAction.type = 'button';
    toastAction.hidden = true;
    toast.append(el('span', 'toast-icon', '✓'), el('span', 'toast-text'), toastAction);

    const rowMenu = el('div', 'row-menu');
    rowMenu.setAttribute('role', 'menu');
    rowMenu.hidden = true;

    panel.append(
      header,
      toolbar.bar,
      form,
      route,
      tabs,
      resultsBar,
      skeleton,
      list,
      more,
      empty,
      now,
      settings.sheet,
    );
    // Тост — в корне shadow DOM, а не внутри панели: уведомления должны
    // быть видны и при закрытой панели (панель скрывается через hidden).
    root.append(style, panel, launcher, toast, rowMenu);
    document.documentElement.append(host);

    ui = {
      panel,
      launcher,
      launchCount,
      launchDot,
      resultCount,
      subtitleText,
      dot,
      anti: toolbar.anti,
      antiState: toolbar.antiState,
      settingsBtn: toolbar.settings,
      input,
      clear,
      tabAll,
      tabPinned,
      route,
      nowBroken,
      rowMenu,
      toastAction,
      status,
      skeleton,
      list,
      more,
      empty,
      emptyIcon,
      emptyTitle,
      emptyBody,
      now,
      nowName,
      versionToggle,
      playStatus,
      eq,
      playerControls,
      mainPlay,
      seek,
      timeCurrent,
      timeTotal,
      volume,
      mute,
      toast,
      toastText: toast.querySelector('.toast-text'),
      settings,
      version: String(/** @type {any} */ (globalThis).__YUNEX_VERSION__ || ''),
    };

    drag = createDrag({ host, getPanel: () => ui?.panel });

    launcher.addEventListener('click', () => {
      if (drag.consumeSuppressedClick()) return;
      if (opened) {
        dismissed = true;
        setOpened(false);
      } else manualOpen();
    });
    drag.setup(launcher, true, false);
    drag.setup(header, false, true);

    close.addEventListener('click', () => {
      if (!settings.sheet.hidden) toggleSettings(false);
      dismissed = true;
      setOpened(false);
      launcher.focus({ preventScroll: true });
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      search(input.value, { force: true });
    });
    tabAll.addEventListener('click', () => {
      setTab('all');
      void search(input.value, { force: true });
    });
    tabPinned.addEventListener('click', () => {
      setTab('pinned');
      void search(input.value, { force: true });
    });
    input.addEventListener('input', () => {
      clear.hidden = !input.value;
      queueSearch(input.value, false, true);
    });
    clear.addEventListener('click', () => {
      input.value = '';
      clear.hidden = true;
      input.focus({ preventScroll: true });
      search('', { force: true });
    });
    route.addEventListener('click', () => {
      if (lastDirectId) {
        input.value = lastDirectId;
        clear.hidden = false;
        search(lastDirectId, { force: true });
      }
    });
    versionToggle.addEventListener('click', () => toggleVersion());
    more.addEventListener('click', () => loadMore());

    list.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || !e.deltaY) return;
        if (list.scrollHeight <= list.clientHeight + 1) return;
        e.preventDefault();
        e.stopPropagation();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? list.clientHeight : 1;
        list.scrollTop += e.deltaY * unit;
      },
      { passive: false },
    );

    list.addEventListener('scroll', () => closeRowMenu(), { passive: true });
    root.addEventListener('pointerdown', (e) => {
      if (ui.rowMenu.hidden) return;
      if (!ui.rowMenu.contains(/** @type {Node} */ (e.target))) closeRowMenu();
    });

    stop.addEventListener('click', () => stopAudio('Остановлено'));
    mainPlay.addEventListener('click', () => toggleAudio());
    seek.addEventListener('input', seekAudio);
    volume.addEventListener('input', setVolume);
    mute.addEventListener('click', toggleMute);

    /* Клавиатура: ↑↓ по результатам, Enter — играть, Esc — закрыть.
       Слушаем сам хост панели и не отдаём клавиши дальше по документу:
       иначе глобальные хоткеи Яндекс Музыки (лайк, дизлайк, перемотка)
       срабатывают прямо во время набора текста в поиске. Останавливаем
       всплытие уже после поля ввода, чтобы набор и правка текста работали. */
    function swallowKey(e) {
      e.stopPropagation();
    }

    function onKeyDown(e) {
      e.stopPropagation();
      if (!opened) return;
      if (e.key === 'Escape' && ui.rowMenu && !ui.rowMenu.hidden) {
        closeRowMenu();
        return;
      }
      if (e.key === 'Escape') {
        if (!settings.sheet.hidden) {
          toggleSettings(false);
          return;
        }
        dismissed = true;
        setOpened(false);
        launcher.focus({ preventScroll: true });
        return;
      }
      if (!settings.sheet.hidden) return;
      const active = root.activeElement;
      if (e.key === 'Tab') {
        const focusable = /** @type {any[]} */ ([
          ...panel.querySelectorAll('button,input,a[href]'),
        ]).filter((n) => !n.disabled && n.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key === '/' && active !== input) {
        e.preventDefault();
        input.focus({ preventScroll: true });
        return;
      }
      const rows = [...list.querySelectorAll('.row')];
      if (!rows.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        kbIndex += e.key === 'ArrowDown' ? 1 : -1;
        if (kbIndex < 0) kbIndex = rows.length - 1;
        if (kbIndex >= rows.length) kbIndex = 0;
        rows.forEach((r, i) => {
          r.classList.toggle('kb', i === kbIndex);
          r.setAttribute('aria-selected', String(i === kbIndex));
        });
        rows[kbIndex].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter' && kbIndex >= 0 && rows[kbIndex]) {
        e.preventDefault();
        const button = /** @type {HTMLElement|null} */ (rows[kbIndex].querySelector('.play'));
        button?.click();
      }
    }

    host.addEventListener('keydown', onKeyDown);
    host.addEventListener('keypress', swallowKey);
    host.addEventListener('keyup', swallowKey);
    unbindKeys = () => {
      host.removeEventListener('keydown', onKeyDown);
      host.removeEventListener('keypress', swallowKey);
      host.removeEventListener('keyup', swallowKey);
    };

    const offSettings = Y.settings.onChange(() => {
      syncSettings();
      updateHead();
      applyEnabled(Y.settings.all().enabled);
    });

    applyEnabled(Y.settings.all().enabled);
    drag.restore();
    syncSettings();
    updateHead();

    const offCatalog = Y.catalog.onChange(() => {
      updateHead();
      syncSettings();
      if (enabled && (opened || lastSiteQuery)) queueSearch(ui.input.value, !!lastSiteQuery, true);
    });

    // Глобальные слушатели именованы и снимаются в unmount: анонимные
    // переживали выгрузку, дублировались при переинжекции и падали
    // на уже пустом замыкании (ui === null).
    const onDocumentInput = (e) => {
      const target = /** @type {HTMLInputElement} */ (e.target);
      if (!enabled || !isSearchField(target)) return;
      const q = clean(target.value);
      if (!q) {
        lastSiteQuery = '';
        clearTimeout(debounce);
        querySeq++;
        activeQuery = '';
        ui.input.value = '';
        ui.clear.hidden = true;
        ui.list.replaceChildren();
        showSkeleton(false);
        updateLauncher(0);
        if (opened) {
          setStatus('Введи название или артиста');
          showEmpty(false);
        }
        return;
      }
      lastSiteQuery = q;
      ui.input.value = q;
      ui.clear.hidden = false;
      queueSearch(q, true, true);
    };
    document.addEventListener('input', onDocumentInput, true);

    const onRouteChange = () => syncSite();
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('hashchange', onRouteChange);
    let resizeFrame = 0;
    const onResize = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        drag.clampToViewport();
      });
    };
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    const onPageHide = () => stopAudio();
    window.addEventListener('pagehide', onPageHide);

    unbindGlobals = () => {
      try {
        offSettings?.();
      } catch {
        /* уже отписан */
      }
      try {
        offCatalog?.();
      } catch {
        /* уже отписан */
      }
      try {
        offPlaylist?.();
      } catch {
        /* уже отписан */
      }
      offPlaylist = null;
      document.removeEventListener('input', onDocumentInput, true);
      window.removeEventListener('popstate', onRouteChange);
      window.removeEventListener('hashchange', onRouteChange);
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      window.removeEventListener('pagehide', onPageHide);
    };

    controlsTimer = window.setInterval(() => {
      if (enabled && currentId) updateControls();
    }, 700);
    syncTimer = window.setInterval(() => {
      if (unmounted) return;
      // Свёрнутое окно не показываем: незачем пересчитывать стили и
      // читать localStorage каждые полторы секунды в фоне.
      if (document.hidden) return;
      if (!host.isConnected && document.documentElement) document.documentElement.append(host);
      syncSite();
      updateHead();
      refreshResultBadges();
    }, 1500);
  }

  if (document.documentElement) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

  // Удалили плейлист в клиенте — сразу обновляем подпись и настройки,
  // не дожидаясь очередного тика таймера.
  offPlaylist = Y.playlist?.onChange?.(() => {
    if (unmounted) return;
    updateHead();
    syncSettings();
    refreshResultBadges();
  });

  const api = {
    open: () => manualOpen(true),
    search: (q) => search(q, { force: true, automatic: true }),
    play: (id) => {
      const rec = (lastResults || []).find((x) => String(x.id) === String(id));
      if (!rec) return Promise.resolve({ ok: false, error: 'Нет в результатах поиска' });
      const btn =
        ui && ui.list
          ? [...ui.list.querySelectorAll('.play')].find((b) => b.dataset.trackId === String(id))
          : null;
      return Promise.resolve(play(rec, btn)).then(
        () => ({ ok: true }),
        (e) => ({ ok: false, error: String(e?.message || e) }),
      );
    },
    settings: () => toggleSettings(true),
    toast: (text, error) => showToast(text, error),
    setVersion: (v) => {
      if (ui) ui.version = String(v || '');
      syncSettings();
    },
    state: () => {
      const s = nativeState();
      return {
        open: opened,
        currentId,
        paused: s ? !s.playing : null,
        time: s ? Number(s.position) || 0 : 0,
        duration: s ? Number(s.duration) || 0 : 0,
        status: ui?.playStatus ? ui.playStatus.textContent : '',
        native: s,
      };
    },
    close: () => {
      dismissed = true;
      setOpened(false);
    },
    /** Полная выгрузка панели из страницы (выход из приложения). */
    unmount: () => {
      if (unmounted) return;
      unmounted = true;
      unbindKeys?.();
      unbindKeys = null;
      unbindGlobals?.();
      unbindGlobals = null;
      window.clearInterval(controlsTimer);
      window.clearInterval(syncTimer);
      clearTimeout(debounce);
      clearTimeout(toastTimer);
      try {
        if (host && host.isConnected) host.remove();
      } catch {
        /* уже удалён */
      }
      host = null;
      ui = null;
      headKey = '';
    },
  };

  return api;
}
