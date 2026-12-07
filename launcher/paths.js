// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');

const CANDIDATE_DIRS = [
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'YandexMusic'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'YandexMusic'),
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Yandex', 'YandexMusic'),
  process.env['PROGRAMFILES(X86)'] &&
    path.join(process.env['PROGRAMFILES(X86)'], 'Yandex', 'YandexMusic'),
].filter(Boolean);

function findClient() {
  for (const dir of CANDIDATE_DIRS) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/\.exe$/i.test(name)) continue;
      if (/uninstall|update|setup/i.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 80 * 1024 * 1024) return full;
      } catch {}
    }
  }
  return null;
}

module.exports = { findClient };
