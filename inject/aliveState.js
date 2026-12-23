/* Учёт проверок живости записей в панели.
 *
 * Проверка живёт отдельно от окончательного приговора:
 * - in-flight дедуплицирует параллельные пробы одного ID;
 * - подтверждённый 404/410 кэшируется ограниченное время (deadTtl);
 * - неопределённый ответ (null) не закрывает повторную проверку навсегда,
 *   а откладывает её с небольшим экспоненциальным backoff.
 */

export const DEAD_TTL = 5 * 60 * 1000;
export const RETRY_BASE = 10 * 1000;
export const RETRY_MAX = 2 * 60 * 1000;

/**
 * @param {{now?: () => number, deadTtl?: number, retryBase?: number, retryMax?: number}} [options]
 */
export function createAliveTracker(options = {}) {
  const now = options.now ?? Date.now;
  const deadTtl = options.deadTtl ?? DEAD_TTL;
  const retryBase = options.retryBase ?? RETRY_BASE;
  const retryMax = options.retryMax ?? RETRY_MAX;

  /** @type {Map<string, number>} id → until */
  const dead = new Map();
  /** @type {Map<string, {at: number, next: number}>} id → следующий слот и размер шага */
  const retry = new Map();
  const inflight = new Set();

  function isDead(id) {
    const key = String(id || '');
    if (!key) return false;
    const until = dead.get(key);
    if (until == null) return false;
    if (now() < until) return true;
    dead.delete(key);
    return false;
  }

  function canCheck(id) {
    const key = String(id || '');
    if (!key || inflight.has(key) || isDead(key)) return false;
    const scheduled = retry.get(key);
    if (scheduled && now() < scheduled.at) return false;
    return true;
  }

  /** Занимает слот проверки; false — уже идёт/ждёт backoff/подтверждённо мёртв. */
  function begin(id) {
    const key = String(id || '');
    if (!canCheck(key)) return false;
    inflight.add(key);
    return true;
  }

  /**
   * Завершает проверку: true — жив и чист; false — мёртв на deadTtl;
   * null/иное — неопределённо, повтор с backoff.
   */
  function finish(id, result) {
    const key = String(id || '');
    if (!key) return;
    inflight.delete(key);
    const t = now();
    if (result === false) {
      dead.set(key, t + deadTtl);
      retry.delete(key);
      return;
    }
    if (result === true) {
      dead.delete(key);
      retry.delete(key);
      return;
    }
    const prev = retry.get(key);
    const next = prev ? Math.min(retryMax, Math.max(retryBase, prev.next * 2)) : retryBase;
    retry.set(key, { at: t + next, next });
  }

  /** Сбрасывает кэш приговоров/backoff (например, при ручном обновлении базы). */
  function reset() {
    dead.clear();
    retry.clear();
  }

  return {
    canCheck,
    begin,
    finish,
    isDead,
    isInFlight: (id) => inflight.has(String(id || '')),
    retryAt: (id) => retry.get(String(id || ''))?.at ?? 0,
    reset,
  };
}
