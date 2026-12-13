import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTrackHref,
  isSyntheticId,
  trackUrl,
  buildPayload,
  looksLikeTrackMenu,
  contextFromTrigger,
  createReport,
  createReportIcon,
  REPORT_ICON_PATH,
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
