// @ts-check
'use strict';
const WebSocket = require('ws');

const DEFAULT_TIMEOUT = 15000;

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    this.closeHandlers = new Set();
    this.eventHandlers = new Map();
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { handshakeTimeout: 6000 });
      this.ws = ws;
      let opened = false;
      ws.on('open', () => {
        opened = true;
        resolve(this);
      });
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: ok, reject: fail } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
          else ok(msg.result);
        } else if (msg.method) {
          const set = this.eventHandlers.get(msg.method);
          if (set)
            for (const fn of set) {
              try {
                fn(msg.params || {});
              } catch {}
            }
        }
      });
      // Раньше при ошибке подключения промис open() не отклонялся и висел вечно,
      // из-за чего attach()/ensureClient()/tick() в main.js застревали навсегда.
      ws.on('close', () => {
        const e = new Error('CDP closed');
        if (!opened) reject(e);
        this.fail(e);
      });
      ws.on('error', (err) => {
        if (!opened) reject(err);
        this.fail(err);
      });
    });
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) {
      try {
        reject(err);
      } catch {}
    }
    this.pending.clear();
    for (const fn of this.closeHandlers) {
      try {
        fn(err);
      } catch {}
    }
  }

  onClose(fn) {
    this.closeHandlers.add(fn);
    return () => this.closeHandlers.delete(fn);
  }

  /* Подписка на CDP-события, например cdp.on('Network.loadingFinished', fn). */
  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, new Set());
    this.eventHandlers.get(method).add(fn);
    return () => this.eventHandlers.get(method)?.delete(fn);
  }

  send(method, params = {}, timeoutMs = DEFAULT_TIMEOUT) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('CDP is not connected'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      // Без таймаута зависшая страница навсегда блокировала watchdog (busy=true).
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      const entry = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.pending.set(id, entry);
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) {
          this.pending.delete(id);
          entry.reject(err);
        }
      });
    });
  }

  async evaluate(expression, opts = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: !!opts.awaitPromise,
        allowUnsafeEvalBlockedByCSP: true,
      },
      opts.timeout || DEFAULT_TIMEOUT,
    );
    if (res?.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'page exception');
    }
    return res?.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
    this.fail(new Error('closed by launcher'));
  }
}

module.exports = { Cdp };
