import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { Cdp } from '../tools/lib/cdp.js';

function server(onConnection) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () => {
      resolve({
        wss,
        port: wss.address().port,
        close: () => new Promise((r) => wss.close(r)),
      });
    });
    wss.on('connection', onConnection);
  });
}

test('open отклоняется, если подключиться некуда', async () => {
  const s = await server(() => {});
  const port = s.port;
  await s.close();
  const cdp = new Cdp(`ws://127.0.0.1:${port}`);
  await assert.rejects(cdp.open());
});

test('evaluate: таймаут не оставляет вечный pending', async () => {
  const s = await server(() => {
    /* намеренно не отвечаем */
  });
  const cdp = new Cdp(`ws://127.0.0.1:${s.port}`);
  await cdp.open();
  const started = Date.now();
  await assert.rejects(cdp.evaluate('1+1', { timeout: 150 }), /CDP timeout/);
  assert.ok(Date.now() - started < 2000);
  cdp.close();
  await s.close();
});

test('send: ошибка CDP отклоняет промис', async () => {
  const s = await server((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      ws.send(JSON.stringify({ id: msg.id, error: { message: 'boom' } }));
    });
  });
  const cdp = new Cdp(`ws://127.0.0.1:${s.port}`);
  await cdp.open();
  await assert.rejects(cdp.send('Bad.method'), /boom/);
  cdp.close();
  await s.close();
});

test('events и evaluate работают поверх одного соединения', async () => {
  const s = await server((ws) => {
    ws.send(JSON.stringify({ method: 'Custom.event', params: { value: 42 } }));
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === 'Runtime.evaluate') {
        ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'ok' } } }));
      }
    });
  });
  const cdp = new Cdp(`ws://127.0.0.1:${s.port}`);
  const event = new Promise((resolve) => {
    cdp.on('Custom.event', resolve);
  });
  await cdp.open();

  assert.deepEqual(await event, { value: 42 });
  assert.equal(await cdp.evaluate('"ok"'), 'ok');

  cdp.close();
  await s.close();
});

test('evaluate бросает описание исключения страницы', async () => {
  const s = await server((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      ws.send(
        JSON.stringify({
          id: msg.id,
          result: {
            result: { type: 'object' },
            exceptionDetails: {
              text: 'Uncaught',
              exception: { description: 'Error: page exploded\n  at x' },
            },
          },
        }),
      );
    });
  });
  const cdp = new Cdp(`ws://127.0.0.1:${s.port}`);
  await cdp.open();
  await assert.rejects(cdp.evaluate('boom()'), /page exploded/);
  cdp.close();
  await s.close();
});
