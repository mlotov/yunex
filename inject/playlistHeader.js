/* Кнопка ⚡ в шапке плейлиста Яндекс Музыки.
 *
 * Справа от штатной кнопки скачивания шапки («Мне нравится» и любых других
 * плейлистов/альбомов) ставится круглая молния в стиле соседних иконок —
 * классы кнопки скачивания копируются, чтобы размер и hover совпадали.
 * Клик добавляет в плейлист «Yunex Uncensored» восстановленные версии всех
 * треков текущего плейлиста, которые есть в базе. Список собирается
 * прокруткой виртуализированного списка, но добавление не ждёт её конца:
 * каждый найденный восстановленный трек сразу уходит в работу — файл
 * скачивается параллельно (до DOWNLOAD_CONCURRENCY одновременно, пока
 * список ещё прокручивается), а загрузка в плейлист сериализуется
 * очередью playlist.addTrack. Уже добавленные треки пропускаются
 * (addTrack сам сообщает duplicate). Нужна включённая антицензура;
 * файлы на компьютер не скачиваются.
 */

const LABEL = 'Добавить восстановленные версии всех треков плейлиста в Yunex Uncensored';
const MARK = 'data-ymu-header-bolt';
const BTN_CLASS = 'ymu-hbolt';
const ROW_SEL = '[class*="Track_root"], [class*="track_root"], li, [role="listitem"]';
const MAX_SCROLL_STEPS = 1000;
const SCROLL_WAIT_MS = 1800;
const SETTLE_MS = 300;
const POLL_MS = 90;
/** Сколько файлов восстановленных версий качаем одновременно во время прокрутки. */
const DOWNLOAD_CONCURRENCY = 3;

// Двойной класс — специфичность выше одного класса соседних кнопок:
// характеристики круглых иконок шапки (40px, светлая иконка, hover светлее)
// гарантируются нашим CSS, а не только скопированными классами.
// Фон — «стекло» как у соседей: полупрозрачный белый поверх blur'а,
// поэтому цвет фона альбома/плейлиста просвечивает и подкрашивает кнопку
// (на зелёном альбоме соседи зеленоватые — и молния такой же станет).
// margin-left:8px — чуть правее предыдущей кнопки ряда.
const STYLE = `
.${BTN_CLASS}.${BTN_CLASS}{
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  width:40px;
  height:40px;
  min-width:40px;
  margin-left:8px;
  padding:0;
  border:0;
  border-radius:50%;
  background:rgba(255,255,255,.08);
  -webkit-backdrop-filter:saturate(1.8) blur(15px);
  backdrop-filter:saturate(1.8) blur(15px);
  color:#e6e6e6;
  cursor:pointer;
  transition:background .15s ease,color .15s ease,opacity .15s ease;
  -webkit-tap-highlight-color:transparent;
}
.${BTN_CLASS}.${BTN_CLASS}:hover{background:rgba(255,255,255,.16);color:#fff}
.${BTN_CLASS}.${BTN_CLASS}:active{background:rgba(255,255,255,.04)}
.${BTN_CLASS}.${BTN_CLASS}:focus-visible{outline:2px solid rgba(255,255,255,.55);outline-offset:2px}
.${BTN_CLASS} svg{width:22px;height:22px;display:block;pointer-events:none}
.${BTN_CLASS}[disabled]{opacity:.55;cursor:default}
.${BTN_CLASS}.${BTN_CLASS}[disabled]:hover{background:rgba(255,255,255,.08);color:#e6e6e6}
@media (prefers-reduced-motion: reduce){
  .${BTN_CLASS}{transition:none!important}
}
`;

// Контурная молния в духе соседних иконок шапки (тонкий штрих, без заливки).
const BOLT_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M13 2 4.8 13.2h5.4L9.2 22 19.4 10.8h-5.2L15 2Z"/></svg>';

function labelOf(el) {
  return (
    el?.getAttribute?.('aria-label') ||
    el?.getAttribute?.('title') ||
    el?.getAttribute?.('data-test-id') ||
    el?.textContent ||
    ''
  );
}

/**
 * Элемент внутри меню/диалога — не якорь для шапочной ⚡. Без этого
 * guard пункт «Скачать» открытого меню «⋯» трека (портал в конце body,
 * вне строк списка) принимался за шапочную кнопку на страницах без
 * шапки, и ⚡ вставлялась прямо в меню трека.
 * @param {any} el
 */
function inMenuOrDialog(el) {
  if (!el) return false;
  if (el.getAttribute?.('role') === 'menuitem') return true;
  return !!el.closest?.(
    '[role="menu"], [role="dialog"], [data-ymu-report-item], [class*="ontextMenu"], [class*="ontextmenu"]',
  );
}

/**
 * Кнопка «Слушать/Воспроизведение» шапки по ЛЮБОМУ источнику подписи.
 * На альбомах у неё aria-label «Воспроизведение» (regex по одной aria
 * не матчился), видимый текст «Слушать», data-test-id PLAY_BUTTON.
 * Раньше fallback случайно находил пункт «Играть следующим» из меню
 * альбома (testid с PLAY) — с guard'ом от меню нужен настоящий хит.
 * @param {any} el
 */
function isPlayButton(el) {
  const re = /слуш|воспроиз|игра|play/i;
  return (
    re.test(el?.getAttribute?.('aria-label') || '') ||
    re.test(el?.getAttribute?.('title') || '') ||
    re.test(el?.getAttribute?.('data-test-id') || '') ||
    re.test(el?.textContent || '')
  );
}

function idFromHref(href) {
  const m =
    /\/track\/(\d{1,20})(?:[/?&#]|$)/.exec(href || '') ||
    /[?&](?:trackId|track-id)=(\d{1,20})/.exec(href || '');
  return m ? m[1] : '';
}

/**
 * Кнопка скачивания в ШАПКЕ страницы (плейлист/альбом): «Скачать» не в строке
 * трека и не в плеер-баре. Строковые кнопки скачивания отсекаются по ближайшей
 * строке, плеер-бар — по data-test-id.
 * @param {Document} doc
 */
export function findHeaderDownloadButton(doc) {
  if (!doc?.querySelectorAll) return null;
  const bar = doc.querySelector?.('[data-test-id="VIBE_PLAYERBAR"], [data-test-id*="PLAYERBAR"]');
  const btns = [...doc.querySelectorAll('button, [role="button"], a')];
  return (
    btns.find((b) => {
      if (!/скачать|загруз|download/i.test(labelOf(b))) return false;
      if (inMenuOrDialog(b)) return false;
      if (b.closest?.(ROW_SEL)) return false;
      if (bar?.contains?.(b)) return false;
      return true;
    }) || null
  );
}

/**
 * Фолбэк для страниц-плейлистов без штатной кнопки скачивания в шапке
 * (разные типы страниц Яндекс Музыки): последняя кнопка ряда действий у
 * «Слушать» — молния ставится после неё. Своя кнопка (по MARK) и строковые
 * кнопки исключены, иначе повторный скан уехал бы дальше по ряду.
 * @param {Document} doc
 */
export function findHeaderFallback(doc) {
  if (!doc?.querySelectorAll) return null;
  const bar = doc.querySelector?.('[data-test-id="VIBE_PLAYERBAR"], [data-test-id*="PLAYERBAR"]');
  const ok = (b) =>
    b &&
    !inMenuOrDialog(b) &&
    !b.closest?.(ROW_SEL) &&
    !bar?.contains?.(b) &&
    !b.hasAttribute?.(MARK);
  const btns = [...doc.querySelectorAll('button, [role="button"], a')].filter(ok);
  const play = btns.find(isPlayButton);
  if (!play) return null;
  let host = play.parentElement;
  for (let i = 0; host && i < 5; i++) {
    const inside = [...host.querySelectorAll('button, [role="button"]')].filter(ok);
    if (inside.length >= 2 && inside.length <= 12) return inside[inside.length - 1];
    if (host === doc.body || host === doc.documentElement) break;
    host = host.parentElement;
  }
  return play;
}

/**
 * ID треков, ссылки на которые сейчас есть в DOM (без плеер-бара).
 * Виртуализированный список отдаёт только видимые строки — полный состав
 * собирает harvestIds прокруткой.
 * @param {Document} doc
 * @returns {string[]}
 */
export function collectTrackIds(doc) {
  if (!doc?.querySelectorAll) return [];
  const bar = doc.querySelector?.('[data-test-id="VIBE_PLAYERBAR"], [data-test-id*="PLAYERBAR"]');
  const anchors = doc.querySelectorAll(
    'a[href*="/track/"], a[href*="trackId="], a[href*="track-id="]',
  );
  const seen = new Set();
  const out = [];
  for (const a of anchors) {
    if (bar?.contains?.(a)) continue;
    const id = idFromHref(a.getAttribute?.('href'));
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

/**
 * @param {{catalog: any, settings: any, playlist: any, document?: Document,
 *   onStatus?: (text: string, error?: boolean) => void, log?: Function,
 *   delayMs?: number}} options
 */
export function createPlaylistHeader(options) {
  const catalog = options.catalog;
  const settings = options.settings;
  const playlist = options.playlist;
  const doc = options.document ?? globalThis.document;
  const onStatus = options.onStatus ?? (() => {});
  const log = options.log ?? (() => {});
  const delayMs = options.delayMs ?? 0;

  let observer = null;
  let scanTimer = 0;
  let interval = 0;
  let running = false;
  let busy = false;
  /** Поколение операции добавления: stop()/смена маршрута увеличивают его. */
  let opSeq = 0;
  /** @type {null | {seq: number, route: string, cancelled: boolean, reported: boolean, reason: string, controller: AbortController|null, added: number, dup: number, fail: number, startedUploads: number}} */
  let active = null;
  let routeTimer = 0;
  /** Слоты удерживаются от начала скачивания до завершения playlist.addTrack(). */
  let dlActive = 0;
  /** @type {Array<{ctx: any, resolve: (ok: boolean) => void}>} */
  const dlWaiters = [];
  /** @type {HTMLButtonElement|null} */
  let headerBtn = null;

  function routeKey() {
    try {
      return String(doc.location?.href ?? '');
    } catch {
      return '';
    }
  }

  function stopRouteWatch() {
    if (routeTimer) globalThis.clearInterval(routeTimer);
    routeTimer = 0;
  }

  function isCurrent(ctx) {
    return !!ctx && active === ctx && !ctx.cancelled && ctx.seq === opSeq;
  }

  /** false, если операция уже отменена/устарела; при живой операции ловит смену маршрута. */
  function routeStillCurrent(ctx) {
    if (!isCurrent(ctx)) return false;
    if (routeKey() !== ctx.route) {
      cancelActive('route-changed');
      return false;
    }
    return true;
  }

  function reportCancelled(ctx) {
    if (!ctx || ctx.reported) return;
    ctx.reported = true;
    if (ctx.reason !== 'route-changed') return;
    const parts = [`уже завершено: добавлено ${ctx.added}`];
    if (ctx.dup) parts.push(`уже было ${ctx.dup}`);
    if (ctx.fail) parts.push(`не удалось ${ctx.fail}`);
    if (ctx.startedUploads) {
      parts.push(
        `передано в загрузку ${ctx.startedUploads} — уже начатые могут завершиться на сервере`,
      );
    }
    onStatus('Операция остановлена: страница изменилась; ' + parts.join(', '), true);
  }

  function releaseSlot() {
    dlActive = Math.max(0, dlActive - 1);
    while (dlActive < DOWNLOAD_CONCURRENCY && dlWaiters.length) {
      const waiter = dlWaiters.shift();
      if (!isCurrent(waiter.ctx)) {
        waiter.resolve(false);
        continue;
      }
      dlActive++;
      waiter.resolve(true);
    }
  }

  /** Отменяет активную операцию: летящие задачи больше не получают слот и не шлют новые файлы. */
  function cancelActive(reason) {
    const ctx = active;
    if (!ctx) return;
    ctx.cancelled = true;
    ctx.reason = reason;
    opSeq++;
    active = null;
    stopRouteWatch();
    busy = false;
    setBusy(null);
    try {
      ctx.controller?.abort();
    } catch {
      /* уже отменён */
    }
    // Разбудить ожидающих слот: они увидят отмену и завершатся без скачивания.
    for (let i = dlWaiters.length - 1; i >= 0; i--) {
      if (dlWaiters[i].ctx !== ctx) continue;
      const waiter = dlWaiters.splice(i, 1)[0];
      waiter.resolve(false);
    }
    reportCancelled(ctx);
  }

  function startRouteWatch(ctx) {
    stopRouteWatch();
    routeTimer = globalThis.setInterval(() => {
      if (!isCurrent(ctx)) {
        stopRouteWatch();
        return;
      }
      if (routeKey() !== ctx.route) cancelActive('route-changed');
    }, 100);
  }

  function enabled() {
    return settings.all().enabled === true;
  }

  function injectStyle() {
    if (!doc.documentElement) return;
    const existing = doc.getElementById('ymu-hbolt-style');
    if (existing) {
      // Страница не перезагружается при обновлении бандла: старый тег стиля
      // переживает реинжект, поэтому обновляем его текст на месте.
      if (existing.textContent !== STYLE) existing.textContent = STYLE;
      return;
    }
    const style = doc.createElement('style');
    style.id = 'ymu-hbolt-style';
    style.textContent = STYLE;
    (doc.head || doc.documentElement).append(style);
  }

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

  function removeButtons() {
    if (headerBtn) {
      try {
        headerBtn.remove();
      } catch {
        /* узел уже удалён вместе с контейнером */
      }
      headerBtn = null;
    }
    try {
      for (const b of doc.querySelectorAll(`.${BTN_CLASS}, [${MARK}]`)) b.remove();
    } catch {
      /* документ ещё не готов */
    }
  }

  /**
   * Страница самого «Yunex Uncensored»: кнопка там не нужна (треки уже
   * восстановленные). Признаки: числовой kind в URL плейлиста совпал с
   * сохранённым (веб-роуты) или заголовок в шапке — «Yunex Uncensored»
   * (десктопный роут playlistUuid kind в URL не показывает). Заголовок
   * ищем в предках кнопки шапки, чтобы не срабатывать на ссылку
   * этого плейлиста в сайдбаре; если шапка вложена глубже шести
   * предков, проверяем h1 страницы целиком (h1 в сайдбаре не бывает,
   * а сюда scan() попадает только при наличии шапочной «Скачать»).
   */
  function isOwnPlaylistPage(anchor) {
    try {
      const kind = playlist.state?.kind ? String(playlist.state.kind) : '';
      if (kind) {
        const m = /\/playlists\/(\d{1,20})(?:[/?&#]|$)/.exec(doc.location?.href || '');
        if (m && m[1] === kind) return true;
      }
    } catch {
      /* состояние недоступно — смотрим заголовок */
    }
    let host = anchor?.parentElement;
    for (let i = 0; host && i < 6; i++) {
      const titles = host.querySelectorAll?.('h1, [class*="title"], [class*="Title"]') || [];
      for (const t of titles) {
        if ((t.textContent || '').trim() === 'Yunex Uncensored') return true;
      }
      host = host.parentElement;
    }
    try {
      const h1s = doc.querySelectorAll?.('h1') || [];
      for (const t of h1s) {
        if ((t.textContent || '').trim() === 'Yunex Uncensored') return true;
      }
    } catch {
      /* заголовок недоступен */
    }
    return false;
  }

  function scan() {
    scanTimer = 0;
    if (!running) return;
    if (!enabled()) {
      if (headerBtn) removeButtons();
      return;
    }
    if (!doc.documentElement) {
      schedule(400);
      return;
    }
    injectStyle();
    observe();
    const anchor = findHeaderDownloadButton(doc) || findHeaderFallback(doc);
    if (!anchor?.parentElement) {
      if (headerBtn) removeButtons();
      return;
    }
    if (isOwnPlaylistPage(anchor)) {
      if (headerBtn) removeButtons();
      return;
    }
    // Кнопка уже стоит на месте — не трогаем (иначе MutationObserver
    // зациклится на собственной вставке).
    if (
      headerBtn &&
      headerBtn.isConnected !== false &&
      headerBtn.parentElement === anchor.parentElement &&
      anchor.nextSibling === headerBtn
    ) {
      return;
    }
    removeButtons();
    const btn = doc.createElement('button');
    btn.type = 'button';
    // Классы штатной кнопки: размер, круг и hover совпадают с соседями.
    btn.className = (anchor.className ? String(anchor.className) + ' ' : '') + BTN_CLASS;
    btn.innerHTML = BOLT_SVG;
    btn.setAttribute('aria-label', LABEL);
    btn.title = LABEL;
    btn.setAttribute(MARK, '1');
    btn.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        void addAll().catch((e) => log('header add-all failed', e?.message || e));
      },
      true,
    );
    anchor.parentElement.insertBefore(btn, anchor.nextSibling || null);
    headerBtn = btn;
    if (busy) setBusy('Добавляем в Yunex Uncensored…');
  }

  function schedule(delay = 250) {
    if (!running) return;
    if (scanTimer) return;
    scanTimer = globalThis.setTimeout(scan, delay);
  }

  function setBusy(text) {
    if (!headerBtn) return;
    if (text) {
      headerBtn.disabled = true;
      headerBtn.title = text;
      headerBtn.setAttribute('aria-label', text);
    } else {
      headerBtn.disabled = false;
      headerBtn.title = LABEL;
      headerBtn.setAttribute('aria-label', LABEL);
    }
  }

  /**
   * Настоящий скроллер списка. Кандидаты (предки строки снизу вверх, затем
   * корневой скролл) проверяются пробной прокруткой: блоки с
   * overflow:visible тоже отчитываются scrollHeight > clientHeight, но
   * scrollTop у них не удерживается — по размеру их не отличить, и
   * прокрутка «не того» контейнера была причиной сбора только первого
   * экрана (отсюда «уже было 1» при полном плейлисте).
   */
  function findScroller() {
    const candidates = [];
    const seenEl = new Set();
    const push = (el) => {
      if (el && !seenEl.has(el)) {
        seenEl.add(el);
        candidates.push(el);
      }
    };
    // Стартовый якорь — с тем же широким селектором, что у сбора ID:
    // на «Мне нравится» ссылок /track/ нет вообще (только trackId=),
    // и узкий селектор оставлял harvest без скроллера (первый экран).
    let el = doc.querySelector?.(
      'a[href*="/track/"], a[href*="trackId="], a[href*="track-id="]',
    )?.parentElement;
    for (let i = 0; el && i < 12; i++) {
      push(el);
      el = el.parentElement;
    }
    push(doc.scrollingElement);
    push(doc.documentElement);
    push(doc.body);
    for (const cand of candidates) {
      try {
        const max = (cand.scrollHeight || 0) - (cand.clientHeight || 0);
        if (max < 50) continue;
        const before = cand.scrollTop || 0;
        cand.scrollTop = Math.min(max, before + 50);
        if ((cand.scrollTop || 0) > before) {
          cand.scrollTop = before; // проба сработала — возвращаем как было
          return cand;
        }
      } catch {
        /* кандидат непригоден — следующий */
      }
    }
    return null;
  }

  /**
   * Дождаться полной отрисовки окна после прокрутки. Рендер
   * виртуализированного списка идёт волнами: первые новые строки
   * появляются раньше остальных, и выход по первому новому ID уводил
   * скролл дальше — промежуточные строки не успевали отрендериться
   * и терялись. Ждём, пока сбор перестанет расти (SETTLE_MS тишины),
   * с потолком SCROLL_WAIT_MS на шаг.
   * @param {any} ctx контекст операции (маршрут/поколение)
   * @param {Set<string>} seen уже собранные ID (мутируется)
   * @param {(ids: string[]) => void} [onDiscovered] вызывается с новыми ID
   * @returns {Promise<boolean>} появились ли новые ID
   */
  async function waitSettled(ctx, seen, onDiscovered) {
    const deadline = Date.now() + SCROLL_WAIT_MS;
    let lastGrowth = Date.now();
    let grew = false;
    for (;;) {
      if (!routeStillCurrent(ctx)) return grew;
      const fresh = collectTrackIds(doc).filter((id) => !seen.has(id));
      for (const id of fresh) seen.add(id);
      const now = Date.now();
      if (fresh.length) {
        grew = true;
        lastGrowth = now;
        if (typeof onDiscovered === 'function') {
          try {
            onDiscovered(fresh);
          } catch {
            /* необработчик не должен ломать сбор */
          }
        }
      }
      if ((grew && now - lastGrowth >= SETTLE_MS) || now >= deadline || !isCurrent(ctx)) {
        return grew;
      }
      await sleep(POLL_MS);
    }
  }

  /**
   * Все ID текущего плейлиста: видимые строки сразу, остальные — прокруткой
   * виртуализированного списка до конца (с возвратом позиции обратно).
   * Конец — четыре подряд ожидания без новых строк (низ может ещё
   * догружаться: scrollHeight при этом растёт, и проверки по нему ненадёжны).
   * Каждый новый ID сразу сообщается в onDiscovered — вызывающий запускает
   * параллельное скачивание/добавление, не дожидаясь конца прокрутки.
   * @param {any} ctx
   * @param {(ids: string[]) => void} [onDiscovered]
   * @returns {Promise<string[]>}
   */
  async function harvestIds(ctx, onDiscovered) {
    if (!routeStillCurrent(ctx)) return [];
    const seen = new Set(collectTrackIds(doc));
    if (typeof onDiscovered === 'function' && seen.size) {
      try {
        onDiscovered([...seen]);
      } catch {
        /* необработчик не должен ломать сбор */
      }
    }
    const scroller = findScroller();
    if (!scroller) return [...seen];
    const original = scroller.scrollTop || 0;
    let idle = 0;
    try {
      for (let step = 0; step < MAX_SCROLL_STEPS && isCurrent(ctx); step++) {
        if (!routeStillCurrent(ctx)) break;
        const max = (scroller.scrollHeight || 0) - (scroller.clientHeight || 0);
        if (max <= 0) break;
        const at = scroller.scrollTop || 0;
        scroller.scrollTop = Math.min(max, at + Math.max(200, (scroller.clientHeight || 0) * 0.5));
        idle = (await waitSettled(ctx, seen, onDiscovered)) ? 0 : idle + 1;
        if (idle >= 4 || !isCurrent(ctx)) break;
      }
    } catch {
      /* что успели собрать из DOM — уже в seen */
    } finally {
      // Позицию возвращаем только на исходной странице и только живому
      // контейнеру: после SPA-перехода это уже чужой (или удалённый) скроллер.
      try {
        if (routeKey() === ctx.route && scroller.isConnected !== false) {
          scroller.scrollTop = original;
        }
      } catch {
        /* контейнер уже удалён */
      }
    }
    return [...seen];
  }

  async function addAll() {
    if (busy) return;
    if (settings.all().enabled !== true) {
      onStatus('Сначала включите антицензуру в панели Yunex', true);
      return;
    }
    let controller = null;
    try {
      controller = new AbortController();
    } catch {
      /* старый движок без AbortController */
    }
    const seq = ++opSeq;
    const ctx = {
      seq,
      route: routeKey(),
      cancelled: false,
      reported: false,
      reason: '',
      controller,
      added: 0,
      dup: 0,
      fail: 0,
      startedUploads: 0,
    };
    active = ctx;
    busy = true;
    startRouteWatch(ctx);
    setBusy('Собираем треки плейлиста…');
    const canPrefetch = typeof playlist.downloadBlob === 'function';
    /** @type {Set<Promise<void>>} идущие задачи добавления (скачивание + загрузка) */
    const inflight = new Set();

    // Слот держится от начала скачивания до завершения playlist.addTrack():
    // так в памяти и в очереди одновременно не больше DOWNLOAD_CONCURRENCY
    // файлов, даже если первая серверная загрузка зависла.
    const acquireSlot = () =>
      new Promise((resolve) => {
        if (!isCurrent(ctx)) return resolve(false);
        if (dlActive < DOWNLOAD_CONCURRENCY) {
          dlActive++;
          return resolve(true);
        }
        dlWaiters.push({ ctx, resolve });
      });

    /** Скачивает восстановленную версию; null при ошибке/отмене (повторит addTrack). */
    const downloadTask = async (id) => {
      try {
        const record = catalog.record?.(id) || null;
        let url = record?.url;
        if (!url && typeof catalog.url === 'function') {
          try {
            url = await catalog.url(id);
          } catch {
            /* адрес недоступен — без Blob справится сам addTrack */
          }
        }
        if (!url || !isCurrent(ctx)) return null;
        const blob = await playlist.downloadBlob(
          url,
          controller ? { signal: controller.signal } : undefined,
        );
        if (!isCurrent(ctx)) return null;
        return blob && blob.size > 0 ? blob : null;
      } catch (e) {
        if (isCurrent(ctx)) log('header prefetch failed', id, e?.message || e);
        return null;
      }
    };

    const tally = (result, id) => {
      if (result?.ok && result.duplicate) ctx.dup++;
      else if (result?.ok) ctx.added++;
      else {
        ctx.fail++;
        log('header add failed', id, result?.error || '');
      }
    };

    // Каждый найденный трек сразу уходит в работу: скачивание идёт параллельно
    // с прокруткой списка, загрузка в плейлист сериализуется очередью внутри
    // playlist.addTrack. Уже добавленные не качаем — их addTrack отметит сам.
    const scheduleAdd = (id) => {
      const task = (async () => {
        let blob = null;
        let held = false;
        try {
          if (!isCurrent(ctx)) return;
          const gotSlot = await acquireSlot();
          if (!gotSlot) return;
          held = true;
          if (!isCurrent(ctx)) return;
          let already = false;
          try {
            already = playlist.has?.(id) === true;
          } catch {
            /* ошибка проверки не должна срывать добавление */
          }
          if (canPrefetch && !already) {
            blob = await downloadTask(id);
            if (!isCurrent(ctx)) return;
          }
          if (delayMs) await sleep(delayMs);
          if (!isCurrent(ctx)) return;
          ctx.startedUploads++;
          try {
            const result = await playlist.addTrack(
              blob ? { id, blob } : { id },
              controller ? { signal: controller.signal } : undefined,
            );
            if (isCurrent(ctx)) tally(result, id);
          } catch (e) {
            if (isCurrent(ctx)) ctx.fail++;
            log('header add failed', id, e?.message || e);
          }
        } catch (e) {
          if (isCurrent(ctx)) ctx.fail++;
          log('header task failed', id, e?.message || e);
        } finally {
          if (held) releaseSlot();
        }
      })();
      inflight.add(task);
      task.finally(() => inflight.delete(task));
    };

    const seenRestored = new Set();
    /** @type {string[]} восстановленные ID в порядке обнаружения */
    const wantedOrder = [];
    const noteDiscovered = (ids) => {
      for (const id of ids) {
        if (!routeStillCurrent(ctx)) return;
        if (seenRestored.has(id) || !catalog.has(id)) continue;
        seenRestored.add(id);
        wantedOrder.push(id);
        scheduleAdd(id);
      }
    };

    try {
      onStatus('Собираем треки плейлиста…');
      const ids = await harvestIds(ctx, noteDiscovered);
      if (!isCurrent(ctx)) return;
      // Страховка: если harvest что-то вернул без callback — доберём здесь.
      if (!wantedOrder.length && ids.length) noteDiscovered(ids);
      if (!isCurrent(ctx)) return;
      if (!wantedOrder.length) {
        onStatus('В этом плейлисте нет восстановленных версий', true);
        return;
      }
      const total = wantedOrder.length;
      setBusy(`Обработано ${ctx.added + ctx.dup + ctx.fail} из ${total}…`);
      onStatus(`Добавляем восстановленные версии (${total})…`);
      while (inflight.size && isCurrent(ctx)) {
        await Promise.allSettled([...inflight]);
        if (!isCurrent(ctx)) return;
        setBusy(`Обработано ${ctx.added + ctx.dup + ctx.fail} из ${total}…`);
      }
      if (!isCurrent(ctx)) return;
      if (!routeStillCurrent(ctx)) return;
      const parts = [`добавлено ${ctx.added} в Yunex Uncensored`];
      if (ctx.dup) parts.push(`уже было ${ctx.dup}`);
      if (ctx.fail) parts.push(`не удалось ${ctx.fail}`);
      onStatus('Готово: ' + parts.join(', '), ctx.fail > 0);
    } finally {
      if (active === ctx) {
        stopRouteWatch();
        active = null;
        busy = false;
        setBusy(null);
      }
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
        if (headerBtn) removeButtons();
        return;
      }
      schedule(0);
    }, 2500);
    settings.onChange?.(() => {
      if (enabled()) schedule(0);
      else removeButtons();
    });
    schedule(0);
  }

  function stop() {
    running = false;
    if (active) cancelActive('stopped');
    opSeq++; // летящие задачи добавления не должны загружать файлы после unmount
    stopRouteWatch();
    busy = false;
    setBusy(null);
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
    removeButtons();
  }

  function status() {
    return { running, hasButton: !!headerBtn, busy };
  }

  return { start, stop, refresh: () => schedule(0), status };
}
