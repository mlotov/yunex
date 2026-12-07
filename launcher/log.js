// @ts-check
'use strict';
/* Файловый лог с ротацией. Пишет и в консоль (stdout Electron), и в файл. */
const fs = require('fs');
const path = require('path');

let file = '';
let limit = 2 * 1024 * 1024;
let written = 0;

function stamp() {
  return new Date().toISOString();
}

function serialize(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function rotate() {
  if (!file) return;
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > limit) {
      fs.renameSync(file, file + '.1');
    }
  } catch {
    /* занятый файл — продолжаем писать в текущий */
  }
  try {
    written = fs.existsSync(file) ? fs.statSync(file).size : 0;
  } catch {
    written = 0;
  }
}

/** @param {string} logFile @param {{limit?: number}} [options] */
function initLog(logFile, options = {}) {
  file = logFile;
  limit = options.limit || limit;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* нет прав — останется только консоль */
  }
  rotate();
}

function log(...args) {
  const line = `[${stamp()}] ${args.map(serialize).join(' ')}`;
  console.log(line);
  if (!file) return;
  try {
    fs.appendFileSync(file, line + '\n');
    written += Buffer.byteLength(line) + 1;
    if (written > limit) {
      rotate();
      fs.writeFileSync(file, line + '\n');
      written = Buffer.byteLength(line) + 1;
    }
  } catch {
    /* лог не должен ронять приложение */
  }
}

function logPath() {
  return file;
}

module.exports = { initLog, log, logPath, rotate };
