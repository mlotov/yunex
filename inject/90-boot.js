/* YMU boot: connects catalog updates to the player and page controls. */
(() => {
  'use strict';
  const Y = globalThis.__YMU;
  if (!Y || Y.booted) return;
  Y.booted = true;

  // Стартовое состояние уже применено к плееру при загрузке страницы:
  // перечитывать источник имеет смысл только при реальном переключении.
  let wasEnabled = Y.settings.all().enabled === true;
  async function applyCatalog() {
    try {
      const s = await Y.catalog.summary();
      if (s.enabled) Y.player?.setCatalog(s.ids, true);
      else Y.player?.setCatalog([], false);
      // Если режим переключили, перечитываем источник текущего трека:
      // при выключении возвращается оригинал, при включении — восстановленная версия.
      if (s.enabled !== wasEnabled) {
        wasEnabled = !!s.enabled;
        const st = Y.native?.state?.();
        const syntheticId = st && /^6000000\d{8}$/.test(String(st.id || ''));
        // Синтетический трек есть только в базе: при выключении его нечем заменить.
        if (st && syntheticId) {
          if (!s.enabled) { try { Y.native?.pause(); } catch {} }
        } else if (st) {
          try { await Y.native?.reload(); } catch {}
        }
      }
      // Прогреваем выбор быстрого зеркала, чтобы первый клик не ждал проверки.
      if (s.enabled && Y.fast && Array.isArray(s.ids)) {
        for (const id of s.ids.slice(0, 8)) {
          const url = await Y.catalog.url(id).catch(() => null);
          if (url) { Y.fast.warm(url); break; }
        }
      }
    } catch {}
  }

  Y.catalog.onChange(applyCatalog);
  Y.settings.onChange((changes) => { if (changes.enabled) applyCatalog(); });
  Y.catalog.init().then(applyCatalog, applyCatalog);
})();
