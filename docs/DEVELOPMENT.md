# Разработка Yunex

Документ для тех, кто собирает и меняет Yunex: архитектура, сборка бандла,
отладка на живом клиенте и проверки перед коммитом.

## Требования

- Windows 10/11 x64 — приложение работает только с десктопным клиентом
  Яндекс Музыки.
- Node.js `^20.19.0 || ^22.13.0 || >=24` и npm.
- Установленный клиент Яндекс Музыки (для ручной проверки).
- Для ручной проверки расширения: Chromium-браузер 111+ (Chrome, Edge, Brave)
  и/или Firefox 128+.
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
| `npm run extension:build` | сборка обоих расширений: `dist/chromium/`, `dist/firefox/` и ZIP-архивы |
| `npm run extension:build:chromium` | только Chromium-расширение (`dist/chromium/`, `dist/yunex-chromium-<версия>.zip`) |
| `npm run extension:build:firefox` | только Firefox-расширение (`dist/firefox/`, `dist/yunex-firefox-<версия>.zip`) |
| `npm run check` | `node --check` по всем JS-файлам + сборка и разбор бандла |
| `npm test` | `node --test` — core, каталог, CDP, настройки, бандл |
| `npm run lint` | ESLint (flat config) |
| `npm run format` | Prettier |
| `npm run typecheck` | `tsc --noEmit` для `tools/` и `inject/` (JSDoc/`checkJs`) |
| `npm run app:dev` | Tauri в режиме разработки |
| `npm run app:build` | релизный `yunex.exe` в `src-tauri/target/release` |
| `npm run app:check` | `cargo check` без линковки |
| `npm run app:bundle` | NSIS-установщик (нужен `cargo tauri`) |

Перед коммитом: `npm run check && npm test && npm run lint && npm run typecheck && npm run extension:build`.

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

### Расширение для браузера

`extension/` — два браузерных варианта на той же бизнес-логике, что и десктоп.
Исходники расширения не дублируют каталог, плеер, метки и плейлист: esbuild
собирает их из тех же модулей `inject/*`.

```
extension/
  main/index.js         MAIN-мир: settings-зеркало, catalog, native, fast, player,
                        playlist, censor, installBoot
  isolated/index.js     ISOLATED-мир: settings/library на browser.storage.local,
                        installUi, синхронизация с MAIN, ответы popup
  background/index.js   service worker (Chromium) / event page (Firefox)
  popup/                popup.html, popup.css, popup.js
  shared/               protocol.js, bridge.js, browser-api.js, storage.js, mirrors.js
```

- **MAIN-мир** работает в контексте страницы: хук `getFileInfo`/`getFileInfoBatch`,
  каталог, нативная подмена, метки и плейлист ведут себя как в десктопе. OAuth-токен
  Яндекс Музыки остаётся на странице и никогда не уходит в background, popup или
  `browser.storage.local`.
- **ISOLATED-мир** владеет настройками и библиотекой в `browser.storage.local`
  (ключи `ymu:settings:v1`, `ymu:library:v1`), монтирует панель через `installUi`
  и держит зеркало состояния для popup/фона. Команды из popup и действия панели
  проксируются в MAIN через RPC.
- **Мост** (`shared/bridge.js`, `shared/protocol.js`): канал инициирует ISOLATED
  случайным `channel` и шлёт `hello`, пока MAIN не ответит. MAIN принимает только
  `event.source === window` и точный `location.origin`, привязывает канал один раз
  за загрузку и исполняет только методы из белого списка `METHODS`; ISOLATED
  проверяет форму каждого ответа, таймаут по умолчанию 10 с (у долгих методов
  больше). Никаких `eval`, `Function` и произвольных имён методов.
- **Firefox и Xray**: content script видит объекты из мира страницы через
  Xray-обёртку, поэтому `isPlainObject` в `protocol.js` принимает прототип
  `Object.prototype` страницы (экземпляры классов по-прежнему отвергаются). Это
  отличие найдено на живом Firefox 162 и покрыто тестом протокола.
- **Фон**: `background/index.js` ставит заголовок и бейдж вкладки по сообщениям
  `yunex:tab-state`; адаптер `browser-api.js` поддерживает и `chrome.*` с
  callback/`runtime.lastError`, и `browser.*` с промисами.
- **Popup** читает `browser.storage.local` и опрашивает активную вкладку
  `music.yandex.ru`: статус подключения, счётчики, переключатели (антицензура,
  метки, зеркала, скачивание), обновление каталога, версия, ссылка на GitHub.

**CSP и `declarativeNetRequest`.** Страница `music.yandex.ru` отдаёт CSP, в
которой нет ни GitHub, ни хостов зеркал (`connect-src`/`media-src`). Поэтому в
манифест включено статическое правило `rules/csp.json`: для `main_frame`
`music.yandex.ru` удаляются заголовки `content-security-policy` и
`content-security-policy-report-only`. Это осознанный компромисс: главный документ
теряет CSP страницы, зато каталог, аудио и скачивание работают напрямую с GitHub и
зеркал без сторонних серверов. Нужны Chrome 111+ и Firefox 113+; в Firefox
минимум 128 из-за `world: "MAIN"` у content script.

**Манифесты и сборка.** `tools/build-extension.js` собирает оба варианта в плоский
набор файлов (`manifest.json`, `main.js`, `isolated.js`, `background.js`,
`popup.html`, `popup.css`, `popup.js`, `rules/csp.json`, `icons/32.png`,
`icons/128.png`):

- Chromium: MV3, `background.service_worker`, `minimum_chrome_version: "111"`;
- Firefox: MV3, `background.scripts` (event page),
  `browser_specific_settings.gecko.id = "yunex@mlotov.github.io"`,
  `strict_min_version: "128.0"`.

`dist/chromium/` и `dist/firefox/` — готовые к загрузке папки; рядом лежат
`dist/yunex-chromium-<версия>.zip` и `dist/yunex-firefox-<версия>.zip` (собственный
писатель ZIP на CRC32/deflate, без новых зависимостей). `dist/` в git не входит.

**Разрешения и приватность.** `storage`, `declarativeNetRequest`; хосты:
`music.yandex.ru`, `raw.githubusercontent.com`, `gh-proxy.com`, `gh-proxy.org`,
`ghfast.top`, `testingcf.jsdelivr.net`. Нет телеметрии, рекламы, аккаунтов Yunex и
удалённого исполняемого кода. Зеркала выключены по умолчанию. Создание и пополнение
плейлиста «Yunex Uncensored» требует входа в аккаунт Яндекс Музыки: без него
кнопка `⚡` показывает ошибку «Нужно войти в аккаунт Яндекс Музыки».

### Плейлист «Yunex Uncensored»

Текущий веб-клиент ходит в API `api.music.yandex.ru` с Passport-cookie страницы
(`credentials: 'include'`) и не шлёт `Authorization: OAuth …`: `oauth`-токен в
`localStorage` больше не хранится, а UID аккаунта клиент пишет в cookie `ymUid`
как `{"value": <uid>}` (через `containerStorage`, то есть `document.cookie`). Без
cookie входа запись отвечает `401`/`403`, а без параметра `visibility` — `400`.
`localStorage`-ключи `ymUid` и `_ym_uid` читаются только как запасной вариант
для старых версий. Поэтому:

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

### Расширение в браузере

1. Соберите `npm run extension:build`.
2. Chromium: `chrome://extensions` → «Режим разработчика» → «Загрузить
   распакованное расширение» → `dist/chromium`.
   Firefox 128+: `about:debugging#/runtime/this-firefox` → «Загрузить временное
   дополнение…» → `dist/firefox/manifest.json`.
3. Откройте `https://music.yandex.ru`, нажмите иконку расширения — popup покажет
   статус подключения и счётчики. На странице поиска панель открывается сама, на
   главной — кнопкой-лаунчером слева внизу.

Что проверено на живых браузерах (Chromium 159 / Chrome for Testing и Firefox
162, headless):

- загрузка обоих расширений, подключение моста MAIN↔ISOLATED, монтирование
  панели, каталог из 3 488 записей и кэш `ymu:catalog:v2`;
- поиск «Кинолента» → 1 результат, запуск восстановленной версии из панели,
  подмена потока (запрос к `raw.githubusercontent.com/.../tracks/48591617`),
  кнопка «Восстановленная версия» / «Оригинал трека»;
- метки `⚡` на выдаче поиска и в плеер-баре; клик без входа в аккаунт даёт
  ошибку «Нужно войти в аккаунт Яндекс Музыки»;
- popup: статус, счётчики, переключатели антицензуры/меток/зеркал/скачивания,
  подсказка про зеркала, обновление каталога, сохранение настроек между
  перезагрузками страницы;
- Chromium: скачивание файла `Баста - Кинолента.mp3` через пункт «Скачать»;
- Firefox: снятие CSP подтверждено в странице — inline-скрипт выполняется,
  `fetch` к `raw.githubusercontent.com` возвращает `206`, `Audio` получает
  `loadedmetadata` (263 с); после клика по строке в панели `PerformanceObserver`
  фиксирует запрос к восстановленному треку со статусом `206`.

Реальные ограничения браузеров и окружения:

- **Закрытый Shadow DOM.** Панель монтируется с `attachShadow({mode: 'closed'})`,
  поэтому из страницы и обычного WebDriver её DOM не виден. В Chromium для
  автоматизации используется CDP (`DOM.getDocument` с `pierce: true` →
  `DOM.resolveNode`), в Firefox — клики по координатам через WebDriver Actions и
  проверка состояния через MAIN-мир/popup. Для ручной проверки это не мешает.
- **Флаги Chrome.** Официальный Chrome 160 игнорирует `--load-extension` в
  headless-режиме; для автоматизации используйте Chrome for Testing/Chromium/Edge
  либо загружайте папку вручную через `chrome://extensions`. После навигации в
  пустой начальной вкладке CfT переходите на `music.yandex.ru` через CDP
  `Page.navigate`.
- **Звук в headless Firefox.** В headless-сборке Firefox нет аудиовыхода, поэтому
  прогресс плеера остаётся на `00:00`, хотя запрос восстановленного потока
  уходит и возвращается `206`. Фактическое воспроизведение звука нужно проверять
  в обычном (не headless) Firefox.
- **Плейлист с реальным аккаунтом.** Создание/пополнение «Yunex Uncensored» и
  дедупликация требуют входа в аккаунт Яндекс Музыки; в автоматизации без
  учётных данных проверен только путь ошибки без входа. Логика добавления,
  поиска и дедупликации покрыта `test/playlist.test.mjs`, а прокси и хранилище
  расширения — тестами `test/extension-*.test.mjs`.
- **Firefox-дополнение.** Временное дополнение сбрасывается после перезапуска
  Firefox; для постоянной установки нужна подпись AMO (в проекте не настроена).
- **Правило CSP.** `rules/csp.json` снимает CSP только с главного документа
  `music.yandex.ru` и требует `declarativeNetRequest`; при отключённом или
  заблокированном правиле запросы к GitHub и зеркалам со страницы упрутся в CSP.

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
- `test/extension-protocol.test.mjs` — белый список методов, очистка настроек и записей, валидаторы запросов/ответов/событий и Xray-совместимый `isPlainObject`.
- `test/extension-bridge.test.mjs` — рукопожатие, RPC, события, проверка источника/origin, таймауты и ошибки сериализации.
- `test/extension-mirrors.test.mjs` — адаптер `chrome.*`/`browser.*`, хранилище настроек и библиотеки, зеркала каталога/плеера/плейлиста/нативного плеера, окно длинного списка, прокси зеркал.
- `test/extension-build.test.mjs` — сборка Chromium и Firefox: манифесты, флаги MV3, CSP-правило, состав файлов, бандлы без ESM, ZIP-архивы.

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
`build:inject`, `extension:build`, `check`, `test`, `lint`, `prettier --check`,
`typecheck`, собирает `cargo build --release` и складывает `yunex.exe` в artifact.
Релиз по тегу `v*` собирает Tauri и расширения и публикует портативный архив,
ZIP-архивы расширений (`yunex-chromium-<версия>.zip`, `yunex-firefox-<версия>.zip`),
NSIS-установщик и `SHA256SUMS.txt` (`.github/workflows/release.yml`).
