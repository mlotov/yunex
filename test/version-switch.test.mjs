import test from 'node:test';
import assert from 'node:assert/strict';
import { switchTrackVersion, playOriginalVersion } from '../inject/versionSwitch.js';

function fakePlayer(initial = {}) {
  const overrides = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    overrides,
    trackOverride(id) {
      calls.push(['get', id]);
      return overrides.has(id) ? overrides.get(id) : null;
    },
    setTrackOverride(id, value) {
      calls.push(['set', id, value]);
      if (value == null) overrides.delete(id);
      else overrides.set(id, value);
    },
  };
}

test('switchTrackVersion: reload() === true сохраняет новый override', async () => {
  const player = fakePlayer();
  const native = { reload: async () => true };
  assert.equal(await switchTrackVersion({ player, native, id: '111', next: true }), true);
  assert.equal(player.overrides.get('111'), true);

  assert.equal(await switchTrackVersion({ player, native, id: '111', next: false }), true);
  assert.equal(player.overrides.get('111'), false);
});

test('switchTrackVersion: reload() === false откатывает override, включая прежний null', async () => {
  for (const initial of [{ 111: true }, { 111: false }, {}]) {
    const player = fakePlayer(initial);
    const native = { reload: async () => false };
    const ok = await switchTrackVersion({ player, native, id: '111', next: true });
    assert.equal(ok, false);
    if ('111' in initial) {
      assert.equal(player.overrides.get('111'), initial['111']);
    } else {
      assert.equal(player.overrides.has('111'), false, 'прежний null восстановлен');
    }
  }
});

test('switchTrackVersion: rejection и отсутствие reload не бросают и откатывают', async () => {
  const player = fakePlayer({ 111: false });
  const rejecting = { reload: async () => Promise.reject(new Error('cdp down')) };
  assert.equal(
    await switchTrackVersion({ player, native: rejecting, id: '111', next: true }),
    false,
  );
  assert.equal(player.overrides.get('111'), false, 'override откатился после rejection');

  const throwing = {
    reload() {
      throw new Error('sync boom');
    },
  };
  assert.equal(
    await switchTrackVersion({ player, native: throwing, id: '111', next: true }),
    false,
  );
  assert.equal(player.overrides.get('111'), false);

  assert.equal(
    await switchTrackVersion({ player, native: undefined, id: '111', next: true }),
    false,
  );
  assert.equal(player.overrides.get('111'), false);
});

test('playOriginalVersion: успешный play оставляет override=false и не сообщает ложный сбой', async () => {
  const player = fakePlayer({ 111: true });
  const played = [];
  const native = {
    play: async (list, index) => {
      played.push([list, index]);
      return { ok: true };
    },
  };
  const record = { id: '111', title: 'Orig' };
  const result = await playOriginalVersion({
    player,
    native,
    originalId: '111',
    record,
  });
  assert.deepEqual(result, { ok: true, error: '' });
  assert.equal(player.overrides.get('111'), false, 'оригинал играет без восстановленной версии');
  assert.deepEqual(played, [[[record], 0]]);
});

test('playOriginalVersion: неуспешный/отклонённый play откатывает override и не даёт успех', async () => {
  for (const initial of [{ 111: true }, {}]) {
    for (const mode of ['false', 'reject', 'missing']) {
      const player = fakePlayer(initial);
      const native =
        mode === 'false'
          ? { play: async () => ({ ok: false, error: 'плеер недоступен' }) }
          : mode === 'reject'
            ? { play: async () => Promise.reject(new Error('reload failed')) }
            : {};
      const result = await playOriginalVersion({
        player,
        native,
        originalId: '111',
        record: { id: '111', title: 'Orig' },
      });
      assert.equal(result.ok, false, `${mode}: ложного успеха нет`);
      assert.ok(result.error, `${mode}: есть текст ошибки`);
      if ('111' in initial) {
        assert.equal(player.overrides.get('111'), initial['111'], `${mode}: override откатился`);
      } else {
        assert.equal(player.overrides.has('111'), false, `${mode}: прежний null восстановлен`);
      }
    }
  }
});
