import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_MARK,
  METHODS,
  cleanChannel,
  cleanRecord,
  cleanSettingsSnapshot,
  EVENTS,
  isPlainObject,
  parseEvent,
  parseRequest,
  parseResponse,
  requestTimeout,
  settingsSnapshot,
  validateOutgoingEvent,
  validateOutgoingRequest,
} from '../extension/shared/protocol.js';

const CHANNEL = 'a1b2c3d4e5f60718';

function req(method, params, extra = {}) {
  return {
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'req',
    id: 1,
    method,
    params,
    ...extra,
  };
}

test('protocol: имена методов и событий заморожены и не содержат лишнего', () => {
  assert.ok(METHODS.includes('catalog.search'));
  assert.ok(METHODS.includes('playlist.addTrack'));
  assert.ok(EVENTS.includes('toast'));
  assert.equal(requestTimeout('catalog.refresh'), 60000);
  assert.equal(requestTimeout('unknown'), 10000);
  assert.equal(cleanChannel('short'), null);
  assert.equal(cleanChannel(CHANNEL), CHANNEL);
});

test('protocol: настройки проходят только как очищенный снимок', () => {
  const settings = {
    all: () => ({
      enabled: false,
      mirrors: true,
      badges: false,
      downloads: true,
      excludedCount: 2,
    }),
    exclusions: () => ({
      tracks: ['123', '123', 'abc', '456'],
      artists: ['  Кино ', 'КИНО', 'Ария'],
    }),
  };
  const snap = settingsSnapshot(settings);
  assert.deepEqual(snap.excludedTracks, ['123', '456']);
  assert.deepEqual(snap.excludedArtists, ['кино', 'ария']);
  assert.equal(snap.enabled, false);

  const clean = cleanSettingsSnapshot({
    ...snap,
    extra: 'drop me',
    excludedTracks: ['9', 'x', 10],
  });
  assert.equal(clean.mirrors, true);
  assert.equal('extra' in clean, false);
  assert.deepEqual(clean.excludedTracks, ['9', '10']);

  const cleanRecordResult = cleanRecord({
    id: 77,
    title: ' Трек\u0000 ',
    artists: 'Артист',
    synthetic: true,
    durationMs: 1234.9,
    url: 'https://evil.example/x',
  });
  assert.deepEqual(cleanRecordResult, {
    id: '77',
    title: 'Трек',
    artists: 'Артист',
    synthetic: true,
    durationMs: 1234,
  });
  assert.equal(cleanRecord({ id: 'abc' }), null);
  assert.equal(cleanRecord({ id: '12', url: 'javascript:alert(1)' }).id, '12');
  assert.equal(
    'url' in cleanRecord({ id: '12', url: 'https://raw.githubusercontent.com/a/b/c/d' }),
    false,
  );
});

test('protocol: запросы MAIN проверяются по конверту и параметрам', () => {
  assert.equal(parseRequest(req('hello', { settings: { enabled: true } })).ok, true);
  assert.equal(parseRequest(req('settings.apply', { settings: {} })).ok, true);

  assert.equal(parseRequest(req('eval', {})).ok, false);
  assert.equal(parseRequest(req('catalog.search', { query: 'x'.repeat(321) })).ok, false);
  assert.equal(
    parseRequest(req('catalog.search', { query: 'кино', offset: -5, limit: 1000 })).value.params
      .limit,
    100,
  );
  assert.equal(parseRequest(req('catalog.url', { id: 'abc' })).ok, false);
  assert.equal(
    parseRequest(req('catalog.url', { id: '123', force: true })).value.params.force,
    true,
  );

  const badUrl = parseRequest(req('fast.resolve', { url: 'https://evil.example/x' }));
  assert.equal(badUrl.ok, false);
  const goodUrl = parseRequest(
    req('fast.resolve', {
      url: 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111',
    }),
  );
  assert.equal(goodUrl.ok, true);

  const play = parseRequest(
    req('native.play', {
      list: [
        { id: '1', title: 'A' },
        { id: '2', title: 'B' },
      ],
      index: 5,
    }),
  );
  assert.equal(play.ok, true);
  assert.equal(play.value.params.index, 1);
  assert.equal(parseRequest(req('native.play', { list: [], index: 0 })).ok, false);
  assert.equal(parseRequest(req('native.volume', { value: 2 })).ok, false);

  assert.equal(parseRequest(req('player.setOverride', { id: '1', value: 'yes' })).ok, false);
  assert.equal(parseRequest(req('player.setOverride', { id: '1', value: null })).ok, true);
  assert.equal(parseRequest(req('playlist.sync', { force: true })).value.params.force, true);
  assert.equal(parseRequest({ ...req('hello', { settings: {} }), channel: 'bad' }).ok, false);
  assert.equal(parseRequest({ ...req('hello', { settings: {} }), id: 0 }).ok, false);
});

test('protocol: события MAIN очищаются, лишние поля отбрасываются', () => {
  const toast = parseEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'toast',
    data: { text: 'Привет', error: true, html: '<b>x</b>' },
  });
  assert.equal(toast.ok, true);
  assert.deepEqual(toast.value.data, { text: 'Привет', error: true });

  const emptyToast = parseEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'toast',
    data: { text: '   ' },
  });
  assert.equal(emptyToast.ok, false);

  const playlist = parseEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'playlist.changed',
    data: { uid: 42, kind: '1005', ids: ['1', '1', 'x', 2], added: 2 },
  });
  assert.equal(playlist.ok, true);
  assert.deepEqual(playlist.value.data.ids, ['1', '2']);

  const native = parseEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'native.state',
    data: null,
  });
  assert.equal(native.ok, true);
  assert.equal(native.value.data, null);

  const unknown = parseEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'exec',
    data: {},
  });
  assert.equal(unknown.ok, false);
});

test('protocol: ответы проверяются по методу запроса', () => {
  const res = (method, result) =>
    parseResponse(
      { mark: BRIDGE_MARK, channel: CHANNEL, dir: 'res', id: 3, ok: true, result },
      CHANNEL,
      method,
    );

  assert.equal(res('native.toggle', true).value.result, true);
  assert.equal(res('native.toggle', 'yes').ok, false);
  assert.deepEqual(res('fast.alive', null).value.result, null);
  assert.equal(res('fast.alive', 'maybe').ok, false);

  const validAudio =
    'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111';
  assert.equal(res('catalog.url', 'https://evil.example/c.mp3').value.result, null);
  assert.equal(res('catalog.url', null).value.result, null);
  assert.equal(res('catalog.url', validAudio).value.result, validAudio);
  assert.equal(res('catalog.url', 'javascript:alert(1)').value.result, null);
  assert.equal(res('fast.resolve', 'https://gh-proxy.com/' + validAudio).ok, true);
  assert.equal(res('fast.resolve', 'https://evil.example/x').value.result, null);

  const search = res('catalog.search', {
    ok: true,
    total: 2,
    offset: 0,
    results: [{ id: '1', title: 'A', url: 'https://evil.example' }, { id: 'x' }],
    lookups: { 600000000000001: { originalId: '7' }, bad: { originalId: '8' } },
    extra: 'ignored',
  });
  assert.equal(search.ok, true);
  assert.equal(search.value.result.results.length, 1);
  assert.equal('url' in search.value.result.results[0], false);
  assert.deepEqual(search.value.result.lookups, { 600000000000001: { originalId: '7' } });
  assert.equal('extra' in search.value.result, false);

  const badOp = res('playlist.addTrack', { ok: true, error: 'x', extra: 1 });
  assert.equal(badOp.ok, true);
  assert.deepEqual(badOp.value.result, { ok: true, error: 'x' });
  assert.equal(res('playlist.addTrack', 'ok').ok, false);
  assert.equal(parseRequest(req('fast.resolve', { url: validAudio })).ok, true);
  assert.equal(res('fast.resolve', validAudio).value.result, validAudio);

  const hello = res('hello', {
    ok: true,
    catalog: { count: 5, error: 'нет' },
    playlist: { uid: 1, ids: ['1'] },
    overrides: { 1: true, bad: false },
    nativeState: null,
  });
  assert.equal(hello.ok, true);
  assert.equal(hello.value.result.catalog.count, 5);
  assert.deepEqual(hello.value.result.overrides, { 1: true });
  assert.equal(res('hello', { ok: true }).ok, false);
  assert.equal(res('unknown', {}).ok, false);

  const failed = parseResponse(
    { mark: BRIDGE_MARK, channel: CHANNEL, dir: 'res', id: 3, ok: false, error: 'сломалось' },
    CHANNEL,
    'native.toggle',
  );
  assert.equal(failed.ok, true);
  assert.equal(failed.value.ok, false);
  assert.equal(failed.value.error, 'сломалось');
  assert.equal(
    parseResponse(
      { mark: BRIDGE_MARK, channel: 'b1b2c3d4e5f60718', dir: 'res', id: 3, ok: true, result: true },
      CHANNEL,
      'native.toggle',
    ).ok,
    false,
  );
});

test('protocol: исходящие конверты нормализуются', () => {
  const out = validateOutgoingRequest(req('catalog.search', { query: 'test', limit: 500 }));
  assert.equal(out.ok, true);
  assert.equal(out.value.params.limit, 100);
  assert.equal(
    validateOutgoingRequest({ ...req('hello', { settings: {} }), dir: 'evt' }).ok,
    false,
  );
  assert.equal(
    validateOutgoingRequest(req('hello', { settings: { enabled: 'yes' } })).value.params.settings
      .enabled,
    true,
  );

  const evt = validateOutgoingEvent({
    mark: BRIDGE_MARK,
    channel: CHANNEL,
    dir: 'evt',
    event: 'toast',
    data: { text: 'ok' },
  });
  assert.equal(evt.ok, true);
  assert.equal(evt.value.dir, 'evt');
});

test('protocol: isPlainObject принимает Xray-объект из мира страницы и отвергает классы', () => {
  // В Firefox content script прототип объекта из мира страницы — это
  // Object.prototype страницы (его собственный прототип null), а не песочницы.
  const pageObjectProto = Object.create(null);
  const xrayLike = Object.create(pageObjectProto);
  Object.assign(xrayLike, { mark: BRIDGE_MARK, dir: 'evt' });
  assert.equal(isPlainObject(xrayLike), true);
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);

  class Custom {}
  assert.equal(isPlainObject(new Custom()), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject(new Map()), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
});
