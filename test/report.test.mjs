import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTrackHref,
  isSyntheticId,
  trackUrl,
  buildPayload,
  buildBrokenPayload,
  looksLikeTrackMenu,
  contextFromTrigger,
  vibeDomContext,
  mergePlayerContext,
  isDeletedTrackRow,
  deletedTrackContext,
  createReport,
  createReportIcon,
  REPORT_ICON_PATH,
  yunexSubmenuPosition,
  YUNEX_SUBMENU_ATTR,
} from '../inject/report.js';

test('createReportIcon: контурная светло-серая молния 16px', () => {
  const make = () => ({
    attrs: {},
    children: [],
    style: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    appendChild(c) {
      this.children.push(c);
    },
  });
  const doc = { createElementNS: () => make() };
  const svg = createReportIcon(doc, 'icon-cls');
  assert.equal(svg.attrs.viewBox, '0 0 24 24');
  assert.equal(svg.attrs.fill, 'none');
  assert.equal(svg.attrs.stroke, '#D8D8D8');
  assert.equal(svg.attrs.class, 'icon-cls');
  assert.equal(svg.style.width, '16px');
  assert.equal(svg.style.height, '16px');
  assert.equal(svg.children.length, 1);
  assert.equal(svg.children[0].attrs.d, REPORT_ICON_PATH);
  assert.match(REPORT_ICON_PATH, /^M13 2 /);
});

test('parseTrackHref: album/track и /track/ID', () => {
  assert.equal(parseTrackHref('/album/track?albumId=44161530&trackId=156281940'), '156281940');
  assert.equal(parseTrackHref('/track/12345'), '12345');
  assert.equal(parseTrackHref('https://music.yandex.ru/track/777?x=1'), '777');
  assert.equal(parseTrackHref('/artist/123'), '');
  assert.equal(parseTrackHref(''), '');
});

test('trackUrl: synthetic ID ссылки не имеет', () => {
  assert.equal(trackUrl('156281940'), 'https://music.yandex.ru/track/156281940');
  assert.equal(isSyntheticId('600000001000274'), true);
  assert.equal(trackUrl('600000001000274'), '');
  assert.equal(trackUrl(''), '');
});

test('buildPayload: собирает поля и чистит пробелы', () => {
  const payload = buildPayload(
    { id: '42', title: '  Song   Name ', artists: ' Singer ', source: 'row' },
    'music-application://desktop/album?albumId=1',
  );
  assert.deepEqual(payload, {
    id: '42',
    title: 'Song Name',
    artists: 'Singer',
    url: 'https://music.yandex.ru/track/42',
    source: 'row',
    sourcePage: 'music-application://desktop/album?albumId=1',
  });
});

test('looksLikeTrackMenu: TRACK_CONTEXT_MENU, VIBE_CONTEXT_MENU и эвристика по пунктам', () => {
  assert.equal(looksLikeTrackMenu('TRACK_CONTEXT_MENU', []), true);
  assert.equal(looksLikeTrackMenu('VIBE_CONTEXT_MENU', ['Повторять', 'Поделиться']), true);
  assert.equal(looksLikeTrackMenu('ALBUM_CONTEXT_MENU', ['Поделиться', 'Нравится']), false);
  assert.equal(
    looksLikeTrackMenu('', ['Нравится', 'Моя волна по треку', 'Сообщить о проблеме']),
    true,
  );
  assert.equal(looksLikeTrackMenu('', ['Поделиться', 'Сообщить о проблеме']), false);
});

function fakeAnchor(href, text) {
  return {
    getAttribute: (name) => (name === 'href' ? href : null),
    textContent: text,
  };
}

function fakeNode(anchors, parentElement = null, labelledButtons = []) {
  return {
    querySelectorAll: (sel) =>
      sel === 'a[href]' ? anchors : sel === 'button[aria-label]' ? labelledButtons : [],
    parentElement,
  };
}

function fakeLabelledButton(label) {
  return { getAttribute: (name) => (name === 'aria-label' ? label : null) };
}

test('contextFromTrigger: артист кнопкой «Артист …» (Коллекция)', () => {
  const row = fakeNode([fakeAnchor('/album/track?trackId=25319594', 'Мама, я люблю')], null, [
    fakeLabelledButton('Трек Мама, я люблю'),
    fakeLabelledButton('Артист Anacondaz'),
  ]);
  const trigger = fakeNode([], row);
  const rec = contextFromTrigger(trigger, null);
  assert.equal(rec.id, '25319594');
  assert.equal(rec.title, 'Мама, я люблю');
  assert.equal(rec.artists, 'Anacondaz');
});

test('contextFromTrigger: строка трека с артистом', () => {
  const page = fakeNode([
    fakeAnchor('/album/track?trackId=111', 'Other'),
    fakeAnchor('/album/track?trackId=222', 'Second'),
  ]);
  const row = fakeNode(
    [
      fakeAnchor('/album/track?albumId=9&trackId=156281940', 'Maphupho'),
      fakeAnchor('/artist/55', 'Singer One'),
    ],
    page,
  );
  const trigger = fakeNode([], row);
  const rec = contextFromTrigger(trigger, null);
  assert.deepEqual(rec, {
    id: '156281940',
    title: 'Maphupho',
    artists: 'Singer One',
    source: 'row',
  });
});

test('contextFromTrigger: слишком широкий контейнер — null', () => {
  const page = fakeNode([fakeAnchor('/track/111', 'One'), fakeAnchor('/track/222', 'Two')]);
  const trigger = fakeNode([], page);
  assert.equal(contextFromTrigger(trigger, null), null);
});

test('contextFromTrigger: фолбэк на единственного артиста страницы (альбом)', () => {
  const row = fakeNode([fakeAnchor('/album/track?trackId=999', 'Solo Track')]);
  const trigger = fakeNode([], row);
  const doc = {
    querySelectorAll: (sel) =>
      sel === 'a[href*="/artist/"]' ? [fakeAnchor('/artist/7', 'Album Artist')] : [],
  };
  const rec = contextFromTrigger(trigger, doc);
  assert.equal(rec.artists, 'Album Artist');
});

class FakeWS {
  static last = null;
  static ack = { type: 'report-ack', ok: true, delivered: 'local', detail: 'saved' };

  constructor(url) {
    this.url = url;
    FakeWS.last = this;
    queueMicrotask(() => this.onopen?.());
  }

  send(data) {
    this.sent = data;
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(FakeWS.ack) }));
  }

  close() {}
}

function fakeReport(overrides = {}) {
  return createReport({
    port: 39211,
    WebSocketImpl: FakeWS,
    window: { setTimeout, clearTimeout },
    document: { location: { href: 'music-application://desktop/' } },
    ...overrides,
  });
}

test('sendReport: шлёт censor-report и ждёт report-ack', async () => {
  const report = fakeReport();
  const payload = buildPayload({ id: '42', title: 'Song', artists: 'Singer' }, 'page');
  const ack = await report.sendReport(payload);
  assert.equal(ack.ok, true);
  assert.equal(FakeWS.last.url, 'ws://127.0.0.1:39211');
  const sent = JSON.parse(FakeWS.last.sent);
  assert.equal(sent.type, 'censor-report');
  assert.equal(sent.id, '42');
  assert.equal(sent.url, 'https://music.yandex.ru/track/42');
});

test('submit: без контекста не отправляет, с плеером — отправляет и тостит detail', async () => {
  const toasts = [];
  const onStatus = (text, error) => toasts.push({ text, error: !!error });

  const empty = fakeReport({ onStatus, native: { state: () => null } });
  FakeWS.last = null;
  await empty.submit();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].error, true);
  assert.equal(FakeWS.last, null);

  toasts.length = 0;
  FakeWS.ack = { type: 'report-ack', ok: true, delivered: 'google_form', detail: 'saved' };
  const withPlayer = fakeReport({
    onStatus,
    native: { state: () => ({ id: '777', title: 'Playing Song', artists: 'Playing Singer' }) },
  });
  await withPlayer.submit();
  assert.equal(toasts.length, 2);
  assert.match(toasts[0].text, /Отправляю/);
  assert.equal(toasts[0].error, false);
  assert.equal(toasts[1].text, 'saved');
  assert.equal(toasts[1].error, false);
  assert.equal(JSON.parse(FakeWS.last.sent).id, '777');
});

test('submit: delivered=local — error-тост «не удалось отправить разработчику»', async () => {
  const toasts = [];
  const onStatus = (text, error) => toasts.push({ text, error: !!error });
  FakeWS.ack = {
    type: 'report-ack',
    ok: true,
    delivered: 'local',
    detail: 'Сохранено только в журнал Yunex. Доставка не удалась — Google-форма: timeout',
  };
  const report = fakeReport({
    onStatus,
    native: { state: () => ({ id: '888', title: 'Local Song', artists: 'Local Singer' }) },
  });
  await report.submit();
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].error, true);
  assert.match(toasts[1].text, /^Не удалось отправить разработчику Yunex — /);
  assert.match(toasts[1].text, /только в журнал Yunex/);
  FakeWS.ack = { type: 'report-ack', ok: true, delivered: 'local', detail: 'saved' };
});

function fakeDeletedRow({
  className = '',
  ariaLabel = '',
  title = null,
  version = null,
  metaDisabled = false,
  artists = [],
  trackHrefs = [],
} = {}) {
  const artistAnchors = artists.map((a) => ({
    getAttribute: (n) => (n === 'aria-label' ? (a.label ?? null) : null),
    textContent: a.text ?? '',
  }));
  const anchors = trackHrefs.map((h) => fakeAnchor(h, ''));
  return {
    className,
    getAttribute: (n) => (n === 'aria-label' ? ariaLabel : null),
    querySelector: (sel) =>
      sel === '[data-test-id="TRACK_TITLE"]'
        ? title
          ? { textContent: title }
          : null
        : sel === '[data-test-id="TRACK_VERSION"]'
          ? version
            ? { textContent: version }
            : null
          : sel === '[class*="Meta_root_disabled"]'
            ? metaDisabled
              ? {}
              : null
            : null,
    querySelectorAll: (sel) =>
      sel === 'a[data-test-id="SEPARATED_ARTIST_TITLE"]'
        ? artistAnchors
        : sel === 'a[href]'
          ? anchors
          : [],
  };
}

test('isDeletedTrackRow: классы disabled и aria-label недоступности', () => {
  assert.equal(
    isDeletedTrackRow(
      fakeDeletedRow({ className: 'CommonTrack_root__i6shE CommonTrack_root_disabled__vDyCm' }),
    ),
    true,
  );
  assert.equal(isDeletedTrackRow(fakeDeletedRow({ metaDisabled: true })), true);
  assert.equal(
    isDeletedTrackRow(fakeDeletedRow({ ariaLabel: 'Воспроизведение недоступно Ofx 23 NO' })),
    true,
  );
  assert.equal(
    isDeletedTrackRow(
      fakeDeletedRow({ className: 'CommonTrack_root__i6shE', ariaLabel: 'Воспроизведение Song' }),
    ),
    false,
  );
  assert.equal(isDeletedTrackRow(null), false);
});

test('deletedTrackContext: название с версией и артист по aria-label (NO Cover Ofx 23)', () => {
  const row = fakeDeletedRow({
    className: 'CommonTrack_root_disabled__vDyCm',
    ariaLabel: 'Воспроизведение недоступно Ofx 23 NO',
    title: 'NO',
    version: ' Cover',
    artists: [{ label: 'Артист Ofx 23', text: 'Ofx 23' }],
  });
  assert.deepEqual(deletedTrackContext(row), {
    id: '',
    title: 'NO Cover',
    artists: 'Ofx 23',
    source: 'deleted_row',
  });
});

test('deletedTrackContext: ID из ссылки трека, фолбэк названия из aria-label, пустая строка — null', () => {
  const withHref = fakeDeletedRow({
    title: 'Song',
    artists: [{ text: 'Singer' }],
    trackHrefs: ['/track/12345'],
  });
  assert.deepEqual(deletedTrackContext(withHref), {
    id: '12345',
    title: 'Song',
    artists: 'Singer',
    source: 'deleted_row',
  });
  const byLabel = fakeDeletedRow({ ariaLabel: 'Воспроизведение недоступно Artist Title' });
  assert.equal(deletedTrackContext(byLabel).title, 'Artist Title');
  assert.equal(deletedTrackContext(fakeDeletedRow()), null);
  assert.equal(deletedTrackContext(null), null);
});

test('deletedTrackContext: payload без ID проходит проверку submit по названию', () => {
  const rec = deletedTrackContext(
    fakeDeletedRow({
      title: 'NO',
      version: ' Cover',
      artists: [{ label: 'Артист Ofx 23', text: 'Ofx 23' }],
    }),
  );
  const payload = buildPayload(rec, 'music-application://desktop/playlists?playlistUuid=lk.x');
  assert.equal(payload.id, '');
  assert.equal(payload.url, '');
  assert.equal(payload.title, 'NO Cover');
  assert.equal(payload.artists, 'Ofx 23');
  assert.equal(payload.source, 'deleted_row');
});

test('yunexSubmenuPosition: справа от пункта, у краёв экрана — разворот и клампы', () => {
  assert.deepEqual(yunexSubmenuPosition({ left: 100, right: 300, top: 50 }, 280, 180, 1024, 768), {
    left: 298,
    top: 50,
  });
  // Правый край: подменю уходит влево от пункта.
  assert.deepEqual(yunexSubmenuPosition({ left: 700, right: 900, top: 50 }, 280, 180, 1024, 768), {
    left: 422,
    top: 50,
  });
  // Нижний край: подменю сдвигается вверх.
  assert.deepEqual(yunexSubmenuPosition({ left: 100, right: 300, top: 700 }, 280, 180, 1024, 768), {
    left: 298,
    top: 580,
  });
  // Узкий viewport: позиция клампится к левому краю.
  assert.deepEqual(yunexSubmenuPosition({ left: 20, right: 150, top: 10 }, 280, 180, 200, 200), {
    left: 8,
    top: 10,
  });
});

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    // style с парсером cssText — как в браузере: код задаёт стили строкой,
    // а читает отдельные свойства (display/left/top).
    const style = {};
    Object.defineProperty(style, 'cssText', {
      set(css) {
        for (const decl of String(css).split(';')) {
          const idx = decl.indexOf(':');
          if (idx > 0) style[decl.slice(0, idx).trim()] = decl.slice(idx + 1).trim();
        }
      },
      get() {
        return '';
      },
    });
    this.style = style;
    this.className = '';
    this.parentElement = null;
    this.isConnected = false;
    this.offsetWidth = 280;
    this.offsetHeight = 180;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get textContent() {
    return this.children.map((c) => c.textContent || '').join('');
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  appendChild(child) {
    child.parentElement = this;
    if (typeof child.isConnected === 'boolean') child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }
  insertBefore(node, refChild) {
    const idx = refChild ? this.children.indexOf(refChild) : -1;
    node.parentElement = this;
    if (typeof node.isConnected === 'boolean') node.isConnected = this.isConnected;
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  remove() {
    const parent = this.parentElement;
    if (parent) {
      const idx = parent.children.indexOf(this);
      if (idx !== -1) parent.children.splice(idx, 1);
    }
    this.parentElement = null;
    this.isConnected = false;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener() {}
  dispatch(type, extra = {}) {
    const event = {
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...extra,
    };
    for (const fn of this.listeners[type] || []) fn(event);
  }
  contains(other) {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentElement;
    }
    return false;
  }
  getBoundingClientRect() {
    return { left: 100, right: 300, top: 50, bottom: 80 };
  }
  descendants() {
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        out.push(child);
        if (child.children) walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const all = this.descendants();
    if (sel === 'span' || sel === 'svg') {
      return all.filter((n) => n.tagName === sel.toUpperCase());
    }
    if (sel === '[data-test-id$="CONTEXT_MENU"]') {
      return all.filter((n) =>
        String(n.getAttribute?.('data-test-id') || '').endsWith('CONTEXT_MENU'),
      );
    }
    if (sel.includes('menuitem')) {
      return all.filter(
        (n) =>
          String(n.getAttribute?.('role') || '').startsWith('menuitem') || n.tagName === 'BUTTON',
      );
    }
    if (sel.startsWith('[')) {
      const attr = sel.slice(1, -1);
      return all.filter((n) => n.hasAttribute?.(attr));
    }
    return [];
  }
}

function buildMenuScenario({ catalogHas = true, nativeState } = {}) {
  const body = new FakeEl('body');
  body.isConnected = true;
  const makeMenuItem = (label) => {
    const btn = new FakeEl('button');
    btn.setAttribute('role', 'menuitem');
    const span = new FakeEl('span');
    span.appendChild({ textContent: label });
    btn.appendChild(span);
    return btn;
  };
  const problem = makeMenuItem('Сообщить о проблеме');
  const other = makeMenuItem('Поделиться');
  const content = new FakeEl('div');
  content.setAttribute('data-test-id', 'TRACK_CONTEXT_MENU');
  content.appendChild(problem);
  content.appendChild(other);
  const menu = new FakeEl('div');
  menu.setAttribute('role', 'menu');
  menu.appendChild(content);
  body.appendChild(menu);

  const doc = {
    body,
    documentElement: body,
    location: { href: 'music-application://desktop/' },
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    querySelectorAll(sel) {
      if (sel === '[role="menu"]') {
        return body.descendants().filter((n) => n.getAttribute?.('role') === 'menu');
      }
      return [];
    },
  };
  const win = {
    setTimeout,
    clearTimeout,
    innerWidth: 1024,
    innerHeight: 768,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    KeyboardEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const calls = { track: [], artist: [] };
  const settings = {
    isTrackExcluded: () => false,
    setTrackExcluded: (id, on) => {
      calls.track.push([id, on]);
      return on;
    },
    isExcluded: () => false,
    setArtistExcluded: (name, on) => {
      calls.artist.push([name, on]);
      return on;
    },
  };
  const catalog = { has: () => catalogHas, record: () => ({ url: '' }) };
  const report = createReport({
    document: doc,
    window: win,
    WebSocketImpl: FakeWS,
    port: 39211,
    settings,
    catalog,
    native: {
      state: () =>
        nativeState !== undefined ? nativeState : { id: '777', title: 'Song', artists: 'Singer' },
    },
    onStatus: () => {},
  });
  report.start();
  return { body, content, report, calls };
}

test('подменю Yunex: один пункт в меню ЯМ, все действия — в подменю по наведению', async () => {
  const { body, content, calls } = buildMenuScenario();
  const items = content.children;
  assert.equal(items.length, 3, 'исходные два пункта + родительский «Yunex»');
  const parent = items[0];
  assert.match(parent.textContent, /Yunex/);
  assert.match(parent.textContent, /›/, 'шеврон подменю');
  assert.equal(parent.getAttribute('aria-haspopup'), 'menu');
  assert.equal(
    content.descendants().filter((n) => n.hasAttribute?.('data-ymu-report-item')).length,
    1,
    'в самом меню ЯМ ровно один элемент Yunex',
  );

  const submenu = body.children.find((n) => n.hasAttribute?.(YUNEX_SUBMENU_ATTR));
  assert.ok(submenu, 'подменю добавлено в body');
  assert.equal(submenu.style.display, 'none', 'подменю скрыто до наведения');
  assert.deepEqual(
    submenu.children.map((n) => n.textContent.trim()),
    [
      'Сообщить о цензуре',
      'Не подменять этот трек',
      'Не подменять артиста «Singer»',
      'Не та запись',
      'Не играет',
    ],
  );

  parent.dispatch('mouseenter');
  assert.equal(submenu.style.display, 'block', 'наведение открывает подменю');
  assert.equal(submenu.style.left, '298px');
  assert.equal(submenu.style.top, '50px');
  assert.equal(parent.getAttribute('aria-expanded'), 'true');

  parent.dispatch('mouseleave');
  submenu.dispatch('mouseenter');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(submenu.style.display, 'block', 'переход на подменю не закрывает его');

  submenu.children[1].dispatch('click');
  assert.deepEqual(calls.track, [['777', true]], 'пункт подменю выполняет действие');
  assert.ok(
    !body.children.some((n) => n.hasAttribute?.(YUNEX_SUBMENU_ATTR)),
    'выбор пункта уничтожает подменю',
  );
});

test('подменю Yunex: «Не та запись»/«Не играет» есть и для трека вне базы («Моя волна»)', () => {
  const { body } = buildMenuScenario({ catalogHas: false });
  const submenu = body.children.find((n) => n.hasAttribute?.(YUNEX_SUBMENU_ATTR));
  assert.ok(submenu, 'подменю добавлено в body');
  assert.deepEqual(
    submenu.children.map((n) => n.textContent.trim()),
    [
      'Сообщить о цензуре',
      'Не подменять этот трек',
      'Не подменять артиста «Singer»',
      'Не та запись',
      'Не играет',
    ],
  );
});

test('подменю Yunex: без ID («Моя волна», плеер без meta.id) артист и битые записи есть, трека нет', () => {
  const { body } = buildMenuScenario({
    catalogHas: false,
    nativeState: { id: '', title: 'Song', artists: 'Singer' },
  });
  const submenu = body.children.find((n) => n.hasAttribute?.(YUNEX_SUBMENU_ATTR));
  assert.deepEqual(
    submenu.children.map((n) => n.textContent.trim()),
    ['Сообщить о цензуре', 'Не подменять артиста «Singer»', 'Не та запись', 'Не играет'],
  );
});

test('подменю Yunex: вообще без контекста битые записи всё равно есть', () => {
  const { body } = buildMenuScenario({ nativeState: null });
  const submenu = body.children.find((n) => n.hasAttribute?.(YUNEX_SUBMENU_ATTR));
  assert.deepEqual(
    submenu.children.map((n) => n.textContent.trim()),
    ['Сообщить о цензуре', 'Не та запись', 'Не играет'],
  );
});

test('vibeDomContext: название из VIBE_PLAYERBAR_TRACK_NAME, артист — ссылка вверх по дереву', () => {
  const bar = {
    querySelector: (sel) =>
      sel.includes('VIBE_PLAYERBAR_TRACK_NAME') ? { textContent: 'Wave Song' } : null,
    querySelectorAll: (sel) => (sel === 'a[href]' ? [fakeAnchor('/artist/55', 'Wave Singer')] : []),
    parentElement: null,
  };
  const trigger = { querySelector: () => null, querySelectorAll: () => [], parentElement: bar };
  assert.deepEqual(vibeDomContext(trigger), {
    id: '',
    title: 'Wave Song',
    artists: 'Wave Singer',
    source: 'vibe',
  });
  assert.equal(vibeDomContext({ querySelector: () => null, parentElement: null }), null);
});

test('mergePlayerContext: ID плеера — только при совпадении названия', () => {
  const player = { id: '999', title: 'Wave Song', artists: 'Player Singer', source: 'player' };
  const dom = { id: '', title: 'wave song', artists: 'Wave Singer', source: 'vibe' };
  assert.deepEqual(mergePlayerContext(player, dom), {
    id: '999',
    title: 'wave song',
    artists: 'Wave Singer',
    source: 'vibe',
  });

  const otherDom = { id: '', title: 'Queued Song', artists: 'Queued Singer', source: 'vibe' };
  const merged = mergePlayerContext(player, otherDom);
  assert.equal(merged.id, '', 'чужой трек не получает ID играющего');
  assert.equal(merged.title, 'Queued Song');

  assert.equal(mergePlayerContext(player, null).id, '999');
  assert.equal(mergePlayerContext(null, dom).title, 'wave song');
  assert.equal(mergePlayerContext(player, { id: '', title: '' }).id, '999');
});

test('buildBrokenPayload: тип, вид и белый список источника', () => {
  const ok = buildBrokenPayload(
    'wrong',
    {
      id: '600000001000274',
      title: ' Song ',
      artists: 'Singer',
      sourceUrl:
        'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/600000001000274.mp3',
    },
    'music-application://desktop/',
  );
  assert.equal(ok.type, 'broken-report');
  assert.equal(ok.kind, 'wrong');
  assert.equal(ok.id, '600000001000274');
  assert.equal(ok.title, 'Song');
  assert.match(ok.url, /^https:\/\/raw\.githubusercontent\.com\//);

  const foreign = buildBrokenPayload(
    'unplayable',
    { id: '42', title: 'Song', sourceUrl: 'https://evil.example/x.mp3' },
    'page',
  );
  assert.equal(foreign.url, '', 'чужой хост источника не проходит');
  assert.equal(foreign.kind, 'unplayable');

  const clamped = buildBrokenPayload('anything', { id: 'x', title: 'T' }, 'page');
  assert.equal(clamped.kind, 'unplayable', 'неизвестный вид схлопывается в unplayable');
  assert.equal(clamped.id, '', 'нечисловой ID отбрасывается');
});

test('submitBroken: google_form — зелёный тост, только журнал — честная ошибка', async () => {
  const toasts = [];
  const onStatus = (text, error) => toasts.push({ text, error: !!error });
  FakeWS.ack = {
    type: 'report-ack',
    ok: true,
    saved: true,
    delivered: 'local',
    detail: 'Сообщение о битой записи сохранено в журнал Yunex.',
  };
  const report = fakeReport({ onStatus });
  await report.submitBroken('unplayable', {
    id: '42',
    title: 'Song',
    artists: 'Singer',
    sourceUrl: 'https://raw.githubusercontent.com/a/b/main/tracks/42.mp3',
  });
  const sent = JSON.parse(FakeWS.last.sent);
  assert.equal(sent.type, 'broken-report');
  assert.equal(sent.kind, 'unplayable');
  assert.equal(sent.id, '42');
  // Журнал-only — не успех доставки: error-тост с detail.
  assert.equal(toasts.at(-1).error, true);
  assert.match(toasts.at(-1).text, /^Не удалось отправить разработчику Yunex — /);

  // Доставлено в Google-форму — зелёный тост с detail.
  toasts.length = 0;
  FakeWS.ack = {
    type: 'report-ack',
    ok: true,
    saved: true,
    delivered: 'google_form',
    detail: 'Сообщение о битой записи отправлено разработчику Yunex через Google-форму.',
  };
  await report.submitBroken('wrong', { id: '42', title: 'Song' });
  assert.equal(toasts.at(-1).error, false);
  assert.match(toasts.at(-1).text, /через Google-форму/);

  // ack без saved — честная ошибка, не «успех».
  toasts.length = 0;
  FakeWS.ack = {
    type: 'report-ack',
    ok: false,
    saved: false,
    delivered: 'local',
    detail: 'disk full',
  };
  await report.submitBroken('wrong', { id: '42', title: 'Song' });
  assert.equal(toasts.at(-1).error, true);
  assert.match(toasts.at(-1).text, /disk full/);
});
