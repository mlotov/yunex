import test from 'node:test';
import assert from 'node:assert/strict';
import { createFast } from '../inject/fast.js';

const RAW_URL =
  'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/123';

function fakeResponse(overrides = {}) {
  return {
    status: 206,
    headers: { get: (name) => (name === 'content-type' ? 'audio/mpeg' : null) },
    arrayBuffer: async () => new ArrayBuffer(2),
    body: null,
    ...overrides,
  };
}

/** fetch с задержкой и учётом AbortSignal, как настоящий сетевой запрос. */
function delayedFetch(ms, calls) {
  return (url, init) => {
    calls?.push({ url, init });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(fakeResponse()), ms);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      });
    });
  };
}

test('зеркала проверяются параллельно: побеждает первый ответивший', async () => {
  const calls = [];
  // gh-proxy.com отвечает через 800 мс, ghfast.top — через 50 мс.
  // При последовательной проверке resolve ждал бы >1,7 с (таймауты первых двух).
  const fast = createFast({
    settings: { all: () => ({ mirrors: true }) },
    fetchImpl: (url, init) => {
      calls.push(url);
      const ms = String(url).includes('ghfast.top') ? 50 : 800;
      return delayedFetch(ms)(url, init);
    },
  });

  const started = Date.now();
  const url = await fast.resolve(RAW_URL);
  const elapsed = Date.now() - started;

  assert.match(String(url), /^https:\/\/ghfast\.top\//);
  assert.ok(elapsed < 700, `resolve ждал ${elapsed} мс — проверка не параллельная`);
  assert.equal(fast.status().mirror, 'ghfast.top');
});

test('prewarm при выключенных зеркалах греет прямой raw один раз', async () => {
  const calls = [];
  const fast = createFast({
    settings: { all: () => ({ mirrors: false }) },
    fetchImpl: delayedFetch(10, calls),
  });

  assert.equal(await fast.prewarm(RAW_URL), true);
  // Повторный вызов в пределах TTL не качает отрезок заново.
  assert.equal(await fast.prewarm(RAW_URL), true);
  assert.equal(calls.length, 1);
  assert.match(String(calls[0].url), /^https:\/\/raw\.githubusercontent\.com\//);
  assert.equal(calls[0].init.headers.Range, 'bytes=0-262143');
  assert.equal(fast.status().warmed, 1);
});

test('параллельные prewarm одного трека дедуплицируются', async () => {
  const calls = [];
  const fast = createFast({
    settings: { all: () => ({ mirrors: false }) },
    fetchImpl: delayedFetch(60, calls),
  });

  const [a, b] = await Promise.all([fast.prewarm(RAW_URL), fast.prewarm(RAW_URL)]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(calls.length, 1);
});

test('prewarm игнорирует не-GitHub URL и не ходит в сеть', async () => {
  const calls = [];
  const fast = createFast({
    settings: { all: () => ({ mirrors: false }) },
    fetchImpl: delayedFetch(0, calls),
  });

  assert.equal(await fast.prewarm('https://evil.example.com/tracks/1'), false);
  assert.equal(calls.length, 0);
});

test('invalidate сбрасывает прогретый отрезок', async () => {
  const calls = [];
  const fast = createFast({
    settings: { all: () => ({ mirrors: false }) },
    fetchImpl: delayedFetch(5, calls),
  });

  assert.equal(await fast.prewarm(RAW_URL), true);
  fast.invalidate();
  assert.equal(await fast.prewarm(RAW_URL), true);
  assert.equal(calls.length, 2);
});

test('alive: 404 — мёртв, аудио-ответ — жив, прочее — неизвестно', async () => {
  const mk = (fetchImpl) =>
    createFast({
      settings: { all: () => ({ mirrors: false }) },
      fetchImpl,
    });
  const ok206 = mk(async () => fakeResponse());
  assert.equal(await ok206.alive(RAW_URL), true);

  const dead404 = mk(async () => fakeResponse({ status: 404 }));
  assert.equal(await dead404.alive(RAW_URL), false);

  const gone410 = mk(async () => fakeResponse({ status: 410 }));
  assert.equal(await gone410.alive(RAW_URL), false);

  const server500 = mk(async () => fakeResponse({ status: 500 }));
  assert.equal(await server500.alive(RAW_URL), null, '500 — временный сбой, не «мёртв»');

  const html200 = mk(async () =>
    fakeResponse({
      status: 200,
      headers: { get: () => 'text/html' },
    }),
  );
  assert.equal(await html200.alive(RAW_URL), false, 'не-аудио — не та запись');

  const network = mk(async () => {
    throw new Error('offline');
  });
  assert.equal(await network.alive(RAW_URL), null);

  const foreign = mk(async () => fakeResponse());
  assert.equal(await foreign.alive('https://evil.example/x.mp3'), null);
});
