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
    for (const candidate of CANDIDATES) {
      const url = candidate.build(raw);
      if (!url) continue;
      // gh-прокси проверяем коротко: обычно отвечает за 50-300 мс.
      if (await probe(url, candidate.name === 'jsdelivr' ? 1500 : 900)) {
        chosen = { name: candidate.name, build: candidate.build, until: now() + TTL };
        failedUntil = 0;
        return chosen;
      }
    }
    failedUntil = now() + FAIL_TTL;
    return null;
  }

  async function resolve(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return raw;
    lastRaw = raw;
    if (!mirrorsEnabled()) return raw;
    if (chosen && now() < chosen.until) {
      const url = chosen.build(raw);
      if (url) return url;
    }
    if (now() < failedUntil) return raw;
    if (!picking) {
      picking = pick(raw).finally(() => {
        picking = null;
      });
    }
    await picking;
    if (chosen) {
      const url = chosen.build(raw);
      if (url) return url;
    }
    return raw;
  }

  function warm(raw) {
    return resolve(raw).catch(() => raw);
  }

  /** Ошибка загрузки аудио: следующий трек выберет зеркало заново. */
  function invalidate() {
    chosen = null;
  }

  function status() {
    return {
      enabled: mirrorsEnabled(),
      mirror: chosen ? chosen.name : null,
      until: chosen ? chosen.until : 0,
      raw: lastRaw,
    };
  }

  return { resolve, warm, status, invalidate };
}
