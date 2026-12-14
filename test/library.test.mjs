import test from 'node:test';
import assert from 'node:assert/strict';
import { createLibrary, downloadFileName, sanitizeLibraryRecord } from '../inject/library.js';
import { createSettings, normalizeArtistName } from '../inject/settings.js';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

const rec = (id, extra = {}) => ({
  id,
  title: 'Трек ' + id,
  artists: 'Артист',
  synthetic: false,
  durationMs: 180000,
  ...extra,
});

test('library: закреплённые — toggle и лимит 50', () => {
  const lib = createLibrary({ storage: memoryStorage() });
  assert.equal(lib.togglePinned(rec('5')), true);
  assert.equal(lib.isPinned('5'), true);
  assert.equal(lib.togglePinned(rec('5')), false);
  assert.equal(lib.isPinned('5'), false);
  for (let i = 1; i <= 55; i++) lib.togglePinned(rec(String(i)));
  assert.equal(lib.pinned().length, 50);
  assert.equal(lib.pinned()[0].id, '55');
});

test('library: недавних и истории запросов больше нет в API', () => {
  const storage = memoryStorage({
    'ymu:library:v1': JSON.stringify({
      recent: [rec('9')],
      queries: ['кино'],
      pinned: [rec('3')],
    }),
  });
  const lib = createLibrary({ storage });
  assert.equal(lib.addRecent, undefined);
  assert.equal(lib.recent, undefined);
  assert.equal(lib.addQuery, undefined);
  assert.equal(lib.queries, undefined);
  assert.deepEqual(
    lib.pinned().map((r) => r.id),
    ['3'],
    'старые поля сохранённого JSON игнорируются, закреплённые живы',
  );
});

test('library: битые сохранённые данные не ломают старт', () => {
  const storage = memoryStorage({
    'ymu:library:v1': JSON.stringify({
      recent: [{ id: 'не-id' }, rec('9'), null, { id: '10', title: 42 }],
      pinned: 'мусор',
      queries: [1, null, 'норм'],
    }),
  });
  const lib = createLibrary({ storage });
  assert.equal(lib.pinned().length, 0);
  assert.equal(sanitizeLibraryRecord({ id: 'x' }), null);
  assert.equal(sanitizeLibraryRecord(null), null);
});

test('downloadFileName: санитизация Windows и фолбэк', () => {
  assert.equal(
    downloadFileName({ artists: 'AC/DC', title: 'Rock: "Live"?' }),
    'AC DC - Rock Live.mp3',
  );
  assert.equal(downloadFileName({}), 'Yunex track.mp3');
  assert.equal(downloadFileName({ artists: 'Би-2', title: 'Полковник' }), 'Би-2 - Полковник.mp3');
  assert.ok(downloadFileName({ artists: 'A', title: 'B...   ' }).endsWith('.mp3'));
});

test('settings: исключения треков и артистов, счётчик и нормализация', async () => {
  const storage = memoryStorage();
  const settings = createSettings({ storage, key: 'test-settings' });
  assert.equal(settings.all().excludedCount, 0);
  assert.equal(settings.all().downloads, false);

  assert.equal(settings.setTrackExcluded('123', true), true);
  assert.equal(settings.setTrackExcluded('123', true), true, 'повторно — то же состояние');
  assert.equal(settings.setTrackExcluded('не-id', true), false);
  assert.equal(settings.setArtistExcluded('Мияги & Andy Panda', true), true);
  assert.equal(settings.all().excludedCount, 2);

  assert.equal(settings.isExcluded({ id: '123', artists: 'Кто-то' }), true);
  assert.equal(settings.isExcluded({ id: '999', artists: 'Мияги' }), false);
  assert.equal(
    settings.isExcluded({ id: '999', artists: 'мияги andy panda' }),
    true,
    'артист матчится после нормализации',
  );
  assert.equal(settings.isTrackExcluded('123'), true);
  assert.equal(settings.isTrackExcluded('999'), false);

  // Перезагрузка из того же хранилища сохраняет исключения.
  const reloaded = createSettings({ storage, key: 'test-settings' });
  assert.equal(reloaded.all().excludedCount, 2);
  assert.equal(reloaded.isTrackExcluded('123'), true);

  assert.equal(reloaded.setTrackExcluded('123', false), false);
  assert.equal(reloaded.all().excludedCount, 1);
  reloaded.clearExclusions();
  assert.equal(reloaded.all().excludedCount, 0);

  // Битые сохранённые исключения отбрасываются.
  const broken = createSettings({
    storage: memoryStorage({
      'test-settings': JSON.stringify({
        excludedTracks: ['12a', 5, ''],
        excludedArtists: [null, '  '],
      }),
    }),
    key: 'test-settings',
  });
  assert.equal(broken.all().excludedCount, 0);
});

test('settings: неизвестные ключи игнорируются (включая старый filter и historyEnabled), типы проверяются', async () => {
  const settings = createSettings({
    storage: memoryStorage({
      'test-settings': JSON.stringify({
        filter: 'restored',
        historyEnabled: false,
        enabled: 'yes',
      }),
    }),
    key: 'test-settings',
  });
  assert.equal(settings.all().filter, undefined, 'старый ключ filter больше не читается');
  assert.equal(settings.all().historyEnabled, undefined, 'historyEnabled удалён');
  assert.equal(settings.all().enabled, true, 'значение не того типа игнорируется');
  await settings.set({ filter: 'added', historyEnabled: true });
  assert.equal(settings.all().filter, undefined, 'set() неизвестного ключа — no-op');
  assert.equal(settings.all().historyEnabled, undefined);
  await settings.set({ downloads: true });
  assert.equal(settings.all().downloads, true);
});

test('settings: битый JSON не затирается молча — уходит в corrupt-backup', async () => {
  const storage = memoryStorage({ 'test-settings': '{битый json' });
  const settings = createSettings({ storage, key: 'test-settings' });
  assert.equal(settings.all().enabled, true, 'старт с дефолтами');
  assert.equal(
    storage.getItem('test-settings:corrupt-backup'),
    '{битый json',
    'оригинал сохранён до следующего persist()',
  );
  await settings.set({ downloads: true });
  assert.equal(
    storage.getItem('test-settings:corrupt-backup'),
    '{битый json',
    'бэкап не затирается последующими записями',
  );
});

test('normalizeArtistName: lowercase, ё и пунктуация', () => {
  assert.equal(normalizeArtistName('  Ёлка!!  '), 'елка');
  assert.equal(normalizeArtistName('Kino'), 'kino');
  assert.equal(normalizeArtistName(''), '');
});
