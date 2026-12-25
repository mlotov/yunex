/* Синхронная обёртка над browser.storage.local для переиспользования
 * createSettings/createLibrary без изменения их синхронного API.
 *
 * Значения читаются из кэша после load(); запись сразу обновляет кэш и
 * последовательно уходит в storage.local. События storage.onChanged из
 * других вкладок/popup применяются через applyChange().
 */
export function createExtensionStorage(api) {
  const cache = new Map();
  let chain = Promise.resolve();

  async function load() {
    const data = await api.storageLocal.get(null);
    cache.clear();
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'string') cache.set(key, value);
      }
    }
    return storage;
  }

  function getItem(key) {
    return cache.has(String(key)) ? cache.get(String(key)) : null;
  }

  function setItem(key, value) {
    const k = String(key);
    const text = String(value);
    cache.set(k, text);
    chain = chain
      .then(() => api.storageLocal.set({ [k]: text }))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  function removeItem(key) {
    const k = String(key);
    cache.delete(k);
    chain = chain
      .then(() => api.storageLocal.remove(k))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** Применить изменение из storage.onChanged (или теста). */
  function applyChange(key, newValue) {
    const k = String(key);
    if (newValue === undefined || newValue === null) cache.delete(k);
    else if (typeof newValue === 'string') cache.set(k, newValue);
  }

  /** Дождаться завершения всех записей (для тестов и аккуратной выгрузки). */
  function flush() {
    return chain;
  }

  const storage = { getItem, setItem, removeItem, applyChange, load, flush };
  return storage;
}
