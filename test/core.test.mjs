import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../inject/vendor/core.js';

const LEGACY_AUDIO =
  'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/123';
const EXTRA_AUDIO =
  'https://raw.githubusercontent.com/seuyh/FckCensorDataAdditional/refs/heads/main/tracks/456';
const PROJECT_AUDIO =
  'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/600000012345678';
const PROJECT_AUDIO_MP3 = PROJECT_AUDIO + '.mp3';

const projectIndex = () => ({
  project: 'Yandex-Music-UnCensored-Data',
  schemaVersion: 1,
  version: '1.0.0',
  counts: {
    unique: 2,
    overlap: 1,
    local_synthetic: 1,
    yandex_candidates: 1,
    unverified: 2,
  },
  sources: [
    { key: 'legacy', repository: 'https://github.com/Hazzz895/FckCensorData', count: 2 },
    { key: 'v2', repository: 'https://github.com/fcensor-data/FkCensorData', count: 1 },
  ],
  tracks: [
    {
      id: '600000012345678',
      kind: 'local_synthetic',
      status: 'pending_review',
      sources: ['legacy', 'v2'],
    },
    { id: '123', kind: 'yandex_candidate', status: 'pending_review', sources: ['legacy'] },
  ],
});

const projectCatalog = () => ({
  schemaVersion: 1,
  version: '1.0.0',
  count: 1,
  tracks: [
    {
      id: '600000012345678',
      title: 'Тестовый трек',
      artists: 'Тестовый артист',
      durationMs: 180000,
      status: 'verified',
      url: PROJECT_AUDIO,
      provenance: {
        basis: 'artist_permission',
        evidenceUrl: 'https://example.com/evidence',
        verifiedAt: '2024-01-01',
      },
    },
  ],
});

test('allowedUrl: только https, белый список хостов и путей', () => {
  assert.equal(C.allowedUrl(LEGACY_AUDIO), LEGACY_AUDIO);
  assert.equal(C.allowedUrl(EXTRA_AUDIO), EXTRA_AUDIO);
  assert.equal(C.allowedUrl(PROJECT_AUDIO), PROJECT_AUDIO);

  assert.equal(
    C.allowedUrl(
      'http://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/1',
    ),
    null,
  );
  assert.equal(
    C.allowedUrl('https://evil.example.com/Hazzz895/FckCensorData/refs/heads/main/tracks/1'),
    null,
  );
  assert.equal(
    C.allowedUrl(
      'https://user@raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/1',
    ),
    null,
  );
  assert.equal(
    C.allowedUrl(
      'https://raw.githubusercontent.com:8443/Hazzz895/FckCensorData/refs/heads/main/tracks/1',
    ),
    null,
  );
  assert.equal(
    C.allowedUrl('https://raw.githubusercontent.com/Other/FckCensorData/refs/heads/main/tracks/1'),
    null,
  );
  assert.equal(C.allowedUrl('javascript:alert(1)'), null);
  assert.equal(C.allowedUrl(null), null);
});

test('audioUrl: проект и legacy-путь, но не индекс/README', () => {
  assert.equal(C.audioUrl(PROJECT_AUDIO), true);
  assert.equal(C.audioUrl(PROJECT_AUDIO_MP3), true);
  assert.equal(C.audioUrl(LEGACY_AUDIO), true);
  assert.equal(C.audioUrl(PROJECT_AUDIO + '?x=1'), false);
  assert.equal(
    C.audioUrl(
      'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/index.json',
    ),
    false,
  );
});

test('catalog/v2Catalog разбирают только разрешённые ссылки', () => {
  const legacy = C.catalog({
    tracks: {
      123: LEGACY_AUDIO,
      124: 'https://evil.example.com/tracks/124',
      '125:1': { url: EXTRA_AUDIO },
    },
  });
  assert.equal(legacy.size, 2);
  assert.equal(legacy.get('123'), LEGACY_AUDIO);
  assert.equal(legacy.get('125'), EXTRA_AUDIO);

  const v2 = C.v2Catalog({
    sources: [
      {
        tracksStorages: [
          {
            urlTemplate:
              'https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/%%',
            trackIds: ['777', { id: '778', durationMs: 1000 }],
          },
        ],
      },
    ],
  });
  assert.equal(v2.size, 2);
  assert.equal(
    v2.get('777').url,
    'https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/777',
  );
  assert.equal(v2.get('778').durationMs, 1000);
});

test('markdownNames читает таблицы и HTML', () => {
  const body = [
    '| [Трек](https://music.yandex.ru/track/1) | [Артист](https://music.yandex.ru/artist/2) |',
    '<tr><td><a href="https://music.yandex.ru/track/2">Второй</a></td><td><a href="https://music.yandex.ru/artist/3">Кто-то</a></td></tr>',
  ].join('\n');
  const names = C.markdownNames(body);
  assert.equal(names.get('1').title, 'Трек');
  assert.equal(names.get('1').artists, 'Артист');
  assert.equal(names.get('2').title, 'Второй');
  assert.equal(names.get('2').artists, 'Кто-то');
});

test('projectIndex проверяет счётчики и источники', () => {
  const ok = C.projectIndex(projectIndex());
  assert.equal(ok.count, 2);
  assert.equal(ok.localCount, 1);

  const bad = projectIndex();
  bad.counts.unique = 3;
  assert.throws(() => C.projectIndex(bad), /счётчик индекса/);

  const badSource = projectIndex();
  badSource.sources[0].repository = 'https://github.com/evil/repo';
  assert.throws(() => C.projectIndex(badSource), /описание источника/);
});

test('projectCatalog проверяет канонический URL и происхождение', () => {
  const map = C.projectCatalog(projectCatalog());
  assert.equal(map.size, 1);
  assert.equal(map.get('600000012345678').title, 'Тестовый трек');

  const badUrl = projectCatalog();
  badUrl.tracks[0].url = PROJECT_AUDIO + '?download=1';
  assert.throws(() => C.projectCatalog(badUrl), /источник аудио/);

  const badRights = projectCatalog();
  badRights.tracks[0].provenance.basis = 'trust_me';
  assert.throws(() => C.projectCatalog(badRights), /подтверждение прав/);
});

test('searchIndex и buildSearchIndex дают одинаковый порядок', () => {
  const records = [
    { id: '1', title: 'Ёлка', artists: 'Артист', synthetic: false },
    { id: '2', title: 'Ёлка (ремикс)', artists: 'Другой', synthetic: true },
    { id: '3', title: 'Другое', artists: 'Ёлка', synthetic: false },
  ];
  const direct = C.searchIndex(records, 'елка');
  const prepared = C.searchPrepared(C.buildSearchIndex(records), 'елка');
  assert.deepEqual(
    prepared.map((r) => r.id),
    direct.map((r) => r.id),
  );
  assert.equal(direct[0].id, '1');
});

test('транслитерация: латиница находит кириллицу и наоборот', () => {
  assert.equal(C.translitToCyr('Miyagi & Andy Panda'), 'мияги анды панда');
  assert.equal(C.translitToCyr('elka'), 'елка');
  assert.equal(C.translitToCyr('shchuka'), 'щука');
  assert.equal(C.translitToLat('Мияги'), 'miyagi');
  assert.equal(C.translitToLat('Ёлка'), 'elka');
  assert.equal(C.translitToLat('щука'), 'shchuka');

  const records = [
    { id: '10', title: 'Мияги', artists: 'Мияги', synthetic: false },
    { id: '11', title: 'Miyagi', artists: 'Andy Panda', synthetic: false },
    { id: '12', title: 'Другое', artists: 'Кто-то', synthetic: false },
  ];
  const byLatin = C.searchIndex(records, 'miyagi').map((r) => r.id);
  assert.ok(byLatin.includes('10'), 'латинский запрос находит кириллическую запись');
  assert.ok(byLatin.includes('11'));
  const byCyr = C.searchIndex(records, 'мияги').map((r) => r.id);
  assert.ok(byCyr.includes('11'), 'кириллический запрос находит латинскую запись');
  assert.ok(byCyr.includes('10'));
});

test('поиск: опечатки находятся, но точное совпадение выше нечёткого', () => {
  const records = [
    { id: '20', title: 'Miyagi', artists: 'Andy Panda', synthetic: false },
    { id: '21', title: 'Miyago', artists: 'Andy Panda', synthetic: false },
    { id: '22', title: 'Совсем другое', artists: 'Andy Panda', synthetic: false },
  ];
  // Одна замена в терме длиной >= 4 — нечёткое совпадение.
  const fuzzy = C.searchIndex(records, 'miyagi').map((r) => r.id);
  assert.equal(fuzzy[0], '20', 'точное совпадение первым');
  // Две замены в длинном терме (>= 7): «pandaa» ~ «panda» (1) и «andy» — точный второй терм.
  const fuzzy2 = C.searchIndex(records, 'miyago pandaa').map((r) => r.id);
  assert.ok(fuzzy2.length >= 1, 'нечёткий запрос из двух термов находит записи');
  // Короткие термы (< 4) нечётко не матчим: «энд» не должна находить «Andy»-записи по опечатке.
  const short = C.searchIndex(records, 'miy').map((r) => r.id);
  assert.deepEqual(short, ['20', '21'], 'подстрока для коротких термов работает как раньше');
  // Полностью чужой терм не находит ничего, даже нечётко.
  assert.equal(C.searchIndex(records, 'zzzzqq').length, 0);
});
