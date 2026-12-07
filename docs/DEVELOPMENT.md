# Разработка Yunex

Документ для тех, кто собирает и меняет Yunex: архитектура, сборка бандла,
отладка на живом клиенте и проверки перед коммитом.

## Требования

- Windows 10/11 x64 — приложение работает только с десктопным клиентом
  Яндекс Музыки.
- Node.js 18+ и npm.
- Установленный клиент Яндекс Музыки (для ручной проверки).

```cmd
npm install
npm start
```

`prestart` собирает внедряемый бандл (`npm run build:inject`), поэтому после
правок в `inject/` достаточно перезапустить `npm start`.

## Скрипты

| Команда | Что делает |
|---|---|
| `npm run build:inject` | esbuild → `inject/dist/bundle.js` (IIFE + inline sourcemap) |
| `npm run check` | `node --check` по всем JS-файлам + сборка и разбор бандла |
| `npm test` | `node --test test/` — core, каталог, CDP, настройки, бандл |
| `npm run lint` | ESLint (flat config) |
| `npm run format` | Prettier |
| `npm run typecheck` | `tsc --noEmit` для launcher и inject (JSDoc/`checkJs`) |
| `npm run pack` | переносимая папка `build/Yunex` |
| `npm run dist` | установщик NSIS в `dist/` |
| `npm run dist:dir` | распакованная сборка для быстрой проверки |

Перед коммитом: `npm run check && npm test && npm run lint && npm run typecheck`.

## Архитектура

```
main.js                 жизненный цикл Electron: окно, трей, хоткей, лог
launcher/
  config.js             порты, таймауты, лимиты
  log.js                лог с ротацией (yunex.log → .1)
  client.js             процесс клиента, случайный порт, порт-файл, CDP-цели
  cdp.js                CDP-клиент: open/send/evaluate/on, таймауты
  injector.js           Page.addScriptToEvaluateOnNewDocument, Page/Runtime
  clientManager.js      FSM idle → launching → attached → injected → closed
  tray.js               меню и статус трея
  appSettings.js        настройки приложения (JSON в userData)
  bundle.js             чтение собранного бандла
  updates.js            сравнение версий и последний релиз GitHub
inject/
  index.js              точка входа бандла (ES-модули)
  settings.js           настройки страницы
  catalog.js            per-source TTL/backoff, кэш, слияние
  native.js             мост к штатному плееру (sonata)
  fast.js               opt-in зеркала GitHub
  player.js             хук getFileInfo / getFileInfoBatch
  boot.js               связка каталога и плеера
  ui/                   панель: index.js, drag.js, dom.js, styles.css
  vendor/core.js        парсеры, allowlist, слияние каталога
```

### Бандл страницы

Модули в `inject/` — ES-модули, но в клиент попадает один файл:
`tools/build-inject.js` собирает `inject/index.js` в IIFE с inline sourcemap.
`launcher/bundle.js` читает `inject/dist/bundle.js`, считает sha1 и оборачивает
код в guard по `window.__YMU_BUNDLE__`, чтобы повторная инъекция не запускала
второй экземпляр.

В git бандл не входит (`.gitignore`: `inject/dist/`). После `git clone` его
нужно собрать: `npm run build:inject` (или просто `npm start`).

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

- `test/core.test.mjs` — границы `allowedUrl`, парсеры, поиск.
- `test/catalog.test.mjs` — загрузчик каталога с фейковыми `fetch`/часами:
  TTL, backoff, кэш между сессиями.
- `test/cdp.test.mjs` — мок WebSocket-сервер: таймауты, ошибки, события.
- `test/app.test.mjs` — настройки, бандл, выбор страницы и порта.

Тесты не требуют Electron и живого клиента; Windows-специфичный код
(PowerShell, трей, NSIS) ими не покрыт — его проверяют вручную на Windows.

## Сборка установщика

```cmd
npm run dist
```

Результат — `dist\Yunex-Setup-<версия>.exe` (NSIS, per-user, без прав
администратора). Electron Fuses отключают `RunAsNode` и `NODE_OPTIONS`,
включают шифрование cookie и проверку целостности ASAR.

Подпись кода не настроена: для публичных релизов нужен сертификат
(SignPath Foundation или Azure Trusted Signing). Без подписи SmartScreen
показывает предупреждение.

CI (`.github/workflows/ci.yml`) на windows-latest выполняет `npm ci`,
`build:inject`, `check`, `test`, `lint`, `prettier --check`, `typecheck`,
собирает NSIS и складывает exe + SHA256 в artifact. Релиз по тегу `v*`
публикует установщик и `SHA256SUMS.txt` (`.github/workflows/release.yml`).
