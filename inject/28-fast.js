/* YMU fast: играет восстановленные треки через быстрый CDN/прокси GitHub.
   Прямой raw.githubusercontent.com часто отдаёт первые байты десятки секунд,
   поэтому плееру подставляется зеркало с поддержкой Range. */
(() => {
  'use strict';
  const Y = globalThis.__YMU;
  if (!Y || Y.fast) return;

  const RAW = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/;
  const TTL = 30 * 60 * 1000;

  function parts(raw) {
    const m = RAW.exec(raw);
    if (!m) return null;
    return { owner: m[1], repo: m[2], branch: m[3], path: m[4] };
  }

  const CANDIDATES = [
    {
      name: 'gh-proxy.com',
      build: (raw) => 'https://gh-proxy.com/' + raw
    },
    {
      name: 'gh-proxy.org',
      build: (raw) => 'https://gh-proxy.org/' + raw
    },
    {
      name: 'ghfast.top',
      build: (raw) => 'https://ghfast.top/' + raw
    },
    {
      name: 'jsdelivr',
      build: (raw) => {
        const p = parts(raw);
        return p ? `https://testingcf.jsdelivr.net/gh/${p.owner}/${p.repo}@${p.branch}/${p.path}` : null;
      }
    }
  ];

  const FAIL_TTL = 5 * 60 * 1000;
  let chosen = null;
  let picking = null;
  let lastRaw = '';
  let failedUntil = 0;

  // Зеркало годится только если реально поддерживает Range (ответ 206).
  // Раньше принимался и ответ 200: зеркало, игнорирующее Range, отдавало файл
  // целиком, проба тянула мегабайты, а перемотка потом перекачивала трек заново.
  async function probe(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, {
        headers: { Range: 'bytes=0-1' },
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
      const ok = res.status === 206;
      ctrl.abort(); // тело не читаем: при 206 это 2 байта, при 200 не даём качать файл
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
        chosen = { name: candidate.name, build: candidate.build, until: Date.now() + TTL };
        failedUntil = 0;
        return chosen;
      }
    }
    failedUntil = Date.now() + FAIL_TTL;
    return null;
  }

  async function resolve(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return raw;
    lastRaw = raw;
    if (chosen && Date.now() < chosen.until) {
      const url = chosen.build(raw);
      if (url) return url;
    }
    if (Date.now() < failedUntil) return raw; // зеркал нет: играем напрямую, не перепроверяем
    if (!picking) {
      picking = pick(raw).finally(() => { picking = null; });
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

  // Фонового опроса зеркала нет: раньше раз в 4 минуты в простое уходил запрос
  // к аудиофайлу через стороннее зеркало. Теперь зеркало проверяется только
  // при воспроизведении, а при ошибке медиа-элемента сбрасывается (invalidate).
  function invalidate() { chosen = null; }

  function status() {
    return {
      enabled: true,
      mirror: chosen ? chosen.name : null,
      until: chosen ? chosen.until : 0,
      raw: lastRaw
    };
  }

  Y.fast = { resolve, warm, status, invalidate };
})();
