'use strict';
/* Выполняет файл как JS-выражение в клиенте: node tools/runfile.js <file> */
const fs = require('fs');
const { Cdp } = require('../launcher/cdp');
const { findAttachablePort, defaultDataDir } = require('../launcher/client');

const FILE = process.argv[2];

(async () => {
  if (!FILE) {
    console.error('usage: node tools/runfile.js <file>');
    process.exit(2);
  }
  const expr = fs.readFileSync(FILE, 'utf8');
  const found = await findAttachablePort({ dataDir: defaultDataDir() });
  if (!found) {
    console.error('client is not attachable');
    process.exit(1);
  }
  const cdp = new Cdp(found.page.webSocketDebuggerUrl);
  await cdp.open();
  try {
    console.log(JSON.stringify(await cdp.evaluate(expr, { awaitPromise: true }), null, 2));
  } finally {
    cdp.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
