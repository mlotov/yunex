/* Чистые форматтеры панели и подсветка совпадений поиска.
 *
 * Вынесено из ui/index.js (2300+ строк замыкания), чтобы покрываться
 * юнит-тестами без живого клиента: подсветка строит DOM только через
 * переданные фабрики и никогда не использует innerHTML.
 */

/** Секунды → `m:ss` или `h:mm:ss`; мусор → `0:00`. */
export function formatTime(s) {
  s = Number(s);
  s = Number.isFinite(s) ? Math.max(0, Math.floor(s)) : 0;
  return s >= 3600
    ? Math.floor(s / 3600) +
        ':' +
        String(Math.floor(s / 60) % 60).padStart(2, '0') +
        ':' +
        String(s % 60).padStart(2, '0')
    : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/** Миллисекунды длительности → строка времени; невалидное/нулевое → пусто. */
export function formatDuration(ms) {
  const sec = Math.floor(Number(ms) / 1000);
  return Number.isFinite(sec) && sec > 0 && sec < 36000 ? formatTime(sec) : '';
}

/** Компактное число счётчиков: 999 → "999", 1500 → "1.5k", 12345 → "12k". */
export function compactCount(n) {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return (k >= 10 ? Math.round(k) : Math.round(k * 10) / 10) + 'k';
}

/** Дата и время для статуса каталога; пусто/мусор → `—`. */
export function dateText(ts) {
  if (!ts) return '—';
  try {
    return new Date(Number(ts)).toLocaleString('ru-RU', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

/**
 * Подсветка совпадений запроса в тексте: возвращает span с `<mark>` на
 * совпадениях. Текст остаётся текстом (без innerHTML) — заголовки треков
 * приходят из внешней базы и не должны интерпретироваться как разметка.
 * @param {string} text
 * @param {string} query
 * @param {{createElement: (tag: string) => any, createTextNode: (text: string) => any}} deps
 */
export function highlightMatches(text, query, deps) {
  const span = deps.createElement('span');
  const source = String(text ?? '');
  const terms = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) {
    span.textContent = source;
    return span;
  }
  const lower = source.toLowerCase();
  const ranges = [];
  for (const term of terms) {
    let at = 0;
    while (at < lower.length && ranges.length < 40) {
      const found = lower.indexOf(term, at);
      if (found < 0) break;
      ranges.push([found, found + term.length]);
      at = found + term.length;
    }
  }
  if (!ranges.length) {
    span.textContent = source;
    return span;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start < pos) continue;
    if (start > pos) span.append(deps.createTextNode(source.slice(pos, start)));
    const mark = deps.createElement('mark');
    mark.textContent = source.slice(start, end);
    span.append(mark);
    pos = end;
  }
  if (pos < source.length) span.append(deps.createTextNode(source.slice(pos)));
  return span;
}
