import test from 'node:test';
import assert from 'node:assert/strict';
import { createNative } from '../inject/native.js';

function fakeNative(extra = {}) {
  const captured = {};
  const sonata = {
    state: { playerState: {}, queueState: {} },
    playContext: async (ctx) => {
      captured.ctx = ctx;
    },
    togglePause: async () => {},
    getState: () => ({ playerState: { status: {} }, queueState: {} }),
    ...extra,
  };
  const fiber = {
    return: null,
    sibling: null,
    child: null,
    memoizedProps: { value: sonata },
  };
  const el = { __reactFiber$test: fiber };
  const doc = { querySelectorAll: () => [el] };
  return { native: createNative({ document: doc }), captured };
}

function records(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: String(100000 + i),
    title: 'Track ' + i,
    artists: 'Artist',
    durationMs: 1000,
  }));
}

test('play: выбранный трек за пределами окна играет именно он, а не 200-й', async () => {
  const { native, captured } = fakeNative();
  const list = records(3000);

  const r = await native.play(list, 2500);
  assert.equal(r.ok, true);
  const ctx = captured.ctx;
  assert.equal(ctx.entitiesData.length, 200);
  const at = ctx.queueParams.index;
  assert.equal(ctx.entitiesData[at].meta.id, '102500');
  assert.equal(ctx.queueParams.entityId, '102500');
  assert.equal(ctx.entitiesData[at].meta.title, 'Track 2500');
});

test('play: границы списка и короткие списки не ломаются', async () => {
  const { native, captured } = fakeNative();

  await native.play(records(3000), 0);
  assert.equal(captured.ctx.entitiesData[captured.ctx.queueParams.index].meta.id, '100000');

  await native.play(records(3000), 2999);
  assert.equal(captured.ctx.entitiesData[captured.ctx.queueParams.index].meta.id, '102999');

  await native.play(records(3000), 199);
  assert.equal(captured.ctx.entitiesData[captured.ctx.queueParams.index].meta.id, '100199');

  const short = await native.play(records(3), 2);
  assert.equal(short.ok, true);
  assert.equal(captured.ctx.entitiesData.length, 3);
  assert.equal(captured.ctx.entitiesData[captured.ctx.queueParams.index].meta.id, '100002');
});

test('play: пустой список отклоняется', async () => {
  const { native } = fakeNative();
  const r = await native.play([], 0);
  assert.equal(r.ok, false);
});

test('reload: отсутствие плеера/контроллера/метода возвращает false, не бросает', async () => {
  const empty = createNative({
    document: { querySelectorAll: () => [] },
    now: () => 0,
  });
  assert.equal(await empty.reload(), false);

  const noController = fakeNative();
  assert.equal(await noController.native.reload(), false, 'нет playbackController');

  const noPlayback = fakeNative({ playbackController: {} });
  assert.equal(await noPlayback.native.reload(), false, 'нет getPlayback');

  const noMedia = fakeNative({
    playbackController: { getPlayback: () => ({}) },
  });
  assert.equal(await noMedia.native.reload(), false, 'нет mediaController.reload');

  const throws = fakeNative({
    playbackController: {
      getPlayback() {
        throw new Error('boom');
      },
    },
  });
  assert.equal(await throws.native.reload(), false, 'ошибка getPlayback не роняет UI');
});

test('reload: успешный reload — true, false/rejection/throw — false', async () => {
  const make = (reload) =>
    fakeNative({
      playbackController: {
        getPlayback: () => ({ mediaController: { reload } }),
      },
    }).native;

  assert.equal(await make(async () => true).reload(), true);
  assert.equal(await make(async () => undefined).reload(), true);
  assert.equal(await make(async () => false).reload(), false);
  assert.equal(await make(async () => Promise.reject(new Error('нет сети'))).reload(), false);
  assert.equal(
    await make(() => {
      throw new Error('sync');
    }).reload(),
    false,
  );
});
