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

test('override с некорректным ID игнорируется', async () => {
  const player = fakePlayer();
  player.setCatalog(['111'], true);
  assert.equal(player.setTrackOverride('не-id', true), null);
  assert.equal(player.setTrackOverride('', true), null);
  assert.equal(player.status().overrides, 0);
});
