/* Индикаторы цензуры в списках треков Яндекс Музыки.
 *
 * Трек считается цензурным, если для его ID есть восстановленная версия во
 * внешней базе. Рядом с названием появляется маленькая кнопка: по клику
 * восстановленная версия загружается в плейлист «Yunex Uncensored».
 *
 * Работаем только с DOM страницы: MutationObserver ловит виртуальные списки,
 * а слабая периодическая проверка страхует от пересоздания контейнеров.
 */

const BADGE_CLASS = 'ymu-cbadge';
const TRACK_MARK = 'data-ymu-track';

const STYLE = `
.${BADGE_CLASS}{
  all: unset;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin: 0 6px 0 0;
  padding: 0;
  border-radius: 5px;
  vertical-align: -3px;
  cursor: pointer;
  color: #ffcc00;
  opacity: .78;
  transition: opacity .15s ease, background .15s ease, transform .15s ease;
  -webkit-tap-highlight-color: transparent;
}
.${BADGE_CLASS}:hover{opacity:1;background:rgba(255,204,0,.14)}
.${BADGE_CLASS}:active{transform:scale(.9)}
.${BADGE_CLASS}:focus-visible{outline:2px solid #ffcc00;outline-offset:2px;opacity:1}
.${BADGE_CLASS} svg{width:13px;height:13px;display:block;pointer-events:none}
.${BADGE_CLASS}[data-state="added"]{color:#3dd68c;opacity:.9;cursor:default}
.${BADGE_CLASS}[data-state="error"]{color:#ff6b6b}
.${BADGE_CLASS}[data-state="busy"]::before{
  content:'';
  width:10px;height:10px;border-radius:50%;
  border:1.5px solid rgba(255,204,0,.25);
  border-top-color:#ffcc00;
  animation:ymu-cspin .7s linear infinite;
}
.${BADGE_CLASS}[data-state="busy"] svg{display:none}
.${BADGE_CLASS}.bar{width:14px;height:14px;margin:0 4px 0 0;border-radius:4px;vertical-align:-2px}
.${BADGE_CLASS}.bar svg{width:11px;height:11px}
@keyframes ymu-cspin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion: reduce){
  .${BADGE_CLASS},.${BADGE_CLASS}::before{animation:none!important;transition:none!important}
}
`;

const ICONS = {
  bolt: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4.5 13.2c-.3.4 0 1 .5 1H10l-1 7.3c-.1.6.7.9 1 .4L20 10.8c.3-.4 0-1-.5-1H14l1-7.3c.1-.6-.7-.9-1-.4Z"/></svg>',
  check:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 6.8"/></svg>',
  alert:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 7v6"/><circle cx="12" cy="17.2" r="1.1" fill="currentColor" stroke="none"/></svg>',
};

/**
 * Кнопка скачивания строки («Скачать» в aria-label/title). На странице
 * «Мне нравится» название трека не ссылка — якорь только у обложки без
 * текста, поэтому обычный путь бейджа там не срабатывает; ⚡ ставится
 * сразу справа от этой кнопки.
 */
export function findDownloadButton(row) {
  const btns = row?.querySelectorAll ? [...row.querySelectorAll('button, [role="button"], a')] : [];
  return (
    btns.find((b) =>
      /скачать|загруз|download/i.test(
        b.getAttribute?.('aria-label') ||
          b.getAttribute?.('title') ||
          b.getAttribute?.('data-test-id') ||
          b.textContent ||
          '',
      ),
    ) || null
  );
}

/**
 * @param {{catalog: any, settings: any, playlist: any, player?: any, native?: any,
 *   document?: Document, onStatus?: (text: string, error?: boolean) => void,
 *   log?: Function}} options
 */
export function createCensor(options) {
  const catalog = options.catalog;
  const settings = options.settings;
  const playlist = options.playlist;
  const doc = options.document ?? globalThis.document;
  const onStatus = options.onStatus ?? (() => {});
  const log = options.log ?? (() => {});
  const player = options.player;
  const native = options.native;

  let observer = null;
  let scanTimer = 0;
  let interval = 0;
  let running = false;
  /** @type {Set<HTMLButtonElement>} */
  const buttons = new Set();
  /** @type {Map<string, string>} */
  const states = new Map();

  function injectStyle() {
    // CDP внедряет скрипт до появления <html>: молча ждём готовности DOM.
    if (!doc.documentElement) return;
    if (doc.getElementById('ymu-censor-style')) return;
    const style = doc.createElement('style');
    style.id = 'ymu-censor-style';
    style.textContent = STYLE;
    (doc.head || doc.documentElement).append(style);
  }

  /** Подписка на изменения DOM; без корня документа откладывается до scan. */
  function observe() {
    if (observer || !doc.documentElement) return;
    try {
      observer = new MutationObserver(() => {
        if (doc.hidden) return;
        schedule();
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    } catch {
      /* старый движок — останется периодическая проверка */
    }
  }

  function enabled() {
    const all = settings.all();
    return all.enabled === true && all.badges === true;
  }

  function idOf(anchor) {
    try {
      const url = new URL(anchor.getAttribute('href') || '', doc.location?.href || 'https://x/');
      const path = /\/track\/(\d{1,20})(?:\/|$)/.exec(url.pathname);
      if (path) return path[1];
      const query = url.searchParams.get('trackId') || url.searchParams.get('track-id');
      if (query && /^\d{1,20}$/.test(query)) return query;
    } catch {
      /* ссылка могла быть относительной */
    }
    return '';
  }

  function applyState(button, state) {
    if (button.dataset.state === state) return;
    button.dataset.state = state;
    if (state === 'busy') {
      button.replaceChildren();
      button.setAttribute('aria-label', 'Добавляем в Yunex Uncensored');
      button.title = 'Добавляем…';
      button.disabled = true;
      return;
    }
    const icon = state === 'added' ? 'check' : state === 'error' ? 'alert' : 'bolt';
    button.innerHTML = ICONS[icon];
    const label =
      state === 'added'
        ? 'В плейлисте Yunex Uncensored — нажмите, чтобы убрать'
        : state === 'error'
          ? 'Не удалось добавить — нажмите, чтобы повторить'
          : 'Цензурная версия — добавить в Yunex Uncensored';
    button.setAttribute('aria-label', label);
    button.title = label;
    // ✓ кликабельна: повторный клик убирает трек из плейлиста (F3).
    button.disabled = false;
  }

  /** Состояние значка по данным плейлиста: одинаковое во всех местах. */
  function stateFor(id) {
    if (states.get(id) === 'added' || playlist.has?.(id) === true) return 'added';
    if (states.get(id) === 'busy') return 'busy';
    if (states.get(id) === 'error') return 'error';
    return 'idle';
  }

  /** Обновить все значки одного трека (строка, плеер-бар, повторные ссылки). */
  function refreshTrack(id) {
    const key = String(id);
    const state = stateFor(key);
    for (const button of buttons) {
      if (button.getAttribute('data-track-id') === key) applyState(button, state);
    }
  }

  function refreshAll() {
    for (const button of buttons) {
      const id = button.getAttribute('data-track-id');
      if (id) applyState(button, stateFor(id));
    }
  }

  async function add(id) {
    if (states.get(id) === 'busy' || states.get(id) === 'added') return;
    if (!settings.all().enabled) {
      onStatus('Сначала включите антицензуру', true);
      return;
    }
    states.set(id, 'busy');
    refreshTrack(id);
    onStatus('Добавляем восстановленную версию в Yunex Uncensored…');
    const result = await playlist.addTrack({ id });
    if (result?.ok) {
      states.set(id, 'added');
      refreshTrack(id);
      onStatus(
        result.duplicate
          ? 'Этот трек уже есть в Yunex Uncensored'
          : 'Добавлено в плейлист Yunex Uncensored',
      );
    } else {
      states.set(id, 'error');
      refreshTrack(id);
      onStatus(result?.error || 'Не удалось добавить трек', true);
      log('badge add failed', id, result?.error || '');
    }
  }

  /** Клик по ✓: убирает трек из Yunex Uncensored и возвращает значок в ⚡. */
  async function remove(id) {
    if (states.get(id) === 'busy') return;
    if (typeof playlist.removeTrack !== 'function') {
      onStatus('Удаление из плейлиста пока недоступно', true);
      return;
    }
    states.set(id, 'busy');
    refreshTrack(id);
    onStatus('Убираем трек из Yunex Uncensored…');
    const result = await playlist.removeTrack({ id });
    if (result?.ok) {
      states.delete(id);
      refreshTrack(id);
      onStatus('Убрано из Yunex Uncensored');
    } else {
      states.set(id, 'error');
      refreshTrack(id);
      onStatus(result?.error || 'Не удалось убрать трек', true);
      log('badge remove failed', id, result?.error || '');
    }
  }

  /**
   * @param {string} id
   */
  function createBadge(id) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = BADGE_CLASS;
    button.dataset.trackId = id;
    button.setAttribute('aria-label', 'Добавить в Yunex Uncensored');
    button.title = 'Добавить в Yunex Uncensored';
    applyState(button, stateFor(id));
    button.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (stateFor(id) === 'added') remove(id);
        else add(id);
      },
      true,
    );
    return button;
  }

  /**
   * Строка трека: у неё может быть несколько ссылок на тот же трек (обложка,
   * название, исполнители), а кнопка нужна одна.
   */
  function rowOf(anchor) {
    const sel =
      '[class*="CommonTrack_root"], [class*="Track_root"], [class*="track_root"], li, [role="listitem"]';
    // Кандидаты в строку — подходящие предки снизу вверх до контейнера списка.
    // Самый высокий брать нельзя: в каруселях несколько строк лежат в одном
    // LI, и метка на LI стиралась соседними треками (бейджи пропадали).
    // Ближайший тоже нельзя: обёртка обложки вида Track_root__cover матчится
    // по подстроке, но самой строки в ней нет. Поэтому: первый кандидат
    // с кнопкой скачивания, иначе первый с кнопками и текстовой ссылкой
    // на трек, иначе ближайший.
    const candidates = [];
    let el = anchor.parentElement;
    for (let i = 0; el && i < 12; i++) {
      if (el.matches?.(sel)) candidates.push(el);
      const tag = el.tagName;
      if (tag === 'UL' || tag === 'OL' || el.getAttribute?.('role') === 'list') break;
      el = el.parentElement;
    }
    if (!candidates.length) return anchor.closest?.(sel) || anchor.parentElement;
    for (const cand of candidates) {
      if (findDownloadButton(cand)?.parentElement) return cand;
    }
    for (const cand of candidates) {
      if (!cand.querySelector?.('button')) continue;
      const links = cand.querySelectorAll?.(
        'a[href*="/track/"], a[href*="trackId="], a[href*="track-id="]',
      );
      if (links && [...links].some((a) => a.textContent?.trim())) return cand;
    }
    return candidates[0];
  }

  /** Снять метку и кнопку со строки (при переиспользовании узла списком). */
  function clearRow(row) {
    const badge = row.querySelector(`.${BADGE_CLASS}`);
    if (badge) {
      buttons.delete(badge);
      badge.remove();
    }
    row.removeAttribute(TRACK_MARK);
  }

  /** Нижняя панель плеера: разметка отличается между версиями клиента. */
  function playerBar() {
    return doc.querySelector(
      '[data-test-id="VIBE_PLAYERBAR"], [data-test-id*="PLAYERBAR"], [class*="PlayerBarDesktopWithBackgroundProgressBar_root"]',
    );
  }

  function playerTrackId() {
    // Надёжнее всего — состояние нативного плеера: ID есть и до первого
    // перехвата file-info, и в «Моей волне», где у названия нет ссылки.
    const cur = native?.state?.();
    if (cur && cur.id) return String(cur.id);
    const st = player?.status?.();
    if (st && st.trackId) return String(st.trackId);
    const m = /\/tracks\/(\d{1,20})/.exec((st && st.src) || '');
    if (m) return m[1];
    // Фолбэк: в баре иногда есть ссылка/элемент с track id.
    const bar = playerBar();
    const a = bar?.querySelector?.('a[href*="/track/"], a[href*="trackId="], a[href*="track-id="]');
    return a ? idOf(a) : '';
  }

  /** Значок цензуры в плеер-баре «Моей волны»: ссылки на трек в этой разметке нет. */
  function scanPlayerBar() {
    const bar = playerBar();
    if (!bar) return;
    const name =
      bar.querySelector('[data-test-id="VIBE_PLAYERBAR_TRACK_NAME"]') ||
      bar.querySelector('[data-test-id*="TRACK_NAME"]') ||
      bar.querySelector(
        '[class*="Meta_titleContainer"] a[href*="/album/"], [class*="Meta_titleContainer"] [title]',
      );
    const holder = name?.parentElement || bar.querySelector('[class*="Meta_titleContainer"]');
    if (!holder) return;
    const current = holder.querySelector('.' + BADGE_CLASS + '.bar');
    const id = playerTrackId();
    if (!id || !catalog.has(id)) {
      current?.remove();
      return;
    }
    if (current) {
      if (current.getAttribute('data-track-id') === id) return;
      current.remove();
    }
    const button = createBadge(id);
    button.classList.add('bar');
    button.setAttribute('data-track-id', id);
    holder.insertBefore(button, name?.nextSibling || holder.firstChild);
    buttons.add(button);
  }

  function scan() {
    scanTimer = 0;
    if (!running || !enabled()) return;
    if (!doc.documentElement) {
      // Страница ещё не разобрана — повторим после появления корня.
      schedule(400);
      return;
    }
    injectStyle();
    observe();
    // Виртуальные списки выбрасывают строки из DOM: без чистки Set копил бы
    // ссылки на отсоединённые кнопки, а счётчик статуса врал бы.
    for (const button of buttons) {
      if (!button.isConnected) buttons.delete(button);
    }
    const anchors = doc.querySelectorAll(
      'a[href*="/track/"], a[href*="trackId="], a[href*="track-id="]',
    );
    // В плеер-баре значок рисует scanPlayerBar (молния), а не строковый
    // вариант: иначе в баре оказывались две метки рядом.
    const bar = playerBar();
    /** Строки без кнопки скачивания: второй проход после цикла. */
    const pending = [];
    for (const anchor of anchors) {
      if (bar && bar.contains(anchor)) continue;
      const id = idOf(anchor);
      const row = rowOf(anchor);
      if (!row) continue;
      const marked = row.getAttribute(TRACK_MARK);
      // Строка могла быть переиспользована под другой трек — метку обновляем.
      // Бейдж мог снести ре-рендер виртуализированного списка при сохранении
      // атрибута строки — тогда ставим заново, а не пропускаем строку навсегда.
      if (marked && marked === id) {
        const existing = row.querySelector(`.${BADGE_CLASS}`);
        if (existing && buttons.has(existing)) continue;
        clearRow(row);
      } else if (marked) {
        clearRow(row);
      }
      if (!id || !catalog.has(id)) continue;
      if (!anchor.textContent.trim()) {
        // Ссылка без текста (обложка): у названия ссылки может не быть
        // («Мне нравится»). Ставим ⚡ справа от кнопки скачивания строки.
        // Кнопки пока нет (может появиться при наведении) — не помечаем:
        // второй проход ниже поставит ⚡ у обложки, если строку за это
        // время не обработает ссылка с названием.
        const dl = findDownloadButton(row);
        if (!dl?.parentElement) {
          pending.push({ anchor, row, id });
          continue;
        }
        const button = createBadge(id);
        dl.parentElement.insertBefore(button, dl.nextSibling || null);
        row.setAttribute(TRACK_MARK, id);
        buttons.add(button);
      } else {
        // Ставим кнопку перед ссылкой на трек — рядом с названием, не поверх UI.
        const button = createBadge(id);
        anchor.parentElement?.insertBefore(button, anchor);
        row.setAttribute(TRACK_MARK, id);
        buttons.add(button);
      }
    }
    // «Мне нравится» без download-кнопки в строке: иначе ⚡ негде ставить.
    for (const { anchor: a2, row: r2, id: id2 } of pending) {
      if (r2.getAttribute(TRACK_MARK) || !a2.parentElement) continue;
      const button = createBadge(id2);
      a2.parentElement.insertBefore(button, a2.nextSibling || null);
      r2.setAttribute(TRACK_MARK, id2);
      buttons.add(button);
    }
    scanPlayerBar();
    // Статус мог измениться из панели или из другого места: один и тот же
    // трек должен выглядеть одинаково в списке и в плеер-баре.
    refreshAll();
  }

  function schedule(delay = 250) {
    if (!running) return;
    if (scanTimer) return;
    scanTimer = globalThis.setTimeout(scan, delay);
  }

  function removeAll() {
    for (const button of buttons) {
      try {
        button.remove();
      } catch {
        /* узел уже удалён вместе с контейнером */
      }
    }
    buttons.clear();
    for (const row of doc.querySelectorAll(`[${TRACK_MARK}]`)) {
      row.removeAttribute(TRACK_MARK);
    }
  }

  function start() {
    if (running) return;
    running = true;
    injectStyle();
    observe();
    interval = globalThis.setInterval(() => {
      if (doc.hidden) return;
      if (!enabled()) {
        if (buttons.size) removeAll();
        return;
      }
      schedule(0);
    }, 2500);
    catalog.onChange?.(() => schedule(0));
    playlist?.onChange?.((reason) => {
      // Конкретный трек убрали из плейлиста (клик по ✓, панель, самолечение):
      // его состояние «added» устарело, остальные значки пересчитаются по has().
      if (reason === 'track-removed') {
        states.clear();
        refreshAll();
        return;
      }
      // Плейлист удалён вручную: прежние «✓» относятся к несуществующему
      // плейлисту, а кнопки в состоянии added заблокированы. Снимаем метки и
      // пересканируем, чтобы треки снова можно было добавить.
      if (reason !== 'removed') return;
      states.clear();
      removeAll();
      if (enabled()) schedule(0);
    });
    settings.onChange?.(() => {
      if (enabled()) schedule(0);
      else removeAll();
    });
    schedule(0);
  }

  function stop() {
    running = false;
    try {
      observer?.disconnect();
    } catch {
      /* уже отключён */
    }
    observer = null;
    if (interval) globalThis.clearInterval(interval);
    interval = 0;
    if (scanTimer) globalThis.clearTimeout(scanTimer);
    scanTimer = 0;
    removeAll();
  }

  function status() {
    return { running, badges: buttons.size, censored: buttons.size };
  }

  return { start, stop, refresh: () => schedule(0), status };
}
