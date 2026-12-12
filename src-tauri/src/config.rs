// Константы приложения: таймауты, порты, лимиты.
//
// Значения совпадают с прежним Electron-лаунчером (launcher/config.js),
// чтобы поведение после миграции не изменилось.

pub const APP_NAME: &str = "Yunex";
pub const DATA_DIR_NAME: &str = "yunex";

// Отладочный порт выбирается случайным из ephemeral-диапазона, а не
// фиксированного 9333: сканирование локалхоста всё ещё возможно, но
// перебор всех 16k портов для чужого процесса заметно дороже.
pub const PORT_MIN: u16 = 49152;
pub const PORT_MAX: u16 = 65535;
pub const PORT_TRIES: u32 = 20;
// Старый диапазон: нужен инструментам и для совместимости с 0.2.x.
pub const LEGACY_PORT_MIN: u16 = 9333;
pub const LEGACY_PORT_MAX: u16 = 9400;

pub const WATCHDOG_MS: u64 = 5000;
/// Пока клиент не подключён, watchdog просыпается чаще: так ручной запуск
/// Яндекс Музыки замечается примерно за секунду.
pub const IDLE_TICK_MS: u64 = 1000;
pub const REATTACH_MS: u64 = 3_000;
pub const STATUS_EVERY_MS: u64 = 5_000;
pub const WAIT_PAGE_MS: u64 = 20_000;
pub const RELOAD_COOLDOWN_MS: u64 = 15_000;
pub const CLIENT_STOP_WAIT_MS: u64 = 4_000;
/// Пауза между попытками перезапустить клиент, который пользователь открыл
/// сам (без отладочного порта).
pub const RECOVER_COOLDOWN_MS: u64 = 20_000;
/// Больше этого числа перезапусков подряд не делаем: если клиент не отдаёт
/// отладочный порт, лучше оставить его в покое до явной команды.
pub const MAX_RECOVER_ATTEMPTS: u32 = 4;
/// Таймаут одного ответа CDP. Раньше было 30 секунд: зависшая страница
/// блокировала watchdog и создавала ощущение «приложение повисло».
pub const CDP_TIMEOUT_MS: u64 = 10_000;

pub const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
pub const LOG_FILE: &str = "yunex.log";
pub const PORT_FILE: &str = "port.json";

pub const UPDATE_REPO: &str = "mlotov/yunex";
pub const RELEASES_URL: &str = "https://github.com/mlotov/yunex/releases";

/// Настройки Telegram-бота для сообщений о цензуре (токен — только локально).
pub const TELEGRAM_CONFIG_FILE: &str = "telegram.json";
/// Журнал принятых сообщений о цензуре (JSONL, по одному сообщению в строке).
pub const REPORT_LOG_FILE: &str = "censor-reports.jsonl";
/// Репозиторий, куда fallback-доставка создаёт GitHub Issue через `gh`.
pub const REPORT_REPO: &str = "Yunex-data/Yunex_data03";
