'use strict';
/* Скриншот страницы клиента: node tools/shot.js [out.png] */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Cdp } = require('../launcher/cdp');
const { findAttachablePort, defaultDataDir } = require('../launcher/client');

(async () => {
  const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'ymu-shot.png'));
  const found = await findAttachablePort({ dataDir: defaultDataDir() });
  if (!found) {
    console.error('client is not attachable');
    process.exit(1);
  }
  const cdp = new Cdp(found.page.webSocketDebuggerUrl);
  await cdp.open();
  try {
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(out, Buffer.from(res.data, 'base64'));
    console.log(out);
  } finally {
    cdp.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
