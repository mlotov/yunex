import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalog } from '../inject/catalog.js';

const LEGACY = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/';
const V2 = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/';
const OWN = 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/';

const legacyAudio = LEGACY + 'tracks/111';
const projectAudio = OWN + 'tracks/600000012345678';

const BODIES = {
  [LEGACY + 'list.json']: JSON.stringify({ tracks: { 111: legacyAudio } }),
  [V2 + 'list_v2.json']: JSON.stringify({
    sources: [
      {
        tracks: { 222: { title: 'V2 заголовок', artists: 'V2 артист' } },
        tracksStorages: [
          {
            urlTemplate:
              'https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/%%',
            trackIds: ['222'],
          },
        ],
      },
    ],
  }),
  [LEGACY + 'README.md']:
    '| [Трек 111](https://music.yandex.ru/track/111) | [Артист 111](https://music.yandex.ru/artist/1) |',
  [V2 + 'README.md']:
    '| [Трек 222](https://music.yandex.ru/track/222) | [Артист 222](https://music.yandex.ru/artist/2) |',
  [OWN + 'index.json']: JSON.stringify({
    project: 'Yandex-Music-UnCensored-Data',
    schemaVersion: 1,
    version: '1.0.0',
    counts: { unique: 1, overlap: 1, local_synthetic: 1, yandex_candidates: 0, unverified: 1 },
    sources: [
      { key: 'legacy', repository: 'https://github.com/Hazzz895/FckCensorData', count: 1 },
      { key: 'v2', repository: 'https://github.com/fcensor-data/FkCensorData', count: 1 },
    ],
    tracks: [
      {
        id: '600000012345678',
        kind: 'local_synthetic',
        status: 'pending_review',
        sources: ['legacy', 'v2'],
      },
    ],
  }),
  [OWN + 'catalog.json']: JSON.stringify({
    schemaVersion: 1,
    version: '1.0.0',
    count: 1,
    tracks: [
      {
        id: '600000012345678',
        title: 'Своя запись',
        artists: 'Свой артист',
        durationMs: 90000,
        status: 'verified',
        url: projectAudio,
        provenance: {
          basis: 'artist_permission',
          evidenceUrl: 'https://example.com/e',
          verifiedAt: '2024-01-01',
        },
      },
    ],
  }),
};

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

function response(body, url) {
  const bytes = new TextEncoder().encode(body);
  return {
    ok: true,
    status: 200,
    url,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.length) : null),
    },
    body: {
      getReader() {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          cancel: async () => {},
          releaseLock: () => {},
        };
      },
    },
  };
}

function harness(options = {}) {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const calls = [];
  const failing = new Set(options.failing || []);
  const storage = options.storage || memoryStorage();
  const bodies = { ...BODIES, ...(options.bodies || {}) };
  const fetchImpl = async (url) => {
    calls.push(url);
    if (failing.has(url)) throw new Error('offline');
    const body = bodies[url];
    if (body === undefined) throw new Error('unexpected url ' + url);
    return response(body, url);
  };
  const catalog = createCatalog({
    settings: { all: () => ({ enabled: true }) },
    fetchImpl,
    storage,
    now: () => clock,
  });
  return {
    catalog,
    calls,
    storage,
    failing,
    advance: (ms) => {
      clock += ms;
    },
  };
}

const HOUR = 60 * 60 * 1000;

test('первая загрузка качает все источники, повторная — ни одного', async () => {
  const h = harness();
  const cat = await h.catalog.load();
  assert.equal(h.calls.length, 6);
  assert.equal(cat.entries.size, 3);
  assert.equal(cat.entries.get('111').title, 'Трек 111');
  assert.equal(cat.entries.get('222').artists, 'V2 артист');
  assert.equal(cat.entries.get('600000012345678').title, 'Своя запись');
  assert.equal(cat.ownState, 'ready');

  h.advance(10 * 60 * 1000);
  await h.catalog.load();
  assert.equal(h.calls.length, 6);
});

test('принудительный load(true) во время летящей загрузки не теряется', async () => {
  const h = harness();
  const first = h.catalog.load();
  const forced = h.catalog.load(true);
  await forced;
  await first;
  // Первая волна (6 источников) + повторная принудительная волна.
  assert.equal(h.calls.length, 12);
});

test('через 7 часов каталоги обновляются, README остаются в кэше', async () => {
  const h = harness();
  await h.catalog.load();
  h.calls.length = 0;
  h.advance(7 * HOUR);
  await h.catalog.load();

  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.some((u) => u === LEGACY + 'list.json'));
  assert.ok(h.calls.some((u) => u === V2 + 'list_v2.json'));
  assert.ok(h.calls.some((u) => u === OWN + 'index.json'));
  assert.ok(h.calls.some((u) => u === OWN + 'catalog.json'));
  assert.ok(!h.calls.some((u) => u.endsWith('README.md')));
});

test('названия из README перекачиваются реже, чем каталоги', async () => {
  const h = harness();
  await h.catalog.load();
  h.calls.length = 0;
  h.advance(25 * HOUR);
  await h.catalog.load();
  assert.equal(h.calls.length, 6);
  assert.equal(h.calls.filter((u) => u.endsWith('README.md')).length, 2);
});

test('упавший источник не перекачивает здоровые, пауза растёт', async () => {
  const h = harness({ failing: [LEGACY + 'list.json'] });
  const first = await h.catalog.load();
  assert.equal(first.sources.legacy.failures, 1);
  assert.ok(first.entries.has('111') === false);
  h.calls.length = 0;

  // Сразу — не долбим упавший источник.
  await h.catalog.load();
  assert.equal(h.calls.length, 0);

  // Через 5 минут backoff — только он.
  h.advance(5 * 60 * 1000 + 31 * 1000);
  const second = await h.catalog.load();
  assert.equal(second.sources.legacy.failures, 2);
  assert.deepEqual(h.calls, [LEGACY + 'list.json']);

  // Восстановление сбрасывает счётчик.
  h.failing.clear();
  h.advance(15 * 60 * 1000);
  h.calls.length = 0;
  const third = await h.catalog.load();
  assert.equal(third.sources.legacy.failures, 0);
  assert.deepEqual(h.calls, [LEGACY + 'list.json']);
  assert.equal(third.entries.get('111').title, 'Трек 111');
});

test('кэш переживает новую сессию и не требует сети', async () => {
  const storage = memoryStorage();
  const a = harness({ storage });
  const loaded = await a.catalog.load();
  assert.equal(a.calls.length, 6);

  const b = harness({ storage });
  const restored = await b.catalog.load();
  assert.equal(b.calls.length, 0);
  assert.deepEqual([...restored.entries.keys()].sort(), [...loaded.entries.keys()].sort());
  assert.equal(restored.entries.get('600000012345678').url, projectAudio);
});

test('search и url отдают данные из кэша', async () => {
  const h = harness();
  await h.catalog.load();
  h.calls.length = 0;
  assert.equal(await h.catalog.url('111'), legacyAudio);
  assert.equal(await h.catalog.url('600000012345678'), projectAudio);

  const res = await h.catalog.search('артист 111');
  assert.equal(res.ok, true);
  assert.equal(res.total, 1);
  assert.equal(res.results[0].id, '111');
  assert.equal(h.calls.length, 0);
});

test('search поддерживает offset/limit для кнопки «Показать ещё»', async () => {
  const h = harness();
  await h.catalog.load();

  const first = await h.catalog.search('а', { offset: 0, limit: 2 });
  assert.equal(first.total, 3);
  assert.equal(first.offset, 0);
  assert.equal(first.results.length, 2);

  const second = await h.catalog.search('а', { offset: 2, limit: 2 });
  assert.equal(second.total, 3);
  assert.equal(second.offset, 2);
  assert.equal(second.results.length, 1);
  const ids = new Set([...first.results, ...second.results].map((r) => String(r.id)));
  assert.equal(ids.size, 3);
});

test('originalForSynthetic находит исходный трек по названию и артисту', async () => {
  const syntheticId = '600000011122233';
  const h = harness({
    bodies: {
      [OWN + 'index.json']: JSON.stringify({
        project: 'Yandex-Music-UnCensored-Data',
        schemaVersion: 1,
        version: '1.0.0',
        counts: { unique: 1, overlap: 1, local_synthetic: 1, yandex_candidates: 0, unverified: 1 },
        sources: [
          { key: 'legacy', repository: 'https://github.com/Hazzz895/FckCensorData', count: 1 },
          { key: 'v2', repository: 'https://github.com/fcensor-data/FkCensorData', count: 1 },
        ],
        tracks: [
          {
            id: syntheticId,
            kind: 'local_synthetic',
            status: 'pending_review',
            sources: ['legacy', 'v2'],
          },
        ],
      }),
      [OWN + 'catalog.json']: JSON.stringify({
        schemaVersion: 1,
        version: '1.0.0',
        count: 1,
        tracks: [
          {
            id: syntheticId,
            title: 'Трек 111',
            artists: 'Артист 111',
            durationMs: 100000,
            status: 'verified',
            url: OWN + 'tracks/' + syntheticId,
            provenance: {
              basis: 'artist_permission',
              evidenceUrl: 'https://example.com/e',
              verifiedAt: '2024-01-01',
            },
          },
        ],
      }),
    },
  });
  await h.catalog.load();
  // legacy-запись 111 носит те же название и артиста (из README).
  assert.equal(h.catalog.originalForSynthetic(syntheticId), '111');
  assert.equal(h.catalog.originalForSynthetic('111'), null);
  assert.equal(h.catalog.originalForSynthetic('600000099988877'), null);
  assert.equal(h.catalog.originalForSynthetic(''), null);
});
