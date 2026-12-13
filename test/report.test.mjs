import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTrackHref,
  isSyntheticId,
  trackUrl,
  buildPayload,
  looksLikeTrackMenu,
  contextFromTrigger,
  isDeletedTrackRow,
  deletedTrackContext,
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
