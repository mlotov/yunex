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

  // Включённая для трека восстановленная версия работает и при выключенной глобальной.
  assert.equal(player.setTrackOverride('111', true), true);
  assert.equal(await player.resolve('111'), 'https://force.example/111');

  player.setCatalog(['111'], true);
  assert.equal(await player.resolve('111'), 'https://normal.example/111');

  // Явный «оригинал» блокирует подмену даже при включённой глобальной.
  assert.equal(player.setTrackOverride('111', false), false);
  assert.equal(await player.resolve('111'), null);

  // Снятие override возвращает глобальное поведение.
  assert.equal(player.setTrackOverride('111', null), null);
  assert.equal(player.trackOverride('111'), null);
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
