// @ts-check
'use strict';
/* Проверка версии приложения по последнему релизу GitHub. */

const UPDATE_URL = 'https://api.github.com/repos/mlotov/yunex/releases/latest';
const RELEASES_URL = 'https://github.com/mlotov/yunex/releases';

/**
 * Сравнение версий вида 1.2.3 (префикс v и prerelease игнорируются).
 * @param {string} a
 * @param {string} b
 * @returns {number} 1, если a > b; -1, если a < b; 0 — равны
 */
function compareVersions(a, b) {
  const norm = (value) =>
    String(value)
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const pa = norm(a);
  const pb = norm(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * Последний опубликованный релиз.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 * @returns {Promise<{version: string, tag: string, url: string, name: string}>}
 */
async function fetchLatestRelease(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const res = await fetchImpl(UPDATE_URL, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Yunex',
    },
    signal: AbortSignal.timeout(options.timeoutMs || 10000),
  });
  if (!res.ok) throw new Error('GitHub ответил HTTP ' + res.status);
  const data = await res.json();
  const tag = String(data?.tag_name || '');
  const version = tag.replace(/^v/i, '');
  if (!version) throw new Error('в релизе нет tag_name');
  return {
    version,
    tag,
    url: String(data?.html_url || RELEASES_URL),
    name: String(data?.name || tag),
  };
}

module.exports = { compareVersions, fetchLatestRelease, UPDATE_URL, RELEASES_URL };
