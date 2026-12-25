/* Window.postMessage-мост между MAIN-миром страницы и ISOLATED-контентом.
 *
 * Соединение односторонне инициируется ISOLATED-стороной: она генерирует
 * случайный канал, шлёт hello и повторяет его, пока MAIN не ответит. MAIN
 * принимает только сообщения с event.source === window и точным origin
 * страницы, затем — только запросы из белого списка протокола. Никаких
 * eval/Function и произвольных имён методов здесь нет.
 */
import {
  BRIDGE_MARK,
  isPlainObject,
  parseEvent,
  parseRequest,
  parseResponse,
  requestTimeout,
  validateOutgoingEvent,
  validateOutgoingRequest,
} from './protocol.js';

function toError(value) {
  if (value instanceof Error) return value;
  const text = String(value?.message || value || 'Ошибка моста').slice(0, 300);
  return new Error(text);
}

function randomChannel() {
  const bytes = new Uint8Array(16);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{win?: any, origin?: string, timeout?: number}} [options]
 */
export function createBridgeClient(options = {}) {
  const win = options.win ?? globalThis;
  const origin = options.origin ?? win.location?.origin;
  if (!origin) throw new Error('Не удалось определить origin страницы');
  const channel = randomChannel();
  const eventListeners = new Set();
  const pending = new Map();
  let nextId = 1;
  let closed = false;

  function onMessage(event) {
    if (closed || !event || event.source !== win || event.origin !== origin) return;
    const data = event.data;
    if (!isPlainObject(data) || data.mark !== BRIDGE_MARK || data.channel !== channel) return;
    if (data.dir === 'res') {
      if (!Number.isInteger(data.id)) return;
      const item = pending.get(data.id);
      if (!item) return;
      const parsed = parseResponse(data, channel, item.method);
      pending.delete(data.id);
      clearTimeout(item.timer);
      if (!parsed.ok) {
        item.reject(new Error(parsed.error || 'Некорректный ответ'));
        return;
      }
      if (parsed.value.ok) item.resolve(parsed.value.result);
      else item.reject(new Error(parsed.value.error));
      return;
    }
    if (data.dir === 'evt') {
      const parsed = parseEvent(data);
      if (!parsed.ok || parsed.value.channel !== channel) return;
      for (const fn of eventListeners) {
        try {
          fn(parsed.value.event, parsed.value.data);
        } catch {
          /* подписчик события не должен ломать мост */
        }
      }
    }
  }

  win.addEventListener('message', onMessage);

  /**
   * @param {string} method
   * @param {any} [params]
   * @param {{timeout?: number}} [opts]
   */
  function request(method, params = {}, opts = {}) {
    if (closed) return Promise.reject(new Error('Мост Yunex закрыт'));
    const id = nextId++;
    const checked = validateOutgoingRequest({
      mark: BRIDGE_MARK,
      channel,
      dir: 'req',
      id,
      method,
      params,
    });
    if (!checked.ok) return Promise.reject(new Error(checked.error));
    const ttl = Math.max(100, Number(opts.timeout) || requestTimeout(method));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Служба Yunex не отвечает. Обновите страницу.'));
      }, ttl);
      pending.set(id, { resolve, reject, timer, method });
      try {
        win.postMessage(checked.value, origin);
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(toError(e));
      }
    });
  }

  function onEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    eventListeners.add(fn);
    return () => eventListeners.delete(fn);
  }

  function close() {
    if (closed) return;
    closed = true;
    win.removeEventListener('message', onMessage);
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('Мост Yunex закрыт'));
    }
    pending.clear();
    eventListeners.clear();
  }

  return { channel, request, onEvent, close };
}

/**
 * @param {{win?: any, origin?: string, handler: (method: string, params: any) => any}} options
 */
export function createBridgeServer(options) {
  const win = options.win ?? globalThis;
  const origin = options.origin ?? win.location?.origin;
  if (!origin) throw new Error('Не удалось определить origin страницы');
  const handler = options.handler;
  if (typeof handler !== 'function') throw new Error('Нужен обработчик запросов моста');
  let channel = null;
  let closed = false;

  function post(message) {
    try {
      win.postMessage(message, origin);
      return true;
    } catch {
      return false;
    }
  }

  function respond(req, ok, payload) {
    if (closed) return;
    const message = { mark: BRIDGE_MARK, channel: req.channel, dir: 'res', id: req.id, ok };
    if (ok) message.result = payload === undefined ? null : payload;
    else message.error = String(payload?.message || payload || 'Ошибка моста').slice(0, 300);
    if (post(message)) return;
    if (ok) {
      post({
        mark: BRIDGE_MARK,
        channel: req.channel,
        dir: 'res',
        id: req.id,
        ok: false,
        error: 'Ответ Yunex не сериализуется',
      });
    }
  }

  function onMessage(event) {
    if (closed || !event || event.source !== win || event.origin !== origin) return;
    const parsed = parseRequest(event.data);
    if (!parsed.ok) {
      // Отвечаем только на конверт с уже известным (или первым hello-) каналом.
      const reply = parsed.reply;
      if (reply && (channel === null || reply.channel === channel)) {
        respond(reply, false, parsed.error);
      }
      return;
    }
    const req = parsed.value;
    if (req.method === 'hello') {
      // Канал привязывается один раз за загрузку страницы: посторонний скрипт
      // не может перехватить уже установленное соединение новым hello.
      if (channel === null) channel = req.channel;
      else if (req.channel !== channel) return;
    } else if (req.channel !== channel) {
      return;
    }
    let result;
    try {
      result = handler(req.method, req.params);
    } catch (e) {
      respond(req, false, e);
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then(
        (value) => respond(req, true, value),
        (e) => respond(req, false, e),
      );
    } else {
      respond(req, true, result);
    }
  }

  win.addEventListener('message', onMessage);

  /**
   * @param {string} event
   * @param {any} data
   */
  function emit(event, data) {
    if (closed || !channel) return false;
    const checked = validateOutgoingEvent({
      mark: BRIDGE_MARK,
      channel,
      dir: 'evt',
      event,
      data,
    });
    return checked.ok ? post(checked.value) : false;
  }

  function close() {
    if (closed) return;
    closed = true;
    channel = null;
    win.removeEventListener('message', onMessage);
  }

  return {
    emit,
    close,
    isConnected: () => !closed && channel !== null,
    channel: () => channel,
  };
}
