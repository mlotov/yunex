// @ts-check
'use strict';
/* Готовый бандл страницы. Собирается `npm run build:inject` (esbuild),
   упаковывается в файл, чтобы приложение работало без devDependencies. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BUNDLE_FILE = path.join(__dirname, '..', 'inject', 'dist', 'bundle.js');

function readBundle(injectDir) {
  const file = injectDir ? path.join(injectDir, 'dist', 'bundle.js') : BUNDLE_FILE;
  if (!fs.existsSync(file)) {
    throw new Error(`Бандл не собран: ${file}. Выполните npm run build:inject`);
  }
  return fs.readFileSync(file, 'utf8');
}

/**
 * @param {string} [injectDir]
 * @returns {{id: string, code: string}}
 */
function buildBundle(injectDir) {
  const body = readBundle(injectDir);
  const id = crypto.createHash('sha1').update(body).digest('hex').slice(0, 12);
  const code = `(function(){
'use strict';
if(window.__YMU_BUNDLE__===${JSON.stringify(id)})return;
Object.defineProperty(window,'__YMU_BUNDLE__',{value:${JSON.stringify(id)},configurable:true});
try{
${body}
}catch(e){console.error('[Yunex] bundle failed',e)}
})();`;
  return { id, code };
}

module.exports = { buildBundle, BUNDLE_FILE };
