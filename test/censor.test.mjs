import test from 'node:test';
import assert from 'node:assert/strict';
import { createCensor, findDownloadButton } from '../inject/censor.js';

/** Минимальный фейк DOM под пути censor.js, которые дёргает scan. */
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attrs = new Map();
    // dataset как в настоящем DOM: dataset.trackId ↔ атрибут data-track-id.
    const attrName = (k) => 'data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    this.dataset = new Proxy(
      {},
      {
        get: (_t, k) => this.attrs.get(attrName(k)),
        set: (_t, k, v) => {
          this.attrs.set(attrName(k), String(v));
          return true;
        },
      },
    );
    this._text = '';
    this.className = '';
    this.disabled = false;
    this.title = '';
    this._handlers = {};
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
  replaceChildren() {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }
  addEventListener(type, fn) {
    this._handlers[type] = fn;
  }
  closest() {
    return this._closest || null;
  }
  matches(sel) {
    return sel
      .split(',')
      .map((s) => s.trim())
      .some((p) => {
        if (p.startsWith('[class*="')) return this.className.includes(p.slice(9, -2));
        if (p.startsWith('[role="')) return this.getAttribute('role') === p.slice(7, -2);
        return this.tagName === p.toUpperCase();
      });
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
    this.location = { href: 'https://music.yandex.ru/collection/likes' };
    this.anchors = [];
    this.all = [];
  }
  createElement(tag) {
    const el = new FakeEl(tag);
    this.all.push(el);
    return el;
  }
  getElementById() {
    return null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll(sel) {
    if (sel.includes('/track/')) return this.anchors;
    if (sel.includes('data-ymu-track'))
      return this.all.filter((e) => e.hasAttribute('data-ymu-track'));
    return [];
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const click = { preventDefault() {}, stopPropagation() {} };

/** Строка «Мне нравится»: ссылка только у обложки (без текста), есть «Скачать». */
function likedRow(doc, { id = '111', withDownload = true } = {}) {
  const row = new FakeEl('li');
  doc.all.push(row);
  const cover = new FakeEl('a');
  cover.setAttribute('href', `/track/${id}`);
  cover._closest = row;
  const titleHolder = new FakeEl('span');
  titleHolder.append(cover);
  row.append(titleHolder);
  const actions = new FakeEl('div');
  row.append(actions);
  let dl = null;
  if (withDownload) {
    dl = new FakeEl('button');
    dl.setAttribute('aria-label', 'Скачать');
    actions.append(dl);
  }
  doc.anchors.push(cover);
  return { row, cover, dl, actions, titleHolder };
}

function makeCensor(doc, added) {
  return createCensor({
    document: doc,
    catalog: { has: (id) => id === '111', onChange: () => () => {} },
    settings: { all: () => ({ enabled: true, badges: true }), onChange: () => () => {} },
    playlist: {
      has: () => false,
      addTrack: async (input) => {
        added.push(input);
        return { ok: true };
      },
      removeTrack: async () => ({ ok: true }),
      onChange: () => () => {},
    },
    native: { state: () => null },
  });
}

test('findDownloadButton: находит «Скачать» по aria-label, иначе null', () => {
  const row = new FakeEl('div');
  const like = new FakeEl('button');
  like.setAttribute('aria-label', 'Мне нравится');
  const dl = new FakeEl('button');
  dl.setAttribute('aria-label', 'Скачать');
  row.append(like, dl);
  assert.equal(findDownloadButton(row), dl);
  assert.equal(findDownloadButton(new FakeEl('div')), null);
  // Скачивание может быть ссылкой/role=button с английским title.
  const row2 = new FakeEl('div');
  const dl2 = new FakeEl('a');
  dl2.setAttribute('role', 'button');
  dl2.setAttribute('title', 'Download track');
  row2.append(dl2);
  assert.equal(findDownloadButton(row2), dl2);
});

test('«Мне нравится»: ⚡ справа от кнопки скачивания, клик добавляет в Yunex Uncensored', async () => {
  const doc = new FakeDoc();
  const { row, dl, actions } = likedRow(doc);
  const added = [];
  const censor = makeCensor(doc, added);
  censor.start();
  try {
    await sleep(30);
    assert.equal(actions.children.length, 2);
    assert.equal(actions.children[0], dl, 'кнопка скачивания на месте');
    const badge = actions.children[1];
    assert.equal(badge.dataset.trackId, '111', '⚡ сразу справа от «Скачать»');
    assert.match(badge.className, /ymu-cbadge/);
    assert.equal(row.getAttribute('data-ymu-track'), '111');
    assert.match(badge.innerHTML, /<svg/, 'молния в том же стиле');

    badge._handlers.click(click);
    await sleep(10);
    assert.deepEqual(added, [{ id: '111' }]);
    assert.equal(badge.dataset.state, 'added');
  } finally {
    censor.stop();
  }
});

test('«Мне нравится»: ре-рендер снёс бейдж — следующий скан ставит ⚡ заново', async () => {
  const doc = new FakeDoc();
  const { row, dl, actions } = likedRow(doc);
  const censor = makeCensor(doc, []);
  censor.start();
  try {
    await sleep(30);
    const first = actions.children[1];
    assert.equal(first.dataset.trackId, '111');
    first.remove(); // виртуализированный список перерендерил строку
    assert.equal(row.getAttribute('data-ymu-track'), '111', 'метка строки осталась');
    censor.refresh();
    await sleep(30);
    assert.equal(actions.children.length, 2);
    assert.equal(actions.children[0], dl);
    assert.notEqual(actions.children[1], first, 'новый бейдж вместо снесённого');
    assert.equal(actions.children[1].dataset.trackId, '111');
  } finally {
    censor.stop();
  }
});

test('«Мне нравится»: без кнопки скачивания ⚡ встаёт у обложки, вне базы — нет', async () => {
  const doc = new FakeDoc();
  const foreign = likedRow(doc, { id: '222' });
  const noDl = likedRow(doc, { id: '111', withDownload: false });
  const censor = makeCensor(doc, []);
  censor.start();
  try {
    await sleep(30);
    assert.equal(foreign.actions.children.length, 1, 'только кнопка «Скачать»');
    assert.equal(foreign.titleHolder.children.length, 1, 'вне базы бейджа нет');
    assert.equal(noDl.titleHolder.children.length, 2, '⚡ сразу после обложки');
    assert.equal(noDl.titleHolder.children[1].dataset.trackId, '111');
    assert.equal(noDl.row.getAttribute('data-ymu-track'), '111', 'строка помечена');
  } finally {
    censor.stop();
  }
});

test('несколько строк в одном LI (карусель): соседний трек не стирает бейдж', async () => {
  const doc = new FakeDoc();
  // LI-обёртка карусели с двумя строками CommonTrack внутри (живая разметка
  // главной страницы): строка должна выбираться ближайшая подходящая,
  // а не самая высокая — иначе метка на LI сносится следующим якорем.
  const li = new FakeEl('li');
  const mkRow = (id) => {
    const row = new FakeEl('div');
    row.className = 'HorizontalCardContainer_root__x CommonTrack_root__y';
    const cover = new FakeEl('a');
    cover.setAttribute('href', `/track/${id}`);
    const holder = new FakeEl('span');
    holder.append(cover);
    row.append(holder);
    const actions = new FakeEl('div');
    const dl = new FakeEl('button');
    dl.setAttribute('aria-label', 'Скачать');
    actions.append(dl);
    row.append(actions);
    li.append(row);
    doc.anchors.push(cover);
    return { row, actions };
  };
  const restored = mkRow('111');
  mkRow('333'); // вне базы: не должен стирать бейдж соседа
  const censor = makeCensor(doc, []);
  censor.start();
  try {
    await sleep(40);
    assert.equal(restored.row.getAttribute('data-ymu-track'), '111', 'метка на своей строке');
    assert.equal(restored.actions.children.length, 2, 'бейдж у «Скачать» на месте');
    assert.equal(restored.actions.children[1].dataset.trackId, '111');
    assert.equal(li.getAttribute('data-ymu-track'), null, 'метки на общей LI-обёртке нет');
  } finally {
    censor.stop();
  }
});
