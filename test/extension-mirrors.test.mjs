import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAdapter } from '../extension/shared/browser-api.js';
import { createExtensionStorage } from '../extension/shared/storage.js';
import { createSettings } from '../inject/settings.js';
import { createLibrary } from '../inject/library.js';
import {
  createCatalogMirror,
  createFastProxy,
  createNativeMirror,
  createPlayerMirror,
  createPlaylistMirror,
} from '../extension/shared/mirrors.js';

const SETTINGS_KEY = 'ymu:settings:v1';
const AUDIO =
  'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111';

function fakeChromeApi() {
  const data = new Map();
  let lastError = null;
  const calls = [];
  const raw = {
    runtime: {
      lastError,
      getManifest: () => ({ version: '9.9.9' }),
      sendMessage(message, callback) {
        calls.push(['sendMessage', message]);
        setTimeout(() => callback({ ok: true }), 0);
      },
    },
    storage: {
      local: {
        get(keys, callback) {
          calls.push(['get', keys]);
          const out = {};
          if (keys === null) for (const [k, v] of data) out[k] = v;
          else for (const k of [].concat(keys)) if (data.has(k)) out[k] = data.get(k);
          setTimeout(() => callback(out), 0);
        },
        set(items, callback) {
          calls.push(['set', items]);
          for (const [k, v] of Object.entries(items)) data.set(k, v);
          setTimeout(() => callback(), 0);
        },
        remove(key, callback) {
          data.delete(key);
          setTimeout(() => callback(), 0);
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    runtime2: null,
    tabs: {
      query(info, callback) {
        setTimeout(() => callback([{ id: 5, url: 'https://music.yandex.ru/' }]), 0);
      },
      create(details, callback) {
        calls.push(['create', details]);
        setTimeout(() => callback({ id: 6 }), 0);
      },
      sendMessage(tabId, message, callback) {
        calls.push(['tabsSendMessage', tabId, message]);
        setTimeout(() => callback(undefined), 0);
      },
    },
    action: {
      setBadgeText(details, callback) {
        calls.push(['badge', details]);
        setTimeout(() => callback(), 0);
      },
      setBadgeBackgroundColor(details, callback) {
        calls.push(['badgeColor', details]);
        setTimeout(() => callback(), 0);
      },
    },
  };
  raw.runtime.lastError = null;
  return {
    raw,
    data,
    calls,
    setLastError(err) {
      raw.runtime.lastError = err;
    },
  };
}

test('browser-api: callback-форма chrome.* и promise-форма browser.*', async () => {
  const chrome = fakeChromeApi();
  const api = createBrowserAdapter({ chrome: chrome.raw });
  assert.equal(api.promiseStyle, false);

  const tabs = await api.tabsQuery({ url: 'https://music.yandex.ru/*' });
  assert.equal(tabs[0].id, 5);
  const sent = await api.sendMessage({ type: 'test' });
  assert.deepEqual(sent, { ok: true });
  await api.actionSetBadgeText({ tabId: 5, text: 'ON' });
  assert.ok(chrome.calls.some(([name, details]) => name === 'badge' && details.tabId === 5));
  const created = await api.openTab('https://github.com/mlotov/yunex');
  assert.equal(created.id, 6);
  assert.equal(api.getManifest().version, '9.9.9');

  // runtime.lastError превращается в rejection, а не в resolve(undefined).
  chrome.setLastError({ message: 'Receiving end does not exist' });
  await assert.rejects(api.tabsSendMessage(5, { type: 'x' }), /Receiving end does not exist/);

  const promiseApi = createBrowserAdapter({
    browser: {
      storage: {
        local: {
          get: async () => ({ a: '1' }),
          set: async () => {},
          remove: async () => {},
        },
      },
    },
  });
  assert.equal(promiseApi.promiseStyle, true);
  assert.deepEqual(await promiseApi.storageLocal.get(null), { a: '1' });
  assert.equal(createBrowserAdapter({}), null);
});

test('extension storage + settings: загрузка, запись и внешнее обновление', async () => {
  const chrome = fakeChromeApi();
  const api = createBrowserAdapter({ chrome: chrome.raw });
  const storage = createExtensionStorage(api);
  await storage.load();
  const settings = createSettings({ storage, key: SETTINGS_KEY });

  assert.equal(settings.all().enabled, true);
  assert.equal(settings.all().mirrors, false);

  const seen = [];
  settings.onChange((changes) => seen.push(Object.keys(changes).sort()));
  await settings.set({ enabled: false, mirrors: true });
  assert.equal(settings.all().enabled, false);
  assert.equal(settings.all().mirrors, true);
  await storage.flush();
  const saved = JSON.parse(chrome.data.get(SETTINGS_KEY));
  assert.equal(saved.enabled, false);
  assert.equal(saved.mirrors, true);
  assert.deepEqual(saved.excludedTracks, []);
  assert.deepEqual(seen, [['enabled', 'mirrors']]);

  // Исключения, записанные из UI, не теряются при изменении тумблера в popup.
  settings.setTrackExcluded('123', true);
  await storage.flush();
  const popupStorage = createExtensionStorage(api);
  await popupStorage.load();
  const popupSettings = createSettings({ storage: popupStorage, key: SETTINGS_KEY });
  assert.equal(popupSettings.isTrackExcluded('123'), true);
  await popupSettings.set({ downloads: true });
  await popupStorage.flush();
  assert.equal(JSON.parse(chrome.data.get(SETTINGS_KEY)).excludedTracks[0], '123');

  // Событие storage.onChanged из другой вкладки: replace не пишет в storage
  // и уведомляет подписчиков только об изменившихся полях.
  const before = chrome.data.get(SETTINGS_KEY);
  const changed = [];
  settings.onChange((changes) => changed.push(changes));
  settings.replace(
    JSON.stringify({
      enabled: true,
      mirrors: false,
      badges: false,
      downloads: true,
      excludedTracks: ['123'],
      excludedArtists: [],
    }),
  );
  assert.equal(settings.all().enabled, true);
  assert.equal(settings.all().badges, false);
  assert.equal(settings.isTrackExcluded('123'), true);
  assert.deepEqual(Object.keys(changed[0]).sort(), ['badges', 'downloads', 'enabled', 'mirrors']);
  await storage.flush();
  assert.equal(chrome.data.get(SETTINGS_KEY), before);

  // Повреждённая строка не ломает replace.
  assert.equal(settings.replace('{bad json').enabled, true);
});

test('library: replace принимает снимок из другой вкладки', () => {
  const memory = new Map();
  const storage = {
    getItem: (k) => memory.get(k) ?? null,
    setItem: (k, v) => memory.set(k, v),
    removeItem: (k) => memory.delete(k),
  };
  const a = createLibrary({ storage });
  a.togglePinned({ id: '111', title: 'A', artists: 'B' });
  const b = createLibrary({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  assert.equal(b.isPinned('111'), false);
  b.replace(memory.get('ymu:library:v1'));
  assert.equal(b.isPinned('111'), true);
  b.replace(null);
  assert.equal(b.pinned().length, 0);
});

test('catalog mirror: поиск, lookup, события и originalForSynthetic', async () => {
  const rpcCalls = [];
  const rpc = async (method, params) => {
    rpcCalls.push([method, params]);
    if (method === 'catalog.lookup') {
      if (params.id === '111') {
        return {
          ok: true,
          record: { id: '111', title: 'Кино', artists: 'Виктор Цой' },
          originalId: null,
        };
      }
      return { ok: true, record: null, originalId: null };
    }
    if (method === 'catalog.search') {
      return {
        ok: true,
        total: 2,
        offset: 0,
        results: [
          { id: '111', title: 'Кино', artists: 'Виктор Цой' },
          { id: '600000000000001', title: 'Кино (восст.)', artists: 'Виктор Цой', synthetic: true },
        ],
        lookups: { 600000000000001: { originalId: '222' } },
      };
    }
    if (method === 'catalog.refresh') {
      return {
        ok: true,
        state: { count: 12, updated: 50, sources: { v2: { updated: 1, failures: 0 } } },
      };
    }
    if (method === 'catalog.url') return AUDIO;
    throw new Error('unexpected ' + method);
  };
  const mirror = createCatalogMirror({ rpc });
  const events = [];
  mirror.onChange((reason) => events.push(reason));

  assert.equal(mirror.has('111'), false);
  assert.equal(mirror.state().count, 0);

  const result = await mirror.search('кино', { offset: 0, limit: 999 });
  assert.equal(rpcCalls[0][1].limit, 100);
  assert.equal(result.results.length, 2);
  assert.equal(mirror.has('111'), true);
  assert.equal(mirror.record('111').title, 'Кино');
  assert.equal('url' in mirror.record('111'), false);
  assert.equal(mirror.record('600000000000001').synthetic, true);
  assert.equal(mirror.originalForSynthetic('600000000000001'), '222');
  assert.equal(mirror.originalForSynthetic('111'), null);

  await mirror.refresh();
  assert.equal(mirror.state().count, 12);
  assert.equal(mirror.state().sources.v2.failures, 0);
  assert.deepEqual(events, ['refresh']);

  const lookupsBefore = rpcCalls.filter(([m]) => m === 'catalog.lookup').length;
  mirror.applyEvent({ state: { count: 13, updated: 60 } });
  // Событие обновляет состояние и перепроверяет уже известные записи.
  assert.equal(mirror.state().count, 13);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(rpcCalls.filter(([m]) => m === 'catalog.lookup').length > lookupsBefore);
  assert.ok(events.includes('load'));

  assert.equal(await mirror.url('111'), AUDIO);
  assert.equal(await mirror.url('bad-id'), null);
  assert.equal(await mirror.lookup('111').then((r) => r.record.title), 'Кино');
});

test('playlist mirror: снимок, добавление и удаление', async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === 'playlist.addTrack') return { ok: true, duplicate: false, playlistKind: '1005' };
    if (method === 'playlist.removeTrack') return { ok: true, removed: true };
    if (method === 'playlist.sync')
      return { uid: 1, kind: '1005', cover: false, title: 'Yunex Uncensored', added: 1 };
    return { ok: true };
  };
  const mirror = createPlaylistMirror({ rpc });
  let changes = 0;
  mirror.onChange(() => changes++);

  assert.equal(mirror.status().added, 0);
  assert.equal(mirror.apply({ uid: 7, kind: '1005', added: 2, ids: ['111', '222'] }), true);
  assert.equal(mirror.has('111'), true);
  assert.equal(mirror.status().uid, 7);
  assert.equal(changes, 1);
  assert.equal(mirror.apply({ uid: 7, kind: '1005', added: 2, ids: ['111', '222'] }), false);
  assert.equal(changes, 1);

  const added = await mirror.addTrack({
    id: '333',
    title: 'T',
    artists: 'A',
    url: 'https://evil.example',
    extra: 1,
  });
  assert.equal(added.ok, true);
  assert.deepEqual(calls[0][1], {
    record: { id: '333', title: 'T', artists: 'A', synthetic: false, durationMs: 0 },
  });
  assert.deepEqual(await mirror.removeTrack({ id: '111', extra: true }), {
    ok: true,
    removed: true,
  });
  assert.deepEqual(calls[1], ['playlist.removeTrack', { id: '111' }]);
  assert.deepEqual(await mirror.addTrack({ id: 'плохой' }), {
    ok: false,
    error: 'Некорректный ID трека',
  });
  const synced = await mirror.sync();
  assert.equal(synced.kind, '1005');
  assert.deepEqual(calls.at(-1), ['playlist.sync', { force: false }]);
});

test('player/native mirrors: override успевает примениться до reload и play', async () => {
  const order = [];
  const rpc = async (method, params) => {
    order.push(method);
    if (method === 'player.setOverride') {
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, override: params.value };
    }
    if (method === 'native.reload') return true;
    if (method === 'native.play') return { ok: true };
    if (method === 'native.toggle') return true;
    return true;
  };
  const player = createPlayerMirror({ rpc });
  const native = createNativeMirror({ rpc, before: () => player.flush() });

  assert.equal(player.trackOverride('111'), null);
  assert.equal(player.setTrackOverride('111', true), true);
  // Оптимистично значение видно сразу, но RPC уходит в очереди.
  assert.equal(player.trackOverride('111'), true);
  const reloaded = await native.reload();
  assert.equal(reloaded, true);
  assert.deepEqual(order, ['player.setOverride', 'native.reload']);
  await player.flush();
  assert.equal(player.trackOverride('111'), true);

  order.length = 0;
  player.setTrackOverride('111', false);
  const played = await native.play([{ id: '111', title: 'A' }], 0);
  assert.equal(played.ok, true);
  assert.deepEqual(order, ['player.setOverride', 'native.play']);
  await player.flush();

  order.length = 0;
  player.setTrackOverride('111', null);
  await player.flush();
  assert.equal(player.trackOverride('111'), null);

  // Событие из MAIN заменяет карту override целиком.
  player.apply({ overrides: { 222: true, bad: false } });
  assert.equal(player.trackOverride('222'), true);
  assert.equal(player.trackOverride('111'), null);

  native.apply({ id: '222', playing: true, position: 10, duration: 100, volume: 0.5 });
  assert.equal(native.state().playing, true);
  assert.equal(native.state().id, '222');
  native.apply(null);
  assert.equal(native.state(), null);
  assert.equal(await native.toggle(), true);
});

test('native mirror: длинный список режется окном вокруг выбранного трека', async () => {
  let sent = null;
  const rpc = async (method, params) => {
    if (method === 'native.play') {
      sent = params;
      return { ok: true };
    }
    return true;
  };
  const native = createNativeMirror({ rpc });
  const list = Array.from({ length: 1500 }, (_, i) => ({
    id: String(1000 + i),
    title: 'T' + i,
    artists: 'A',
  }));
  const res = await native.play(list, 1200);
  assert.equal(res.ok, true);
  assert.equal(sent.list.length, 200);
  assert.equal(sent.index, 100);
  assert.equal(sent.list[100].id, '2200');
  assert.equal(sent.list[0].id, '2100');
  assert.equal(sent.list[199].id, '2299');

  // Выбор ближе к концу списка: окно прижато к хвосту, индекс пересчитан.
  await native.play(list, 1499);
  assert.equal(sent.list.length, 200);
  assert.equal(sent.list[0].id, '2300');
  assert.equal(sent.index, 199);
  assert.equal(sent.list[sent.index].id, '2499');
});

test('fast proxy: alive/resolve/prewarm через мост', async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === 'fast.alive')
      return params.url === AUDIO ? true : params.url.endsWith('2') ? false : null;
    if (method === 'fast.resolve') return 'https://gh-proxy.com/' + params.url;
    return true;
  };
  const fast = createFastProxy(rpc);
  assert.equal(await fast.alive(AUDIO), true);
  assert.equal(await fast.alive('https://example.org/2'), false);
  assert.equal(await fast.resolve(AUDIO), 'https://gh-proxy.com/' + AUDIO);
  fast.prewarm(AUDIO);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(
    calls.map(([m]) => m),
    ['fast.alive', 'fast.alive', 'fast.resolve', 'fast.prewarm'],
  );
  const failing = createFastProxy(async () => {
    throw new Error('offline');
  });
  assert.equal(await failing.alive(AUDIO), null);
  assert.equal(await failing.resolve(AUDIO), AUDIO);
});
