import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlaylistHeader,
  collectTrackIds,
  findHeaderDownloadButton,
  findHeaderFallback,
} from '../inject/playlistHeader.js';

/** Минимальный фейк DOM под пути playlistHeader.js. */
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attrs = new Map();
    this._text = '';
    this.className = '';
    this.disabled = false;
    this.title = '';
    this._handlers = {};
    this._closestRow = null;
    this.dataset = {};
    this._clicked = false;
    const set = new Set();
    this.classList = {
      add: (c) => set.add(c),
      toggle: (c, on) => (on ? set.add(c) : set.delete(c)),
      contains: (c) => set.has(c),
    };
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v ?? '');
    this.children = [];
  }
  get isConnected() {
    return true;
  }
  get nextSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return this.parentElement.children[i + 1] || null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  append(...nodes) {
    for (const n of nodes) this.insertBefore(n, null);
  }
  appendChild(node) {
    return this.insertBefore(node, null);
  }
  insertBefore(node, ref) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    if (!ref) this.children.push(node);
    else {
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(node);
      else this.children.splice(i, 0, node);
    }
    return node;
  }
  remove() {
    if (!this.parentElement) return;
    const i = this.parentElement.children.indexOf(this);
    if (i >= 0) this.parentElement.children.splice(i, 1);
    this.parentElement = null;
  }
  addEventListener(type, fn) {
    this._handlers[type] = fn;
  }
  click() {
    this._clicked = true;
  }
  closest(sel) {
    const parts = String(sel || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const matchPart = (el, p) => {
      if (p.startsWith('.')) return el.className.split(/\s+/).includes(p.slice(1));
      if (p.startsWith('[')) {
        const m = /^\[([\w-]+)(?:(\*?=)"([^"]*)")?\]$/.exec(p);
        if (!m) return false;
        const [, name, op, val] = m;
        if (!op) return el.hasAttribute(name);
        const actual = el.getAttribute(name);
        if (actual == null) return false;
        return op === '*=' ? actual.includes(val) : actual === val;
      }
      return el.tagName === p.toUpperCase();
    };
    for (let el = this; el; el = el.parentElement) {
      if (parts.some((p) => matchPart(el, p))) return el;
    }
    return this._closestRow || null;
  }
  contains(node) {
    return this.children.some((c) => c === node || c.contains?.(node));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const parts = sel.split(',').map((s) => s.trim());
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        const hit = parts.some((p) => {
          if (p.startsWith('.')) return c.className.split(/\s+/).includes(p.slice(1));
          if (p.startsWith('[')) {
            const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(p);
            if (!m) return false;
            return m[2] === undefined ? c.hasAttribute(m[1]) : c.getAttribute(m[1]) === m[2];
          }
          return c.tagName === p.toUpperCase();
        });
        if (hit) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class FakeDoc {
  constructor() {
    this.hidden = false;
    this.documentElement = new FakeEl('html');
    this.head = new FakeEl('head');
    this.body = new FakeEl('body');
    this.documentElement.append(this.head, this.body);
    this.anchors = [];
    this.created = [];
  }
  createElement(tag) {
    const el = new FakeEl(tag);
    this.created.push(el);
    return el;
  }
  getElementById(id) {
    return this.created.find((e) => e.id === id) || null;
  }
  querySelector(sel) {
    if (sel.includes('/track/')) return this.anchors[0] || null;
    return null;
  }
  querySelectorAll(sel) {
    if (sel.includes('/track/') || sel.includes('trackId=')) return this.anchors;
    return this.documentElement.querySelectorAll(sel);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clickEv = { preventDefault() {}, stopPropagation() {} };

/** Шапка плейлиста [Слушать][Поделиться][…][Скачать] + строки с IDs. */
function playlistPage(doc, ids) {
  const header = new FakeEl('div');
  doc.body.append(header);
  const mkBtn = (label) => {
    const b = new FakeEl('button');
    b.setAttribute('aria-label', label);
    header.append(b);
    return b;
  };
  mkBtn('Слушать');
  mkBtn('Поделиться');
  mkBtn('Ещё');
  const dl = mkBtn('Скачать');
  dl.className = 'IconButton_root IconButton_round';
  const rows = ids.map((id) => {
    const li = new FakeEl('li');
    doc.body.append(li);
    const cover = new FakeEl('a');
    cover.setAttribute('href', `/track/${id}`);
    li.append(cover);
    doc.anchors.push(cover);
    const rowDl = new FakeEl('button');
    rowDl.setAttribute('aria-label', 'Скачать');
    rowDl._closestRow = li;
    li.append(rowDl);
    return { li, cover, rowDl };
  });
  return { header, dl, rows };
}

function makeHeader(doc, over = {}) {
  const added = [];
  const statuses = [];
  const mod = createPlaylistHeader({
    document: doc,
    catalog: {
      has: (id) => ['111', '222'].includes(id),
    },
    settings: {
      all: () => ({ enabled: true, badges: true }),
      onChange: () => () => {},
    },
    playlist: {
      addTrack: async (input) => {
        added.push(input.id);
        return { ok: true };
      },
    },
    onStatus: (t, e) => statuses.push({ t, e: !!e }),
    log: () => {},
    ...over,
  });
  return { mod, added, statuses };
}

test('findHeaderDownloadButton: шапочная, а не строковая; collectTrackIds без дублей', () => {
  const doc = new FakeDoc();
  const { dl } = playlistPage(doc, ['111', '333', '222', '111']);
  assert.equal(findHeaderDownloadButton(doc), dl);
  assert.deepEqual(collectTrackIds(doc), ['111', '333', '222']);
});

test('шапка: ⚡ сразу справа от «Скачать», классы соседей скопированы', async () => {
  const doc = new FakeDoc();
  const { header, dl } = playlistPage(doc, ['111']);
  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    assert.equal(header.children.length, 5);
    assert.equal(header.children[3], dl, 'скачивание на месте');
    const bolt = header.children[4];
    assert.match(bolt.className, /IconButton_root/, 'класс соседней кнопки');
    assert.match(bolt.className, /ymu-hbolt/);
    assert.match(bolt.innerHTML, /<svg[^>]*stroke="currentColor"/, 'контурная молния');
    assert.match(bolt.getAttribute('aria-label') || '', /восстановленные/);
    const style = doc.head.children.find((c) => c.tagName === 'STYLE');
    assert.ok(style, 'стиль кнопки внедрён');
    assert.match(style.textContent, /width:\s*40px/, 'круг 40px как у соседей');
    assert.match(
      style.textContent,
      /background:rgba\(255,255,255,\.08\)/,
      'стеклянный фон как у соседей (цвет альбома просвечивает)',
    );
    assert.match(style.textContent, /backdrop-filter:saturate\(1\.8\) blur\(15px\)/, 'blur стекла');
    assert.match(style.textContent, /margin-left:8px/, 'чуть правее предыдущей кнопки');
    assert.match(style.textContent, /round/, 'border-radius:50%');
    assert.match(style.textContent, /:hover/, 'hover-эффект');
    assert.match(style.textContent, /color:#e6e6e6/, 'светлая иконка');
    assert.equal(mod.status().hasButton, true);
  } finally {
    mod.stop();
  }
  assert.equal(header.children.length, 4, 'stop() убирает кнопку');
});

test('клик: добавляет в Yunex Uncensored только восстановленные, по одному разу', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['111', '333', '222', '111']);
  const { mod, added, statuses } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.ok(bolt, 'кнопка-⚡ в шапке');
    bolt._handlers.click(clickEv);
    await sleep(60);
    assert.deepEqual(added, ['111', '222'], 'addTrack только для базы, без дублей');
    assert.equal(
      doc.created.filter((e) => e.tagName === 'A' && e._clicked).length,
      0,
      'файлы на компьютер не скачиваются',
    );
    assert.match(statuses.at(-1).t, /добавлено 2 в Yunex Uncensored/);
    assert.equal(statuses.at(-1).e, false);
  } finally {
    mod.stop();
  }
});

test('повторный клик во время добавления игнорируется', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['111', '222']);
  const calls = [];
  const { mod } = makeHeader(doc, {
    playlist: {
      addTrack: (input) => {
        calls.push(input.id);
        return new Promise((r) => setTimeout(() => r({ ok: true }), 25));
      },
    },
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(10);
    bolt._handlers.click(clickEv);
    await sleep(120);
    assert.deepEqual(calls, ['111', '222'], 'каждый трек добавлен ровно один раз');
  } finally {
    mod.stop();
  }
});

test('антицензура выключена к моменту клика: ничего не добавляется, есть подсказка', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['111']);
  const state = { enabled: true };
  const added = [];
  const { mod, statuses } = makeHeader(doc, {
    settings: {
      all: () => state,
      onChange: () => () => {},
    },
    playlist: {
      addTrack: async (input) => {
        added.push(input.id);
        return { ok: true };
      },
    },
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    state.enabled = false;
    bolt._handlers.click(clickEv);
    await sleep(30);
    assert.deepEqual(added, []);
    assert.match(statuses.at(-1).t, /антицензуру/);
    assert.equal(statuses.at(-1).e, true);
  } finally {
    mod.stop();
  }
});

test('в плейлисте нет восстановленных версий: честный тост, без добавлений', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['333', '444']);
  const { mod, added, statuses } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(30);
    assert.deepEqual(added, []);
    assert.match(statuses.at(-1).t, /нет восстановленных версий/);
  } finally {
    mod.stop();
  }
});

test('шапка без «Скачать»: молния после последней кнопки ряда действий', async () => {
  const doc = new FakeDoc();
  const { header, dl } = playlistPage(doc, ['111']);
  dl.remove();
  assert.equal(findHeaderDownloadButton(doc), null);
  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    assert.equal(header.children.length, 4);
    assert.equal(header.children[2].getAttribute('aria-label'), 'Ещё');
    assert.match(header.children[3].className, /ymu-hbolt/, 'молния после «…»');
    assert.equal(
      findHeaderFallback(doc).getAttribute('aria-label'),
      'Ещё',
      'повторный поиск не уезжает дальше своей кнопки',
    );
  } finally {
    mod.stop();
  }
});

test('harvest: виртуальный список — прокрутка находит треки за первым экраном', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, []);
  const ids = ['111', '222', '333', '444', '555', '666'];
  const scroller = new FakeEl('div');
  scroller.clientHeight = 500;
  scroller.scrollHeight = 3000;
  doc.body.append(scroller);
  // Ближайший предок строк не удерживает scrollTop — это не скроллер,
  // хотя scrollHeight > clientHeight (бывший выбор «первого подходящего»
  // останавливал сбор на первом экране).
  const wrapper = new FakeEl('div');
  wrapper.clientHeight = 100;
  wrapper.scrollHeight = 9999;
  Object.defineProperty(wrapper, 'scrollTop', {
    get: () => 0,
    set: () => {},
  });
  scroller.append(wrapper);
  const anchorsAll = ids.map((id) => {
    const a = new FakeEl('a');
    // Живая форма ссылок «Мне нравится» — только trackId=, без /track/.
    a.setAttribute('href', `/album/track?albumId=2982824&trackId=${id}`);
    a.parentElement = wrapper;
    return a;
  });
  // Виртуализация: в DOM только окно из двух строк по позиции скролла.
  Object.defineProperty(doc, 'anchors', {
    get() {
      const win = Math.floor((scroller.scrollTop || 0) / 300);
      return anchorsAll.slice(win * 2, win * 2 + 2);
    },
  });
  const { mod, added } = makeHeader(doc, { catalog: { has: () => true } });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.ok(bolt, 'кнопка-⚡ в шапке');
    bolt._handlers.click(clickEv);
    await sleep(14000);
    assert.deepEqual(added, ids, 'добавлены треки всех «экранов», не только первого');
    assert.equal(scroller.scrollTop, 0, 'позиция скролла возвращена');
  } finally {
    mod.stop();
  }
});

test('на странице самого Yunex Uncensored кнопки нет; на чужом плейлисте — есть', async () => {
  const doc = new FakeDoc();
  const { header } = playlistPage(doc, ['111']);
  const title = new FakeEl('h1');
  title.textContent = 'Yunex Uncensored';
  header.append(title);
  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    assert.equal(
      doc.body.querySelectorAll('.ymu-hbolt').length,
      0,
      'на своём плейлисте молнии нет',
    );
    assert.equal(mod.status().hasButton, false);
    title.textContent = 'Мой плейлист';
    mod.refresh();
    await sleep(40);
    assert.equal(
      doc.body.querySelectorAll('.ymu-hbolt').length,
      1,
      'на чужом плейлисте молния есть',
    );
  } finally {
    mod.stop();
  }
});

test('Yunex Uncensored за пределами шести предков: h1 страницы прячет кнопку', async () => {
  const doc = new FakeDoc();
  // Шапка вложена глубже шести предков от кнопки; заголовок — отдельный
  // узел на уровне body, в зону поиска по предкам не попадает.
  let deep = new FakeEl('div');
  doc.body.append(deep);
  for (let i = 0; i < 8; i++) {
    const w = new FakeEl('div');
    deep.append(w);
    deep = w;
  }
  const header = new FakeEl('div');
  deep.append(header);
  const dl = new FakeEl('button');
  dl.setAttribute('aria-label', 'Скачать');
  header.append(dl);
  const title = new FakeEl('h1');
  title.textContent = 'Yunex Uncensored';
  doc.body.append(title);
  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(40);
    assert.equal(
      doc.body.querySelectorAll('.ymu-hbolt').length,
      0,
      'h1 страницы прячет кнопку при глубоком вложении',
    );
    title.textContent = 'Чужой плейлист';
    mod.refresh();
    await sleep(40);
    assert.equal(
      doc.body.querySelectorAll('.ymu-hbolt').length,
      1,
      'на чужом плейлисте кнопка появляется',
    );
  } finally {
    mod.stop();
  }
});

test('pipeline: треки скачиваются параллельно с прокруткой, но не более трёх сразу', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, []);
  const ids = ['111', '222', '333', '444', '555', '666'];
  /** @type {string[]} */
  const events = [];
  let top = 0;
  const scroller = new FakeEl('div');
  scroller.clientHeight = 500;
  scroller.scrollHeight = 3000;
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => top,
    set: (v) => {
      top = v;
      events.push('scroll:' + v);
    },
  });
  doc.body.append(scroller);
  const wrapper = new FakeEl('div');
  wrapper.clientHeight = 100;
  wrapper.scrollHeight = 9999;
  Object.defineProperty(wrapper, 'scrollTop', {
    get: () => 0,
    set: () => {},
  });
  scroller.append(wrapper);
  const anchorsAll = ids.map((id) => {
    const a = new FakeEl('a');
    a.setAttribute('href', `/album/track?albumId=2982824&trackId=${id}`);
    a.parentElement = wrapper;
    return a;
  });
  Object.defineProperty(doc, 'anchors', {
    get() {
      const win = Math.floor((scroller.scrollTop || 0) / 300);
      return anchorsAll.slice(win * 2, win * 2 + 2);
    },
  });

  let dlActive = 0;
  let dlMax = 0;
  /** @type {string[]} */
  const downloads = [];
  /** @type {Array<{id: string, blob: boolean}>} */
  const added = [];
  const { mod, statuses } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      // 333 уже в плейлисте: его качать не надо, addTrack отметит duplicate.
      has: (id) => id === '333',
      downloadBlob: async (url) => {
        const id = /(\d+)\.mp3/.exec(url)[1];
        downloads.push(id);
        events.push('dl:' + id);
        dlActive++;
        dlMax = Math.max(dlMax, dlActive);
        await sleep(30);
        dlActive--;
        return { size: 10, slice() {} };
      },
      addTrack: async (input) => {
        added.push({ id: input.id, blob: !!input.blob });
        return input.id === '333' ? { ok: true, duplicate: true } : { ok: true };
      },
    },
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.ok(bolt, 'кнопка-⚡ в шапке');
    bolt._handlers.click(clickEv);
    // Ждём финального тоста: прокрутка при этом доходит до конца списка.
    for (let i = 0; i < 200 && !statuses.some((s) => s.t.startsWith('Готово')); i++) {
      await sleep(250);
    }
    assert.equal(added.length, ids.length, 'все треки обработаны');
    assert.ok(!downloads.includes('333'), 'уже добавленный трек не скачивается');
    assert.deepEqual(
      [...downloads].sort(),
      ['111', '222', '444', '555', '666'],
      'качаются только новые восстановленные',
    );
    assert.ok(
      added.filter((a) => a.id !== '333').every((a) => a.blob),
      'новые треки добавляются с предзагруженным Blob',
    );
    assert.ok(dlMax <= 3, `параллельность скачиваний ≤ 3 (было ${dlMax})`);
    // Первое скачивание началось ДО конца прокрутки: после него скролл ещё уходил вниз.
    const firstDl = events.findIndex((e) => e.startsWith('dl:'));
    assert.ok(firstDl >= 0, 'скачивания были');
    const scrolledFurther = events
      .slice(firstDl + 1)
      .some((e) => e.startsWith('scroll:') && Number(e.slice(7)) > 1000);
    assert.ok(scrolledFurther, 'первое скачивание — посреди прокрутки, а не после');
    assert.match(statuses.at(-1).t, /добавлено 5 в Yunex Uncensored/);
    assert.match(statuses.at(-1).t, /уже было 1/);
  } finally {
    mod.stop();
  }
});

test('меню «⋯» трека: «Скачать» из меню — не якорь для ⚡', async () => {
  const doc = new FakeDoc();
  const { header, dl } = playlistPage(doc, ['111']);
  // Портал открытого меню «⋯»: контейнер role=menu с пунктом «Скачать»,
  // плюс отдельный menuitem вне контейнера.
  const menu = new FakeEl('div');
  menu.setAttribute('role', 'menu');
  const menuDl = new FakeEl('button');
  menuDl.setAttribute('aria-label', 'Скачать');
  const menuItem = new FakeEl('button');
  menuItem.setAttribute('aria-label', 'Скачать');
  menuItem.setAttribute('role', 'menuitem');
  menu.append(menuDl, menuItem);
  doc.body.append(menu);
  const strayItem = new FakeEl('button');
  strayItem.setAttribute('aria-label', 'Скачать');
  strayItem.setAttribute('role', 'menuitem');
  doc.body.append(strayItem);

  assert.equal(findHeaderDownloadButton(doc), dl, 'шапочная кнопка раньше меню в DOM');
  dl.remove();
  assert.equal(findHeaderDownloadButton(doc), null, 'пункты меню не считаются шапочной «Скачать»');

  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(40);
    assert.equal(menu.querySelectorAll('.ymu-hbolt').length, 0, 'в меню трека молнии нет');
    assert.equal(
      header.querySelectorAll('.ymu-hbolt').length,
      1,
      'молния встала в шапку (fallback без «Скачать»)',
    );
  } finally {
    mod.stop();
  }
});

test('альбом: без «Скачать» fallback находит настоящую «Воспроизведение», а не пункт меню', async () => {
  const doc = new FakeDoc();
  const { header, dl } = playlistPage(doc, ['111']);
  dl.remove();
  // Живая кнопка шапки альбома: aria «Воспроизведение», текст «Слушать»,
  // data-test-id PLAY_BUTTON — по одной aria regex её не находил.
  const playBtn = header.children[0];
  playBtn.setAttribute('aria-label', 'Воспроизведение');
  playBtn.setAttribute('data-test-id', 'PLAY_BUTTON');
  playBtn.textContent = 'Слушать';
  // Пункт «Играть следующим» из постоянного меню альбома (testid с PLAY):
  // раньше fallback цеплялся за него, с guard'ом от меню — не должен.
  const menu = new FakeEl('div');
  menu.setAttribute('role', 'menu');
  const menuPlayNext = new FakeEl('button');
  menuPlayNext.setAttribute('data-test-id', 'ALBUM_CONTEXT_MENU_PLAY_NEXT_BUTTON');
  menu.append(menuPlayNext);
  doc.body.append(menu);

  const anchor = findHeaderFallback(doc);
  assert.equal(anchor, header.children[2], 'якорь — последняя кнопка видимой шапки');
  assert.equal(anchor.getAttribute('aria-label'), 'Ещё');

  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(40);
    assert.equal(
      header.querySelectorAll('.ymu-hbolt').length,
      1,
      'молния вернулась в шапку альбома',
    );
    assert.equal(menu.querySelectorAll('.ymu-hbolt').length, 0, 'в меню альбома молнии нет');
  } finally {
    mod.stop();
  }
});

test('стиль обновляется на месте: переживший реинжект старый тег получает новый CSS', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['111']);
  // Старый тег стиля от предыдущего бандла (страница не перезагружалась).
  const stale = doc.createElement('style');
  stale.id = 'ymu-hbolt-style';
  stale.textContent = '.ymu-hbolt{background:rgba(42,42,42,.85)}';
  doc.head.append(stale);
  const { mod } = makeHeader(doc);
  mod.start();
  try {
    await sleep(30);
    assert.match(
      stale.textContent,
      /rgba\(255,255,255,\.08\)/,
      'текст старого тега заменён актуальным стилем',
    );
  } finally {
    mod.stop();
  }
});

test('маршрут: смена страницы во время сбора не собирает ID нового плейлиста', async () => {
  const doc = new FakeDoc();
  doc.location = { href: 'https://music.yandex.ru/users/u/playlists/1000' };
  playlistPage(doc, []);
  const aIds = ['111', '222', '333', '444', '555', '666'];
  const bIds = ['911', '922', '933', '944'];
  let current = aIds;
  let top = 0;
  const scroller = new FakeEl('div');
  scroller.clientHeight = 500;
  scroller.scrollHeight = 3000;
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => top,
    set: (v) => {
      top = v;
    },
  });
  doc.body.append(scroller);
  const wrapper = new FakeEl('div');
  wrapper.clientHeight = 100;
  wrapper.scrollHeight = 9999;
  Object.defineProperty(wrapper, 'scrollTop', { get: () => 0, set: () => {} });
  scroller.append(wrapper);
  const mkAnchors = (list) =>
    list.map((id) => {
      const a = new FakeEl('a');
      a.setAttribute('href', `/album/track?albumId=1&trackId=${id}`);
      a.parentElement = wrapper;
      return a;
    });
  const aAnchors = mkAnchors(aIds);
  const bAnchors = mkAnchors(bIds);
  Object.defineProperty(doc, 'anchors', {
    get() {
      if (current !== aIds) return bAnchors;
      const win = Math.floor((scroller.scrollTop || 0) / 300);
      return aAnchors.slice(win * 2, win * 2 + 2);
    },
  });
  const added = [];
  const statuses = [];
  const { mod } = makeHeader(doc, {
    catalog: { has: () => true },
    playlist: {
      addTrack: async (input) => {
        added.push(input.id);
        return { ok: true };
      },
    },
    onStatus: (t, e) => statuses.push({ t, e: !!e }),
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(120);
    current = bIds;
    doc.location.href = 'https://music.yandex.ru/users/u/playlists/2000';
    for (let i = 0; i < 30 && !statuses.some((s) => s.t.startsWith('Операция остановлена')); i++) {
      await sleep(50);
    }
    await sleep(250);
    assert.ok(
      added.length > 0 && added.some((id) => aIds.includes(id)),
      'часть A успела до перехода',
    );
    assert.equal(
      added.some((id) => bIds.includes(id)),
      false,
      'ID нового плейлиста не попали в операцию A',
    );
    assert.equal(
      statuses.some((s) => /Готово/.test(s.t)),
      false,
      'нет ложного итога «Готово» для нового плейлиста',
    );
    assert.ok(
      statuses.some((s) => /Операция остановлена/.test(s.t)),
      'показано, что операция остановлена',
    );
    assert.equal(mod.status().busy, false, 'busy сброшен');
    const btn = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.equal(btn.disabled, false, 'кнопка снова доступна');
  } finally {
    mod.stop();
  }
});

test('маршрут: смена страницы во время скачивания отменяет задачи и слоты', async () => {
  const doc = new FakeDoc();
  doc.location = { href: 'https://music.yandex.ru/users/u/playlists/1000' };
  const ids = ['111', '222', '333', '444', '555', '666'];
  playlistPage(doc, ids);
  const started = [];
  const added = [];
  let aborted = 0;
  const statuses = [];
  const { mod } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      downloadBlob: (url, opts) =>
        new Promise((resolve, reject) => {
          const id = /(\d+)\.mp3/.exec(url)[1];
          started.push(id);
          if (!opts?.signal) {
            resolve({ size: 10, slice() {} });
            return;
          }
          opts.signal.addEventListener(
            'abort',
            () => {
              aborted++;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }),
      addTrack: async (input) => {
        added.push(input.id);
        return { ok: true };
      },
    },
    onStatus: (t, e) => statuses.push({ t, e: !!e }),
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(50);
    assert.equal(started.length, 3, 'стартовало не больше лимита');
    doc.location.href = 'https://music.yandex.ru/users/u/playlists/2000';
    for (let i = 0; i < 40 && aborted < 3; i++) await sleep(25);
    await sleep(100);
    assert.equal(aborted, 3, 'активные скачивания получили abort');
    assert.equal(started.length, 3, 'новые скачивания из очереди не стартовали');
    assert.deepEqual(added, [], 'ни один файл не отправлен после отмены');
    assert.ok(statuses.some((s) => /Операция остановлена/.test(s.t)));
    assert.equal(mod.status().busy, false);
  } finally {
    mod.stop();
  }
});

test('маршрут: сигнал отмены передаётся в addTrack и прерывает ожидающую загрузку', async () => {
  const doc = new FakeDoc();
  doc.location = { href: 'https://music.yandex.ru/users/u/playlists/1000' };
  playlistPage(doc, ['111']);
  let call = null;
  let signalAborted = false;
  const statuses = [];
  const { mod } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      downloadBlob: async () => ({ size: 10, slice() {} }),
      addTrack: (input, opts) => {
        call = { id: input.id, hasSignal: !!opts?.signal, blob: !!input.blob };
        return new Promise((resolve) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              resolve({ ok: false, aborted: true });
            },
            { once: true },
          );
        });
      },
    },
    onStatus: (t, e) => statuses.push({ t, e: !!e }),
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(40);
    assert.deepEqual(call, { id: '111', hasSignal: true, blob: true });
    doc.location.href = 'https://music.yandex.ru/users/u/playlists/2000';
    for (let i = 0; i < 40 && !statuses.some((s) => /Операция остановлена/.test(s.t)); i++) {
      await sleep(25);
    }
    await sleep(40);
    assert.equal(signalAborted, true, 'addTrack получил отмену');
    const stopped = statuses.find((s) => /Операция остановлена/.test(s.t));
    assert.ok(stopped, 'статус остановки показан');
    assert.match(stopped.t, /передано в загрузку 1|уже завершено/);
    assert.equal(
      statuses.some((s) => /Готово/.test(s.t)),
      false,
    );
    assert.equal(mod.status().busy, false);
  } finally {
    mod.stop();
  }
});

test('слоты держатся до конца addTrack: при зависшей первой загрузке качается не больше трёх', async () => {
  const doc = new FakeDoc();
  const ids = ['111', '222', '333', '444', '555', '666'];
  playlistPage(doc, ids);
  const downloads = [];
  const pending = [];
  const added = [];
  let signalsOk = true;
  const { mod, statuses } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      downloadBlob: async (url, opts) => {
        const id = /(\d+)\.mp3/.exec(url)[1];
        downloads.push(id);
        if (!opts?.signal || opts.signal.aborted) signalsOk = false;
        return { size: 10, slice() {} };
      },
      addTrack: (input, opts) => {
        added.push(input.id);
        if (!opts?.signal || opts.signal.aborted) signalsOk = false;
        return new Promise((resolve) => {
          pending.push({ id: input.id, resolve, blob: !!input.blob });
        });
      },
    },
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    await sleep(60);
    assert.equal(downloads.length, 3, 'пока первая загрузка висит, скачано не больше трёх');
    assert.equal(pending.length, 3, 'три файла ждут завершения addTrack');
    for (let i = 0; i < ids.length; i++) {
      for (let k = 0; k < 50 && !pending.length; k++) await sleep(10);
      assert.ok(pending.length > 0, `есть задача для шага ${i}`);
      const job = pending.shift();
      assert.equal(job.blob, true, `задача ${job.id} получила Blob`);
      job.resolve({ ok: true });
      await sleep(20);
      assert.ok(downloads.length <= 3 + i + 1, 'новые скачивания только после освобождения слота');
    }
    for (let i = 0; i < 40 && !statuses.some((s) => s.t.startsWith('Готово')); i++) {
      await sleep(20);
    }
    assert.deepEqual([...downloads].sort(), [...ids].sort(), 'все шесть треков скачаны');
    assert.deepEqual([...added].sort(), [...ids].sort(), 'все шесть отправлены по одному разу');
    assert.equal(signalsOk, true, 'скачивание и addTrack получили живой AbortSignal');
    assert.match(statuses.at(-1).t, /добавлено 6/);
    assert.equal(mod.status().busy, false);
  } finally {
    mod.stop();
  }
});

test('ошибка скачивания освобождает слот и не блокирует остальные треки', async () => {
  const doc = new FakeDoc();
  const ids = ['111', '222', '333', '444', '555'];
  playlistPage(doc, ids);
  const downloads = [];
  const added = [];
  const { mod, statuses } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      downloadBlob: async (url) => {
        const id = /(\d+)\.mp3/.exec(url)[1];
        downloads.push(id);
        if (id === '222') throw new Error('network down');
        return { size: 10, slice() {} };
      },
      addTrack: async (input) => {
        added.push({ id: input.id, blob: !!input.blob });
        if (input.id === '222') return { ok: false, error: 'нет файла' };
        return { ok: true };
      },
    },
  });
  mod.start();
  try {
    await sleep(30);
    const bolt = doc.body.querySelectorAll('.ymu-hbolt')[0];
    bolt._handlers.click(clickEv);
    for (let i = 0; i < 80 && !statuses.some((s) => s.t.startsWith('Готово')); i++) await sleep(20);
    assert.deepEqual([...downloads].sort(), [...ids].sort(), 'каждая загрузка была попытка');
    assert.equal(added.length, ids.length, 'остальные треки не заблокированы');
    assert.equal(added.find((a) => a.id === '222')?.blob, false, 'упавший файл ушёл без Blob');
    assert.ok(
      added.filter((a) => a.id !== '222').every((a) => a.blob),
      'остальные с Blob',
    );
    assert.match(statuses.at(-1).t, /добавлено 4/);
    assert.match(statuses.at(-1).t, /не удалось 1/);
    assert.equal(mod.status().busy, false);
    const btn = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.equal(btn.disabled, false, 'кнопка снова доступна');
  } finally {
    mod.stop();
  }
});

test('stop и повторный start: старая операция не сбрасывает busy новой и не шлёт Blob', async () => {
  const doc = new FakeDoc();
  playlistPage(doc, ['111']);
  const downloads = [];
  const added = [];
  const statuses = [];
  const resolvers = [];
  const { mod } = makeHeader(doc, {
    catalog: {
      has: () => true,
      record: (id) => ({ id, url: `https://audio.example/${id}.mp3` }),
    },
    playlist: {
      downloadBlob: (url, opts) => {
        const id = /(\d+)\.mp3/.exec(url)[1];
        downloads.push(id);
        return new Promise((resolve) => {
          resolvers.push({ resolve, signal: opts?.signal || null });
        });
      },
      addTrack: async (input) => {
        added.push({ id: input.id, blob: !!input.blob });
        return { ok: true };
      },
    },
    onStatus: (t, e) => statuses.push({ t, e: !!e }),
  });
  mod.start();
  try {
    await sleep(30);
    doc.body.querySelectorAll('.ymu-hbolt')[0]._handlers.click(clickEv);
    await sleep(30);
    assert.equal(downloads.length, 1);
    mod.stop();
    assert.equal(mod.status().busy, false, 'stop сбросил busy');
    assert.equal(mod.status().hasButton, false);
    assert.equal(resolvers[0].signal?.aborted, true, 'скачивание старой операции отменено');

    mod.start();
    await sleep(30);
    const bolt2 = doc.body.querySelectorAll('.ymu-hbolt')[0];
    assert.ok(bolt2, 'кнопка вернулась после повторного start');
    bolt2._handlers.click(clickEv);
    await sleep(30);
    assert.equal(downloads.length, 2, 'новая операция начала новое скачивание');
    assert.equal(mod.status().busy, true, 'новая операция занята');

    resolvers[0].resolve({ size: 10, slice() {} }); // старая операция завершилась позже
    await sleep(30);
    assert.equal(added.length, 0, 'старый Blob не отправлен');
    assert.equal(mod.status().busy, true, 'старая операция не сбросила busy новой');

    resolvers[1].resolve({ size: 10, slice() {} });
    for (let i = 0; i < 50 && !statuses.some((s) => s.t.startsWith('Готово')); i++) await sleep(20);
    assert.deepEqual(added, [{ id: '111', blob: true }], 'отправлена только новая операция');
    assert.equal(mod.status().busy, false, 'новая операция завершилась');
    assert.match(statuses.at(-1).t, /добавлено 1/);
  } finally {
    mod.stop();
  }
});
