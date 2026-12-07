/* Панель поиска и плеера в Shadow DOM.
 *
 * Не подменяет каталог и DOM Яндекс Музыки: только собственный изолированный
 * узел поверх интерфейса.
 */
import styles from './styles.css';
import { glyph, iconButton, logo, el } from './dom.js';
import { createDrag } from './drag.js';

const MAX_QUERY = 160;

/**
 * @param {any} Y общий объект Yunex (settings, catalog, native, fast)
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

  const PAGE_SIZE = 50;

  const clean = (v) =>
    String(v ?? '')
      .trim()
      .slice(0, MAX_QUERY);
  const isId = (v) => /^\d{1,20}$/.test(String(v ?? ''));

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

  function setStatus(s, error = false) {
    ui.status.textContent = s;
    ui.status.classList.toggle('error', error);
  }
  function setPlayStatus(s, error = false) {
    ui.playStatus.textContent = s;
    ui.playStatus.classList.toggle('error', error);
  }
  function setOpened(on) {
    opened = Boolean(on);
    ui.panel.hidden = !opened;
    ui.launcher.setAttribute('aria-expanded', String(opened));
    if (opened) requestAnimationFrame(() => drag?.place());
  }
  function compactCount(n) {
    if (n < 1000) return String(n);
    const k = n / 1000;
    return (k >= 10 ? Math.round(k) : Math.round(k * 10) / 10) + 'k';
  }
  function updateLauncher(n) {
    n = Math.max(0, Number(n) || 0);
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
  function showEmpty(
    show,
    primary = 'Запись не найдена',
    secondary = 'Попробуй другое название, исполнителя или ID.',
  ) {
    ui.empty.hidden = !show;
    ui.emptyTitle.textContent = primary;
    ui.emptyBody.textContent = secondary;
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
  function selectPlayer(show) {
    ui.now.hidden = !show;
    ui.panel.classList.toggle('with-player', show);
  }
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
    ui.seek.value = seekable
      ? String(Math.round(Math.min(1, Math.max(0, current / total)) * 1000))
      : '0';
    ui.timeCurrent.textContent = formatTime(current);
    ui.timeTotal.textContent = seekable ? formatTime(total) : '0:00';
    const volume = available && Number.isFinite(Number(s.volume)) ? Number(s.volume) : lastVolume;
    const muted = volume === 0;
    ui.volume.value = String(Math.round(Math.max(0, Math.min(1, volume)) * 100));
    glyph(ui.mute, muted ? 'volume-mute' : 'volume');
    ui.mute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
    ui.mute.setAttribute('aria-pressed', String(muted));
    if (available && s.title)
      ui.nowName.textContent = s.title + (s.artists ? ' · ' + s.artists : '');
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
    const r = await Y.native.play(list, index);
    if (seq !== playSeq || !enabled) return;
    if (!r || !r.ok) {
      stopAudio('', true);
      setPlayStatus(r?.error || 'Не удалось запустить трек.', true);
      return;
    }
    setPlayStatus('Играет в Яндекс Музыке · поток');
    setTimeout(updateControls, 150);
  }
  function duration(ms) {
    const sec = Math.floor(Number(ms) / 1000);
    return Number.isFinite(sec) && sec > 0 && sec < 36000
      ? Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
      : '';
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
      const button = iconButton('play', 'play', 'Воспроизвести ' + rec.title);
      const track = el('div', 'track');
      const name = el('span', 'track-name', rec.title);
      const artist = el('span', 'artist', rec.artists || 'Неизвестный исполнитель');
      const meta = el('div', 'meta');
      const tag = el(
        'span',
        'tag' + (rec.synthetic ? ' synthetic' : ''),
        rec.synthetic ? 'ВОССТАНОВЛЕН' : 'ИЗ БАЗЫ',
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
      meta.append(tag);
      const time = duration(rec.durationMs);
      if (time) meta.append(el('span', 'duration', time));
      row.append(button, track, meta);
      lastResults.push(rec);
      ui.list.append(row);
      if (currentId === rec.id) {
        if (playingRow && playingRow !== button) setRow(playingRow, false, false);
        playingRow = button;
        setRow(button, true, true);
      }
      button.addEventListener('click', () => play(rec, button));
    }
  }

  function renderResults(results) {
    ui.list.replaceChildren();
    lastResults = [];
    appendResults(Array.isArray(results) ? results : []);
  }

  function resultStatus() {
    if (!resultTotal) return activeQuery ? 'Ничего не найдено' : 'Каталог пуст';
    if (loadedCount < resultTotal) return 'Показано ' + loadedCount + ' из ' + resultTotal;
    return 'Результаты из локальной базы';
  }

  function updateResultsStatus() {
    if (ui?.status) setStatus(resultStatus());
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
    if (!r?.ok) {
      setStatus(r?.error || 'База недоступна.', true);
      showEmpty(true, 'Не удалось выполнить поиск', 'Проверь соединение и повтори запрос.');
      return;
    }
    const rows = Array.isArray(r.results) ? r.results : [];
    resultTotal = Math.max(rows.length, Number.isFinite(r.total) ? r.total : 0);
    loadedCount = rows.length;
    renderResults(rows);
    updateLauncher(resultTotal);
    updateResultsStatus();
    updateMoreButton();
    showEmpty(
      !resultTotal,
      q ? 'Запись не найдена' : 'Нет доступных записей',
      q
        ? 'Попробуй другое название, исполнителя или ID.'
        : 'Обнови базу расширения и повтори поиск.',
    );
    if (automatic && resultTotal > 0 && rows.length > 0 && !dismissed) setOpened(true);
  }

  /** Догрузить следующую страницу результатов. */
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
      updateResultsStatus();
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
    debounce = setTimeout(() => search(q, { automatic, force }), 250);
  }
  function manualOpen(allowEmpty = false) {
    dismissed = false;
    setOpened(true);
    if (!enabled) {
      ui.input.value = '';
      updateLauncher(0);
      ui.list.replaceChildren();
      resultTotal = 0;
      loadedCount = 0;
      lastResults = [];
      if (ui.more) ui.more.hidden = true;
      setStatus('Антицензура выключена');
      showEmpty(
        true,
        'Антицензура выключена',
        'Нажми кнопку «Антицензура» выше — база загрузится автоматически.',
      );
      ui.input.focus({ preventScroll: true });
      return;
    }
    const route = routeInfo();
    const q = clean(ui.input.value) || (!allowEmpty ? route.id : '') || route.query;
    ui.input.value = q;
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
        queueSearch(route.query, true, true);
      } else if (opened && force) queueSearch(ui.input.value, false, true);
      else {
        clearTimeout(debounce);
        querySeq++;
        updateLauncher(0);
        activeQuery = '';
        ui.list.replaceChildren();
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
    if (!enabled) {
      clearTimeout(debounce);
      querySeq++;
      activeQuery = '';
      if (ui) {
        updateLauncher(0);
        ui.list.replaceChildren();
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
  /** Плашка настроек: зеркала, обновление базы и проверка версии. */
  function buildSettings() {
    const box = el('div', 'settings');
    box.hidden = true;
    box.setAttribute('aria-label', 'Настройки Yunex');

    const mirrorRow = el('div', 'setting-row');
    const mirrorText = el('div', 'setting-text');
    const mirrorHint = el('span', 'setting-hint', 'Аудио напрямую с GitHub');
    mirrorText.append(el('strong', null, 'Зеркала'), mirrorHint);
    const mirrors = el('button', 'tool setting-switch', 'Выкл');
    mirrors.type = 'button';
    mirrors.addEventListener('click', () => Y.settings.set({ mirrors: !Y.settings.all().mirrors }));
    mirrorRow.append(mirrorText, mirrors);

    const baseRow = el('div', 'setting-row');
    const baseText = el('div', 'setting-text');
    baseText.append(
      el('strong', null, 'База треков'),
      el('span', 'setting-hint', 'Перезагрузить внешний каталог'),
    );
    const refresh = el('button', 'tool', 'Обновить');
    refresh.type = 'button';
    refresh.addEventListener('click', () => refreshBase(refresh));
    baseRow.append(baseText, refresh);

    const versionRow = el('div', 'setting-row');
    const versionText = el('div', 'setting-text');
    versionText.append(
      el('strong', null, 'Версия приложения'),
      el('span', 'setting-hint', 'Сравнить с последним релизом на GitHub'),
    );
    const version = el('button', 'tool', 'Проверить');
    version.type = 'button';
    version.addEventListener('click', () => {
      const check = /** @type {any} */ (globalThis).__yunexCheckUpdates;
      if (typeof check === 'function') {
        check('panel');
        setStatus('Проверяю версию…');
      } else {
        setStatus('Проверка версии доступна только в приложении Yunex');
      }
    });
    versionRow.append(versionText, version);

    box.append(mirrorRow, baseRow, versionRow);
    return { box, mirrors, mirrorHint, refresh, version };
  }

  function buildToolbar(onSettings) {
    const bar = el('div', 'toolbar');
    const anti = el('button', 'tool anti');
    anti.type = 'button';
    anti.append(el('span', null, 'Антицензура'));
    const settings = el('button', 'tool settings-btn', 'Настройки');
    settings.type = 'button';
    settings.setAttribute('aria-expanded', 'false');
    settings.title = 'Зеркала, база и проверка версии';
    anti.addEventListener('click', () => Y.settings.set({ enabled: !Y.settings.all().enabled }));
    settings.addEventListener('click', onSettings);
    bar.append(anti, settings);
    return { bar, anti, settings };
  }
  async function refreshBase(button) {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Обновление…';
    try {
      await Y.catalog.refresh();
    } catch {
      /* источник недоступен — состояние покажет панель */
    }
    button.disabled = false;
    button.textContent = label;
  }
  function updateAnti(on) {
    if (!ui?.anti) return;
    on = on === true;
    ui.anti.setAttribute('aria-pressed', String(on));
    ui.anti.title = on ? 'Антицензура включена' : 'Антицензура выключена';
  }
  function updateMirrors(on) {
    if (!ui?.mirrors) return;
    on = on === true;
    ui.mirrors.setAttribute('aria-pressed', String(on));
    ui.mirrors.textContent = on ? 'Вкл' : 'Выкл';
    ui.mirrors.title = on
      ? 'Зеркала включены: сторонний прокси видит IP и ID треков'
      : 'Зеркала выключены: аудио качается напрямую с GitHub';
    ui.mirrorHint.textContent = on
      ? 'Сторонний прокси видит IP и ID треков'
      : 'Аудио напрямую с GitHub';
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
    const mark = logo('mark');
    const launchCount = el('span', 'launch-count');
    launcher.type = 'button';
    launcher.draggable = false;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.setAttribute('aria-label', 'Yunex — восстановленные треки');
    launcher.title = 'Yunex · клик — открыть, потяни — переместить';
    launchCount.hidden = true;
    launcher.append(mark, launchCount);
    const panel = el('section', 'panel');
    panel.hidden = true;
    panel.setAttribute('aria-label', 'Yunex — восстановленные треки');
    panel.setAttribute('role', 'region');
    const header = el('header');
    const identity = el('div', 'identity');
    const brand = logo('brandmark');
    const heading = el('div');
    const title = el('h2', 'title', 'Yunex');
    const close = el('button', 'close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Свернуть');
    close.title = 'Свернуть (Esc)';
    const closeSign = el('span', 'close-symbol', '×');
    closeSign.setAttribute('aria-hidden', 'true');
    close.append(closeSign);
    heading.append(title);
    identity.append(brand, heading);
    header.append(identity, close);
    const form = el('form', 'search');
    const searchWrap = el('div', 'search-wrap');
    const searchIcon = el('span', 'search-icon');
    const input = el('input', 'field');
    const find = el('button', 'find', 'Найти');
    searchIcon.setAttribute('aria-hidden', 'true');
    input.type = 'search';
    input.maxLength = MAX_QUERY;
    input.placeholder = 'Трек, артист или ID';
    input.setAttribute('aria-label', 'Поиск в базе');
    find.type = 'submit';
    searchWrap.append(searchIcon, input);
    form.append(searchWrap, find);
    const route = el('button', 'route', 'Найти текущий трек по ID');
    route.type = 'button';
    route.hidden = true;
    const resultsBar = el('div', 'resultsbar');
    const status = el('div', 'status', 'Введи название или артиста');
    const resultCount = el('span', 'result-count');
    status.setAttribute('aria-live', 'polite');
    resultCount.hidden = true;
    resultCount.setAttribute('aria-label', 'Число результатов');
    resultsBar.append(status, resultCount);
    const list = el('div', 'list');
    const more = el('button', 'more');
    more.type = 'button';
    more.hidden = true;
    more.textContent = 'Показать ещё ' + PAGE_SIZE;
    const empty = el('div', 'empty');
    const emptyTitle = el('strong');
    const emptyBody = el('span');
    empty.hidden = true;
    empty.append(emptyTitle, emptyBody);
    const now = el('div', 'now');
    const nowHead = el('div', 'now-head');
    const nowInfo = el('div', 'now-info');
    const nowKicker = el('p', 'now-kicker', 'ПЛЕЕР ЯНДЕКС МУЗЫКИ');
    const nowName = el('p', 'now-name');
    const playStatus = el('p', 'play-status');
    const stop = iconButton('stop', 'stop', 'Остановить');
    now.hidden = true;
    playStatus.setAttribute('aria-live', 'polite');
    nowInfo.append(nowKicker, nowName);
    nowHead.append(nowInfo, stop);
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
    const settings = buildSettings();
    function toggleSettings() {
      const open = settings.box.hidden;
      settings.box.hidden = !open;
      toolbar.settings.setAttribute('aria-expanded', String(open));
    }
    const toolbar = buildToolbar(toggleSettings);
    panel.append(
      header,
      form,
      route,
      resultsBar,
      toolbar.bar,
      settings.box,
      list,
      more,
      empty,
      now,
    );
    root.append(style, panel, launcher);
    document.documentElement.append(host);
    ui = {
      panel,
      launcher,
      launchCount,
      resultCount,
      input,
      route,
      status,
      list,
      more,
      empty,
      emptyTitle,
      emptyBody,
      now,
      nowName,
      playStatus,
      playerControls,
      mainPlay,
      seek,
      timeCurrent,
      timeTotal,
      volume,
      mute,
      anti: toolbar.anti,
      settingsToggle: toolbar.settings,
      settings: settings.box,
      mirrors: settings.mirrors,
      mirrorHint: settings.mirrorHint,
      refresh: settings.refresh,
      version: settings.version,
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
      if (!settings.box.hidden) toggleSettings();
      dismissed = true;
      setOpened(false);
      launcher.focus({ preventScroll: true });
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      search(input.value, { force: true });
    });
    input.addEventListener('input', () => queueSearch(input.value, false, true));
    route.addEventListener('click', () => {
      if (lastDirectId) {
        input.value = lastDirectId;
        search(lastDirectId, { force: true });
      }
    });
    more.addEventListener('click', () => loadMore());
    // Панель живёт поверх плеера Яндекс Музыки: в полноэкранном режиме он
    // перехватывает wheel, поэтому прокручиваем список вручную.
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
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!settings.box.hidden) {
          toggleSettings();
          return;
        }
        dismissed = true;
        setOpened(false);
        launcher.focus({ preventScroll: true });
      }
    });
    updateAnti(Y.settings.all().enabled);
    updateMirrors(Y.settings.all().mirrors);
    Y.settings.onChange(() => {
      updateAnti(Y.settings.all().enabled);
      updateMirrors(Y.settings.all().mirrors);
    });
    applyEnabled(Y.settings.all().enabled);
    drag.restore();
    Y.catalog.onChange(() => {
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
          ui.list.replaceChildren();
          updateLauncher(0);
          if (opened) {
            setStatus('Введи название или артиста');
            showEmpty(false);
          }
          return;
        }
        lastSiteQuery = q;
        ui.input.value = q;
        queueSearch(q, true, true);
      },
      true,
    );
    window.addEventListener('popstate', () => syncSite());
    window.addEventListener('hashchange', () => syncSite());
    window.addEventListener('resize', () => drag.clampToViewport());
    window.addEventListener('pagehide', () => stopAudio());
    setInterval(() => {
      if (enabled && currentId) updateControls();
    }, 700);
    setInterval(() => {
      if (!host.isConnected && document.documentElement) document.documentElement.append(host);
      syncSite();
    }, 850);
  }

  if (document.documentElement) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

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
  };

  return api;
}
