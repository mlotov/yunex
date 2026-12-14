/* Yandex-Music-UnCensored core — pure, dependency-free utilities.
 *
 * ES-модуль без побочных эффектов: используется и в бандле страницы, и в тестах.
 * Правила валидации (`allowedUrl`, `projectCatalog`) менять нельзя — это граница
 * безопасности: в плеер попадают только URL из белого списка.
 */
'use strict';

const HOSTS = new Set(['raw.githubusercontent.com']);
const ROOT = /^\/(?:Hazzz895\/FckCensorData|fcensor-data\/FkCensorData(?:_0[1-9]|_[1-9][0-9])?)\//;
const AUDIO =
  /^\/(?:Hazzz895\/FckCensorData|fcensor-data\/FkCensorData_(?:0[1-9]|[1-9][0-9]))\/(?:refs\/heads\/)?main\/tracks\/\d{1,20}$/;
const EXTRA_AUDIO =
  /^\/(?:seuyh\/FckCensorDataAdditional|kotzillac\/FckCensorData|d1343243423234\/FckCensorData|S4YN3X\/FkCensorData|artikl95-source\/FckCensorData)\/(?:refs\/heads\/)?main\/tracks\/\d{1,20}$/;
const PROJECT_BASE = 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/';
const PROJECT_FILES = /^(?:index\.json|catalog\.json|tracks\/[0-9]{1,20}(?:\.mp3)?)$/;
const PROJECT_AUDIO = /^tracks\/[0-9]{1,20}(?:\.mp3)?$/;

const synthetic = (id) => /^6000000\d{8}$/.test(String(id));
const id = (v) => /^(\d{1,20})(?::\d{1,20})?$/.exec(String(v ?? ''))?.[1] || '';

function projectUrl(value, pattern = PROJECT_FILES) {
  // The own repository must use a literal, canonical URL, not a normalized alias.
  try {
    return (
      typeof value === 'string' &&
      value.startsWith(PROJECT_BASE) &&
      new URL(value).href === value &&
      pattern.test(value.slice(PROJECT_BASE.length))
    );
  } catch {
    return false;
  }
}

function allowedUrl(value) {
  try {
    if (projectUrl(value)) return value;
    const u = new URL(value);
    return u.protocol === 'https:' &&
      HOSTS.has(u.hostname) &&
      !u.username &&
      !u.password &&
      !u.port &&
      (ROOT.test(u.pathname) || EXTRA_AUDIO.test(u.pathname))
      ? u.href
      : null;
  } catch {
    return null;
  }
}

function legacyAudioUrl(value) {
  try {
    const u = allowedUrl(value);
    if (!u) return false;
    const p = new URL(u);
    return (AUDIO.test(p.pathname) || EXTRA_AUDIO.test(p.pathname)) && !p.search && !p.hash;
  } catch {
    return false;
  }
}

function audioUrl(value) {
  return projectUrl(value, PROJECT_AUDIO) || legacyAudioUrl(value);
}

function catalog(value) {
  const map = new Map();
  const tracks = value?.tracks;
  if (!tracks || typeof tracks !== 'object' || Array.isArray(tracks)) return map;
  for (const [k, v] of Object.entries(tracks)) {
    const key = id(k);
    const url = allowedUrl(typeof v === 'string' ? v : v?.url);
    if (key && url && legacyAudioUrl(url) && map.size < 30000) map.set(key, url);
  }
  return map;
}

function cleanText(v) {
  return typeof v === 'string'
    ? v
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 320)
    : '';
}

function artists(v) {
  return cleanText(
    Array.isArray(v)
      ? v
          .map((x) => (typeof x === 'string' ? x : x?.name))
          .filter(Boolean)
          .join(', ')
      : v,
  );
}

function duration(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 24 * 60 * 60 * 1000 ? Math.round(n) : 0;
}

function record(key, url, meta = {}, d) {
  return {
    id: key,
    url,
    title: cleanText(meta.title),
    artists: artists(meta.artists),
    durationMs: duration(d ?? meta.durationMs),
    synthetic: synthetic(key),
  };
}

const PROJECT_SOURCES = new Map([
  ['legacy', 'https://github.com/Hazzz895/FckCensorData'],
  ['v2', 'https://github.com/fcensor-data/FkCensorData'],
]);
const PROJECT_RIGHTS = new Set([
  'artist_permission',
  'rightsholder_permission',
  'permissive_license',
  'public_domain',
]);
const MAX_TRACKS = 30000;

const numericId = (v) => typeof v === 'string' && /^[0-9]{1,20}$/.test(v) && v === v.trim();
const version = (v) =>
  typeof v === 'string' &&
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(v) &&
  v === v.trim();
const fields = (v, keys) =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
const count = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_TRACKS;
const requireProject = (ok, message) => {
  if (!ok) throw Error('Неверные данные проекта: ' + message);
};

function projectIndex(value) {
  requireProject(
    fields(value, ['project', 'schemaVersion', 'version', 'counts', 'sources', 'tracks']) &&
      value.project === 'Yandex-Music-UnCensored-Data' &&
      value.schemaVersion === 1 &&
      version(value.version),
    'формат индекса',
  );
  requireProject(Array.isArray(value.tracks) && value.tracks.length <= MAX_TRACKS, 'число ID');
  requireProject(
    Array.isArray(value.sources) && value.sources.length === PROJECT_SOURCES.size,
    'источники',
  );
  const sources = new Map();
  for (const s of value.sources) {
    requireProject(
      fields(s, ['key', 'repository', 'count']) &&
        PROJECT_SOURCES.has(s.key) &&
        PROJECT_SOURCES.get(s.key) === s.repository &&
        !sources.has(s.key) &&
        count(s.count) &&
        s.count > 0,
      'описание источника',
    );
    sources.set(s.key, { declared: s.count, actual: 0 });
  }
  const ids = new Set();
  let localCount = 0;
  let overlap = 0;
  for (const t of value.tracks) {
    requireProject(
      fields(t, ['id', 'kind', 'status', 'sources']) &&
        numericId(t.id) &&
        !ids.has(t.id) &&
        t.status === 'pending_review',
      'ID или статус',
    );
    const local = synthetic(t.id);
    requireProject(t.kind === (local ? 'local_synthetic' : 'yandex_candidate'), 'тип ID');
    requireProject(
      Array.isArray(t.sources) &&
        t.sources.length >= 1 &&
        t.sources.length <= sources.size &&
        new Set(t.sources).size === t.sources.length &&
        t.sources.every((s) => sources.has(s)),
      'источники ID',
    );
    ids.add(t.id);
    if (local) localCount++;
    if (t.sources.length > 1) overlap++;
    for (const s of t.sources) sources.get(s).actual++;
  }
  for (const s of sources.values()) requireProject(s.declared === s.actual, 'счётчик источника');
  const expected = {
    unique: ids.size,
    overlap,
    local_synthetic: localCount,
    yandex_candidates: ids.size - localCount,
    unverified: ids.size,
  };
  requireProject(
    fields(value.counts, Object.keys(expected)) &&
      Object.entries(expected).every(([k, n]) => value.counts[k] === n),
    'счётчик индекса',
  );
  return { version: value.version, ids, count: ids.size, localCount };
}

const metadataText = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 320 &&
  v === v.trim() &&
  !/[\u0000-\u001f\u007f]/.test(v);

function evidenceUrl(value) {
  try {
    if (
      typeof value !== 'string' ||
      value.length > 2048 ||
      /[^\x21-\x7e]|\\/.test(value) ||
      /[?#]/.test(value)
    )
      return false;
    const authority = /^https:\/\/([^/]+)/i.exec(value)?.[1];
    if (!authority || /[:@]/.test(authority)) return false;
    const u = new URL(value);
    const hostname = u.hostname.replace(/\.$/, '');
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}$/.test(hostname) &&
      !/\.(?:local|internal|localhost|test|invalid)$/.test(hostname)
    );
  } catch {
    return false;
  }
}

function verifiedDate(v) {
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    v !== v.trim() ||
    v.startsWith('0000')
  )
    return false;
  const d = new Date(v + 'T00:00:00.000Z');
  return (
    Number.isFinite(d.getTime()) &&
    d.toISOString().slice(0, 10) === v &&
    v <= new Date().toISOString().slice(0, 10)
  );
}

function projectCatalog(value) {
  requireProject(
    fields(value, ['schemaVersion', 'version', 'count', 'tracks']) &&
      value.schemaVersion === 1 &&
      version(value.version) &&
      count(value.count) &&
      Array.isArray(value.tracks) &&
      value.tracks.length === value.count,
    'формат каталога',
  );
  const out = new Map();
  for (const t of value.tracks) {
    requireProject(
      fields(t, ['id', 'title', 'artists', 'durationMs', 'status', 'url', 'provenance']) &&
        numericId(t.id) &&
        !out.has(t.id) &&
        t.status === 'verified',
      'непроверенный или повторный ID',
    );
    requireProject(
      metadataText(t.title) &&
        metadataText(t.artists) &&
        Number.isSafeInteger(t.durationMs) &&
        t.durationMs > 0 &&
        t.durationMs <= 86400000,
      'метаданные',
    );
    requireProject(
      projectUrl(t.url, PROJECT_AUDIO) &&
        (t.url === PROJECT_BASE + 'tracks/' + t.id ||
          t.url === PROJECT_BASE + 'tracks/' + t.id + '.mp3'),
      'источник аудио',
    );
    const p = t.provenance;
    requireProject(
      fields(p, ['basis', 'evidenceUrl', 'verifiedAt']) &&
        PROJECT_RIGHTS.has(p.basis) &&
        evidenceUrl(p.evidenceUrl) &&
        verifiedDate(p.verifiedAt),
      'подтверждение прав',
    );
    out.set(t.id, record(t.id, t.url, t));
  }
  return out;
}

function v2Catalog(value) {
  const map = new Map();
  if (!Array.isArray(value?.sources)) return map;
  for (const src of value.sources.slice(0, 200)) {
    if (!src || !Array.isArray(src.tracksStorages)) continue;
    const meta = src.tracks && typeof src.tracks === 'object' ? src.tracks : {};

    function add(rawId, rawTarget, store, ms) {
      const k = id(rawId);
      const target = id(rawTarget);
      if (!k || !target || (map.size >= 30000 && !map.has(k))) return;
      if (
        typeof store.urlTemplate !== 'string' ||
        (store.urlTemplate.match(/%%/g) || []).length !== 1
      )
        return;
      let url = store.urlTemplate.replace('%%', target);
      if (!/^https:\/\//.test(url)) url = 'https://' + url;
      if (!legacyAudioUrl(url)) return;
      const old = map.get(k);
      const own = record(k, allowedUrl(url), meta[k] || {}, ms);
      map.set(k, {
        ...own,
        title: own.title || old?.title || '',
        artists: own.artists || old?.artists || '',
        durationMs: own.durationMs || old?.durationMs || 0,
      });
    }

    for (const store of src.tracksStorages.slice(0, 512)) {
      if (!store || typeof store !== 'object') continue;
      if (Array.isArray(store.trackIds))
        for (const item of store.trackIds) {
          const key = typeof item === 'object' && item ? item.id : item;
          add(key, key, store, item?.durationMs);
        }
      if (store.tracks && typeof store.tracks === 'object' && !Array.isArray(store.tracks))
        for (const [k, v] of Object.entries(store.tracks)) {
          const target = typeof v === 'object' && v ? v.id : v;
          add(k, target, store, v?.durationMs);
        }
    }
  }
  return map;
}

function decodedText(v) {
  return cleanText(
    v
      .replace(/\\([\\[\]()*_|`])/g, '$1')
      .replace(
        /&(?:amp|lt|gt|quot|apos|#39);/g,
        (x) =>
          ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" })[
            x
          ],
      ),
  );
}

function markdownNames(body) {
  const map = new Map();
  if (typeof body !== 'string') return map;
  for (const line of body.split('\n')) {
    if (!line.startsWith('|')) continue;
    const track = /\[([^\n]*?)\]\(https:\/\/music\.yandex\.ru\/track\/(\d{1,20})\)/.exec(line);
    if (!track) continue;
    // Track link is confined to its own table cell; image markdown is not a title.
    const title = decodedText(track[1].split('|').at(-1).trim());
    const performers = [
      ...line
        .slice(track.index + track[0].length)
        .matchAll(/\[([^\n]*?)\]\(https:\/\/music\.yandex\.ru\/artist\/\d{1,20}\)/g),
    ].map((x) => decodedText(x[1]));
    if (title) map.set(track[2], { title, artists: artists(performers) });
  }
  for (const row of body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const track =
      /<a\s+href="https:\/\/music\.yandex\.ru\/track\/(\d{1,20})"[^>]*>([^<]+)<\/a>/i.exec(row[1]);
    if (!track) continue;
    const performers = [
      ...row[1].matchAll(
        /<a\s+href="https:\/\/music\.yandex\.ru\/artist\/\d{1,20}"[^>]*>([^<]+)<\/a>/gi,
      ),
    ].map((x) => decodedText(x[1]));
    const title = decodedText(track[2]);
    if (title && !map.has(track[1])) map.set(track[1], { title, artists: artists(performers) });
  }
  return map;
}

function mergeCatalog(legacy, v2, names = new Map(), extras = new Map()) {
  const out = new Map();
  for (const [key, value] of legacy) {
    const data = typeof value === 'string' ? { url: value } : value;
    if (!audioUrl(data?.url)) continue;
    out.set(key, record(key, allowedUrl(data.url), data));
  }
  for (const [key, value] of v2) {
    if (!audioUrl(value?.url)) continue;
    const prev = out.get(key) || {};
    out.set(
      key,
      record(key, allowedUrl(value.url), {
        title: value.title || prev.title,
        artists: value.artists || prev.artists,
        durationMs: value.durationMs || prev.durationMs,
      }),
    );
  }
  for (const [key, value] of extras) {
    if (!out.has(key) && audioUrl(value?.url))
      out.set(key, record(key, allowedUrl(value.url), value));
  }
  for (const [key, value] of out) {
    const n = names.get(key) || extras.get(key);
    if (n)
      out.set(key, {
        ...value,
        title: value.title || cleanText(n.title),
        artists: value.artists || artists(n.artists),
      });
  }
  return out;
}

function searchNorm(v) {
  return String(v ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 320);
}

/* Транслитерация для поиска: запрос «miyagi» должен находить «Мияги»,
 * а «мияги» — запись с латинским названием. Работает по уже
 * нормализованной строке (lowercase, ё→е, пунктуация→пробелы). */
const LAT_DIGRAPHS = [
  ['shch', 'щ'],
  ['sch', 'щ'],
  ['sh', 'ш'],
  ['ch', 'ч'],
  ['zh', 'ж'],
  ['kh', 'х'],
  ['ts', 'ц'],
  ['ya', 'я'],
  ['yu', 'ю'],
  ['yo', 'е'],
  ['ye', 'е'],
  ['ja', 'я'],
  ['ju', 'ю'],
];
const LAT_SINGLE = {
  a: 'а',
  b: 'б',
  c: 'к',
  d: 'д',
  e: 'е',
  f: 'ф',
  g: 'г',
  h: 'х',
  i: 'и',
  j: 'й',
  k: 'к',
  l: 'л',
  m: 'м',
  n: 'н',
  o: 'о',
  p: 'п',
  q: 'к',
  r: 'р',
  s: 'с',
  t: 'т',
  u: 'у',
  v: 'в',
  w: 'в',
  x: 'кс',
  z: 'з',
};

function translitToCyr(v) {
  const s = searchNorm(v);
  return s
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      let out = '';
      for (let i = 0; i < word.length;) {
        const rest = word.slice(i);
        const pair = LAT_DIGRAPHS.find(([lat]) => rest.startsWith(lat));
        if (pair) {
          out += pair[1];
          i += pair[0].length;
          continue;
        }
        const ch = word[i];
        if (ch === 'y') {
          const prev = out[out.length - 1] || '';
          out += i === 0 || /[aeiouаеиоуыэюя]/.test(prev) ? 'й' : 'ы';
        } else {
          out += LAT_SINGLE[ch] ?? ch;
        }
        i += 1;
      }
      return out;
    })
    .join(' ');
}

const CYR_SINGLE = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ы: 'y',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

function translitToLat(v) {
  const s = searchNorm(v);
  let out = '';
  for (const ch of s) out += CYR_SINGLE[ch] ?? ch;
  return out.replace(/\s+/g, ' ').trim();
}

/** Расстояние Левенштейна с ранним выходом при превышении лимита. */
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length];
}

function searchIndex(records, query) {
  return searchPrepared(buildSearchIndex(records), query);
}

/**
 * Нормализованные поля для поиска считаются один раз при сборке каталога,
 * а не при каждом запросе. Альтернативные поля (`titleAlt`/`artistAlt`)
 * содержат транслитерации в обе стороны, чтобы латинский запрос находил
 * кириллические названия и наоборот.
 * @param {Array<{id:string,title?:string,artists?:string,synthetic?:boolean}>} records
 */
function buildSearchIndex(records) {
  return records.map((r) => {
    const title = searchNorm(r.title);
    const artist = searchNorm(r.artists);
    const titleAlt = [title, translitToCyr(title), translitToLat(title)].join(' ');
    const artistAlt = [artist, translitToCyr(artist), translitToLat(artist)].join(' ');
    return {
      r,
      title,
      artist,
      titleAlt,
      artistAlt,
      tokens: (titleAlt + ' ' + artistAlt).split(' ').filter(Boolean),
    };
  });
}

/** Поиск по заранее нормализованным записям (`buildSearchIndex`). */
function searchPrepared(items, query) {
  const q = searchNorm(query);
  const terms = q.split(' ').filter(Boolean);
  return items
    .map((item) => {
      const { r, title, artist } = item;
      if (!q) return r.synthetic && r.title ? { r, score: 1 } : null;
      if (r.id === q) return { r, score: 10000 };
      const titleAlt = item.titleAlt || title;
      const artistAlt = item.artistAlt || artist;
      const tokens = item.tokens || (titleAlt + ' ' + artistAlt).split(' ').filter(Boolean);
      let score =
        (title === q ? 1000 : title.startsWith(q) ? 300 : title.includes(q) ? 100 : 0) +
        (artist === q ? 180 : artist.includes(q) ? 70 : 0) +
        (r.synthetic ? 4 : 0);
      for (const term of terms) {
        if (title.includes(term)) {
          score += 10;
        } else if (artist.includes(term)) {
          score += 6;
        } else if (titleAlt.includes(term) || artistAlt.includes(term)) {
          score += 4;
        } else {
          const limit = term.length >= 7 ? 2 : term.length >= 4 ? 1 : 0;
          const fuzzy =
            limit > 0 && tokens.some((token) => editDistance(term, token, limit) <= limit);
          if (!fuzzy) return null;
          score += 1;
        }
      }
      return r.title ? { r, score } : null;
    })
    .filter(Boolean)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.r.title.localeCompare(b.r.title, 'ru') ||
        a.r.id.localeCompare(b.r.id),
    )
    .map((x) => x.r);
}

export {
  id,
  synthetic,
  allowedUrl,
  audioUrl,
  catalog,
  projectIndex,
  projectCatalog,
  v2Catalog,
  markdownNames,
  mergeCatalog,
  searchIndex,
  searchPrepared,
  buildSearchIndex,
  searchNorm,
  translitToCyr,
  translitToLat,
};
