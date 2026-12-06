/* YMU native bridge: включает восстановленные записи в штатном плеере Яндекс Музыки.
   Плеер живёт в React-контексте приложения; находим его через fiber-дерево. */
(() => {
  'use strict';
  const Y = globalThis.__YMU;
  if (!Y || Y.native) return;

  let cached = null;

  function rootFiber() {
    for (const n of document.querySelectorAll('*')) {
      for (const k of Object.keys(n)) {
        if (!k.startsWith('__reactFiber$')) continue;
        let f = n[k];
        while (f && f.return) f = f.return;
        return f;
      }
    }
    return null;
  }
  function isSonata(v) {
    return !!(v && typeof v === 'object' && v.state && v.state.playerState &&
      typeof v.playContext === 'function' && typeof v.togglePause === 'function');
  }
  function find() {
    if (isSonata(cached)) {
      try { cached.getState(); return cached; } catch { cached = null; }
    }
    cached = null;
    const root = rootFiber();
    if (!root) return null;
    const seen = new Set();
    const stack = [root];
    let count = 0;
    while (stack.length && count < 30000) {
      const f = stack.pop();
      count++;
      if (!f || seen.has(f)) continue;
      seen.add(f);
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
      const props = f.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      for (const v of [props.value, props.sonata, props.store]) {
        if (isSonata(v)) { cached = v; return v; }
      }
    }
    return null;
  }

  const val = (o) => (o && typeof o === 'object' && 'value' in o ? o.value : o);
  const id = (v) => /^\d{1,20}$/.exec(String(v ?? ''))?.[0] || '';
  function artistList(value) {
    const raw = Array.isArray(value) ? value : String(value || '').split(',');
    const out = [];
    for (const item of raw) {
      const name = String(typeof item === 'object' && item ? item.name : item || '').trim();
      if (name) out.push({ id: 0, name: name.slice(0, 120), various: false, composer: false, available: true });
    }
    return out.length ? out : [{ id: 0, name: 'Неизвестный исполнитель', various: false, composer: false, available: true }];
  }
  function metaFor(r) {
    const key = id(r.id);
    const duration = Math.max(0, Number(r.durationMs) || 0);
    return {
      id: key,
      realId: key,
      title: String(r.title || ('Трек ' + key)).slice(0, 320),
      artists: artistList(r.artists),
      albums: [],
      durationMs: duration,
      fileSize: 0,
      storageDir: '',
      available: true,
      availableForPremiumUsers: true,
      availableFullWithoutPermission: true,
      contentWarning: 'explicit',
      coverUri: '',
      ogImage: '',
      type: 'music',
      trackSource: 'OWN',
      lyricsAvailable: false,
      rememberPosition: false,
      previewDurationMs: 30000,
      r128: { i: 0, tp: 0 }
    };
  }

  async function play(list, index) {
    const s = find();
    if (!s) return { ok: false, error: 'Плеер Яндекс Музыки не найден' };
    const records = (Array.isArray(list) ? list : []).filter((r) => r && id(r.id)).slice(0, 200);
    if (!records.length) return { ok: false, error: 'Нет треков для воспроизведения' };
    const at = Math.max(0, Math.min(records.length - 1, Number(index) || 0));
    try {
      await s.playContext({
        contextData: { type: 'various', from: 'ymu-restored', meta: { id: '' } },
        entitiesData: records.map((r) => ({ type: 'music', meta: metaFor(r) })),
        loadContextMeta: false,
        queueParams: { index: at, entityId: String(records[at].id) }
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  function toggle() {
    const s = find();
    if (!s) return Promise.resolve(false);
    try { return Promise.resolve(s.togglePause()).then(() => true, () => false); } catch { return Promise.resolve(false); }
  }
  function pause() {
    const s = find();
    if (!s) return;
    try { s.pause(); } catch {}
  }
  function state() {
    const s = find();
    if (!s) return null;
    try {
      const st = s.getState();
      const status = String(val(st.playerState.status) || '');
      const progress = val(st.playerState.progress) || {};
      const entity = val(st.queueState.currentEntity);
      const meta = (entity && entity.entity && entity.entity.entityData && entity.entity.entityData.meta) || null;
      const artists = meta && Array.isArray(meta.artists) ? meta.artists.map((a) => a && a.name).filter(Boolean).join(', ') : '';
      return {
        status,
        playing: status === 'playing' || status === 'buffering' || status === 'loadingMediaSource',
        id: meta ? String(meta.id || '') : '',
        title: meta ? String(meta.title || '') : '',
        artists,
        position: Number(progress.position) || 0,
        duration: Number(progress.duration) || 0,
        volume: Number.isFinite(Number(val(st.playerState.volume))) ? Number(val(st.playerState.volume)) : 1
      };
    } catch { return null; }
  }
  function seek(seconds) {
    const s = find();
    if (!s) return;
    const v = Number(seconds);
    if (!Number.isFinite(v)) return;
    try { s.setProgress(Math.max(0, v)); } catch {}
  }
  function volume(value) {
    const s = find();
    if (!s) return;
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    try { s.setVolume(Math.max(0, Math.min(1, v))); } catch {}
  }
  // Перечитывает источник текущего трека (file-info заново), сохраняя позицию.
  function reload() {
    const s = find();
    if (!s) return Promise.resolve(false);
    try {
      const pb = s.playbackController.getPlayback();
      return Promise.resolve(pb.mediaController.reload()).then(() => true, () => false);
    } catch { return Promise.resolve(false); }
  }

  Y.native = { play, toggle, pause, state, seek, volume, reload, find, metaFor };
})();
