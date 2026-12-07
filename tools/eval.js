'use strict';
/* Быстрая оценка выражения в уже запущенном клиенте: node tools/eval.js "expr" */
const { Cdp } = require('../launcher/cdp');
const { findAttachablePort, defaultDataDir } = require('../launcher/client');

(async () => {
  const expr = process.argv.slice(2).join(' ');
  if (!expr) {
    console.error('usage: node tools/eval.js "<expression>"');
    process.exit(2);
  }
  const found = await findAttachablePort({ dataDir: defaultDataDir() });
  if (!found) {
    console.error('client is not attachable');
    process.exit(1);
  }
  const cdp = new Cdp(found.page.webSocketDebuggerUrl);
  await cdp.open();
  try {
    const value = await cdp.evaluate(expr, { awaitPromise: true });
    console.log(JSON.stringify(value, null, 2));
  } finally {
    cdp.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
