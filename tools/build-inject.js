'use strict';
/* Сборка внедряемого бандла: inject/index.js + ES-модули → один IIFE.
   Запуск: node tools/build-inject.js (или npm run build:inject). */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'inject', 'dist');
const OUT_FILE = path.join(OUT_DIR, 'bundle.js');

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'inject', 'index.js')],
    outfile: OUT_FILE,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome110'],
    charset: 'utf8',
    // Минификация и без sourcemap: inline-карта съедала больше половины
    // бандла. Для отладки в живой странице: YUNEX_SOURCEMAP=inline npm run build:inject.
    minify: true,
    sourcemap: process.env.YUNEX_SOURCEMAP === 'inline' ? 'inline' : false,
    legalComments: 'none',
    loader: { '.css': 'text' },
    logLevel: 'warning',
    metafile: true,
  });
  const bytes = fs.statSync(OUT_FILE).size;
  const inputs = Object.keys(result.metafile.inputs).length;
  console.log(
    `inject bundle: ${path.relative(ROOT, OUT_FILE)} (${(bytes / 1024).toFixed(1)} КБ, ${inputs} модулей)`,
  );
}

main().catch((e) => {
  console.error('inject build failed:', e.message);
  process.exit(1);
});
