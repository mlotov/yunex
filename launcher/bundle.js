'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ORDER = [
  '10-settings.js',
  'vendor/core.js',
  '20-catalog.js',
  '25-native.js',
  '28-fast.js',
  '30-player.js',
  '80-ui.js',
  '90-boot.js'
];

function buildBundle(injectDir) {
  const read = (name) => fs.readFileSync(path.join(injectDir, name), 'utf8');
  const parts = [];
  for (const name of ORDER) {
    parts.push(`/* ===== ${name} ===== */\ntry{\n${read(name)}\n}catch(e){console.error('[Yunex] ${name} failed',e)}`);
  }
  const body = parts.join('\n');
  const id = crypto.createHash('sha1').update(body).digest('hex').slice(0, 12);
  const code = `(function(){
'use strict';
if(window.__YMU_BUNDLE__===${JSON.stringify(id)})return;
window.__YMU_BUNDLE__=${JSON.stringify(id)};
try{
${body}
}catch(e){console.error('[Yunex] bundle failed',e)}
})();`;
  return { id, code };
}

module.exports = { buildBundle };
