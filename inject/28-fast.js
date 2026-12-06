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

  let chosen = null;
  let picking = null;
  let lastRaw = '';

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
      if (!res.ok && res.status !== 206) return false;
      try {
        const reader = res.body && res.body.getReader();
        if (reader) {
          await reader.read();
          try { await reader.cancel(); } catch {}
        }
      } catch {}
      return true;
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
        return chosen;
      }
    }
    return null;
  }

  async function resolve(raw) {
    if (typeof raw !== 'string' || !RAW.test(raw)) return raw;
    lastRaw = raw;
    if (chosen && Date.now() < chosen.until) {
      const url = chosen.build(raw);
      if (url) return url;
    }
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

  // Если выбранное зеркало перестало отвечать, через несколько минут
  // возвращаемся к выбору заново, а не ждём истечения TTL.
  setInterval(async () => {
    if (!chosen || !lastRaw) return;
    const url = chosen.build(lastRaw);
    if (!url) { chosen = null; return; }
    if (!(await probe(url, 3000))) chosen = null;
  }, 4 * 60 * 1000);

  function status() {
    return {
      enabled: true,
      mirror: chosen ? chosen.name : null,
      until: chosen ? chosen.until : 0,
      raw: lastRaw
    };
  }

  Y.fast = { resolve, warm, status };
})();
