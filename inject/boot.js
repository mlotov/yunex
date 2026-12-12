/* Связывание каталога, плеера и панели. */

/**
 * @param {any} Y
 */
export function installBoot(Y) {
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
          if (!s.enabled) {
            try {
              Y.native?.pause();
            } catch {
              /* плеер уже закрыт */
            }
          }
        } else if (st) {
          try {
            await Y.native?.reload();
          } catch {
            /* плеер не готов */
          }
        }
      }
      // Прогреваем выбор быстрого зеркала и соединение до хранилища,
      // чтобы первый клик не ждал ни проверки зеркал, ни DNS/TLS.
      if (s.enabled && Y.fast && Array.isArray(s.ids)) {
        for (const id of s.ids.slice(0, 8)) {
          const url = await Y.catalog.url(id).catch(() => null);
          if (url) {
            Y.fast.warm(url);
            break;
          }
        }
      }
    } catch {
      /* каталог недоступен */
    }
  }

  Y.catalog.onChange(applyCatalog);
  Y.settings.onChange((changes) => {
    if (changes.enabled) applyCatalog();
  });
  Y.catalog.init().then(applyCatalog, applyCatalog);

  // Плейлист мог быть удалён вручную в YM — проверяем сохранённый kind.
  const syncPlaylist = () => {
    try {
      const task = Y.playlist?.sync?.(false);
      // У синхронизации нет пользователя: ошибки сети не должны всплывать
      // как необработанный rejection.
      if (task && typeof task.catch === 'function') task.catch(() => {});
      return task;
    } catch {
      return null;
    }
  };
  setTimeout(syncPlaylist, 2500);
  // Проверка дешёвая (список плейлистов, а не сам плейлист), поэтому ручное
  // удаление в клиенте замечается за считанные секунды. Свёрнутое окно не
  // опрашиваем: при возврате состояние проверит visibilitychange.
  setInterval(() => {
    if (!document.hidden) syncPlaylist();
  }, 10_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncPlaylist();
  });
}
