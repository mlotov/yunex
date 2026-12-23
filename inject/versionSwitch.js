/* Переключение версии трека: per-track override + перезагрузка медиа-контроллера.
 *
 * Успех возможен только по подтверждённому reload() === true. При false,
 * rejection или отсутствии плеера прежний override (включая null — «без
 * override») восстанавливается, чтобы UI не остался с ложным состоянием.
 */

/**
 * @param {any} player
 * @param {string} id
 * @returns {boolean|null}
 */
function overrideOf(player, id) {
  try {
    const current = player?.trackOverride?.(id);
    return current === true || current === false ? current : null;
  } catch {
    return null;
  }
}

export async function switchTrackVersion(options) {
  const player = options?.player;
  const native = options?.native;
  const id = String(options?.id || '');
  const next = options?.next === true;
  if (!id) return false;
  const previous = overrideOf(player, id);
  try {
    player?.setTrackOverride?.(id, next);
  } catch {
    /* если override не применился, reload ниже вернёт false/ошибку */
  }
  let reloaded;
  try {
    reloaded = (await native?.reload?.()) === true;
  } catch {
    reloaded = false;
  }
  if (!reloaded) {
    try {
      player?.setTrackOverride?.(id, previous);
    } catch {
      /* откат не должен ронять UI */
    }
    return false;
  }
  return true;
}

/**
 * Synthetic → оригинал: играем только оригинал (override=false), при неуспехе
 * возвращаем прежний override. UI показывает успех только при ok === true.
 */
export async function playOriginalVersion(options) {
  const player = options?.player;
  const native = options?.native;
  const id = String(options?.originalId || '');
  const record = options?.record;
  if (!id || !record) return { ok: false, error: 'Не удалось запустить оригинал трека.' };
  const previous = overrideOf(player, id);
  try {
    player?.setTrackOverride?.(id, false);
  } catch {
    /* override необязателен, play ниже проверит результат */
  }
  let r;
  try {
    r = await native?.play?.([record], 0);
  } catch (e) {
    r = { ok: false, error: String(e?.message || e) };
  }
  if (!r || !r.ok) {
    try {
      player?.setTrackOverride?.(id, previous);
    } catch {
      /* откат не должен ронять UI */
    }
    return { ok: false, error: String(r?.error || 'Не удалось запустить оригинал трека.') };
  }
  return { ok: true, error: '' };
}
