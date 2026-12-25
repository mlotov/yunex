// @ts-check
'use strict';
/* Сборка браузерных расширений Yunex (Chromium MV3 и Firefox MV3).
   Запуск: node tools/build-extension.js [chromium|firefox|all]
   Результат: dist/chromium/, dist/firefox/ и ZIP-архивы рядом в dist/. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = String(pkg.version || '0.0.0');

const MUSIC_MATCH = 'https://music.yandex.ru/*';
const HOST_PERMISSIONS = [
  'https://music.yandex.ru/*',
  'https://raw.githubusercontent.com/*',
  'https://gh-proxy.com/*',
  'https://gh-proxy.org/*',
  'https://ghfast.top/*',
  'https://testingcf.jsdelivr.net/*',
];

// Страница Яндекс Музыки запрещает connect-src/media-src на GitHub и зеркала.
// Правило снимает CSP только с главного документа music.yandex.ru, чтобы
// каталог, аудио и скачивание работали без сторонних серверов.
const CSP_RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [
        { header: 'content-security-policy', operation: 'remove' },
        { header: 'content-security-policy-report-only', operation: 'remove' },
      ],
    },
    condition: {
      urlFilter: '||music.yandex.ru/',
      resourceTypes: ['main_frame'],
    },
  },
];

/** @param {'chromium'|'firefox'} browser */
function manifestFor(browser) {
  /** @type {any} */
  const manifest = {
    manifest_version: 3,
    name: 'Yunex — антицензура для Яндекс Музыки',
    short_name: 'Yunex',
    version: VERSION,
    description:
      'Восстановленные версии цензурированных треков в Яндекс Музыке: поиск, подмена, ⚡-значки и плейлист Yunex Uncensored.',
    icons: {
      32: 'icons/32.png',
      128: 'icons/128.png',
    },
    action: {
      default_title: 'Yunex',
      default_popup: 'popup.html',
      default_icon: {
        32: 'icons/32.png',
        128: 'icons/128.png',
      },
    },
    permissions: ['storage', 'declarativeNetRequest'],
    host_permissions: HOST_PERMISSIONS,
    content_scripts: [
      {
        matches: [MUSIC_MATCH],
        js: ['main.js'],
        run_at: 'document_start',
        world: 'MAIN',
      },
      {
        matches: [MUSIC_MATCH],
        js: ['isolated.js'],
        run_at: 'document_start',
      },
    ],
    declarative_net_request: {
      rule_resources: [{ id: 'yunex-csp', enabled: true, path: 'rules/csp.json' }],
    },
  };
  if (browser === 'firefox') {
    // Firefox MV3 не поддерживает background.service_worker: событийная страница.
    manifest.background = { scripts: ['background.js'] };
    manifest.browser_specific_settings = {
      gecko: {
        id: 'yunex@mlotov.github.io',
        strict_min_version: '128.0',
      },
    };
  } else {
    manifest.background = { service_worker: 'background.js' };
    manifest.minimum_chrome_version = '111';
  }
  return manifest;
}

function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = buildCrcTable();

/** @param {Buffer} data @returns {number} */
function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ data[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** @param {string} dir @param {string} [base] @returns {string[]} */
function walkFiles(dir, base = dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

/** @param {string} dir @param {string} outFile */
function zipDirectory(dir, outFile) {
  const files = walkFiles(dir);
  const now = new Date();
  const dosTime =
    ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate =
    (((now.getFullYear() - 1980) & 127) << 9) |
    (((now.getMonth() + 1) & 15) << 5) |
    (now.getDate() & 31);
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;
  for (const name of files) {
    const data = fs.readFileSync(path.join(dir, name));
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  fs.writeFileSync(outFile, Buffer.concat([...localParts, ...centralParts, end]));
}

/** @param {'chromium'|'firefox'} browser */
async function buildBrowser(browser) {
  const outDir = path.join(DIST, browser);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  /** @type {import('esbuild').BuildOptions} */
  const common = {
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: browser === 'firefox' ? ['firefox128'] : ['chrome111'],
    charset: 'utf8',
    minify: true,
    legalComments: 'none',
    loader: { '.css': 'text' },
    logLevel: 'warning',
    metafile: true,
  };

  /** @param {string} entry @param {string} out */
  const bundle = (entry, out) =>
    esbuild.build({
      ...common,
      entryPoints: [path.join(EXT, entry)],
      outfile: path.join(outDir, out),
    });

  const builds = await Promise.all([
    bundle('main/index.js', 'main.js'),
    bundle('isolated/index.js', 'isolated.js'),
    bundle('background/index.js', 'background.js'),
    bundle('popup/popup.js', 'popup.js'),
  ]);

  fs.mkdirSync(path.join(outDir, 'icons'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'src-tauri', 'icons', '32x32.png'),
    path.join(outDir, 'icons', '32.png'),
  );
  fs.copyFileSync(
    path.join(ROOT, 'src-tauri', 'icons', '128x128.png'),
    path.join(outDir, 'icons', '128.png'),
  );
  fs.copyFileSync(path.join(EXT, 'popup', 'popup.html'), path.join(outDir, 'popup.html'));
  fs.copyFileSync(path.join(EXT, 'popup', 'popup.css'), path.join(outDir, 'popup.css'));

  fs.mkdirSync(path.join(outDir, 'rules'), { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'rules', 'csp.json'),
    JSON.stringify(CSP_RULES, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifestFor(browser), null, 2) + '\n',
  );

  const zipFile = path.join(DIST, `yunex-${browser}-${VERSION}.zip`);
  zipDirectory(outDir, zipFile);

  const modules = builds.reduce((sum, r) => sum + Object.keys(r.metafile?.inputs || {}).length, 0);
  const files = walkFiles(outDir);
  const zipKb = (fs.statSync(zipFile).size / 1024).toFixed(1);
  console.log(
    `extension ${browser}: ${path.relative(ROOT, outDir)} (${files.length} файлов, ${modules} модулей), ` +
      `${path.relative(ROOT, zipFile)} (${zipKb} КБ)`,
  );
}

async function main() {
  const arg = String(process.argv[2] || 'all').toLowerCase();
  if (!['all', 'chromium', 'firefox'].includes(arg)) {
    throw new Error(`Неизвестная цель сборки: ${arg}. Используйте chromium, firefox или all.`);
  }
  const targets = arg === 'all' ? ['chromium', 'firefox'] : [arg];
  for (const browser of targets) await buildBrowser(/** @type {any} */ (browser));
}

main().catch((e) => {
  console.error('extension build failed:', e.message);
  process.exit(1);
});
