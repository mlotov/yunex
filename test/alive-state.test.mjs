import test from 'node:test';
import assert from 'node:assert/strict';
import { createAliveTracker } from '../inject/aliveState.js';

test('alive tracker: параллельные проверки одного ID дедуплицируются', () => {
  let time = 0;
  const tracker = createAliveTracker({ now: () => time });
  assert.equal(tracker.begin('111'), true);
  assert.equal(tracker.begin('111'), false, 'вторая проба во время первой не стартует');
  assert.equal(tracker.isInFlight('111'), true);
  assert.equal(tracker.begin('222'), true, 'другой ID проверяется независимо');
  tracker.finish('111', true);
  assert.equal(tracker.isInFlight('111'), false);
  assert.equal(tracker.begin('111'), true, 'после ответа можно проверить снова');
});

test('alive tracker: подтверждённый 404 кэшируется ограниченное время', () => {
  let time = 0;
  const tracker = createAliveTracker({ now: () => time, deadTtl: 1000 });
  assert.equal(tracker.begin('111'), true);
  tracker.finish('111', false);
  assert.equal(tracker.isDead('111'), true);
  assert.equal(tracker.begin('111'), false, 'подтверждённо мёртвый не перепроверяется сразу');

  time = 999;
  assert.equal(tracker.isDead('111'), true);
  time = 1000;
  assert.equal(tracker.isDead('111'), false, 'TTL истёк');
  assert.equal(tracker.begin('111'), true, 'после TTL проверка снова разрешена');
});

test('alive tracker: null не закрывает повторную попытку навсегда, backoff растёт', () => {
  let time = 0;
  const tracker = createAliveTracker({
    now: () => time,
    retryBase: 100,
    retryMax: 300,
  });
  assert.equal(tracker.begin('111'), true);
  tracker.finish('111', null);
  assert.equal(tracker.isDead('111'), false, 'неопределённый ответ не считается смертью');
  assert.equal(tracker.begin('111'), false, 'до backoff повтор не стартует');
  time = 99;
  assert.equal(tracker.begin('111'), false);
  time = 100;
  assert.equal(tracker.begin('111'), true, 'после backoff повтор разрешён');
  tracker.finish('111', null);
  assert.equal(tracker.retryAt('111'), 100 + 200, 'шаг backoff удвоился');
  time = 299;
  assert.equal(tracker.begin('111'), false);
  time = 300;
  assert.equal(tracker.begin('111'), true);
  tracker.finish('111', null);
  assert.equal(tracker.retryAt('111'), 300 + 300, 'backoff ограничен сверху');
  time = 600;
  assert.equal(tracker.begin('111'), true);
  tracker.finish('111', true);
  assert.equal(tracker.retryAt('111'), 0, 'успешная проверка сбрасывает backoff');
  assert.equal(tracker.begin('111'), true, 'живая запись проверяется без задержки');
});

test('alive tracker: reset и ошибка каталога разрешают повтор', () => {
  let time = 0;
  const tracker = createAliveTracker({ now: () => time, deadTtl: 1000 });
  tracker.begin('111');
  tracker.finish('111', false);
  assert.equal(tracker.isDead('111'), true);
  tracker.reset();
  assert.equal(tracker.isDead('111'), false, 'ручное обновление сбрасывает приговоры');
});
