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
  let stopped = false;
  // Одноразовые стартовые таймеры снимаются в stop(): иначе sync/heal
  // срабатывали один раз уже после unmount.
  const onceTimers = [];
  const once = (fn, ms) => {
    onceTimers.push(setTimeout(fn, ms));
  };

  async function applyCatalog() {
    if (stopped) return;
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

  const offCatalog = Y.catalog.onChange(applyCatalog);
  const offSettings = Y.settings.onChange((changes) => {
    if (changes.enabled) {
      applyCatalog();
      return;
    }
    // Исключение добавили/сняли: каталог тот же, но текущий трек мог попасть
    // под исключение (или выйти из-под него) — источник надо перечитать.
    if (changes.excludedTracks || changes.excludedArtists) {
      applyCatalog().then(async () => {
        try {
          const st = Y.native?.state?.();
          if (
            st &&
            /^\d{1,20}$/.test(String(st.id || '')) &&
            !/^6000000\d{8}$/.test(String(st.id))
          ) {
            await Y.native?.reload();
          }
        } catch {
          /* плеер не готов */
        }
      });
    }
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
  once(syncPlaylist, 2500);
  // Проверка дешёвая (список плейлистов, а не сам плейлист), поэтому ручное
  // удаление в клиенте замечается за считанные секунды. Свёрнутое окно не
  // опрашиваем: при возврате состояние проверит visibilitychange.
  const syncTimer = setInterval(() => {
    if (!document.hidden) syncPlaylist();
  }, 10_000);
  const onVisibility = () => {
    if (!document.hidden) syncPlaylist();
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Самолечение отметок «уже добавлен»: трек, убранный вручную в клиенте,
  // должен снова стать добавляемым (⚡), а не оставаться ✓ навсегда.
  // Состав плейлиста запрашиваем не чаще раза в минуту и только при
  // непустом локальном списке.
  const healAdded = () => {
    try {
      const task = Y.playlist?.healAdded?.();
      if (task && typeof task.catch === 'function') task.catch(() => {});
    } catch {
      /* плейлист недоступен */
    }
  };
  once(healAdded, 8000);
  const healTimer = setInterval(() => {
    if (!document.hidden) healAdded();
  }, 60_000);

  // Полная выгрузка (Y.unmount): без остановки таймеры старого бандла
  // продолжали бы синхронизацию рядом с новым после переинъекции.
  return () => {
    stopped = true;
    for (const t of onceTimers) clearTimeout(t);
    try {
      offCatalog?.();
    } catch {
      /* уже отписан */
    }
    try {
      offSettings?.();
    } catch {
      /* уже отписан */
    }
    clearInterval(syncTimer);
    clearInterval(healTimer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
