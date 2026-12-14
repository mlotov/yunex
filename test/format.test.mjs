import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTime,
  formatDuration,
  compactCount,
  dateText,
  highlightMatches,
} from '../inject/ui/format.js';

test('formatTime: m:ss и h:mm:ss, мусор → 0:00', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(600), '10:00');
  assert.equal(formatTime(3661), '1:01:01');
  assert.equal(formatTime(-5), '0:00');
  assert.equal(formatTime(NaN), '0:00');
  assert.equal(formatTime('90'), '1:30');
});

test('formatDuration: пусто для нулевой/невалидной/огромной длительности', () => {
  assert.equal(formatDuration(61000), '1:01');
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(NaN), '');
  assert.equal(formatDuration(36_000_000), '');
});

test('compactCount: пороги k', () => {
  assert.equal(compactCount(0), '0');
  assert.equal(compactCount(999), '999');
  assert.equal(compactCount(1000), '1k');
  assert.equal(compactCount(1500), '1.5k');
  assert.equal(compactCount(12345), '12k');
});

test('dateText: пусто → прочерк', () => {
  assert.equal(dateText(0), '—');
  assert.equal(dateText(null), '—');
  assert.match(dateText(Date.UTC(2026, 0, 2, 3, 4)), /02/);
});

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this._text = '';
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
}

const deps = {
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (text) => ({ textContent: String(text) }),
};

function marksText(span) {
  return span.children.filter((c) => c.tagName === 'MARK').map((c) => c.textContent);
}

test('highlightMatches: без запроса и без совпадений — простой текст', () => {
  const plain = highlightMatches('Кино — Звезда', '', deps);
  assert.equal(plain.textContent, 'Кино — Звезда');
  assert.deepEqual(marksText(plain), []);

  const noMatch = highlightMatches('Кино', 'звезда', deps);
  assert.equal(noMatch.textContent, 'Кино');
  assert.deepEqual(marksText(noMatch), []);
});

test('highlightMatches: совпадения в <mark>, текст целиком сохраняется, HTML не интерпретируется', () => {
  const span = highlightMatches('<b>Кино</b> Звезда', 'кино звезда', deps);
  assert.equal(span.textContent, '<b>Кино</b> Звезда');
  assert.deepEqual(marksText(span), ['Кино', 'Звезда']);

  // Дублирующиеся термы и перекрытия не дублируют текст.
  const dup = highlightMatches('ААА', 'а аа', deps);
  assert.equal(dup.textContent, 'ААА');
});
