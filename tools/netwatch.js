'use strict';
/* Показывает, КУДА уходит сетевой трафик страницы Яндекс Музыки (включая <audio>),
   с разбивкой по хостам и по минутам. Нужен запущенный клиент с отладочным портом
   (т.е. запущенный через Yunex).

   node tools/netwatch.js          — слушать до Ctrl+C
   node tools/netwatch.js 10       — слушать 10 минут и выйти

   Считаются реальные байты «по проводу» (encodedDataLength: после сжатия, с учётом
   оборванных загрузок). Трафик самой оболочки Electron и других процессов не виден. */
const { Cdp } = require('../launcher/cdp');
const { findAttachablePort, defaultDataDir } = require('../launcher/client');

const minutes = Number(process.argv[2]) || 0;
const reqs = new Map(); // requestId -> { host, url, range, status, bytes, type }
const byHost = new Map(); // host -> { bytes, count }
const byMinute = []; // [{ t, bytes }]
const top = []; // самые тяжёлые запросы
const startedAt = Date.now();
let finished = false;

const fmt = (n) =>
  n >= 1048576 ? (n / 1048576).toFixed(2) + ' МБ' : (n / 1024).toFixed(1) + ' КБ';
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return '(?)';
  }
};

function addBytes(rec, n) {
  if (!(n > 0)) return;
  rec.bytes += n;
  const h = byHost.get(rec.host) || { bytes: 0, count: 0 };
  h.bytes += n;
  byHost.set(rec.host, h);
  const m = Math.floor((Date.now() - startedAt) / 60000);
  byMinute[m] = byMinute[m] || { bytes: 0, reqs: 0 };
  byMinute[m].bytes += n;
}

function report(final) {
  const total = [...byHost.values()].reduce((a, h) => a + h.bytes, 0);
  const secs = Math.max(1, (Date.now() - startedAt) / 1000);
  const perHour = secs >= 60 ? ` (≈ ${fmt((total / secs) * 3600)}/час)` : '';
  console.log(
    `\n=== ${final ? 'ИТОГ' : 'промежуточно'}: ${fmt(total)} за ${(secs / 60).toFixed(1)} мин${perHour} ===`,
  );
  for (const [host, h] of [...byHost].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12))
    console.log(`  ${host.padEnd(38)} ${fmt(h.bytes).padStart(10)}  запросов: ${h.count}`);
  const t = [...top].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  if (t.length) {
    console.log('  Самые тяжёлые запросы:');
    for (const r of t)
      console.log(
        `    ${fmt(r.bytes).padStart(10)}  HTTP ${r.status || '—'}${r.range ? '  Range: ' + r.range : ''}  ${r.url.slice(0, 110)}`,
      );
  }
  const mins = byMinute.map((x, i) => `${i}:${fmt(x ? x.bytes : 0)}`);
  if (mins.length) console.log('  По минутам: ' + mins.slice(-10).join('  '));
}

(async () => {
  const found = await findAttachablePort({ dataDir: defaultDataDir() });
  if (!found) {
    console.error('Клиент с отладочным портом не найден. Запустите Яндекс Музыку через Yunex.');
    process.exit(1);
  }
  const cdp = new Cdp(found.page.webSocketDebuggerUrl);
  await cdp.open();

  cdp.on('Network.requestWillBeSent', (p) => {
    const h = p.request.headers || {};
    const rec = {
      host: hostOf(p.request.url),
      url: p.request.url,
      range: h.Range || h.range || '',
      status: 0,
      bytes: 0,
      type: p.type,
    };
    reqs.set(p.requestId, rec);
    const hs = byHost.get(rec.host) || { bytes: 0, count: 0 };
    hs.count++;
    byHost.set(rec.host, hs);
  });
  cdp.on('Network.responseReceived', (p) => {
    const r = reqs.get(p.requestId);
    if (r) r.status = p.response.status;
  });
  cdp.on('Network.dataReceived', (p) => {
    const r = reqs.get(p.requestId);
    if (r) addBytes(r, p.encodedDataLength || 0);
  });
  cdp.on('Network.loadingFinished', (p) => {
    const r = reqs.get(p.requestId);
    if (!r) return;
    addBytes(r, (p.encodedDataLength || 0) - r.bytes); // добираем разницу до итога
    top.push({ ...r });
    if (top.length > 500) top.splice(0, 250);
    reqs.delete(p.requestId);
  });
  cdp.on('Network.loadingFailed', (p) => {
    const r = reqs.get(p.requestId);
    if (!r) return;
    top.push({ ...r });
    reqs.delete(p.requestId);
  });

  await cdp.send('Network.enable', { maxTotalBufferSize: 1, maxResourceBufferSize: 1 });
  console.log(
    `netwatch: подключено (порт ${found.port}). Не трогайте клиент (простой) или включите музыку — и смотрите отчёт каждую минуту. Ctrl+C — итог.`,
  );

  const timer = setInterval(() => report(false), 60000);
  const done = () => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    report(true);
    try {
      cdp.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', done);
  cdp.onClose(() => {
    console.log('CDP закрыт');
    done();
  });
  if (minutes) setTimeout(done, minutes * 60000);
})().catch((e) => {
  console.error('netwatch failed:', e.message);
  process.exit(1);
});
