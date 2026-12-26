import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayer } from '../inject/player.js';

function fakePlayer() {
  const win = {
    setTimeout: () => 1,
  };
  const doc = { addEventListener: () => {} };
  const catalog = {
    url: async (id, options) =>
      options?.force ? 'https://force.example/' + id : 'https://normal.example/' + id,
  };
  return createPlayer({ catalog, fast: null, window: win, document: doc });
}

test('per-track override важнее глобального состояния', async () => {
  const player = fakePlayer();

  player.setCatalog(['111'], false);
  assert.equal(await player.resolve('111'), null);
  assert.equal(player.trackOverride('111'), null);

  assert.deepEqual(player.trackOverrides(), {});
  // Включённая для трека восстановленная версия работает и при выключенной глобальной.
  assert.equal(player.setTrackOverride('111', true), true);
  assert.deepEqual(player.trackOverrides(), { 111: true });
  assert.equal(await player.resolve('111'), 'https://force.example/111');

  player.setCatalog(['111'], true);
  assert.equal(await player.resolve('111'), 'https://normal.example/111');

  // Явный «оригинал» блокирует подмену даже при включённой глобальной.
  assert.equal(player.setTrackOverride('111', false), false);
  assert.deepEqual(player.trackOverrides(), { 111: false });
  assert.equal(await player.resolve('111'), null);

  // Снятие override возвращает глобальное поведение.
  assert.equal(player.setTrackOverride('111', null), null);
  assert.equal(player.trackOverride('111'), null);
  assert.deepEqual(player.trackOverrides(), {});
  assert.equal(await player.resolve('111'), 'https://normal.example/111');
});

test('unmount восстанавливает play, снимает маркер и не падает на фейковом окружении', () => {
  const originalPlay = function () {
    return 'played';
  };
  const mediaProto = { play: originalPlay, pause() {} };
  const win = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    HTMLMediaElement: { prototype: mediaProto },
  };
  const doc = { addEventListener() {}, removeEventListener() {} };
  const catalog = { url: async () => null };
  const player = createPlayer({ catalog, fast: null, window: win, document: doc });

  assert.notEqual(mediaProto.play, originalPlay, 'play перехвачен на время работы');
  assert.equal(win.__fkBrowserInstalled, player);

  player.unmount();
  assert.equal(mediaProto.play, originalPlay, 'оригинальный play возвращён');
  assert.equal(win.__fkBrowserInstalled, undefined, 'маркер снят — можно патчить заново');

  player.unmount(); // повторная выгрузка не падает
});

test('override с некорректным ID игнорируется', async () => {
  const player = fakePlayer();
  player.setCatalog(['111'], true);
  assert.equal(player.setTrackOverride('не-id', true), null);
  assert.equal(player.setTrackOverride('', true), null);
  assert.equal(player.status().overrides, 0);
});

test('исключение важнее глобального, override важнее исключения', async () => {
  const win = { setTimeout: () => 1 };
  const doc = { addEventListener: () => {} };
  const records = {
    111: { id: '111', artists: 'Мияги', synthetic: false },
    222: { id: '222', artists: 'Другой', synthetic: false },
    600000001000274: { id: '600000001000274', artists: 'Мияги', synthetic: true },
  };
  const excluded = new Set(['111']);
  const excludedArtists = new Set(['другой']);
  const settings = {
    isExcluded: (rec) =>
      excluded.has(String(rec.id)) ||
      String(rec.artists || '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())
        .some((a) => excludedArtists.has(a)),
  };
  const catalog = {
    url: async (id, options) =>
      options?.force ? 'https://force.example/' + id : 'https://normal.example/' + id,
    record: (id) => records[String(id)] || null,
  };
  const player = createPlayer({ catalog, fast: null, settings, window: win, document: doc });
  player.setCatalog(['111', '222', '600000001000274'], true);

  // Трек в исключениях: глобальный включён, но подмены нет.
  assert.equal(await player.resolve('111'), null);
  // Артист в исключениях — та же история.
  assert.equal(await player.resolve('222'), null);
  // Synthetic исключение артиста не блокирует: оригинала у него нет.
  assert.equal(await player.resolve('600000001000274'), 'https://normal.example/600000001000274');

  // Явный per-track override сильнее исключения.
  assert.equal(player.setTrackOverride('111', true), true);
  assert.equal(await player.resolve('111'), 'https://normal.example/111');
  player.setTrackOverride('111', null);
  assert.equal(await player.resolve('111'), null);
});

function info(id, quality) {
  const url = `https://normal.example/${id}`;
  return {
    trackId: String(id),
    realId: String(id),
    quality: quality || 'nq',
    codec: 'mp3',
    bitrate: 320,
    transport: 'raw',
    gain: false,
    urls: [url],
    url,
    r128: { i: 0, tp: 0 },
  };
}

/** Игрок с подменённым прототипом транспорта и управляемым нативным batch. */
function batchPlayer({
  v2 = true,
  catalogIds = ['111', '222'],
  settings = null,
  batchResult = null,
  batchError = null,
} = {}) {
  class FakeTransport {}
  const proto = FakeTransport.prototype;
  // Исходник функции различается: патч определяет v2 по имени ресурса.
  const origSingle = v2
    ? async function getFileInfo() {
        return 'resources/v2/file-info';
      }
    : async function getFileInfo() {
        return 'get-file-info';
      };
  const origBatch = async function getFileInfoBatch() {
    if (batchError) throw batchError;
    return typeof batchResult === 'function' ? batchResult() : batchResult;
  };
  proto.getFileInfo = origSingle;
  proto.getFileInfoBatch = origBatch;
  const factory = function getFileInfoBatchModule() {
    return { FakeTransport };
  };
  const req = () => ({ FakeTransport });
  req.m = { mod: factory };
  const chunks = [];
  chunks.push = (item) => {
    item[2](req);
    return 0;
  };
  const win = { setTimeout: () => 1, clearTimeout: () => {}, webpackChunk_N_E: chunks };
  const doc = { addEventListener() {}, removeEventListener() {} };
  const catalog = {
    url: async (id, options) =>
      options?.force ? `https://force.example/${id}` : `https://normal.example/${id}`,
    record: (id) => ({ id, title: 'Трек ' + id, artists: 'Артист', synthetic: false }),
  };
  const player = createPlayer({ catalog, fast: null, settings, window: win, document: doc });
  player.setCatalog(catalogIds, true);
  player.refresh();
  assert.notEqual(proto.getFileInfoBatch, origBatch, 'batch-обёртка установлена');
  return { player, proto, origBatch, instance: new FakeTransport() };
}

test('player: single v2 и legacy отдают контракт своего ресурса', async () => {
  for (const v2 of [true, false]) {
    const { proto, instance } = batchPlayer({ v2, catalogIds: ['111'] });
    for (const trackId of [111, '111:555']) {
      const res = await proto.getFileInfo.call(instance, { trackId, quality: 'hq' });
      const field = v2 ? 'fileInfo' : 'downloadInfo';
      assert.deepEqual(res[field], info('111', 'hq'), `${v2 ? 'v2' : 'legacy'} ${trackId}`);
      assert.equal(res.responseTime, 0);
      assert.equal(res.url, '');
      assert.equal(res[v2 ? 'downloadInfo' : 'fileInfo'], undefined);
      assert.equal(res.trackId, undefined, 'legacy не разворачивает downloadInfo наверх');
    }
  }
});

test('player: single неизвестный трек возвращает нативный ответ как есть', async () => {
  for (const v2 of [true, false]) {
    const { proto, instance } = batchPlayer({ v2, catalogIds: ['111'] });
    const res = await proto.getFileInfo.call(instance, { trackId: 999 });
    assert.equal(res, v2 ? 'resources/v2/file-info' : 'get-file-info');
  }
});

test('player: batch принимает trackIds строкой через запятую, как шлёт сайт', async () => {
  for (const v2 of [true, false]) {
    const field = v2 ? 'fileInfos' : 'downloadInfos';
    const { proto, instance } = batchPlayer({
      v2,
      catalogIds: ['111', '222'],
      batchResult: { [field]: [{ trackId: 111, src: 'native' }], responseTime: 7 },
    });
    const res = await proto.getFileInfoBatch.call(instance, {
      trackIds: '111, 222,333',
      quality: 'hq',
    });
    assert.equal(res.responseTime, 7);
    assert.deepEqual(
      res[field].map((e) => e.trackId),
      ['111', '222'],
      `${field}: present заменён, missing из каталога дописан`,
    );
    assert.deepEqual(res[field][0], info('111', 'hq'));
    assert.deepEqual(res[field][1], info('222', 'hq'));

    const raw = { [field]: [{ trackId: '111', src: 'native' }] };
    const empty = batchPlayer({ v2, catalogIds: ['111'], batchResult: raw });
    const untouched = await empty.proto.getFileInfoBatch.call(empty.instance, { trackIds: '' });
    assert.equal(untouched, raw, 'пустая строка не запускает замену');
  }
});

test('player: batch v2 заменяет present, дописывает missing и хранит порядок', async () => {
  const { proto, instance } = batchPlayer({
    v2: true,
    catalogIds: ['111', '222'],
    batchResult: {
      fileInfos: [
        { trackId: 333, title: 'keep', native: true },
        { trackId: '111', old: 1 },
        { trackId: 444, title: 'keep2' },
      ],
      responseTime: 42,
      extra: 'ok',
    },
  });
  const res = await proto.getFileInfoBatch.call(instance, {
    trackIds: [222, 111, 333, 444],
    quality: 'hq',
  });
  assert.equal(res.responseTime, 42, 'служебные поля ответа сохранены');
  assert.equal(res.extra, 'ok');
  assert.deepEqual(
    res.fileInfos.map((e) => e.trackId),
    [333, '111', 444, '222'],
    'порядок нативных записей сохранён, missing дописан в конце',
  );
  assert.deepEqual(res.fileInfos[0], { trackId: 333, title: 'keep', native: true });
  assert.deepEqual(res.fileInfos[2], { trackId: 444, title: 'keep2' });
  assert.deepEqual(res.fileInfos[1], info('111', 'hq'), 'present заменён восстановленным');
  assert.deepEqual(res.fileInfos[3], info('222', 'hq'), 'missing восстановленный дописан');
});

test('player: batch legacy (downloadInfos) работает так же, как v2', async () => {
  const { proto, instance } = batchPlayer({
    v2: false,
    catalogIds: ['111', '222'],
    batchResult: {
      downloadInfos: [{ trackId: 333, title: 'keep' }, { trackId: '111' }],
      responseTime: 9,
    },
  });
  const res = await proto.getFileInfoBatch.call(instance, {
    trackIds: [111, 222, 333],
    quality: 'nq',
  });
  assert.equal(res.responseTime, 9);
  assert.equal(res.fileInfos, undefined, 'legacy-поле не подменяется на v2');
  assert.deepEqual(
    res.downloadInfos.map((e) => e.trackId),
    [333, '111', '222'],
  );
  assert.deepEqual(res.downloadInfos[0], { trackId: 333, title: 'keep' });
  assert.deepEqual(res.downloadInfos[1], info('111', 'nq'));
  assert.deepEqual(res.downloadInfos[2], info('222', 'nq'));
});

test('player: пустой batch заполняется всеми восстановленными ID без дублей', async () => {
  for (const v2 of [true, false]) {
    const field = v2 ? 'fileInfos' : 'downloadInfos';
    const { proto, instance } = batchPlayer({
      v2,
      catalogIds: ['111', '222'],
      batchResult: { [field]: [], responseTime: 5 },
    });
    const res = await proto.getFileInfoBatch.call(instance, {
      trackIds: ['111', '111', '222'],
      quality: 'hq',
    });
    assert.equal(res.responseTime, 5);
    assert.deepEqual(
      res[field].map((e) => e.trackId),
      ['111', '222'],
      `${field}: пустой массив дополнен, повтор запроса не дублируется`,
    );
    assert.deepEqual(res[field][0], info('111', 'hq'));
    assert.deepEqual(res[field][1], info('222', 'hq'));
  }
});

test('player: повторяющийся ID в ответе не дублируется', async () => {
  const { proto, instance } = batchPlayer({
    v2: true,
    catalogIds: ['111'],
    batchResult: {
      fileInfos: [
        { trackId: 333, src: 'a' },
        { trackId: '111', src: 'b' },
        { trackId: 333, src: 'c' },
        { trackId: '111', src: 'd' },
      ],
    },
  });
  const res = await proto.getFileInfoBatch.call(instance, { trackIds: ['111', '333'] });
  assert.deepEqual(
    res.fileInfos.map((e) => e.trackId),
    [333, '111'],
    'дубликаты схлопнуты, первая нативная запись остаётся',
  );
  assert.deepEqual(res.fileInfos[0], { trackId: 333, src: 'a' });
  assert.deepEqual(res.fileInfos[1], info('111'));
});

test('player: batch уважает override, исключения и неизвестные ID', async () => {
  const settings = {
    isExcluded: (rec) => String(rec.id) === '111',
  };
  const { player, proto, instance } = batchPlayer({
    v2: true,
    catalogIds: ['111', '222', '333'],
    settings,
    batchResult: {
      fileInfos: [
        { trackId: 111, src: 'native-keep' },
        { trackId: 333, src: 'to-replace' },
        { trackId: 444, src: 'unknown-keep' },
      ],
    },
  });
  player.setTrackOverride('222', false);
  const res = await proto.getFileInfoBatch.call(instance, {
    trackIds: ['111', '222', '333', '555'],
  });
  assert.deepEqual(
    res.fileInfos.map((e) => e.trackId),
    [111, '333', 444],
    'исключённый/выключенный/неизвестный не дописываются',
  );
  assert.deepEqual(res.fileInfos[0], { trackId: 111, src: 'native-keep' });
  assert.deepEqual(res.fileInfos[1], info('333'));
  assert.deepEqual(res.fileInfos[2], { trackId: 444, src: 'unknown-keep' });
});

test('player: при выключенной антицензуре batch возвращает нативный ответ как есть', async () => {
  const raw = { fileInfos: [{ trackId: 111, src: 'native' }] };
  const { player, proto, instance } = batchPlayer({
    v2: true,
    catalogIds: ['111'],
    batchResult: raw,
  });
  player.setCatalog(['111'], false);
  const res = await proto.getFileInfoBatch.call(instance, { trackIds: ['111'] });
  assert.equal(res, raw);
  assert.deepEqual(res, { fileInfos: [{ trackId: 111, src: 'native' }] });
});

test('player: неожиданный формат batch не меняется', async () => {
  for (const v2 of [true, false]) {
    const field = v2 ? 'fileInfos' : 'downloadInfos';
    const raw = { [field]: { not: 'array' }, responseTime: 1 };
    const { proto, instance } = batchPlayer({
      v2,
      catalogIds: ['111'],
      batchResult: raw,
    });
    const res = await proto.getFileInfoBatch.call(instance, { trackIds: ['111'] });
    assert.equal(res, raw, `${field}: без массива ответ не переписывается`);
    assert.deepEqual(res, { [field]: { not: 'array' }, responseTime: 1 });
  }
});

test('player: rejection batch возвращает доступные восстановленные записи', async () => {
  for (const v2 of [true, false]) {
    const field = v2 ? 'fileInfos' : 'downloadInfos';
    const { proto, instance } = batchPlayer({
      v2,
      catalogIds: ['111'],
      batchError: new Error('native batch down'),
    });
    const res = await proto.getFileInfoBatch.call(instance, { trackIds: ['111', '333'] });
    assert.equal(res[field].length, 1, `${field}: только известный восстановленный ID`);
    assert.deepEqual(res[field][0], info('111'));
    if (!v2) {
      assert.equal(res.responseTime, 0);
      assert.equal(res.url, '');
    }
  }
  const { proto, instance } = batchPlayer({
    v2: true,
    catalogIds: [],
    batchError: new Error('native batch down'),
  });
  await assert.rejects(
    proto.getFileInfoBatch.call(instance, { trackIds: ['333'] }),
    /native batch down/,
  );
});
