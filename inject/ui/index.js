/* Панель Yunex в Shadow DOM.
 *
 * Не подменяет каталог и DOM Яндекс Музыки: только собственный изолированный
 * узел поверх интерфейса. Палитра и поведение — как у клиента: тёмные
 * поверхности, жёлтый акцент, зелёный только как статус «включено».
 */
import styles from './styles.css';
import { glyph, iconButton, logo, el } from './dom.js';
import { createDrag } from './drag.js';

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

  function formatTime(s) {
    s = Number(s);
    s = Number.isFinite(s) ? Math.max(0, Math.floor(s)) : 0;
    return s >= 3600
      ? Math.floor(s / 3600) +
          ':' +
          String(Math.floor(s / 60) % 60).padStart(2, '0') +
          ':' +
          String(s % 60).padStart(2, '0')
      : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function duration(ms) {
    const sec = Math.floor(Number(ms) / 1000);
    return Number.isFinite(sec) && sec > 0 && sec < 36000 ? formatTime(sec) : '';
  }

  function compactCount(n) {
    if (n < 1000) return String(n);
    const k = n / 1000;
    return (k >= 10 ? Math.round(k) : Math.round(k * 10) / 10) + 'k';
  }

  function dateText(ts) {
    if (!ts) return '—';
    try {
      return new Date(Number(ts)).toLocaleString('ru-RU', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '—';
    }
  }

  /** Подсветка совпадений без innerHTML: текст остаётся текстом. */
  function highlight(text, query) {
    const span = el('span');
    const source = String(text ?? '');
    const terms = String(query || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!terms.length) {
      span.textContent = source;
      return span;
    }
    const lower = source.toLowerCase();
    const ranges = [];
    for (const term of terms) {
      let at = 0;
      while (at < lower.length && ranges.length < 40) {
        const found = lower.indexOf(term, at);
        if (found < 0) break;
        ranges.push([found, found + term.length]);
        at = found + term.length;
      }
    }
    if (!ranges.length) {
      span.textContent = source;
      return span;
    }
    ranges.sort((a, b) => a[0] - b[0]);
    let pos = 0;
    for (const [start, end] of ranges) {
      if (start < pos) continue;
      if (start > pos) span.append(document.createTextNode(source.slice(pos, start)));
      const mark = el('mark');
      mark.textContent = source.slice(start, end);
      span.append(mark);
      pos = end;
    }
    if (pos < source.length) span.append(document.createTextNode(source.slice(pos)));
    return span;
  }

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

  function showToast(text, error = false) {
    if (!ui?.toast) return;
    clearTimeout(toastTimer);
    ui.toastText.textContent = text;
    ui.toast.classList.toggle('error', error);
    ui.toast.querySelector('.toast-icon').textContent = error ? '!' : '✓';
    ui.toast.classList.remove('hidden');
    toastTimer = setTimeout(
      () => ui?.toast.classList.add('hidden'),
      error ? 7000 : 4500,
    );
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

  async function play(record, button) {
    if (!enabled || !isId(record.id)) return;
    if (currentId === record.id) {
      await toggleAudio();
      return;
    }
    const list = lastResults.length ? lastResults : [record];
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
      return;
    }
    // Следующий трек очереди греем заранее: переход между треками без ожидания.
    const next = list[index + 1];
    if (next) warmRecord(next);
    setPlayStatus('Играет в Яндекс Музыке · поток');
    setTimeout(updateControls, 150);
  }

  /* ── результаты ─────────────────────────────────────────── */

  let batchBusy = false;

  /** ID трека из ссылки страницы (…/track/123…, ?trackId=123…). */
  function idFromAnchor(a) {
    const href = a?.getAttribute?.('href') || a?.href || '';
    const m =
      String(href).match(/\/track\/(\d{1,20})(?:[/?&#]|$)/) ||
      String(href).match(/[?&](?:trackId|track-id|track_id)=(\d{1,20})/);
    return m && isId(m[1]) ? m[1] : '';
  }

  /** Все треки страницы, которые есть в восстановленной базе, без дублей. */
  function collectPageTrackIds() {
    const seen = new Set();
    const out = [];
    const anchors = document.querySelectorAll(
      'a[href*="/track/"], a[href*="trackId="], a[href*="track-id="], a[href*="track_id="]',
    );
    for (const a of anchors) {
      const id = idFromAnchor(a);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      let inCatalog = false;
      try {
        inCatalog = Y.catalog?.has?.(id) === true;
      } catch {
        /* каталог недоступен */
      }
      if (inCatalog) out.push(id);
    }
    return out;
  }

  async function addAllPageTracks(button) {
    if (batchBusy) return;
    if (!Y.playlist?.addTrack) {
      showToast('Плейлист доступен только в приложении Yunex', true);
      return;
    }
    const ids = collectPageTrackIds();
    if (!ids.length) {
      showToast('На странице нет треков из базы Yunex', true);
      return;
    }
    batchBusy = true;
    button.disabled = true;
    const label = button.textContent;
    let ok = 0;
    let dup = 0;
    let fail = 0;
    try {
      for (let i = 0; i < ids.length; i++) {
        if (unmounted) break;
        button.textContent = 'Добавляем ' + (i + 1) + '/' + ids.length + '…';
        const id = ids[i];
        if (Y.playlist.has?.(id) === true) {
          dup++;
          continue;
        }
        try {
          const r = await Y.playlist.addTrack({ id });
          if (r?.ok && r.duplicate) dup++;
          else if (r?.ok) ok++;
          else fail++;
        } catch {
          fail++;
        }
      }
    } finally {
      batchBusy = false;
      button.disabled = false;
      button.textContent = label;
    }
    Y.censor?.refresh?.();
    updateHead();
    syncSettings();
    refreshResultBadges();
    showToast(
      'Добавлено: ' + ok + ' · уже в плейлисте: ' + dup + ' · ошибок: ' + fail,
      fail > 0 && !ok && !dup,
    );
  }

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
      Y.player?.setTrackOverride?.(vs.originalId, false);
      stopAudio();
      const seq = playSeq;
      currentId = record.id;
      selectPlayer(true);
      ui.nowName.textContent = record.title + (record.artists ? ' · ' + record.artists : '');
      setPlayStatus('Открываем оригинал в плеере Яндекс Музыки…');
      const r = await Y.native.play([record], 0);
      if (seq !== playSeq || unmounted) return;
      if (!r || !r.ok) {
        stopAudio('', true);
        setPlayStatus(r?.error || 'Не удалось запустить оригинал трека.', true);
        return;
      }
      setPlayStatus('Играет оригинал трека');
      showToast('Оригинал трека');
      setTimeout(updateControls, 150);
      return;
    }
    const next = !vs.restored;
    Y.player?.setTrackOverride?.(vs.restoredId, next);
    try {
      await Y.native.reload();
    } catch {
      /* плеер не готов */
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
    if (button.dataset.state === 'busy' || button.dataset.state === 'added') return;
    button.dataset.state = 'busy';
    button.textContent = '◌';
    const result = await Y.playlist.addTrack(record);
    if (result?.ok) {
      button.dataset.state = 'added';
      button.textContent = '✓';
      button.title = 'Уже в Yunex Uncensored';
      showToast(result.duplicate ? 'Трек уже в Yunex Uncensored' : 'Добавлено в Yunex Uncensored');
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
        button.title = 'Уже в Yunex Uncensored';
        button.setAttribute('aria-label', 'Уже в Yunex Uncensored');
      } else if (button.dataset.state === 'added' || !button.dataset.state) {
        button.dataset.state = 'idle';
        button.textContent = '+';
        const title = button.dataset.trackTitle || 'трек';
        button.title = 'Добавить в Yunex Uncensored';
        button.setAttribute('aria-label', 'Добавить «' + title + '» в Yunex Uncensored');
      }
    }
  }

  function appendResults(results) {
    for (const item of results) {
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
      const time = duration(rec.durationMs);
      const add = el('button', 'add-row', '+');
      add.type = 'button';
      add.dataset.trackId = rec.id;
      add.dataset.trackTitle = rec.title;
      add.title = 'Добавить в Yunex Uncensored';
      add.setAttribute('aria-label', 'Добавить «' + rec.title + '» в Yunex Uncensored');
      if (Y.playlist?.has?.(rec.id)) {
        add.dataset.state = 'added';
        add.textContent = '✓';
      }
      add.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        addFromRow(rec, add);
      });
      meta.append(tag);
      if (time) meta.append(el('span', 'duration', time));
      meta.append(add);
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
      const warmRow = () => warmRecord(rec);
      row.addEventListener('pointerenter', warmRow);
      row.addEventListener('focusin', warmRow);
    }
    // Первые строки греем сразу при рендере: клик обычно следует раньше,
    // чем успевает отработать прогрев по наведению на медленной сети.
    for (const rec of (Array.isArray(results) ? results : []).slice(0, 8)) warmRecord(rec);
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
    let r;
    try {
      r = await Y.catalog.search(q, { offset: 0, limit: PAGE_SIZE });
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
      const r = await Y.catalog.search(q, { offset: loadedCount, limit: PAGE_SIZE });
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
    secPlaylist.append(plLine, plHint, plBadge);

    /* Приложение */
    const secApp = el('section', 'section');
    secApp.append(el('h4', 'section-title', 'Приложение'));
    const versionLine = el('div', 'stat-line');
    versionLine.append(el('span', null, 'Версия Yunex'), el('b', null, '—'));
    const check = el('button', 'btn', 'Проверить обновления');
    check.type = 'button';
    const appRow = el('div', 'btn-row');
    appRow.append(check);
    secApp.append(versionLine, appRow);

    body.append(secAnti, secBase, secPlaylist, secApp);
    sheet.append(head, body);

    back.addEventListener('click', () => toggleSettings(false));
    swAnti.addEventListener('click', () => Y.settings.set({ enabled: !Y.settings.all().enabled }));
    swBadges.addEventListener('click', () => Y.settings.set({ badges: !Y.settings.all().badges }));
    swMirrors.addEventListener('click', () =>
      Y.settings.set({ mirrors: !Y.settings.all().mirrors }),
    );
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
      statCount,
      statUpdated,
      statError,
      plLine,
      plHint,
      plBadge,
      versionLine,
      refresh,
    };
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
    if (host || !document.documentElement) return;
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

    const batchAdd = el('button', 'route batch-add', 'Добавить все треки страницы в Uncensored');
    batchAdd.type = 'button';
    batchAdd.title = 'Ссылки на треки со страницы, которые есть в базе Yunex';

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
    now.append(nowHead, playStatus, playerControls);

    const toast = el('div', 'toast hidden');
    toast.setAttribute('role', 'status');
    toast.append(el('span', 'toast-icon', '✓'), el('span', 'toast-text'));

    panel.append(
      header,
      toolbar.bar,
      form,
      route,
      batchAdd,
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
    root.append(style, panel, launcher, toast);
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
      route,
      batchAdd,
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
    batchAdd.addEventListener('click', () => addAllPageTracks(batchAdd));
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

    Y.settings.onChange(() => {
      syncSettings();
      updateHead();
      applyEnabled(Y.settings.all().enabled);
    });

    applyEnabled(Y.settings.all().enabled);
    drag.restore();
    syncSettings();
    updateHead();

    Y.catalog.onChange(() => {
      updateHead();
      syncSettings();
      if (enabled && (opened || lastSiteQuery)) queueSearch(ui.input.value, !!lastSiteQuery, true);
    });

    document.addEventListener(
      'input',
      (e) => {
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
      },
      true,
    );

    window.addEventListener('popstate', () => syncSite());
    window.addEventListener('hashchange', () => syncSite());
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
    window.addEventListener('pagehide', () => stopAudio());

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
  Y.playlist?.onChange?.(() => {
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
