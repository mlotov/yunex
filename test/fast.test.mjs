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
  assert.equal(await html200.alive(RAW_URL), null, 'HTML — неопределённо, не «мёртв»');

  const html206 = mk(async () =>
    fakeResponse({
      status: 206,
      headers: { get: () => 'text/html; charset=utf-8' },
    }),
  );
  assert.equal(await html206.alive(RAW_URL), null);

  for (const status of [403, 429, 503]) {
    const transient = mk(async () => fakeResponse({ status }));
    assert.equal(await transient.alive(RAW_URL), null, `${status} — временный сбой`);
  }

  const audio200 = mk(async () =>
    fakeResponse({ status: 200, headers: { get: () => 'audio/mpeg' } }),
  );
  assert.equal(await audio200.alive(RAW_URL), true);
  const noMime = mk(async () => fakeResponse({ status: 206, headers: { get: () => null } }));
  assert.equal(await noMime.alive(RAW_URL), true, 'отсутствующий MIME принимается');
  const octet = mk(async () =>
    fakeResponse({ status: 200, headers: { get: () => 'application/octet-stream' } }),
  );
  assert.equal(await octet.alive(RAW_URL), true);

  const network = mk(async () => {
    throw new Error('offline');
  });
  assert.equal(await network.alive(RAW_URL), null);

  const foreign = mk(async () => fakeResponse());
  assert.equal(await foreign.alive('https://evil.example/x.mp3'), null);
});

test('alive: таймаут Range-пробы — null, а не подтверждённая смерть', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false;
  const fast = createFast({
    settings: { all: () => ({ mirrors: false }) },
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  });
  const pending = fast.alive(RAW_URL);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  t.mock.timers.tick(6000);
  assert.equal(await pending, null);
  assert.equal(aborted, true);
});

test('зеркала: истёкший chosen после провала новой пробы сразу отдаёт raw', async () => {
  let time = 1000;
  let allow = true;
  const seen = [];
  const fast = createFast({
    settings: { all: () => ({ mirrors: true }) },
    now: () => time,
    fetchImpl: async (url) => {
      seen.push(String(url));
      if (allow && String(url).includes('ghfast.top')) return fakeResponse();
      return fakeResponse({ status: 500 });
    },
  });
  const first = await fast.resolve(RAW_URL);
  assert.match(String(first), /^https:\/\/ghfast\.top\//);
  assert.equal(fast.status().mirror, 'ghfast.top');

  allow = false;
  time += 30 * 60 * 1000 + 1;
  const callsBefore = seen.length;
  const second = await fast.resolve(RAW_URL);
  assert.equal(second, RAW_URL, 'в текущем же запросе возвращён прямой raw');
  assert.ok(seen.length > callsBefore, 'новая проба зеркал была выполнена');
  assert.equal(fast.status().mirror, null, 'истёкшее зеркало очищено');
});

test('alive: ошибка/HTML зеркала перепроверяется на raw и не порочит источник', async () => {
  const run = async (mirrorAliveStatus, mirrorAliveType, rawStatus) => {
    const counts = {};
    let rawCalls = 0;
    const fast = createFast({
      settings: { all: () => ({ mirrors: true }) },
      fetchImpl: async (url) => {
        const text = String(url);
        counts[text] = (counts[text] || 0) + 1;
        if (text === RAW_URL) {
          rawCalls++;
          return fakeResponse({ status: rawStatus });
        }
        if (text.includes('ghfast.top')) {
          if (counts[text] === 1) return fakeResponse();
          return fakeResponse({
            status: mirrorAliveStatus,
            headers: { get: () => mirrorAliveType },
          });
        }
        return fakeResponse({ status: 500 });
      },
    });
    const ok = await fast.alive(RAW_URL);
    return { ok, rawCalls, mirror: fast.status().mirror };
  };

  const html = await run(200, 'text/html', 200);
  assert.equal(html.ok, true, 'HTML зеркала не делает источник мёртвым: raw жив');
  assert.equal(html.rawCalls, 1, 'прямой raw проверен повторно');
  assert.equal(html.mirror, null, 'неподтверждённое зеркало сброшено');

  const dead = await run(404, 'text/html', 404);
  assert.equal(dead.ok, false, '404/410 подтверждается только на raw');
  assert.equal(dead.rawCalls, 1);
  assert.equal(dead.mirror, null);

  const mirrorOk = await run(206, 'audio/mpeg', 200);
  assert.equal(mirrorOk.ok, true);
  assert.equal(mirrorOk.mirror, 'ghfast.top', 'живое зеркало сохранено');
  assert.equal(mirrorOk.rawCalls, 0, 'при живом зеркале raw не дёргается');
});
