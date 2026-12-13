/* Пункт «Сообщить о цензуре» в контекстном меню Яндекс Музыки.
 *
 * Меню ⋯ строки трека, мини-плеера и страницы «Моя волна» — один компонент
 * (`[data-test-id="TRACK_CONTEXT_MENU"]` внутри `[role="menu"]`), поэтому
 * пункт добавляется туда же, первым, со стилями соседних пунктов.
 * Клик собирает название, исполнителя, ID и ссылку на трек и отправляет их
 * приложению Yunex коротким WebSocket-сообщением на heartbeat-сервер;
 * дальше Rust доставляет отчёт в Google-форму разработчика и журнал.
 */

const REPORT_ITEM_ATTR = 'data-ymu-report-item';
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
 * @param {{native?: any, onStatus?: (text: string, error?: boolean) => void,
 *   document?: Document, window?: any, port?: number, WebSocketImpl?: any,
 *   timeoutMs?: number}} [options]
 */
export function createReport(options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis;
  const native = options.native || null;
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  const timeoutMs = options.timeoutMs ?? 30000;

  let started = false;
  let lastContext = null; // {rec, at}
  let observer = null;

  const port = () => options.port ?? (win.__YUNEX_HB_PORT__ ? Number(win.__YUNEX_HB_PORT__) : 0);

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
    const rec = contextFromTrigger(trigger, doc) || playerContext();
    if (rec) lastContext = { rec, at: Date.now() };
    return rec;
  }

  function freshContext() {
    if (lastContext && Date.now() - lastContext.at < CONTEXT_TTL_MS) return lastContext.rec;
    return playerContext() || lastContext?.rec || null;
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
    span.appendChild(doc.createTextNode('Сообщить о цензуре'));
    btn.appendChild(span);
    btn.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        void submit();
        closeMenu();
      },
      true,
    );
    content.insertBefore(btn, content.firstChild);
  }

  function scan() {
    if (!doc.querySelectorAll) return;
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
    if (!btn || btn.getAttribute?.('aria-label') !== TRIGGER_LABEL) return;
    capture(btn);
  }

  function start() {
    if (started || !doc?.body) return;
    started = true;
    doc.addEventListener('pointerdown', onTriggerEvent, true);
    doc.addEventListener('click', onTriggerEvent, true);
    observer = new win.MutationObserver(() => scan());
    observer.observe(doc.body, { childList: true, subtree: true });
    scan();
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
    doc.querySelectorAll?.(`[${REPORT_ITEM_ATTR}]`).forEach((n) => n.remove());
  }

  return { start, stop, sendReport, submit };
}
