import test from 'node:test';
import assert from 'node:assert/strict';
import { startHeartbeat } from '../inject/heartbeat.js';

class FakeWS {
  static OPEN = 1;
  static CLOSED = 3;
  static CLOSING = 2;
  static CONNECTING = 0;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = FakeWS.CONNECTING;
    FakeWS.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWS.OPEN;
      this.onopen?.();
    });
  }
  send(data) {
    this.sent.push(String(data));
  }
  close() {
    this.readyState = FakeWS.CLOSED;
  }
}

test('heartbeat: при открытии шлёт auth:<token> до ping', async () => {
  FakeWS.instances = [];
  const stop = startHeartbeat({}, { port: 39211, token: 'tok-123', WebSocketImpl: FakeWS });
  // Начальный schedule(1000) → tick создаёт сокет; onopen → auth;
  // schedule(100) → tick шлёт ping.
  await new Promise((r) => setTimeout(r, 1400));
  stop();
  const ws = FakeWS.instances[0];
  assert.ok(ws, 'сокет создан');
  assert.equal(ws.sent[0], 'auth:tok-123');
  assert.ok(ws.sent.includes('ping'), 'ping после авторизации');
});

test('heartbeat: без порта — no-op стоп-функция', () => {
  const stop = startHeartbeat({}, { WebSocketImpl: FakeWS });
  assert.equal(typeof stop, 'function');
  stop();
});
