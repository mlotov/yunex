/* Heartbeat: страница сама снимает UI Yunex, если процесс приложения
 * завершился жёстко (снятие задачи, краш) и штатная очистка не выполнилась.
 *
 * Порт сервера приходит префиксом инжектора (`window.__YUNEX_HB_PORT__`).
 * Токен запуска (`__YUNEX_HB_TOKEN__`) шлётся первым сообщением
 * `auth:<token>`: без авторизации сервер не отвечает на ping и не
 * принимает отчёты — порт может просканировать любой локальный процесс.
 * Логика fail-open: пока первое соединение не установилось ни разу,
 * реакция на обрывы отключена — если среда запрещает ws://127.0.0.1,
 * бандл просто не получает heartbeat и работает как раньше. После
 * успешного соединения три подряд потери ответа (страница видима)
 * означают, что Yunex мёртв, и UI снимается.
 */

/**
 * @param {any} Y публичный фасад бандла (нужен unmount)
 * @param {{port?: number, token?: string, WebSocketImpl?: typeof WebSocket}} [options]
 * @returns {() => void} стоп-функция для штатной выгрузки
 */
export function startHeartbeat(Y, options = {}) {
  const port = options.port ?? globalThis.__YUNEX_HB_PORT__;
  if (!port) return () => {};
  const token = options.token ?? globalThis.__YUNEX_HB_TOKEN__ ?? '';
  const WSImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const isDocHidden = () => {
    try {
      return !!globalThis.document?.hidden;
    } catch {
      return false;
    }
  };

  let stopped = false;
  let everConnected = false;
  let misses = 0;
  let ws = null;
  let tickTimer = 0;
  let pongTimer = 0;

  function schedule(delay) {
    if (stopped) return;
    globalThis.clearTimeout(tickTimer);
    tickTimer = globalThis.setTimeout(tick, delay ?? 5000);
  }

  function stop() {
    stopped = true;
    globalThis.clearTimeout(tickTimer);
    globalThis.clearTimeout(pongTimer);
    try {
      ws?.close();
    } catch {
      /* уже закрыт */
    }
    ws = null;
  }

  function onMiss() {
    globalThis.clearTimeout(pongTimer);
    if (!everConnected) {
      schedule(5000);
      return;
    }
    // В фоне таймеры троттлятся и ответы опаздывают штатно: промахи
    // не считаем, но переподключение продолжаем (tick ниже).
    if (isDocHidden()) {
      schedule(5000);
      return;
    }
    misses += 1;
    if (misses >= 3) {
      stop();
      try {
        Y?.unmount?.();
      } catch {
        /* страница уже без нас */
      }
      return;
    }
    schedule(2000);
  }

  function tick() {
    if (stopped) return;
    if (!ws || ws.readyState === WSImpl.CLOSED || ws.readyState === WSImpl.CLOSING) {
      try {
        ws = new WSImpl(`ws://127.0.0.1:${port}`);
      } catch {
        onMiss();
        return;
      }
      ws.onopen = () => {
        everConnected = true;
        misses = 0;
        globalThis.clearTimeout(pongTimer);
        try {
          if (token) ws?.send(`auth:${token}`);
        } catch {
          /* авторизация не удалась — ping всё равно получит отказ */
        }
        schedule(100);
      };
      ws.onmessage = (event) => {
        if (String(event.data) === 'pong') {
          misses = 0;
          globalThis.clearTimeout(pongTimer);
          schedule(5000);
        }
      };
      ws.onclose = () => {
        ws = null;
        if (!stopped) onMiss();
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          /* уже закрыт */
        }
      };
      schedule(5000);
      return;
    }
    if (ws.readyState === WSImpl.OPEN) {
      // Подключение в фоне держим (иначе everConnected не встанет, пока
      // окно не сфокусируют), но ping не шлём: pong всё равно опоздает.
      if (isDocHidden()) {
        schedule(5000);
        return;
      }
      try {
        ws.send('ping');
      } catch {
        onMiss();
        return;
      }
      globalThis.clearTimeout(pongTimer);
      pongTimer = globalThis.setTimeout(() => {
        if (!document.hidden) onMiss();
        else schedule(3000);
      }, 3000);
      return;
    }
    // CONNECTING: события open/error сами разведут состояние; сторожевой
    // таймер страхует от зависшего соединения.
    schedule(5000);
  }

  schedule(1000);
  return stop;
}
