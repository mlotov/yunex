import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaylist } from '../inject/playlist.js';

/** Простое хранилище вместо localStorage. */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map),
  };
}

/** Ответ, достаточный для playlist.api и download. */
function reply(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? null)),
    blob: async () => new Blob(['audio-bytes']),
  };
}

/** Canvas-заглушка: рисуем «в никуда», но toBlob отдаёт PNG. */
function fakeCanvas() {
  const ctx = {
    fillRect() {},
    beginPath() {},
    moveTo() {},
    arcTo() {},
    closePath() {},
    fill() {},
    fillText() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    set fillStyle(_) {},
    set font(_) {},
    set textAlign(_) {},
  };
  return { width: 0, height: 0, getContext: () => ctx, toBlob: (cb) => cb(new Blob(['png'])) };
}

/** Среда: клиентский API, загрузка файла и canvas-заглушка. */
function environment({ createStatus = 200, existing = [] } = {}) {
  const calls = { create: 0, cover: 0, uploadUrl: 0, put: 0, list: 0 };
  const storage = memoryStorage({
    ymUid: JSON.stringify({ value: 12345 }),
    oauth: JSON.stringify({ value: 'test-token' }),
  });
  const document = { createElement: () => fakeCanvas() };
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/playlists/list')) {
      calls.list += 1;
      return reply({ result: existing });
    }
    if (text.includes('/playlists/create')) {
      calls.create += 1;
      calls.createUrl = text;
      calls.createAuth = init.headers?.authorization || '';
      calls.createCredentials = init.credentials || '';
      if (createStatus !== 200) return reply({}, { status: createStatus });
      return reply({ result: { kind: 1000, title: 'Yunex Uncensored' } }, { status: 200 });
    }
    if (text.includes('/cover/upload')) {
      calls.cover += 1;
      return reply({});
    }
    if (text.includes('/loader/upload-url')) {
      calls.uploadUrl += 1;
      calls.uploadAuth = init.headers?.authorization || '';
      calls.uploadCredentials = init.credentials || '';
      return reply({
        result: { 'post-target': 'https://upload.example/put', 'ugc-track-id': 777 },
      });
    }
    if (text.startsWith('https://upload.example/put')) {
      calls.put += 1;
      assert.ok(init.body instanceof FormData, 'файл уходит через FormData');
      return reply({});
    }
    if (
      text ===
      'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3'
    ) {
      return reply('audio', { headers: { 'content-length': '11' } });
    }
    return reply({}, { status: 404 });
  };
  const catalog = {
    record: (id) => ({
      id,
      title: 'Трек',
      artists: 'Артист',
      url: 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3',
    }),
  };
  return { storage, document, fetchImpl, catalog, calls };
}

test('playlist: создаёт плейлист, загружает трек и помнит его', async () => {
  const env = environment();
  const playlist = createPlaylist(env);

  const first = await playlist.addTrack({ id: '111' });
  assert.equal(first.ok, true);
  assert.equal(first.playlistKind, '1000');
  assert.equal(first.trackId, '777');
  assert.equal(env.calls.create, 1);
  assert.equal(env.calls.uploadUrl, 1);
  assert.equal(env.calls.put, 1);
  assert.equal(env.calls.cover, 1, 'обложка ставится при создании');
  assert.match(env.calls.createUrl, /visibility=private/, 'видимость задаётся явно');
  assert.match(
    env.calls.createUrl,
    /^https:\/\/api\.music\.yandex\.ru\/users\/12345\/playlists\/create/,
    'API того же домена .ru, чтобы уходили Passport-cookie',
  );
  assert.equal(env.calls.createCredentials, 'include', 'cookie авторизации отправляются');
  assert.equal(env.calls.uploadCredentials, 'include', 'загрузка тоже идёт с cookie');
  assert.equal(env.calls.createAuth, '', 'устаревший OAuth-заголовок из localStorage не шлётся');
  assert.equal(env.calls.uploadAuth, '', 'устаревший OAuth-заголовок не шлётся');

  const saved = JSON.parse(env.storage.getItem('ymu:uncensored:playlist:v1'));
  assert.equal(saved.uid, 12345);
  assert.equal(saved.kind, '1000');

  // Повторный клик не создаёт второй плейлист и не грузит файл заново.
  const second = await playlist.addTrack({ id: '111' });
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(env.calls.create, 1);
  assert.equal(env.calls.put, 1);

  assert.equal(playlist.has('111'), true);
  assert.equal(playlist.status().added, 1);
});

test('playlist: находит сохранённый на сервере плейлист по названию', async () => {
  const env = environment({
    existing: [
      { kind: 900, title: 'Другое' },
      { kind: 3000, title: 'Yunex Uncensored', cover: { custom: true } },
    ],
  });
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '555' });
  assert.equal(result.ok, true);
  assert.equal(result.playlistKind, '3000');
  assert.equal(env.calls.list, 1, 'состояние ищется один раз');
  assert.equal(env.calls.create, 0, 'дубликат не создаётся');
  assert.equal(env.calls.cover, 0, 'своя обложка не перезаписывается');
  assert.equal(JSON.parse(env.storage.getItem('ymu:uncensored:playlist:v1')).kind, '3000');
  assert.equal(playlist.status().cover, true);
});

test('playlist: найденному плейлисту без обложки ставит фирменную', async () => {
  const env = environment({
    existing: [{ kind: 3100, title: 'yunex uncensored', cover: { custom: false } }],
  });
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '666' });
  assert.equal(result.ok, true);
  assert.equal(result.playlistKind, '3100');
  assert.equal(env.calls.create, 0);
  assert.equal(env.calls.cover, 1, 'обложка ставится один раз');
  assert.equal(playlist.status().cover, true);
});

test('playlist: другой трек переиспользует сохранённый плейлист', async () => {
  const env = environment({ existing: [{ kind: 2000, title: 'Yunex Uncensored' }] });
  env.storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 2000, cover: true, updated: Date.now() }),
  );
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '222' });
  assert.equal(result.ok, true);
  assert.equal(result.playlistKind, '2000');
  assert.equal(env.calls.create, 0, 'плейлист уже есть');
  assert.equal(env.calls.put, 1);
});

test('playlist: без аккаунта возвращает понятную ошибку', async () => {
  const env = environment();
  env.storage.removeItem('ymUid');
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '333' });
  assert.equal(result.ok, false);
  assert.match(result.error, /аккаунт/);
  assert.equal(env.calls.create, 0);
});

test('playlist: UID текущего клиента читается из cookie ymUid и важнее localStorage', async () => {
  const env = environment();
  env.storage.setItem('ymUid', JSON.stringify({ value: 111 }));
  env.document.cookie = 'yandex_login=user; ymUid=%7B%22value%22:54321%7D; other_ymUid=999';
  const playlist = createPlaylist(env);
  assert.equal(playlist.status().uid, 54321, 'cookie клиента важнее старого localStorage');
  const result = await playlist.addTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.match(
    env.calls.createUrl,
    /^https:\/\/api\.music\.yandex\.ru\/users\/54321\/playlists\/create/,
    'запросы идут в аккаунт из cookie',
  );
});

test('playlist: cookie ymUid без localStorage, голое число и смена аккаунта', async () => {
  const env = environment();
  env.storage.removeItem('ymUid');
  env.document.cookie = 'ymUid=777';
  const playlist = createPlaylist(env);
  assert.equal(playlist.status().uid, 777);

  env.document.cookie = 'ymUid=%7B%22value%22%3A888%7D';
  assert.equal(playlist.status().uid, 888, 'смена cookie подхватывается без перезагрузки');

  env.document.cookie = 'ymUid=%7Bbad-json';
  assert.equal(playlist.status().uid, 0, 'битая cookie не считается аккаунтом');
});

test('playlist: ошибка создания не оставляет битое состояние', async () => {
  const env = environment({ createStatus: 403 });
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '444' });
  assert.equal(result.ok, false);
  assert.match(result.error, /403/);
  assert.equal(env.storage.getItem('ymu:uncensored:playlist:v1'), null);
  assert.equal(playlist.has('444'), false);
});

test('playlist: удалённый вручную плейлист пересоздаётся, а не висит старый kind', async () => {
  const env = environment();
  env.storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 1005, cover: true, updated: Date.now() - 120000 }),
  );
  const playlist = createPlaylist(env);

  const synced = await playlist.sync(true);
  assert.equal(synced.kind, '', 'удалённый плейлист должен быть сброшен');
  assert.equal(env.storage.getItem('ymu:uncensored:playlist:v1'), null);
  assert.equal(playlist.status().kind, '');
  assert.ok(env.calls.list >= 1, 'наличие плейлиста проверяется по списку');

  const result = await playlist.addTrack({ id: '333' });
  assert.equal(result.ok, true);
  assert.equal(result.playlistKind, '1000');
  assert.equal(env.calls.create, 1, 'после удаления должен создаться новый плейлист');
});

test('playlist: существующий плейлист не сбрасывается при проверке', async () => {
  const env = environment({ existing: [{ kind: 1005, title: 'Yunex Uncensored' }] });
  env.storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 1005, cover: true, updated: Date.now() - 120000 }),
  );
  const playlist = createPlaylist(env);

  const synced = await playlist.sync(true);
  assert.equal(synced.kind, '1005');
  assert.equal(env.calls.create, 0);
});

test('playlist: удаление на сервере сразу сообщает подписчикам', async () => {
  const env = environment();
  env.storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 1005, cover: true, updated: Date.now() - 120000 }),
  );
  const playlist = createPlaylist(env);
  const events = [];
  playlist.onChange((reason) => events.push(reason));

  await playlist.sync(true);

  assert.deepEqual(events, ['removed'], 'интерфейс должен узнать об удалении');
  assert.equal(playlist.status().kind, '');
});

/** Среда с готовым плейлистом и составом на «сервере» для remove/heal. */
function removalEnvironment({ tracks = [], added = {}, revision = 3 } = {}) {
  const storage = memoryStorage({
    ymUid: JSON.stringify({ value: 12345 }),
    oauth: JSON.stringify({ value: 'test-token' }),
  });
  storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 1000, cover: true, updated: Date.now() }),
  );
  storage.setItem('ymu:uncensored:added:v1', JSON.stringify(added));
  const calls = { change: [], getPlaylist: 0 };
  const document = { createElement: () => fakeCanvas() };
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text.endsWith('/playlists/1000/change')) {
      calls.change.push(init.body);
      return reply({ result: { success: true } });
    }
    if (text.endsWith('/playlists/1000')) {
      calls.getPlaylist += 1;
      return reply({ result: { kind: 1000, revision, tracks } });
    }
    if (text.includes('/playlists/list')) {
      return reply({ result: [{ kind: 1000, title: 'Yunex Uncensored' }] });
    }
    return reply({}, { status: 404 });
  };
  const catalog = {
    record: (id) => ({
      id,
      title: 'Трек',
      artists: 'Артист',
      url: 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3',
    }),
  };
  return { storage, document, fetchImpl, catalog, calls };
}

test('playlist: removeTrack удаляет запись по ugc-id и снимает метку', async () => {
  const env = removalEnvironment({
    tracks: [
      { id: 777, albumId: 0 },
      { id: 888, albumId: 0 },
    ],
    added: { 111: { ts: Date.now(), trackId: '777', name: 'Артист — Трек.mp3' } },
  });
  const playlist = createPlaylist(env);
  const events = [];
  playlist.onChange((reason) => events.push(reason));
  assert.equal(playlist.has('111'), true);
  assert.deepEqual(playlist.addedIds(), ['111']);

  const result = await playlist.removeTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.equal(env.calls.change.length, 1);
  const body = env.calls.change[0];
  assert.equal(body.get('kind'), '1000');
  assert.equal(body.get('revision'), '3');
  assert.deepEqual(JSON.parse(body.get('diff')), [{ op: 'delete', from: 0, to: 1 }]);
  assert.equal(playlist.has('111'), false, 'метка снята — значок снова ⚡');
  assert.ok(events.includes('track-removed'));
});

test('playlist: removeTrack трека старой версии без ugc-id честно отказывается', async () => {
  const env = removalEnvironment({
    tracks: [{ id: 777, albumId: 0 }],
    added: { 111: Date.now() },
  });
  const playlist = createPlaylist(env);
  const result = await playlist.removeTrack({ id: '111' });
  assert.equal(result.ok, false);
  assert.match(result.error, /старой версией/);
  assert.equal(env.calls.change.length, 0, 'на сервер ничего не уходит вслепую');
  assert.equal(playlist.has('111'), true, 'метка остаётся до ручного удаления');
});

test('playlist: removeTrack уже убранного вручную трека просто снимает метку', async () => {
  const env = removalEnvironment({
    tracks: [{ id: 777, albumId: 0 }],
    added: { 111: { ts: Date.now(), trackId: '999', name: 'Артист — Трек.mp3' } },
  });
  const playlist = createPlaylist(env);
  const result = await playlist.removeTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyRemoved, true);
  assert.equal(env.calls.change.length, 0);
  assert.equal(playlist.has('111'), false);
});

test('playlist: removeTrack не удаляет по одному названию и при неоднозначном совпадении', async () => {
  // Совпадение только по названию трека (без артиста) — чужой трек с тем
  // же именем удалять нельзя: на сервер ничего не уходит.
  const byTitle = removalEnvironment({
    tracks: [{ id: 777, title: 'Трек' }],
    added: { 111: { ts: Date.now(), trackId: '', name: '' } },
  });
  const p1 = createPlaylist(byTitle);
  const r1 = await p1.removeTrack({ id: '111' });
  assert.equal(r1.ok, true);
  assert.equal(r1.alreadyRemoved, true);
  assert.equal(byTitle.calls.change.length, 0);

  // Два одинаковых «Артист — Трек» — неоднозначно: честный отказ, метка
  // остаётся (трек на месте), на сервер ничего не уходит.
  const ambiguous = removalEnvironment({
    tracks: [
      { id: 777, title: 'Артист — Трек' },
      { id: 888, title: 'Артист — Трек' },
    ],
    added: { 111: { ts: Date.now(), trackId: '', name: 'Артист — Трек.mp3' } },
  });
  const p2 = createPlaylist(ambiguous);
  const r2 = await p2.removeTrack({ id: '111' });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /несколько одинаковых/);
  assert.equal(ambiguous.calls.change.length, 0);
  assert.equal(p2.has('111'), true, 'метка не снимается: трек в плейлисте есть');
});

test('playlist: addTrack отклоняет URL аудио вне allowlist', async () => {
  const env = removalEnvironment({ tracks: [], added: {} });
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '111', url: 'https://evil.example/x.mp3' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Недопустимый адрес аудио/);
  assert.equal(env.calls.change.length, 0);
});

test('playlist: healAdded снимает метки треков, убранных вручную в клиенте', async () => {
  const now = Date.now();
  const env = removalEnvironment({
    tracks: [{ id: 777, albumId: 0 }],
    added: {
      111: { ts: now, trackId: '777', name: 'Артист — Трек.mp3' },
      222: { ts: now, trackId: '999', name: 'Артист — Другой.mp3' },
      333: now,
    },
  });
  const playlist = createPlaylist(env);
  const changed = await playlist.healAdded();
  assert.equal(changed, true);
  assert.equal(playlist.has('111'), true, 'присутствующий трек остаётся отмеченным');
  assert.equal(playlist.has('222'), false, 'убранный вручную — метка снята');
  assert.equal(playlist.has('333'), true, 'старая запись без ugc-id не тронута вслепую');
});

test('playlist: healAdded не снимает метку при двух одинаковых записях', async () => {
  const now = Date.now();
  const env = removalEnvironment({
    tracks: [
      { id: 777, title: 'Артист — Трек' },
      { id: 888, title: 'Артист — Трек' },
    ],
    added: { 111: { ts: now, trackId: '', name: 'Артист — Трек.mp3' } },
  });
  const playlist = createPlaylist(env);
  const changed = await playlist.healAdded();
  assert.equal(changed, false, 'неоднозначность — не отсутствие трека');
  assert.equal(playlist.has('111'), true);
});

test('playlist: download читает поток с пределом и таймаутом, а не blob() целиком', async () => {
  const env = environment();
  const audioUrl =
    'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3';
  let seenSignal = null;
  let cancelled = false;
  const orig = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url) === audioUrl) {
      seenSignal = init.signal || null;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            // Фейковый кусок больше лимита: читатель обязан отменить чтение
            // и бросить «слишком большой», не накапливая тело.
            read: async () => ({ done: false, value: { length: 200 * 1024 * 1024 } }),
            cancel: async () => {
              cancelled = true;
            },
          }),
        },
      };
    }
    return orig(url, init);
  };
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '111' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Файл слишком большой/);
  assert.equal(cancelled, true, 'чтение отменено при превышении лимита');
  assert.ok(seenSignal instanceof AbortSignal, 'fetch получает сигнал таймаута');
  assert.equal(env.calls.uploadUrl, 0, 'файл не уходит в загрузку');
});

test('playlist: обрыв сети при отправке файла повторяется один раз в тот же upload-target', async () => {
  const env = environment();
  const base = env.fetchImpl;
  let attempts = 0;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://upload.example/put')) {
      attempts += 1;
      if (attempts === 1) throw new TypeError('Failed to fetch');
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.equal(attempts, 2, 'было две попытки отправки');
  assert.equal(env.calls.uploadUrl, 1, 'повтор идёт в тот же адрес, без нового upload-url');
});

test('playlist: 409 ALREADY_UPLOADED после обрыва считается успехом', async () => {
  const env = environment();
  const base = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://upload.example/put')) {
      return reply('{"result":"ALREADY_UPLOADED"}', { status: 409 });
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.equal(result.trackId, '777');
});

test('playlist: двойной обрыв отправки и сетевой отказ скачивания дают понятные ошибки', async () => {
  const env = environment();
  const base = env.fetchImpl;
  let attempts = 0;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://upload.example/put')) {
      attempts += 1;
      throw new TypeError('Failed to fetch');
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const upload = await playlist.addTrack({ id: '111' });
  assert.equal(upload.ok, false);
  assert.equal(attempts, 2, 'повтор ровно один');
  assert.match(upload.error, /Не удалось отправить файл/);
  assert.match(upload.error, /Failed to fetch/);

  const env2 = environment();
  const base2 = env2.fetchImpl;
  env2.fetchImpl = async (url, init = {}) => {
    if (String(url).includes('raw.githubusercontent.com')) throw new TypeError('Failed to fetch');
    return base2(url, init);
  };
  const download = await createPlaylist(env2).addTrack({ id: '222' });
  assert.equal(download.ok, false);
  assert.match(download.error, /Не удалось скачать восстановленную версию/);
  assert.match(download.error, /Failed to fetch/);
  assert.equal(env2.calls.uploadUrl, 0, 'после отказа скачивания загрузка не начинается');
});

/** Среда с мутируемым составом «сервера» для clearAll. */
function clearEnvironment(trackCount = 250) {
  const storage = memoryStorage({
    ymUid: JSON.stringify({ value: 12345 }),
    oauth: JSON.stringify({ value: 'test-token' }),
  });
  storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 12345, kind: 1000, cover: true, updated: Date.now() }),
  );
  storage.setItem(
    'ymu:uncensored:added:v1',
    JSON.stringify({
      111: { ts: Date.now(), trackId: '777', name: 'Артист — Трек.mp3' },
      222: { ts: Date.now(), trackId: '888', name: 'Артист — Другой.mp3' },
    }),
  );
  const state = {
    revision: 5,
    tracks: Array.from({ length: trackCount }, (_, i) => ({ id: 9000 + i, title: 'T' + i })),
  };
  const calls = { change: [], getPlaylist: 0 };
  const document = { createElement: () => fakeCanvas() };
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text.endsWith('/playlists/1000/change')) {
      const diff = JSON.parse(init.body.get('diff'));
      assert.equal(init.body.get('revision'), String(state.revision), 'revision всегда свежий');
      for (const op of diff) {
        if (op.op === 'delete') state.tracks.splice(op.from, op.to - op.from);
      }
      state.revision++;
      calls.change.push(diff);
      return reply({ result: { success: true } });
    }
    if (text.endsWith('/playlists/1000')) {
      calls.getPlaylist += 1;
      return reply({ result: { kind: 1000, revision: state.revision, tracks: [...state.tracks] } });
    }
    if (text.includes('/playlists/list')) {
      return reply({ result: [{ kind: 1000, title: 'Yunex Uncensored' }] });
    }
    return reply({}, { status: 404 });
  };
  const catalog = {
    record: (id) => ({
      id,
      title: 'Трек',
      artists: 'Артист',
      url: 'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3',
    }),
  };
  return { storage, document, fetchImpl, catalog, calls, state };
}

test('playlist: clearAll удаляет весь состав чанками и сбрасывает отметки', async () => {
  const env = clearEnvironment(250);
  const playlist = createPlaylist(env);
  assert.equal(playlist.has('111'), true);
  const events = [];
  playlist.onChange((reason) => events.push(reason));

  const result = await playlist.clearAll();
  assert.equal(result.ok, true);
  assert.equal(result.removed, 250);
  assert.equal(env.state.tracks.length, 0, 'состав на сервере пуст');
  assert.equal(env.calls.change.length, 3, 'удаление чанками по 100 с головы');
  assert.deepEqual(env.calls.change[0], [{ op: 'delete', from: 0, to: 100 }]);
  assert.deepEqual(env.calls.change[2], [{ op: 'delete', from: 0, to: 50 }]);
  assert.equal(playlist.has('111'), false, 'отметки сброшены');
  assert.deepEqual(playlist.addedIds(), []);
  assert.equal(playlist.status().kind, '1000', 'сам плейлист не удаляется');
  assert.ok(events.includes('track-removed'), 'подписчики уведомлены');
});

test('playlist: clearAll пустого плейлиста ничего на сервер не отправляет', async () => {
  const env = clearEnvironment(0);
  const playlist = createPlaylist(env);
  const result = await playlist.clearAll();
  assert.equal(result.ok, true);
  assert.equal(result.removed, 0);
  assert.equal(env.calls.change.length, 0);
  assert.deepEqual(playlist.addedIds(), [], 'устаревшие отметки всё равно сброшены');
});

test('playlist: clearAll без плейлиста не создаёт его ради очистки', async () => {
  const env = environment();
  // Отметки принадлежат текущему аккаунту: без состояния v1 они читаются
  // из per-UID ключа v2 (глобальный legacy-ключ без явного владельца не наш).
  env.storage.setItem(
    'ymu:uncensored:added:v2:12345',
    JSON.stringify({ 111: { ts: Date.now(), trackId: '777', name: 'x.mp3' } }),
  );
  const playlist = createPlaylist(env);
  assert.equal(playlist.has('111'), true);
  const result = await playlist.clearAll();
  assert.equal(result.ok, true);
  assert.equal(result.removed, 0);
  assert.equal(env.calls.create, 0, 'плейлист не создавался');
  assert.equal(playlist.has('111'), false, 'отметки сброшены');
});

test('playlist: addTrack с готовым Blob не скачивает файл повторно', async () => {
  const env = environment();
  let audioHits = 0;
  const orig = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).includes('raw.githubusercontent.com')) audioHits++;
    return orig(url, init);
  };
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({
    id: '111',
    blob: new Blob(['prefetched-bytes'], { type: 'audio/mpeg' }),
  });
  assert.equal(result.ok, true);
  assert.equal(env.calls.put, 1, 'файл при этом загружен в плейлист');
  assert.equal(audioHits, 0, 'скачивания не было: Blob взят готовый');
});

/** Среда, где ответ списка плейлистов управляется тестом. */
function listEnv(responder, opts = {}) {
  const env = environment(opts);
  const base = env.fetchImpl;
  let calls = 0;
  env.fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/playlists/list')) {
      calls++;
      return responder(calls, text, init);
    }
    return base(url, init);
  };
  env.listCalls = () => calls;
  return env;
}

test('playlist: 503/429/сеть/битый список не создают плейлист', async () => {
  const cases = [
    ['503', () => reply({}, { status: 503 })],
    ['429', () => reply({}, { status: 429 })],
    ['401', () => reply({}, { status: 401 })],
    [
      'сеть',
      () => {
        throw new Error('offline');
      },
    ],
    ['не-массив result', () => reply({ result: { items: [] } })],
    ['пустой ответ', () => reply(null)],
    ['название без kind', () => reply({ result: [{ title: 'Yunex Uncensored' }] })],
  ];
  for (const [name, responder] of cases) {
    const env = listEnv(responder);
    const playlist = createPlaylist(env);
    const result = await playlist.addTrack({ id: '111' });
    assert.equal(result.ok, false, `${name}: без ложного успеха`);
    assert.equal(env.calls.create, 0, `${name}: create не вызывается`);
    assert.equal(env.calls.put, 0, `${name}: файл не загружается`);
    assert.equal(env.listCalls(), 1, `${name}: список запрашивался`);
    if (name === '401') assert.match(result.error, /войти в аккаунт/);
  }
});

test('playlist: пустой список разрешает создание, повтор после 503 работает', async () => {
  const env = listEnv((call) => (call === 1 ? reply({}, { status: 503 }) : reply({ result: [] })));
  const playlist = createPlaylist(env);
  const first = await playlist.addTrack({ id: '111' });
  assert.equal(first.ok, false);
  assert.equal(env.calls.create, 0, 'при 503 создание запрещено');
  const second = await playlist.addTrack({ id: '111' });
  assert.equal(second.ok, true);
  assert.equal(second.playlistKind, '1000');
  assert.equal(env.calls.create, 1, 'после подтверждённого пустого списка создание разрешено');
  assert.equal(env.calls.put, 1);
});

test('playlist: при неопределённой проверке используется подтверждённый кэш, force — ошибка', async () => {
  const env = listEnv(() => reply({}, { status: 503 }));
  env.storage.setItem(
    'ymu:uncensored:playlist:v2:12345',
    JSON.stringify({ uid: 12345, kind: 2000, cover: true, updated: Date.now() }),
  );
  const playlist = createPlaylist(env);
  const result = await playlist.addTrack({ id: '111' });
  assert.equal(result.ok, true);
  assert.equal(result.playlistKind, '2000', 'используется кэш своего UID');
  assert.equal(env.calls.create, 0);
  assert.equal(env.calls.put, 1);
  await assert.rejects(playlist.ensure(true), /503|список/i);
  assert.equal(env.calls.create, 0, 'force не создаёт плейлист при неопределённости');
});

test('playlist: аккаунты изолированы по UID — отметки и kind не перетекают', async () => {
  const env = listEnv((_, text) => {
    const uid = /\/users\/(\d+)\/playlists\/list/.exec(text)?.[1] || '';
    return reply({
      result: [{ kind: uid === '111' ? 1000 : 2000, title: 'Yunex Uncensored' }],
    });
  });
  env.storage.setItem('ymUid', JSON.stringify({ value: 111 }));
  const playlist = createPlaylist(env);
  const first = await playlist.addTrack({ id: '111' });
  assert.equal(first.ok, true);
  assert.equal(first.playlistKind, '1000');
  assert.equal(playlist.has('111'), true);

  // Меняем UID до какой-либо фоновой синхронизации.
  env.storage.setItem('ymUid', JSON.stringify({ value: 222 }));
  assert.equal(playlist.status().uid, 222);
  assert.equal(playlist.status().kind, '', 'kind прошлого аккаунта не показывается');
  assert.equal(playlist.has('111'), false, 'отметка A не блокирует добавление B');

  const second = await playlist.addTrack({ id: '111' });
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, undefined);
  assert.equal(second.playlistKind, '2000', 'плейлист аккаунта B');
  assert.equal(env.calls.put, 2, 'файл загружен и в аккаунт B');
  assert.equal(playlist.status().kind, '2000');
  assert.deepEqual(playlist.addedIds(), ['111']);

  // Возврат к A отдаёт собственные сохранённые отметки A.
  env.storage.setItem('ymUid', JSON.stringify({ value: 111 }));
  assert.equal(playlist.status().uid, 111);
  assert.equal(playlist.status().kind, '1000');
  assert.equal(playlist.has('111'), true);
  assert.deepEqual(playlist.addedIds(), ['111']);
});

test('playlist: миграция v1 переносит отметки только явному владельцу', async () => {
  const env = environment();
  env.storage.setItem('ymUid', JSON.stringify({ value: 111 }));
  env.storage.setItem(
    'ymu:uncensored:playlist:v1',
    JSON.stringify({ uid: 111, kind: 1000, cover: true, updated: Date.now() }),
  );
  env.storage.setItem(
    'ymu:uncensored:added:v1',
    JSON.stringify({ 111: { ts: Date.now(), trackId: '777', name: 'x.mp3' } }),
  );
  const playlist = createPlaylist(env);
  assert.equal(playlist.has('111'), true);
  assert.ok(env.storage.getItem('ymu:uncensored:added:v2:111'), 'отметки перенесены в v2');
  assert.equal(env.storage.getItem('ymu:uncensored:added:v1'), null, 'legacy-ключ потреблён');

  // Другой аккаунт не получает чужие отметки и не удаляет их.
  env.storage.setItem('ymUid', JSON.stringify({ value: 222 }));
  assert.equal(playlist.has('111'), false);
  assert.equal(env.storage.getItem('ymu:uncensored:added:v2:222'), null);
  assert.equal(env.storage.getItem('ymu:uncensored:added:v1'), null);

  // Третий аккаунт при чужом/отсутствующем состоянии ничего не наследует.
  const env2 = environment();
  env2.storage.setItem('ymUid', JSON.stringify({ value: 333 }));
  env2.storage.setItem(
    'ymu:uncensored:added:v1',
    JSON.stringify({ 111: { ts: Date.now(), trackId: '777', name: 'x.mp3' } }),
  );
  const other = createPlaylist(env2);
  assert.equal(other.has('111'), false, 'без явного владельца отметки не наши');
  assert.equal(env2.storage.getItem('ymu:uncensored:added:v2:333'), null);
});

test('playlist: v2-состояние своего UID разрешает миграцию legacy-отметок', async () => {
  const env = environment();
  env.storage.setItem('ymUid', JSON.stringify({ value: 12345 }));
  env.storage.setItem(
    'ymu:uncensored:playlist:v2:12345',
    JSON.stringify({ uid: 12345, kind: 2000, cover: true, updated: Date.now() }),
  );
  env.storage.setItem('ymu:uncensored:added:v1', JSON.stringify({ 222: Date.now() }));
  const playlist = createPlaylist(env);
  assert.equal(playlist.has('222'), true);
  assert.ok(env.storage.getItem('ymu:uncensored:added:v2:12345'));
  assert.equal(env.storage.getItem('ymu:uncensored:added:v1'), null);
});

test('playlist: форматы UID — обёртка, строка, число; некорректные отклоняются', async () => {
  const valid = [
    ['{"value":12345}', 12345],
    ['12345', 12345],
    ['"12345"', 12345],
  ];
  for (const [raw, expected] of valid) {
    const env = environment();
    env.storage.setItem('ymUid', raw);
    const playlist = createPlaylist(env);
    assert.equal(playlist.status().uid, expected, `UID ${raw}`);
  }
  const invalid = ['0', '-5', '"abc"', '"12abc"', '12.5', 'null', '{}', '[123]', '""'];
  for (const raw of invalid) {
    const env = environment();
    env.storage.setItem('ymUid', raw);
    const playlist = createPlaylist(env);
    assert.equal(playlist.status().uid, 0, `отклонён UID ${raw}`);
    const result = await playlist.addTrack({ id: '111' });
    assert.equal(result.ok, false);
    assert.match(result.error, /аккаунт/);
    assert.equal(env.calls.list, 0, `без запросов для ${raw}`);
  }
});

test('playlist: смена UID в очереди не отправляет задачу в новый аккаунт', async () => {
  const env = listEnv((_, text) => {
    const uid = /\/users\/(\d+)\/playlists\/list/.exec(text)?.[1] || '';
    return reply({
      result: [{ kind: uid === '111' ? 1000 : 2000, title: 'Yunex Uncensored' }],
    });
  });
  env.storage.setItem('ymUid', JSON.stringify({ value: 111 }));
  let releaseUpload;
  const uploadGate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  const base = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/loader/upload-url')) {
      await uploadGate;
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const first = playlist.addTrack({ id: '111' });
  const second = playlist.addTrack({ id: '222' });
  await new Promise((r) => setTimeout(r, 5));
  env.storage.setItem('ymUid', JSON.stringify({ value: 222 }));
  releaseUpload();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, false, 'первый запрос уже ушёл в A, но отметка не переносится');
  assert.match(r1.error, /Аккаунт сменился/);
  assert.equal(r2.ok, false, 'вторая задача не уходит в новый аккаунт');
  assert.match(r2.error, /Аккаунт сменился/);
  assert.equal(env.calls.uploadUrl, 1, 'был только запрос первого аккаунта');
  assert.equal(env.calls.put, 1);
  assert.equal(env.storage.getItem('ymu:uncensored:added:v2:222'), null);
});

test('playlist: отменённая задача очереди не начинает загрузку', async () => {
  const env = environment();
  let releaseUpload;
  const uploadGate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  const base = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/loader/upload-url')) {
      await uploadGate;
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const first = playlist.addTrack({ id: '111' });
  const controller = new AbortController();
  const second = playlist.addTrack({ id: '222' }, { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 5));
  controller.abort();
  releaseUpload();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.aborted, true);
  assert.equal(env.calls.uploadUrl, 1);
  assert.equal(env.calls.put, 1);
});

test('playlist: download учитывает внешний AbortSignal', async () => {
  const env = environment();
  const audioUrl =
    'https://raw.githubusercontent.com/Yunex-data/Yunex_data03/refs/heads/main/tracks/111.mp3';
  let seenSignal = null;
  let fetchAborted = false;
  const base = env.fetchImpl;
  env.fetchImpl = (url, init = {}) => {
    if (String(url) === audioUrl) {
      seenSignal = init.signal;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          fetchAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    return base(url, init);
  };
  const playlist = createPlaylist(env);
  const controller = new AbortController();
  const pending = playlist.downloadBlob(audioUrl, { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 5));
  controller.abort();
  await assert.rejects(pending, /отменена/);
  assert.equal(fetchAborted, true, 'внутренний fetch отменён');
  assert.equal(seenSignal?.aborted, true);
});
