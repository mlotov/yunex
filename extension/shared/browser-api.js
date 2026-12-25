/* Кросс-браузерный адаптер WebExtension API.
 *
 * Chromium MV3 отдаёт `chrome.*` с callback-формой (и частично Promise),
 * Firefox — пространство `browser` только с Promise. Общий код расширения
 * не обращается к глобальным API напрямую, а работает через этот адаптер.
 */
export function createBrowserAdapter(scope = globalThis) {
  const raw = scope.browser || scope.chrome || null;
  if (!raw) return null;
  const promiseStyle = Boolean(scope.browser && scope.browser === raw);

  function call(target, method, ...args) {
    if (!target || typeof target[method] !== 'function') {
      return Promise.reject(new Error('API расширения недоступен: ' + method));
    }
    if (promiseStyle) {
      try {
        return Promise.resolve(target[method](...args));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      let ret;
      try {
        ret = target[method](...args, (result) => {
          const err = raw.runtime && raw.runtime.lastError;
          if (err) done(reject, new Error(err.message || String(err)));
          else done(resolve, result);
        });
      } catch (e) {
        done(reject, e);
        return;
      }
      if (ret && typeof ret.then === 'function') {
        ret.then(
          (value) => done(resolve, value),
          (e) => done(reject, e),
        );
      } else if (ret !== undefined) {
        done(resolve, ret);
      }
    });
  }

  return {
    raw,
    promiseStyle,
    storageLocal: {
      get: (keys) => call(raw.storage && raw.storage.local, 'get', keys),
      set: (items) => call(raw.storage && raw.storage.local, 'set', items),
      remove: (keys) => call(raw.storage && raw.storage.local, 'remove', keys),
    },
    onStorageChanged(fn) {
      if (typeof fn !== 'function' || !raw.storage?.onChanged?.addListener) return () => {};
      const listener = (changes, area) => fn(changes, area);
      raw.storage.onChanged.addListener(listener);
      return () => {
        try {
          raw.storage.onChanged.removeListener(listener);
        } catch {
          /* контекст уже выгружен */
        }
      };
    },
    onMessage(handler) {
      if (typeof handler !== 'function' || !raw.runtime?.onMessage?.addListener) return () => {};
      const listener = (message, sender, sendResponse) => {
        let result;
        try {
          result = handler(message, sender);
        } catch (e) {
          sendResponse({ ok: false, error: String(e?.message || e) });
          return false;
        }
        if (result && typeof result.then === 'function') {
          result.then(
            (value) => sendResponse(value),
            (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
          );
          return true;
        }
        if (result !== undefined) {
          sendResponse(result);
          return false;
        }
        return false;
      };
      raw.runtime.onMessage.addListener(listener);
      return () => {
        try {
          raw.runtime.onMessage.removeListener(listener);
        } catch {
          /* контекст уже выгружен */
        }
      };
    },
    sendMessage: (message) => call(raw.runtime, 'sendMessage', message),
    tabsQuery: (queryInfo) => call(raw.tabs, 'query', queryInfo),
    tabsSendMessage: (tabId, message) => call(raw.tabs, 'sendMessage', tabId, message),
    actionSetTitle: (details) => {
      if (!raw.action || typeof raw.action.setTitle !== 'function') return Promise.resolve();
      return call(raw.action, 'setTitle', details).catch(() => {});
    },
    actionSetBadgeText: (details) => {
      if (!raw.action || typeof raw.action.setBadgeText !== 'function') return Promise.resolve();
      return call(raw.action, 'setBadgeText', details).catch(() => {});
    },
    actionSetBadgeBackgroundColor: (details) => {
      if (!raw.action || typeof raw.action.setBadgeBackgroundColor !== 'function')
        return Promise.resolve();
      return call(raw.action, 'setBadgeBackgroundColor', details).catch(() => {});
    },
    actionSetBadgeTextColor: (details) => {
      if (!raw.action || typeof raw.action.setBadgeTextColor !== 'function')
        return Promise.resolve();
      return call(raw.action, 'setBadgeTextColor', details).catch(() => {});
    },
    openTab: (url) => {
      if (!raw.tabs || typeof raw.tabs.create !== 'function') return Promise.resolve(null);
      return call(raw.tabs, 'create', { url }).catch(() => null);
    },
    getManifest: () => {
      try {
        return raw.runtime?.getManifest?.() || {};
      } catch {
        return {};
      }
    },
    onInstalled(fn) {
      if (typeof fn !== 'function' || !raw.runtime?.onInstalled?.addListener) return () => {};
      raw.runtime.onInstalled.addListener(fn);
      return () => {
        try {
          raw.runtime.onInstalled.removeListener(fn);
        } catch {
          /* контекст уже выгружен */
        }
      };
    },
  };
}
