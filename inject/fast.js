/* Быстрое зеркало GitHub для аудио.
 *
 * Прямой raw.githubusercontent.com в ряде сетей отдаёт первые байты десятки
 * секунд, поэтому плееру можно подставлять сторонний GitHub-прокси. Он видит
 * IP и ID треков, поэтому режим выключен по умолчанию (settings.mirrors) и
 * включается пользователем осознанно.
 */

const RAW =
  /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/;
const TTL = 30 * 60 * 1000;
const FAIL_TTL = 5 * 60 * 1000;
const PREWARM_BYTES = 256 * 1024;
const PREWARM_TTL = 10 * 60 * 1000;
const PREWARM_TIMEOUT = 4000;

function parts(raw) {
  const m = RAW.exec(raw);
  if (!m) return null;
  return { owner: m[1], repo: m[2], branch: m[3], path: m[4] };
}

const CANDIDATES = [
  { name: 'gh-proxy.com', build: (raw) => 'https://gh-proxy.com/' + raw },
  { name: 'gh-proxy.org', build: (raw) => 'https://gh-proxy.org/' + raw },
  { name: 'ghfast.top', build: (raw) => 'https://ghfast.top/' + raw },
  {
    name: 'jsdelivr',
    build: (raw) => {
      const p = parts(raw);
      return p
        ? `https://testingcf.jsdelivr.net/gh/${p.owner}/${p.repo}@${p.branch}/${p.path}`
        : null;
    },
  },
];

/**
 * @param {{settings: {all: () => {mirrors?: boolean}}, fetchImpl?: typeof fetch,
 *   now?: () => number}} options
 */
export function createFast(options) {
  const settings = options.settings;
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const now = options.now ?? Date.now;

  let chosen = null;
  let picking = null;
  let lastRaw = '';
  let failedUntil = 0;
  const warmed = new Map();
  const warming = new Set();

  function mirrorsEnabled() {
    return settings.all().mirrors === true;
  }

  /**
   * Зеркало годится только если реально поддерживает Range (206) и отдаёт
   * аудио, а не HTML-страницу прокси. Тело не читаем: при 200 это был бы
   * весь файл, а перемотка потом качала бы трек заново.
   */
  async function probe(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetchImpl(url, {
        headers: { Range: 'bytes=0-1' },
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      const audio =
        !type || type.startsWith('audio/') || type.startsWith('application/octet-stream');
      const ok = res.status === 206 && audio;
      ctrl.abort();
      return ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function pick(raw) {
    // Проверяем зеркала параллельно: раньше первый же мёртвый прокси съедал
    // свой таймаут, и старт трека ждал сумму таймаутов (до ~4 с).
    // Побеждает первый ответивший — для старта важнее скорость, чем порядок.
    const attempts = [];
    for (const candidate of CANDIDATES) {
      const url = candidate.build(raw);
      if (!url) continue;
      const ms = candidate.name === 'jsdelivr' ? 1500 : 900;
      attempts.push(
        probe(url, ms).then((ok) => {
          if (ok) return candidate;
          throw new Error(candidate.name);
        }),
      );
    }
    if (!attempts.length) {
      failedUntil = now() + FAIL_TTL;
      chosen = null;
      return null;
    }
    try {
      const candidate = await Promise.any(attempts);
      chosen = { name: candidate.name, build: candidate.build, until: now() + TTL };
      failedUntil = 0;
      return chosen;
    } catch {
      // Все зеркала не подошли: старое (даже истёкшее) зеркало не возвращаем.
      chosen = null;
      failedUntil = now() + FAIL_TTL;
      return null;
    }
  }

  async function resolve(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return raw;
    lastRaw = raw;
    if (!mirrorsEnabled()) return raw;
    if (chosen) {
      if (now() < chosen.until) {
        const url = chosen.build(raw);
        if (url) return url;
      }
      // TTL истёк — зеркало больше не используем, даже если новая проба
      // не удалась: в этом же вызове вернётся прямой raw.
      chosen = null;
    }
    if (now() < failedUntil) return raw;
    if (!picking) {
      picking = pick(raw).finally(() => {
        picking = null;
      });
    }
    await picking;
    if (chosen && now() < chosen.until) {
      const url = chosen.build(raw);
      if (url) return url;
    }
    return raw;
  }

  async function prefetch(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PREWARM_TIMEOUT);
    try {
      const res = await fetchImpl(url, {
        headers: { Range: `bytes=0-${PREWARM_BYTES - 1}` },
        signal: ctrl.signal,
        cache: 'default',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      const length = Number(res.headers?.get?.('content-length') || 0);
      // Зеркало проигнорировало Range и шлёт весь файл: не качаем его целиком,
      // прогрев соединения заголовков уже достаточно.
      if (length > PREWARM_BYTES) {
        ctrl.abort();
        return false;
      }
      // Отрезок читаем до конца: браузер кладёт его в HTTP-кеш, и медиаэлемент
      // потом не ждёт эти же байты повторно.
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        let read = 0;
        try {
          while (read < PREWARM_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            read += value?.length || 0;
          }
        } catch {
          /* отрезок не нужен целиком */
        } finally {
          try {
            await reader.cancel();
          } catch {
            /* тело уже закрыто */
          }
        }
      } else if (length > 0) {
        // Без reader читаем тело только при известной длине в пределах
        // отрезка (выше она уже отсечена): неизвестная длина при чанкованной
        // раздаче могла бы скачать файл целиком.
        try {
          await res.arrayBuffer();
        } catch {
          /* отрезок не нужен целиком */
        }
      } else {
        ctrl.abort();
      }
      if (res.status === 206 || res.status === 200) {
        warmed.set(url, now() + PREWARM_TTL);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      warming.delete(url);
    }
  }

  /**
   * Греет соединение и первые байты трека в фоне, чтобы DNS/TLS/TTFB не
   * ложились на клик пользователя. Повторные вызовы в пределах PREWARM_TTL
   * и параллельные дубли не качают отрезок заново.
   */
  async function prewarm(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return false;
    let url;
    try {
      url = await resolve(raw);
    } catch {
      return false;
    }
    if (!url) return false;
    if ((warmed.get(url) || 0) > now() || warming.has(url)) return true;
    warming.add(url);
    return prefetch(url);
  }

  function warm(raw) {
    // Стартовая прогревка при загрузке страницы: выбор зеркала + первые
    // байты трека из базы, чтобы первый клик не ждал ни того, ни другого.
    return prewarm(raw)
      .then(() => resolve(raw))
      .catch(() => raw);
  }

  /** Ошибка загрузки аудио: следующий трек выберет зеркало заново. */
  function invalidate() {
    chosen = null;
    warmed.clear();
  }

  /**
   * Одиночная Range-проба: true — аудио; false — подтверждённый 404/410;
   * null — всё неопределённое (HTML/неизвестный MIME, сеть, таймаут, 403/429/5xx).
   */
  async function probeAlive(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetchImpl(url, {
        headers: { Range: 'bytes=0-1' },
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      const status = res.status;
      const type = String(res.headers?.get?.('content-type') || '')
        .trim()
        .toLowerCase();
      try {
        ctrl.abort();
      } catch {
        /* уже завершено */
      }
      if (status === 404 || status === 410) return false;
      if (status === 200 || status === 206) {
        const audio =
          !type || type.startsWith('audio/') || type.startsWith('application/octet-stream');
        return audio ? true : null;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Проверка живости источника без чтения тела: Range-запрос на 2 байта.
   * Возвращает true/false только при определённом ответе (404/410 — мёртв;
   * 200/206 с аудио — жив), при HTML/неизвестном MIME, сетевых проблемах и
   * прочих статусах — null: временный сбой сети не должен помечать запись
   * недоступной. Если использовалось зеркало и его проба не подтвердила
   * жизнь, проверяем прямой raw — ошибка зеркала не порочит источник.
   * @param {string} raw
   */
  async function alive(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return null;
    let url;
    try {
      url = await resolve(raw);
    } catch {
      return null;
    }
    if (!url) return null;
    const first = await probeAlive(url);
    if (url !== raw && first !== true) {
      if (chosen) {
        try {
          if (chosen.build(raw) === url) chosen = null;
        } catch {
          chosen = null;
        }
      }
      return probeAlive(raw);
    }
    return first;
  }

  function status() {
    return {
      enabled: mirrorsEnabled(),
      mirror: chosen ? chosen.name : null,
      until: chosen ? chosen.until : 0,
      raw: lastRaw,
      warmed: warmed.size,
    };
  }

  return { resolve, warm, prewarm, alive, status, invalidate };
}
