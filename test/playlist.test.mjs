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
      return reply({
        result: { 'post-target': 'https://upload.example/put', 'ugc-track-id': 777 },
      });
    }
    if (text.startsWith('https://upload.example/put')) {
      calls.put += 1;
      assert.ok(init.body instanceof FormData, 'файл уходит через FormData');
      return reply({});
    }
    if (text === 'https://cdn.example/track.mp3') {
      return reply('audio', { headers: { 'content-length': '11' } });
    }
    return reply({}, { status: 404 });
  };
  const catalog = {
    record: (id) => ({
      id,
      title: 'Трек',
      artists: 'Артист',
      url: 'https://cdn.example/track.mp3',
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
  assert.equal(env.calls.createAuth, 'OAuth test-token', 'запись требует токен клиента');
  assert.equal(env.calls.uploadAuth, 'OAuth test-token', 'загрузка тоже авторизуется');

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
