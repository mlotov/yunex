/* Подменю «Yunex» в контекстном меню Яндекс Музыки.
 *
 * Меню ⋯ строки трека, мини-плеера и страницы «Моя волна» — один компонент
 * (`[data-test-id="TRACK_CONTEXT_MENU"]` внутри `[role="menu"]`). Все
 * действия Yunex живут в одном пункте «Yunex» первым в меню: при наведении
 * на него рядом открывается подменю со стилями соседних пунктов —
 * «Сообщить о цензуре», «Не подменять этот трек/артиста», «Не та запись»,
 * «Не играет». Плоский ряд пунктов меню не засоряется.
 * «Сообщить о цензуре» собирает название, исполнителя, ID и ссылку на трек
 * и отправляет их приложению Yunex коротким WebSocket-сообщением на
 * heartbeat-сервер; дальше Rust доставляет отчёт в Google-форму
 * разработчика и журнал.
 *
 * Удалённые треки (например, в «Мне нравится») кнопки ⋯ не имеют, поэтому
 * Yunex добавляет её сам: клик открывает мини-меню с тем же пунктом.
 * ID у удалённого трека в DOM нет — в отчёт идут название и исполнитель.
 *
 * Исключения антицензуры и сообщения о битой записи требуют каталог и
 * настройки, которые передаёт index.js; без них пункты просто не
 * добавляются в подменю.
 */

import { audioUrl } from './vendor/core.js';

const REPORT_ITEM_ATTR = 'data-ymu-report-item';
/** Контейнер подменю «Yunex» (живёт в body, позиционируется fixed). */
export const YUNEX_SUBMENU_ATTR = 'data-ymu-yunex-submenu';
/** Задержка скрытия подменю: даёт перейти с пункта «Yunex» на подменю. */
const SUBMENU_HIDE_DELAY_MS = 250;
const DELETED_BTN_ATTR = 'data-ymu-report-deleted-btn';
const DELETED_MENU_ATTR = 'data-ymu-report-deleted-menu';
const TRIGGER_LABEL = 'Контекстное меню';
const KNOWN_TRACK_MENU_ITEMS = [
  'Моя волна по треку',
  'Сообщить о проблеме',
  'Играть следующим',
  'Добавить в конец очереди',
  'Трейлер',
  'О треке',
  'Перейти к треку',
];
const CONTEXT_TTL_MS = 15000;

/** Силуэт молнии — тот же знак, что у бейджа цензуры в списках треков. */
export const REPORT_ICON_PATH =
  'M13 2 4.5 13.2c-.3.4 0 1 .5 1H10l-1 7.3c-.1.6.7.9 1 .4L20 10.8c.3-.4 0-1-.5-1H14l1-7.3c.1-.6-.7-.9-1-.4Z';

/** Контурная молния для пункта меню: тонкая линия, светло-серый, ~16 px. */
export function createReportIcon(doc, iconClass) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', '#D8D8D8');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linejoin', 'miter');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (iconClass) svg.setAttribute('class', iconClass);
  if (svg.style) {
    svg.style.width = '16px';
    svg.style.height = '16px';
    svg.style.flex = 'none';
  }
  const path = doc.createElementNS(NS, 'path');
  path.setAttribute('d', REPORT_ICON_PATH);
  svg.appendChild(path);
  return svg;
}

function clean(value, max = 320) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** ID трека из ссылки Яндекс Музыки (`/track/123`, `trackId=123`). */
export function parseTrackHref(href) {
  const text = String(href || '');
  const m =
    text.match(/[?&]trackId=(\d{1,20})(?:&|$)/) || text.match(/\/track\/(\d{1,20})(?:[/?&#]|$)/);
  return m ? m[1] : '';
}

/** Synthetic ID нашей базы (`6000000` + 8 цифр): в Яндекс Музыке такого трека нет. */
export function isSyntheticId(id) {
  return /^6000000\d{8}$/.test(String(id || ''));
}

/** Веб-ссылка на трек; для synthetic ID ссылки не существует. */
export function trackUrl(id) {
  const key = String(id || '');
  if (!/^\d{1,20}$/.test(key) || isSyntheticId(key)) return '';
  return 'https://music.yandex.ru/track/' + key;
}

export function buildPayload(rec, pageUrl) {
  const id = String(rec?.id || '').trim();
  return {
    id,
    title: clean(rec?.title),
    artists: clean(rec?.artists),
    url: trackUrl(id),
    source: String(rec?.source || ''),
    sourcePage: clean(pageUrl, 500),
  };
}

/**
 * Сообщение о битой записи: аудио-источник недоступен (`unplayable`) или
 * под его видом лежит не та запись (`wrong`). Источник идёт в отчёт только
 * из белого списка аудио-URL, иначе пусто.
 * @param {'unplayable'|'wrong'} kind
 */
export function buildBrokenPayload(kind, rec, pageUrl) {
  const id = String(rec?.id || '').trim();
  const sourceUrl = String(rec?.sourceUrl || rec?.url || '');
  return {
    type: 'broken-report',
    kind: kind === 'wrong' ? 'wrong' : 'unplayable',
    id: /^\d{1,20}$/.test(id) ? id : '',
    title: clean(rec?.title),
    artists: clean(rec?.artists),
    url: sourceUrl && audioUrl(sourceUrl) ? sourceUrl : '',
    sourcePage: clean(pageUrl, 500),
  };
}

/** Похоже ли открытое меню на меню трека (а не альбома/плейлиста/настроек). */
export function looksLikeTrackMenu(testId, texts) {
  const id = String(testId || '');
  // TRACK_CONTEXT_MENU — строка/мини-плеер, VIBE_CONTEXT_MENU — «Моя волна».
  if (id.includes('TRACK') || id.includes('VIBE_CONTEXT_MENU')) return true;
  const set = new Set((texts || []).map((t) => clean(t)));
  let hits = 0;
  for (const phrase of KNOWN_TRACK_MENU_ITEMS) if (set.has(phrase)) hits += 1;
  return hits >= 2;
}

/**
 * Позиция подменю «Yunex» рядом с родительским пунктом меню: справа от
 * пункта, верх — на уровне пункта. У правого края экрана подменю
 * разворачивается влево, у нижнего — сдвигается вверх, после чего
 * обе координаты клампятся в viewport. Нулевые размеры viewport
 * (тесты без окна) — позиция без клампов.
 */
export function yunexSubmenuPosition(rect, subWidth, subHeight, viewportWidth, viewportHeight) {
  const width = Math.max(0, Number(subWidth) || 0);
  const height = Math.max(0, Number(subHeight) || 0);
  const viewW = Math.max(0, Number(viewportWidth) || 0);
  const viewH = Math.max(0, Number(viewportHeight) || 0);
  let left = (rect?.right || 0) - 2;
  if (viewW && left + width > viewW - 8) left = (rect?.left || 0) - width + 2;
  if (viewW) left = Math.max(8, Math.min(left, Math.max(8, viewW - width - 8)));
  let top = rect?.top || 0;
  if (viewH && top + height > viewH - 8) top = Math.max(8, viewH - height - 8);
  if (viewH) top = Math.max(8, Math.min(top, Math.max(8, viewH - height - 8)));
  return { left, top };
}

/**
 * Контекст трека по кнопке ⋯: поднимаемся от кнопки и ищем контейнер ровно
 * с одним trackId (строка трека). Больше одного — контейнер слишком широкий
 * (страница), дальше не идём: трек тогда не из строки.
 */
export function contextFromTrigger(trigger, doc) {
  let node = trigger || null;
  for (let depth = 0; depth < 12 && node; depth += 1) {
    const anchors = node.querySelectorAll ? [...node.querySelectorAll('a[href]')] : [];
    const trackLinks = anchors.filter((a) => parseTrackHref(a.getAttribute('href')));
    const ids = new Set(trackLinks.map((a) => parseTrackHref(a.getAttribute('href'))));
    if (ids.size === 1) {
      const link = trackLinks[0];
      const artistSet = new Set(
        anchors
          .filter((a) => /\/artist/.test(a.getAttribute('href') || ''))
          .map((a) => clean(a.textContent))
          .filter(Boolean),
      );
      let title = clean(link.textContent);
      // В «Коллекции» и похожих списках название/артист — кнопки с
      // aria-label «Трек …» / «Артист …», а не ссылки.
      const labelled = node.querySelectorAll
        ? [...node.querySelectorAll('button[aria-label]')]
        : [];
      for (const b of labelled) {
        const label = clean(b.getAttribute('aria-label'));
        if (!title && label.startsWith('Трек ')) title = clean(label.slice(5));
        if (label.startsWith('Артист ')) artistSet.add(clean(label.slice(7)));
      }
      let resolvedArtists = [...artistSet].join(', ');
      if (!resolvedArtists && doc?.querySelectorAll) {
        // Страница альбома: у строки может не быть ссылки на артиста,
        // но единственный артист страницы — артист альбома.
        const pageArtists = [...doc.querySelectorAll('a[href*="/artist/"]')];
        if (pageArtists.length === 1) resolvedArtists = clean(pageArtists[0].textContent);
      }
      return {
        id: [...ids][0],
        title,
        artists: resolvedArtists,
        source: 'row',
      };
    }
    if (ids.size > 1) break;
    node = node.parentElement;
  }
  return null;
}

/**
 * Контекст «Моей волны» без ссылки на трек: название — элемент
 * VIBE_PLAYERBAR_TRACK_NAME (или TRACK_TITLE строки), артист — ближайшая
 * ссылка на артиста в том же контейнере. ID здесь нет — его даёт плеер.
 */
export function vibeDomContext(trigger) {
  let node = trigger || null;
  for (let depth = 0; depth < 12 && node; depth += 1) {
    const titleEl =
      node.querySelector?.('[data-test-id="VIBE_PLAYERBAR_TRACK_NAME"]') ||
      node.querySelector?.('[data-test-id="TRACK_TITLE"]');
    const title = clean(titleEl?.textContent);
    if (title) {
      const anchors = node.querySelectorAll ? [...node.querySelectorAll('a[href]')] : [];
      const artists = [
        ...new Set(
          anchors
            .filter((a) => /\/artist/.test(a.getAttribute?.('href') || ''))
            .map((a) => clean(a.textContent))
            .filter(Boolean),
        ),
      ].join(', ');
      return { id: '', title, artists, source: 'vibe' };
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Слияние DOM-контекста «Моей волны» с контекстом плеера: ID плеера
 * принадлежит записи из DOM только при совпадении названия. Иначе меню
 * открыто для другой записи (очередь волны) — ID не приписываем.
 */
export function mergePlayerContext(playerRec, domRec) {
  if (!domRec?.title) return playerRec || domRec || null;
  if (!playerRec) return domRec;
  const sameTitle =
    domRec.title.toLowerCase() ===
    String(playerRec.title || '')
      .trim()
      .toLowerCase();
  if (sameTitle) {
    return {
      ...playerRec,
      title: domRec.title || playerRec.title,
      artists: domRec.artists || playerRec.artists,
      source: 'vibe',
    };
  }
  return { ...domRec, id: '' };
}

/**
 * Удалённый (недоступный) трек: строка без кнопки ⋯. Маркеры в Яндекс Музыке:
 * классы `CommonTrack_root_disabled` / `Meta_root_disabled` (суффиксы CSS-
 * модулей меняются от сборки к сборке, середина имени стабильна) и
 * aria-label строки «Воспроизведение недоступно …».
 */
export function isDeletedTrackRow(row) {
  if (!row) return false;
  const cls = String(row.className || '');
  if (cls.includes('CommonTrack_root_disabled') || cls.includes('Meta_root_disabled')) return true;
  const label = clean(row.getAttribute?.('aria-label') || '');
  if (label.startsWith('Воспроизведение недоступно')) return true;
  return !!row.querySelector?.('[class*="Meta_root_disabled"]');
}

/**
 * Контекст удалённого трека из его строки: название — `TRACK_TITLE` плюс
 * `TRACK_VERSION` («NO» + « Cover»), артист — ссылка SEPARATED_ARTIST_TITLE
 * (aria-label «Артист …»). Ссылки на трек у удалённых строк нет, поэтому ID
 * остаётся пустым — разработчик найдёт трек по названию и исполнителю.
 */
export function deletedTrackContext(row) {
  if (!row) return null;
  const titleEl = row.querySelector?.('[data-test-id="TRACK_TITLE"]');
  const versionEl = row.querySelector?.('[data-test-id="TRACK_VERSION"]');
  let title = clean([titleEl?.textContent, versionEl?.textContent].filter(Boolean).join(' '));
  if (!title) {
    const label = clean(row.getAttribute?.('aria-label') || '');
    const prefix = 'Воспроизведение недоступно ';
    if (label.startsWith(prefix)) title = clean(label.slice(prefix.length));
  }
  const artistAnchors = row.querySelectorAll
    ? [...row.querySelectorAll('a[data-test-id="SEPARATED_ARTIST_TITLE"]')]
    : [];
  const artists = [
    ...new Set(
      artistAnchors
        .map((a) => {
          const label = clean(a.getAttribute?.('aria-label') || '');
          return label.startsWith('Артист ') ? clean(label.slice(7)) : clean(a.textContent);
        })
        .filter(Boolean),
    ),
  ].join(', ');
  let id = '';
  const anchors = row.querySelectorAll ? [...row.querySelectorAll('a[href]')] : [];
  const ids = new Set(anchors.map((a) => parseTrackHref(a.getAttribute('href'))).filter(Boolean));
  if (ids.size === 1) [id] = ids;
  return title || id ? { id, title, artists, source: 'deleted_row' } : null;
}

/**
 * @param {{native?: any, settings?: any, catalog?: any,
 *   onStatus?: (text: string, error?: boolean) => void,
 *   document?: Document, window?: any, port?: number, token?: string, WebSocketImpl?: any,
 *   timeoutMs?: number}} [options]
 */
export function createReport(options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis;
  const native = options.native || null;
  const settings = options.settings || null;
  const catalog = options.catalog || null;
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  const timeoutMs = options.timeoutMs ?? 30000;

  let started = false;
  let lastContext = null; // {rec, at}
  let observer = null;
  let deletedMenu = null; // {el, btn, cleanup} — открытое мини-меню удалённого трека
  let yunexSubmenu = null; // {el, parentBtn, hide, destroy} — подменю «Yunex» в меню ЯМ

  const port = () => options.port ?? (win.__YUNEX_HB_PORT__ ? Number(win.__YUNEX_HB_PORT__) : 0);
  const hbToken = () =>
    options.token ?? (win.__YUNEX_HB_TOKEN__ ? String(win.__YUNEX_HB_TOKEN__) : '');

  function playerContext() {
    try {
      const s = native?.state?.();
      if (s && (s.id || s.title)) {
        return {
          id: String(s.id || ''),
          title: clean(s.title),
          artists: clean(s.artists),
          source: 'player',
        };
      }
    } catch {
      /* плеер не готов */
    }
    return null;
  }

  function capture(trigger) {
    let rec = contextFromTrigger(trigger, doc);
    if (!rec) rec = mergePlayerContext(playerContext(), vibeDomContext(trigger));
    if (rec) lastContext = { rec, at: Date.now() };
    return rec;
  }

  function freshContext() {
    const fresh =
      lastContext && Date.now() - lastContext.at < CONTEXT_TTL_MS ? lastContext.rec : null;
    if (fresh?.id) return fresh;
    // Захват без ID («Моя волна» без ссылки): ID доберём из плеера, но
    // только если название то же — иначе меню открыто не для играющего трека.
    const merged = mergePlayerContext(playerContext(), fresh);
    if (merged) return merged;
    return lastContext?.rec || null;
  }

  function sendReport(payload) {
    const p = port();
    if (!p) return Promise.reject(new Error('Приложение Yunex не запущено'));
    const WSImpl = options.WebSocketImpl ?? win.WebSocket;
    if (typeof WSImpl !== 'function') return Promise.reject(new Error('WebSocket недоступен'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* уже закрыт */
        }
        fn(value);
      };
      const ws = new WSImpl(`ws://127.0.0.1:${p}`);
      const timer = win.setTimeout(
        () => finish(reject, new Error('Приложение Yunex не ответило вовремя')),
        timeoutMs,
      );
      ws.onopen = () => {
        try {
          // Сервер принимает отчёты только после auth:<token> с этого же
          // соединения (heartbeat.rs): порядок сообщений сохраняется.
          const token = hbToken();
          if (token) ws.send(`auth:${token}`);
          ws.send(JSON.stringify({ type: 'censor-report', ...payload }));
        } catch (e) {
          win.clearTimeout(timer);
          finish(reject, e);
        }
      };
      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg && msg.type === 'report-ack') {
          win.clearTimeout(timer);
          finish(resolve, msg);
        }
      };
      ws.onerror = () => {
        win.clearTimeout(timer);
        finish(reject, new Error('Нет соединения с приложением Yunex'));
      };
    });
  }

  async function submit() {
    const rec = freshContext();
    const payload = buildPayload(rec, doc.location?.href || '');
    if (!payload.id && !payload.title) {
      onStatus('Не удалось определить трек для сообщения о цензуре', true);
      return;
    }
    onStatus('Отправляю сообщение о цензуре…');
    try {
      const ack = await sendReport(payload);
      // Успех — только реальная доставка разработчику; «local» (остался
      // лишь в журнале Yunex) показываем как ошибку, иначе непонятно,
      // дошло сообщение или нет.
      if (ack.delivered === 'google_form') {
        onStatus(ack.detail || 'Сообщение о цензуре отправлено разработчику Yunex');
      } else {
        onStatus(
          'Не удалось отправить разработчику Yunex — ' +
            (ack.detail || 'сохранено только в локальный журнал Yunex'),
          true,
        );
      }
    } catch (e) {
      onStatus('Не удалось отправить сообщение о цензуре: ' + (e?.message || e), true);
    }
  }

  /**
   * Сообщение о битой записи («Не играет» / «Не та запись»). Идёт в ту же
   * Google-форму, что и цензура, с подписью кнопки в поле «Страница», и в
   * локальный журнал приложения. Зелёным подтверждаем только доставку
   * разработчику (ack.delivered === 'google_form'); «только журнал» —
   * честная ошибка с detail, как в обычном отчёте.
   * @param {'unplayable'|'wrong'} kind
   * @param {{id?: string, title?: string, artists?: string, sourceUrl?: string, url?: string}} rec
   */
  async function submitBroken(kind, rec) {
    const sourceUrl =
      rec?.sourceUrl || (rec?.id && catalog?.record ? catalog.record(rec.id)?.url : '') || rec?.url;
    const payload = buildBrokenPayload(kind, { ...rec, sourceUrl }, doc.location?.href || '');
    if (!payload.id && !payload.title) {
      onStatus('Не удалось определить трек для сообщения о битой записи', true);
      return;
    }
    onStatus('Отправляю сообщение о битой записи…');
    try {
      const ack = await sendReport(payload);
      if (ack.delivered === 'google_form') {
        onStatus(ack.detail || 'Сообщение о битой записи отправлено разработчику Yunex');
      } else if (ack.ok && ack.saved) {
        onStatus(
          'Не удалось отправить разработчику Yunex — ' +
            (ack.detail || 'сохранено только в локальный журнал Yunex'),
          true,
        );
      } else {
        onStatus(
          'Не удалось сохранить сообщение о битой записи: ' + (ack.detail || 'ошибка'),
          true,
        );
      }
    } catch (e) {
      onStatus('Не удалось отправить сообщение о битой записи: ' + (e?.message || e), true);
    }
  }

  function closeMenu() {
    try {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    } catch {
      /* меню закроется само */
    }
  }

  function injectItem(content, items) {
    const problemItem = items.find((n) => clean(n.textContent) === 'Сообщить о проблеме');
    const ref = problemItem || items[0];
    if (!ref) return;

    // Подменю «Yunex»: в само меню ЯМ вставляется один родительский пункт,
    // а пункты действий живут в плавающей панели в body — меню может
    // обрезать содержимое (overflow), вне его fixed-позиция считается от
    // viewport. Панель уничтожается при закрытии меню (scan/stop/выбор
    // пункта), скрывается (display:none) при уходе указателя/фокуса.
    if (yunexSubmenu) {
      try {
        yunexSubmenu.destroy();
      } catch {
        /* уже уничтожено */
      }
      yunexSubmenu = null;
    }
    const submenu = doc.createElement('div');
    submenu.setAttribute('role', 'menu');
    submenu.setAttribute(YUNEX_SUBMENU_ATTR, '1');
    submenu.style.cssText =
      'position:fixed;z-index:2147483647;display:none;' +
      'min-width:280px;max-width:min(360px, calc(100vw - 16px));' +
      'background:rgba(26,26,26,0.96);backdrop-filter:blur(16px);' +
      'border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:6px;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.5);font-family:inherit;';
    (doc.body || doc.documentElement)?.appendChild?.(submenu);

    let hideTimer = null;
    let parentBtn = null;
    const cancelHide = () => {
      if (hideTimer) {
        win.clearTimeout(hideTimer);
        hideTimer = null;
      }
    };
    const hideSubmenu = () => {
      cancelHide();
      submenu.style.display = 'none';
      if (parentBtn) parentBtn.setAttribute('aria-expanded', 'false');
    };
    const scheduleHide = () => {
      cancelHide();
      hideTimer = win.setTimeout(hideSubmenu, SUBMENU_HIDE_DELAY_MS);
    };
    const onDocPointerDown = (e) => {
      if (parentBtn && !parentBtn.contains?.(e.target) && !submenu.contains?.(e.target)) {
        hideSubmenu();
      }
    };
    const onWinShift = () => hideSubmenu();
    const destroySubmenu = () => {
      cancelHide();
      doc.removeEventListener?.('pointerdown', onDocPointerDown, true);
      win.removeEventListener?.('scroll', onWinShift, true);
      win.removeEventListener?.('resize', onWinShift, true);
      if (yunexSubmenu?.el === submenu) yunexSubmenu = null;
      try {
        submenu.remove();
      } catch {
        /* уже удалено */
      }
    };
    const showSubmenu = () => {
      if (!parentBtn) return;
      cancelHide();
      submenu.style.display = 'block';
      const rect = parentBtn.getBoundingClientRect?.() || {
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
      };
      const pos = yunexSubmenuPosition(
        rect,
        submenu.offsetWidth || 280,
        submenu.offsetHeight || 48,
        win.innerWidth || 0,
        win.innerHeight || 0,
      );
      submenu.style.left = `${pos.left}px`;
      submenu.style.top = `${pos.top}px`;
      parentBtn.setAttribute('aria-expanded', 'true');
    };
    doc.addEventListener?.('pointerdown', onDocPointerDown, true);
    win.addEventListener?.('scroll', onWinShift, true);
    win.addEventListener?.('resize', onWinShift, true);
    submenu.addEventListener('mouseenter', cancelHide);
    submenu.addEventListener('mouseleave', scheduleHide);
    // Щит от закрытия меню ЯМ по «внешнему» взаимодействию: подменю в body
    // вне меню, и обработчики закрытия на уровне документа (pointerdown/
    // mousedown/focusin) иначе увидят в нём чужую зону и закроют меню до
    // клика по пункту. preventDefault нет — фокус и клик кнопок работают.
    const shield = (e) => e.stopPropagation();
    submenu.addEventListener('pointerdown', shield, true);
    submenu.addEventListener('mousedown', shield, true);
    submenu.addEventListener('focusin', shield, true);
    submenu.addEventListener('focusin', cancelHide);
    submenu.addEventListener('focusout', (e) => {
      const rel = e.relatedTarget;
      if (!(rel instanceof Node) || (!submenu.contains?.(rel) && rel !== parentBtn)) {
        scheduleHide();
      }
    });

    const makeItem = (label, handler) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute(REPORT_ITEM_ATTR, '1');
      if (ref.className) btn.className = ref.className;
      const span = doc.createElement('span');
      const refSpan = ref.querySelector ? ref.querySelector('span') : null;
      if (refSpan?.className) span.className = refSpan.className;
      const refIcon = (problemItem || ref).querySelector
        ? (problemItem || ref).querySelector('svg')
        : null;
      let icon;
      try {
        icon = createReportIcon(doc, refIcon?.getAttribute?.('class') || '');
      } catch {
        icon = null;
      }
      if (icon) {
        span.appendChild(icon);
      } else if (refIcon?.cloneNode) {
        try {
          span.appendChild(refIcon.cloneNode(true));
        } catch {
          /* иконка не обязательна */
        }
      }
      span.appendChild(doc.createTextNode(label));
      btn.appendChild(span);
      btn.addEventListener(
        'click',
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          destroySubmenu();
          void handler();
          closeMenu();
        },
        true,
      );
      return btn;
    };

    const actions = [makeItem('Сообщить о цензуре', submit)];

    // Дополнительные пункты подменю. Контекст трека к моменту открытия
    // меню уже захвачен (capture по pointerdown кнопки ⋯).
    const rec = freshContext();
    const extras = actions;
    if (rec?.id && settings?.setTrackExcluded && !isSyntheticId(rec.id)) {
      const excluded = settings.isTrackExcluded?.(rec.id) === true;
      const targetId = rec.id;
      extras.push(
        makeItem(excluded ? 'Снова подменять этот трек' : 'Не подменять этот трек', () => {
          const nowExcluded = settings.setTrackExcluded(targetId, !excluded);
          onStatus(
            nowExcluded
              ? 'Подмена выключена для этого трека'
              : 'Подмена снова включена для этого трека',
          );
        }),
      );
    }
    const firstArtist = clean(rec?.artists).split(',')[0].trim();
    // Артиста исключаем и без ID трека («Моя волна»): исключение по имени
    // работает и для записей, чей ID контекстом не добылся.
    if (firstArtist && settings?.setArtistExcluded && !isSyntheticId(rec?.id)) {
      const excluded = settings.isExcluded?.({ artists: firstArtist }) === true;
      extras.push(
        makeItem(
          excluded
            ? `Снова подменять артиста «${firstArtist}»`
            : `Не подменять артиста «${firstArtist}»`,
          () => {
            const nowExcluded = settings.setArtistExcluded(firstArtist, !excluded);
            onStatus(
              nowExcluded
                ? `Подмена выключена для артиста «${firstArtist}»`
                : `Подмена снова включена для артиста «${firstArtist}»`,
            );
          },
        ),
      );
    }
    // Пункты «Не та запись»/«Не играют» показываем всегда, а не только для
    // треков из базы: на «Моей волне» трек обычно в базе отсутствует, но
    // сообщить о битой/не той записи пользователь может и там — в отчёт
    // уйдут id/название/ссылка, аудио-источник просто будет пустым.
    extras.push(
      makeItem('Не та запись', () => {
        void submitBroken('wrong', rec);
      }),
      makeItem('Не играет', () => {
        void submitBroken('unplayable', rec);
      }),
    );
    for (const action of extras) submenu.appendChild(action);

    // Родительский пункт «Yunex» — единственный пункт Yunex в меню ЯМ:
    // подменю открывается при наведении (и по фокусу/клику для клавиатуры
    // и касания), выбор пункта внутри закрывает меню как раньше.
    parentBtn = doc.createElement('button');
    parentBtn.type = 'button';
    parentBtn.setAttribute('role', 'menuitem');
    parentBtn.setAttribute(REPORT_ITEM_ATTR, '1');
    parentBtn.setAttribute('aria-haspopup', 'menu');
    parentBtn.setAttribute('aria-expanded', 'false');
    if (ref.className) parentBtn.className = ref.className;
    const span = doc.createElement('span');
    const refSpan = ref.querySelector ? ref.querySelector('span') : null;
    if (refSpan?.className) span.className = refSpan.className;
    try {
      // Шеврон прижимается вправо только во flex-обёртке пункта.
      const display = refSpan && win.getComputedStyle ? win.getComputedStyle(refSpan).display : '';
      if (display && display !== 'flex' && display !== 'inline-flex') {
        span.style.display = 'flex';
        span.style.alignItems = 'center';
        span.style.width = '100%';
      }
    } catch {
      /* стили обёртки не обязательны */
    }
    const refIcon = (problemItem || ref).querySelector
      ? (problemItem || ref).querySelector('svg')
      : null;
    let icon;
    try {
      icon = createReportIcon(doc, refIcon?.getAttribute?.('class') || '');
    } catch {
      icon = null;
    }
    if (icon) {
      span.appendChild(icon);
    } else if (refIcon?.cloneNode) {
      try {
        span.appendChild(refIcon.cloneNode(true));
      } catch {
        /* иконка не обязательна */
      }
    }
    span.appendChild(doc.createTextNode('Yunex'));
    const chevron = doc.createElement('span');
    chevron.setAttribute('aria-hidden', 'true');
    chevron.style.marginLeft = 'auto';
    chevron.style.paddingLeft = '18px';
    chevron.appendChild(doc.createTextNode('›'));
    span.appendChild(chevron);
    parentBtn.appendChild(span);
    parentBtn.addEventListener('mouseenter', showSubmenu);
    parentBtn.addEventListener('mouseleave', scheduleHide);
    parentBtn.addEventListener('focusin', showSubmenu);
    parentBtn.addEventListener('focusout', (e) => {
      const rel = e.relatedTarget;
      if (!(rel instanceof Node) || !submenu.contains?.(rel)) scheduleHide();
    });
    parentBtn.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!submenu.style.display || submenu.style.display === 'none') showSubmenu();
        else hideSubmenu();
      },
      true,
    );
    content.insertBefore(parentBtn, content.firstChild);

    yunexSubmenu = { el: submenu, parentBtn, hide: hideSubmenu, destroy: destroySubmenu };
  }

  function closeDeletedMenu() {
    if (!deletedMenu) return;
    try {
      deletedMenu.cleanup?.();
    } catch {
      /* уже снято */
    }
    try {
      deletedMenu.el?.remove();
    } catch {
      /* уже удалено */
    }
    deletedMenu = null;
  }

  /** Иконка ⋯: клонируем svg настоящей кнопки меню, иначе рисуем три точки. */
  function createDotsIcon(refBtn) {
    const refSvg = refBtn?.querySelector?.('svg');
    if (refSvg?.cloneNode) {
      try {
        return refSvg.cloneNode(true);
      } catch {
        /* нарисуем свою */
      }
    }
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('fill', '#D8D8D8');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const cx of [5, 12, 19]) {
      const circle = doc.createElementNS(NS, 'circle');
      circle.setAttribute('cx', String(cx));
      circle.setAttribute('cy', '12');
      circle.setAttribute('r', '1.8');
      svg.appendChild(circle);
    }
    return svg;
  }

  /** Мини-меню удалённого трека с единственным пунктом «Сообщить о цензуре». */
  function openDeletedMenu(btn, row) {
    closeDeletedMenu();
    const menu = doc.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute(DELETED_MENU_ATTR, '1');
    menu.style.cssText =
      'position:fixed;z-index:2147483646;background:rgba(26,26,26,0.92);' +
      'backdrop-filter:blur(16px);border-radius:16px;padding:8px;min-width:230px;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.5);font-family:inherit;';
    const item = doc.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.style.cssText =
      'display:flex;align-items:center;gap:10px;width:100%;padding:8px;border:0;' +
      'border-radius:8px;background:transparent;color:rgba(255,255,255,0.88);' +
      'font:inherit;font-size:14px;line-height:20px;cursor:pointer;text-align:left;';
    item.addEventListener('mouseenter', () => {
      item.style.background = 'rgba(255,255,255,0.08)';
    });
    item.addEventListener('mouseleave', () => {
      item.style.background = 'transparent';
    });
    try {
      item.appendChild(createReportIcon(doc, ''));
    } catch {
      /* иконка не обязательна */
    }
    item.appendChild(doc.createTextNode('Сообщить о цензуре'));
    item.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rec = deletedTrackContext(row);
        closeDeletedMenu();
        if (rec) {
          lastContext = { rec, at: Date.now() };
          void submit();
        } else {
          onStatus('Не удалось определить трек для сообщения о цензуре', true);
        }
      },
      true,
    );
    menu.appendChild(item);
    (doc.body || doc.documentElement)?.appendChild(menu);
    const r = btn.getBoundingClientRect?.() || { left: 0, right: 0, top: 0, bottom: 0 };
    const mw = menu.offsetWidth || 230;
    const mh = menu.offsetHeight || 52;
    const viewH = win.innerHeight || 0;
    let top = r.bottom + 6;
    if (viewH && top + mh > viewH - 8) top = Math.max(8, r.top - mh - 6);
    menu.style.left = `${Math.max(8, r.right - mw)}px`;
    menu.style.top = `${top}px`;

    const onDocDown = (e) => {
      if (!menu.contains?.(e.target)) closeDeletedMenu();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') closeDeletedMenu();
    };
    const onScroll = () => closeDeletedMenu();
    doc.addEventListener('pointerdown', onDocDown, true);
    doc.addEventListener('keydown', onKey, true);
    win.addEventListener?.('scroll', onScroll, true);
    win.addEventListener?.('resize', onScroll, true);
    deletedMenu = {
      el: menu,
      btn,
      cleanup: () => {
        doc.removeEventListener('pointerdown', onDocDown, true);
        doc.removeEventListener('keydown', onKey, true);
        win.removeEventListener?.('scroll', onScroll, true);
        win.removeEventListener?.('resize', onScroll, true);
      },
    };
  }

  /**
   * Кнопка ⋯ в строку удалённого трека. Стили и svg клонируются у настоящей
   * кнопки меню соседней обычной строки; aria-label намеренно другой
   * («Контекстное меню» зарезервирован под захват контекста обычных строк).
   */
  function ensureDeletedButton(row) {
    if (!row?.querySelector) return;
    if (row.querySelector(`[${DELETED_BTN_ATTR}]`)) return;
    if (row.querySelector('[data-test-id="TRACK_CONTEXT_MENU_BUTTON"]')) return;
    const bar = row.querySelector('[class*="CommonControlsBar_root"]') || row;
    const refBtn = doc.querySelector?.('button[data-test-id="TRACK_CONTEXT_MENU_BUTTON"]') || null;
    const refWrap =
      refBtn?.parentElement && refBtn.parentElement !== bar ? refBtn.parentElement : null;
    const wrap = doc.createElement('div');
    if (refWrap?.className) wrap.className = refWrap.className;
    if (bar === row) wrap.style.marginLeft = 'auto';
    wrap.setAttribute(DELETED_BTN_ATTR, '1');
    const btn = doc.createElement('button');
    btn.type = 'button';
    if (refBtn?.className) btn.className = refBtn.className;
    else {
      btn.style.cssText =
        'width:32px;height:32px;border-radius:50%;background:transparent;border:0;' +
        'display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;';
    }
    btn.setAttribute('aria-label', 'Сообщить о цензуре');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute(DELETED_BTN_ATTR, '1');
    btn.appendChild(createDotsIcon(refBtn));
    const swallow = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    btn.addEventListener('pointerdown', swallow, true);
    btn.addEventListener(
      'click',
      (e) => {
        swallow(e);
        openDeletedMenu(btn, row);
      },
      true,
    );
    wrap.appendChild(btn);
    bar.appendChild(wrap);
  }

  function scanDeleted() {
    if (!doc.querySelectorAll) return;
    if (deletedMenu && !deletedMenu.btn?.isConnected) closeDeletedMenu();
    let rows;
    try {
      rows = [
        ...doc.querySelectorAll(
          '[class*="CommonTrack_root_disabled"], [data-test-id="TRACK_PLAYLIST"]',
        ),
      ];
    } catch {
      return;
    }
    for (const row of rows) {
      if (isDeletedTrackRow(row)) ensureDeletedButton(row);
    }
  }

  function scan() {
    if (!doc.querySelectorAll) return;
    // Меню ЯМ закрылось (родительский пункт выпал из DOM) — панель
    // подменю в body сама себя не уберёт.
    if (yunexSubmenu && yunexSubmenu.parentBtn?.isConnected === false) {
      try {
        yunexSubmenu.destroy();
      } catch {
        /* уже уничтожено */
      }
      yunexSubmenu = null;
    }
    for (const menu of doc.querySelectorAll('[role="menu"]')) {
      const content = menu.querySelector?.('[data-test-id$="CONTEXT_MENU"]') || menu;
      if (content.querySelector?.(`[${REPORT_ITEM_ATTR}]`)) continue;
      const items = [...content.querySelectorAll('[role^="menuitem"], button')].filter(
        (n) => !n.hasAttribute?.(REPORT_ITEM_ATTR),
      );
      if (!items.length) continue;
      const testId = content.getAttribute?.('data-test-id') || '';
      const texts = items.map((n) => n.textContent);
      if (!looksLikeTrackMenu(testId, texts)) continue;
      injectItem(content, items);
    }
  }

  function onTriggerEvent(event) {
    const target = event.target;
    let btn;
    try {
      btn = target?.closest?.('button') || null;
    } catch {
      btn = null;
    }
    if (!btn) return;
    const label = btn.getAttribute?.('aria-label') || '';
    const testId = btn.getAttribute?.('data-test-id') || '';
    if (label !== TRIGGER_LABEL && !testId.includes('CONTEXT_MENU_BUTTON')) return;
    capture(btn);
  }

  function start() {
    if (started || !doc?.body) return;
    started = true;
    doc.addEventListener('pointerdown', onTriggerEvent, true);
    doc.addEventListener('click', onTriggerEvent, true);
    observer = new win.MutationObserver(() => {
      scan();
      scanDeleted();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
    scan();
    scanDeleted();
  }

  function stop() {
    if (!started) return;
    started = false;
    doc.removeEventListener('pointerdown', onTriggerEvent, true);
    doc.removeEventListener('click', onTriggerEvent, true);
    try {
      observer?.disconnect();
    } catch {
      /* уже отключён */
    }
    observer = null;
    closeDeletedMenu();
    if (yunexSubmenu) {
      try {
        yunexSubmenu.destroy();
      } catch {
        /* уже уничтожено */
      }
      yunexSubmenu = null;
    }
    doc
      .querySelectorAll?.(
        `[${REPORT_ITEM_ATTR}], [${YUNEX_SUBMENU_ATTR}], [${DELETED_BTN_ATTR}], [${DELETED_MENU_ATTR}]`,
      )
      .forEach((n) => n.remove());
  }

  return { start, stop, sendReport, submit, submitBroken };
}
