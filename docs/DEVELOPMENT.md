# Разработка Yunex

Документ для тех, кто собирает и меняет Yunex: архитектура, сборка бандла,
отладка на живом клиенте и проверки перед коммитом.

## Требования

- Windows 10/11 x64 — приложение работает только с десктопным клиентом
  Яндекс Музыки.
- Node.js `^20.19.0 || ^22.13.0 || >=24` и npm.
- Установленный клиент Яндекс Музыки (для ручной проверки).
- Для сборки Tauri-версии: Rust 1.92+, target `x86_64-pc-windows-gnu` и MinGW-w64
  GCC 14+ (или MSVC Build Tools). Инструкция — в разделе «Tauri 2».

```cmd
npm install
npm run app:dev
```

`app:dev` собирает внедряемый бандл (`npm run build:inject`) и запускает
debug-сборку Tauri, поэтому после правок в `inject/` достаточно перезапустить
команду.

## Скрипты

| Команда | Что делает |
|---|---|
| `npm run build:inject` | esbuild → `inject/dist/bundle.js` (минифицированный IIFE без inline sourcemap) |
| `npm run check` | `node --check` по всем JS-файлам + сборка и разбор бандла |
| `npm test` | `node --test` — core, каталог, CDP, настройки, бандл |
| `npm run lint` | ESLint (flat config) |
| `npm run format` | Prettier |
| `npm run typecheck` | `tsc --noEmit` для `tools/` и `inject/` (JSDoc/`checkJs`) |
| `npm run app:dev` | Tauri в режиме разработки |
| `npm run app:build` | релизный `yunex.exe` в `src-tauri/target/release` |
| `npm run app:check` | `cargo check` без линковки |
| `npm run app:bundle` | NSIS-установщик (нужен `cargo tauri`) |

Перед коммитом: `npm run check && npm test && npm run lint && npm run typecheck`.

## Архитектура

```
tools/lib/
  config.js             порты, таймауты, лимиты
  client.js             клиент: случайный порт, порт-файл, CDP-цели
  cdp.js                CDP-клиент: open/send/evaluate/on, таймауты
  bundle.js             чтение собранного бандла
  updates.js            сравнение версий и последний релиз GitHub
inject/
  index.js              точка входа бандла (ES-модули)
  settings.js           настройки страницы
  catalog.js            per-source TTL/backoff, кэш, слияние
  native.js             мост к штатному плееру (sonata)
  fast.js               opt-in зеркала GitHub
  aliveState.js         дедупликация/TTL/backoff проверок доступности записей
  versionSwitch.js      переключение версий трека с откатом override
  player.js             хук getFileInfo / getFileInfoBatch
  boot.js               связка каталога и плеера
  ui/                   панель: index.js, drag.js, dom.js, styles.css
  vendor/core.js        парсеры, allowlist, слияние каталога
```

### Tauri 2

Поставляемая версия собирается на Tauri 2: один `yunex.exe` без Chromium.
Внедряемая часть (`inject/`) встраивается в бинарник через `include_str!`,
поэтому патчить файлы клиента по-прежнему не нужно.

```
src-tauri/
  Cargo.toml            tauri 2, serde, tungstenite (ws без TLS)
  tauri.conf.json       окно статуса, трей, NSIS, capabilities
  icons/                иконки приложения и трея
  src/
    main.rs             точка входа (windows_subsystem = "windows")
    lib.rs              сборка Tauri, команды окна статуса, AppState
    config.rs           порты, таймауты, лимиты (1:1 с tools/lib/config.js)
    log.rs              синхронный лог с ротацией
    settings.rs         настройки приложения + автозапуск (HKCU\...\Run)
    client.rs           поиск exe, старт/стоп процесса, /json/list, порт-файл
    cdp.rs              синхронный CDP-клиент поверх tungstenite
    injector.rs         Page.addScriptToEvaluateOnNewDocument, evaluate, диагностика
    manager.rs          FSM idle → launching → attached → injected → closed
    tray.rs             меню и иконка трея
    updates.rs          последний релиз GitHub через PowerShell + .NET TLS
    bundle.rs           include_str! бандла и guard по __YMU_BUNDLE__
ui-dist/index.html      окно статуса (глобальный __TAURI__, без сборщика)
```

Установка тулчейна без прав администратора (per-user, GNU-таргет):

```cmd
rustup-init.exe -y --default-host x86_64-pc-windows-gnu --profile minimal
:: распаковать winlibs MinGW-w64 в %USERPROFILE%\.local\mingw64
:: %USERPROFILE%\.cargo\config.toml:
:: [target.x86_64-pc-windows-gnu]
:: linker = "C:\\Users\\<user>\\.local\\mingw64\\bin\\gcc.exe"
:: ar = "C:\\Users\\<user>\\.local\\mingw64\\bin\\ar.exe"
set PATH=%USERPROFILE%\.local\mingw64\bin;%USERPROFILE%\.cargo\bin;%PATH%
npm run build:inject
cd src-tauri && cargo build --release
```

`cargo build --release` создаёт одиночный `yunex.exe` (без Chromium и
devDependencies), установщик — `cargo tauri build` или CI. Профиль релиза:
`opt-level = "s"`, LTO, `codegen-units = 1`, `panic = "abort"`, `strip`.
Фактический размер exe — около 4,2–4,5 МБ (жёсткий лимит CI — 12 МБ).

Переменные окружения для отладки: `YMU_EXE` (путь к exe клиента), `YMU_PORT`
(фиксированный отладочный порт), `YMU_DATA` (каталог данных). Флаг
`yunex.exe --status` сразу открывает окно статуса — удобно проверять
интерфейс, не трогая трей; `cargo run -- --status` делает то же в dev-сборке.

### Бандл страницы

Модули в `inject/` — ES-модули, но в клиент попадает один файл:
`tools/build-inject.js` собирает `inject/index.js` в минифицированный IIFE без inline sourcemap.
`tools/lib/bundle.js` читает `inject/dist/bundle.js`, считает sha1 и оборачивает
код в guard по `window.__YMU_BUNDLE__`, чтобы повторная инъекция не запускала
второй экземпляр.

В git бандл не входит (`.gitignore`: `inject/dist/`). После `git clone` его
нужно собрать: `npm run build:inject` (или просто `npm run app:dev`).

### Плейлист «Yunex Uncensored»

Внутренний API клиента (`api.music.yandex.net`) требует для записи заголовок
`Authorization: OAuth <токен>`: токен лежит в `localStorage` клиента в ключе
`oauth` (`{value, expires}`). Без него создание отвечает `401`, а без
параметра `visibility` — `400`. Поэтому:

- создание: `POST users/{uid}/playlists/create?visibility=private&title=…&description=…`;
- раздел «Коллекция» принудительно не открывается: плейлист создаётся через
  внутренний API, чтобы не сбивать пользователя с текущего экрана;
- если сохранённый `kind` потерян, плейлист ищется по названию через
  `users/{uid}/playlists/list`, чтобы не создавать дубликат;
- загрузка: `POST loader/upload-url?uid=…&playlist-id=uid:kind&path=…`, затем
  `POST` файла на `post-target` (`multipart/form-data`, без записи на диск);
- состояние — per-UID ключи `ymu:uncensored:playlist:v2:<uid>` и
  `ymu:uncensored:added:v2:<uid>` в `localStorage`; старые `…:v1` читаются и
  мигрируются только для совпадающего `uid`, legacy-состояние остаётся
  зеркалом для совместимости. `kind` и число добавленных треков транслируются
  в окно статуса Tauri (в файл настроек не дублируются).

### Порты и безопасность

- Клиент запускается с `--remote-debugging-port=<случайный свободный порт>`
  (49152–65535). Старый диапазон 9333–9399 сканируется только для
  совместимости с уже запущенным клиентом и `tools/*`.
- Текущий порт и pid пишутся в `%APPDATA%\yunex\port.json`; файл старше суток
  игнорируется, порт проверяется через `/json/list`.
- Порт слушает только `127.0.0.1`, но любой локальный процесс может
  подключиться. Переход на `--remote-debugging-pipe` запланирован; при его
  реализации `tools/eval.js`, `runfile.js`, `shot.js` и `netwatch.js` нужно
  перевести на pipe-транспорт.

## Отладка на живом клиенте

Клиент должен быть запущен Yunex (или вручную с отладочным портом).

```cmd
node tools/eval.js "window.__YMU && window.__YMU.uiState()"
node tools/runfile.js script.js
node tools/shot.js screenshot.png
node tools/netwatch.js 10
```

- `eval.js` — выполнить выражение в странице и получить JSON.
- `runfile.js` — то же для файла (удобно для длинных сниппетов).
- `shot.js` — скриншот окна клиента.
- `netwatch.js [минуты]` — реальные байты по хостам и минутам через
  `Network.*`. Единственный надёжный способ говорить об объёме трафика;
  без него измеренные цифры в отчётах не использовать.

Лог приложения: `%APPDATA%\yunex\yunex.log` (ротация в `.1` при > 2 МБ).
В лог попадают сообщения `[Yunex]` из консоли страницы и исключения
`Runtime.exceptionThrown`, поэтому ошибки бандла видны без DevTools.

Кнопка «Скопировать диагностику» в трее кладёт в буфер состояние CDP, версию
клиента, найден ли webpack runtime, состояние каталога и плеера — это шаблон
для issue.

## Тесты

- `test/core.test.mjs` — границы `allowedUrl`, парсеры, поиск (включая транслит и опечатки).
- `test/catalog.test.mjs` — загрузчик каталога с фейковыми `fetch`/часами:
  TTL, backoff, кэш между сессиями.
- `test/cdp.test.mjs` — мок WebSocket-сервер: таймауты, ошибки, события.
- `test/report.test.mjs` — сообщения о цензуре и о битых записях.
- `test/playlist.test.mjs` — Yunex Uncensored: добавление, удаление, самолечение.
- `test/player.test.mjs` — хуки плеера, per-track override и исключения.
- `test/censor.test.mjs` — бейджи ⚡ в строках, страница «Мне нравится» (⚡ у кнопки скачивания).
- `test/playlist-header.test.mjs` — молния в шапке плейлиста: вставка рядом со скачиванием, пакетное добавление в Yunex Uncensored.
- `test/native.test.mjs` — состояние нативного плеера и `reload()`.
- `test/fast.test.mjs` — зеркала аудио, проверки доступности и fallback на raw.
- `test/alive-state.test.mjs` — дедупликация, TTL и backoff проверок доступности.
- `test/version-switch.test.mjs` — переключение версий и откат override при ошибках.
- `test/library.test.mjs` — закреплённые треки библиотеки, имя файла загрузки, настройки и исключения.
- `test/app.test.mjs` — настройки, бандл, выбор страницы и порта.

Тесты не требуют собранного приложения и живого клиента; Windows-специфичный код
(PowerShell, трей, NSIS) ими не покрыт — его проверяют вручную на Windows.

## Сборка установщика

```cmd
npm run app:bundle
```

Результат — NSIS-установщик (per-user, без прав администратора) в
`src-tauri/target/release/bundle/nsis`. Для CI и релизов достаточно
`cargo build --release`: получается портативный `yunex.exe`.

Подпись кода не настроена: для публичных релизов нужен сертификат
(SignPath Foundation или Azure Trusted Signing). Без подписи SmartScreen
показывает предупреждение.

CI (`.github/workflows/ci.yml`) на windows-latest выполняет `npm ci`,
`build:inject`, `check`, `test`, `lint`, `prettier --check`, `typecheck`,
собирает `cargo build --release` и складывает `yunex.exe` в artifact.
Релиз по тегу `v*` публикует портативный архив и `SHA256SUMS.txt`
(`.github/workflows/release.yml`).
