import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridgeClient, createBridgeServer } from '../extension/shared/bridge.js';

const ORIGIN = 'https://music.yandex.ru';

function fakeWindow(origin = ORIGIN) {
  const listeners = new Set();
  const win = {
    location: { origin },
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    postMessage(data, targetOrigin) {
      if (targetOrigin !== origin) throw new Error('wrong targetOrigin: ' + targetOrigin);
      const clone = structuredClone(data);
      queueMicrotask(() => {
        win.deliver(clone, { source: win, origin });
      });
    },
    deliver(data, { source = win, origin: eventOrigin = origin } = {}) {
      for (const fn of [...listeners]) fn({ data, source, origin: eventOrigin });
    },
    listeners,
  };
  return win;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('bridge: рукопожатие, запросы, события и проверка источника/origin', async () => {
  const win = fakeWindow();
  const calls = [];
  let failNext = false;
  const server = createBridgeServer({
    win,
    origin: ORIGIN,
    async handler(method, params) {
      calls.push([method, params]);
      if (method === 'hello') {
        return {
          ok: true,
          catalog: { count: 7 },
          playlist: { uid: 0, ids: [] },
          overrides: {},
          nativeState: null,
        };
      }
      if (method === 'native.reload') return true;
      if (method === 'native.toggle') return failNext ? 'not-a-boolean' : true;
      if (method === 'native.play') return { ok: true };
      throw new Error('неизвестный метод: ' + method);
    },
  });

  const client = createBridgeClient({ win, origin: ORIGIN });
  const events = [];
  client.onEvent((event, data) => events.push([event, data]));
  assert.equal(server.isConnected(), false);

  const ack = await client.request('hello', { settings: { enabled: true } });
  assert.equal(ack.ok, true);
  assert.equal(ack.catalog.count, 7);
  assert.equal(server.isConnected(), true);

  // События приходят только после привязки канала.
  assert.equal(server.emit('toast', { text: 'Готово' }), true);
  await tick();
  assert.deepEqual(events, [['toast', { text: 'Готово', error: false }]]);

  // Поддельное событие с чужим origin или source отбрасывается.
  const validEvent = {
    mark: 'yunex-bridge-v1',
    channel: client.channel,
    dir: 'evt',
    event: 'toast',
    data: { text: 'Подделка' },
  };
  win.deliver(validEvent, { origin: 'https://evil.example' });
  win.deliver(validEvent, { source: { fake: true }, origin: ORIGIN });
  await tick();
  assert.equal(events.length, 1);

  // Событие с чужим каналом или неверной формой не доходит до подписчика.
  win.deliver({ ...validEvent, channel: 'ffffffffffffffff' });
  win.deliver({ ...validEvent, data: { text: '' } });
  await tick();
  assert.equal(events.length, 1);

  // Запрос и обычный ответ.
  assert.equal(await client.request('native.reload', {}), true);
  assert.equal(
    await client
      .request('native.play', { list: [{ id: '1', title: 'A' }], index: 0 })
      .then((r) => r.ok),
    true,
  );

  // Ответ неверной формы отклоняется сразу, без ожидания таймаута.
  failNext = true;
  await assert.rejects(
    client.request('native.toggle', {}, { timeout: 5000 }),
    /Некорректный ответ/,
  );
  failNext = false;

  // Ошибка обработчика приходит как rejection.
  await assert.rejects(
    client.request('playlist.addTrack', { record: { id: '1' } }),
    /неизвестный метод/,
  );

  // Подмена канала новым hello не перехватывает соединение.
  const spoof = createBridgeClient({ win, origin: ORIGIN });
  const spoofPromise = spoof.request('hello', { settings: {} }, { timeout: 200 });
  await assert.rejects(spoofPromise, /не отвечает/);
  assert.equal(server.isConnected(), true);
  assert.equal(await client.request('native.reload', {}), true);
  assert.equal(calls.filter(([m]) => m === 'hello').length, 1);

  // Посторонний запрос с известным каналом и запрещённым методом не попадает в handler.
  const before = calls.length;
  win.deliver({
    mark: 'yunex-bridge-v1',
    channel: client.channel,
    dir: 'req',
    id: 999,
    method: 'eval',
    params: {},
  });
  await tick();
  assert.equal(calls.length, before);

  // Закрытый клиент больше не принимает ответы и отклоняет новые запросы.
  client.close();
  await assert.rejects(client.request('native.reload', {}), /закрыт/);
  spoof.close();
  server.close();
});

test('bridge: ошибки сериализации и таймаут запроса', async () => {
  const win = fakeWindow();
  const server = createBridgeServer({
    win,
    origin: ORIGIN,
    handler(method) {
      if (method === 'hello') {
        return { ok: true, catalog: {}, playlist: {}, overrides: {}, nativeState: null };
      }
      if (method === 'native.toggle') return new Promise(() => {});
      if (method === 'catalog.search') {
        return { ok: true, total: 0, offset: 0, results: [], bad: () => {} };
      }
      return true;
    },
  });
  const client = createBridgeClient({ win, origin: ORIGIN });
  await client.request('hello', { settings: {} });
  // Несериализуемый результат не должен ронять мост: ответ приходит ошибкой.
  const search = client.request('catalog.search', { query: 'x' });
  await assert.rejects(search, /Некорректный ответ|сериализ/);
  // Зависший обработчик приводит к таймауту.
  await assert.rejects(client.request('native.toggle', {}, { timeout: 120 }), /не отвечает/);
  client.close();
  server.close();
});

test('bridge: без origin или обработчика не создаётся', () => {
  assert.throws(() =>
    createBridgeClient({ win: { location: {}, addEventListener() {} }, origin: '' }),
  );
  assert.throws(() => createBridgeServer({ win: fakeWindow(), origin: ORIGIN }));
});
