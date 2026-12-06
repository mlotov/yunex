'use strict';
const WebSocket = require('ws');

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    this.closeHandlers = new Set();
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { handshakeTimeout: 6000 });
      this.ws = ws;
      ws.on('open', () => resolve(this));
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: ok, reject: fail } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
          else ok(msg.result);
        }
      });
      ws.on('close', () => this.fail(new Error('CDP closed')));
      ws.on('error', (err) => this.fail(err));
    });
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) { try { reject(err); } catch {} }
    this.pending.clear();
    for (const fn of this.closeHandlers) { try { fn(err); } catch {} }
  }

  onClose(fn) { this.closeHandlers.add(fn); return () => this.closeHandlers.delete(fn); }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP is not connected'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) { this.pending.delete(id); reject(err); }
      });
    });
  }

  async evaluate(expression, opts = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: !!opts.awaitPromise,
      allowUnsafeEvalBlockedByCSP: true
    });
    if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || 'page exception');
    return res?.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch {}
    this.fail(new Error('closed by launcher'));
  }
}

module.exports = { Cdp };
