// Yunex: компаньон для Яндекс Музыки на Tauri 2.
//
// Приложение не патчит клиент: оно запускает официальный Яндекс Музыку с
// отладочным портом и внедряет свой бандл через CDP. Вся логика страницы
// живёт в inject/ и собирается esbuild; здесь — только процесс, CDP и трей.

pub mod bundle;
pub mod cdp;
pub mod client;
pub mod config;
pub mod heartbeat;
pub mod injector;
pub mod log;
pub mod manager;
pub mod reports;
pub mod settings;
pub mod single_instance;
pub mod tray;
pub mod updates;

use std::str::FromStr;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use manager::{Command, Status};
use settings::{AppSettings, SettingsStore};

pub struct AppState {
    pub tx: std::sync::mpsc::Sender<Command>,
    pub status: Arc<Mutex<Status>>,
    pub settings: Arc<Mutex<SettingsStore>>,
    /// Текущая зарегистрированная горячая клавиша (меняется из окна статуса).
    pub hotkey: Arc<Mutex<Shortcut>>,
}

/// Системное уведомление, если настройка `notifications` включена.
pub fn notify(app: &tauri::AppHandle, body: &str) {
    let enabled = app
        .try_state::<AppState>()
        .map(|state| {
            state
                .settings
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get("notifications")
                .unwrap_or(true)
        })
        .unwrap_or(true);
    if !enabled {
        return;
    }
    #[cfg(desktop)]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title("Yunex")
            .body(body)
            .show();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusPayload {
    status: Status,
    settings: AppSettings,
    version: String,
}

fn lock_status(status: &Arc<Mutex<Status>>) -> Status {
    status
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

#[tauri::command]
fn get_status(state: State<AppState>) -> StatusPayload {
    let settings = state
        .settings
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .all();
    StatusPayload {
        status: lock_status(&state.status),
        settings,
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[tauri::command]
fn open_panel(state: State<AppState>) {
    let _ = state.tx.send(Command::OpenPanel);
}

#[tauri::command]
fn refresh_catalog(state: State<AppState>) {
    let _ = state.tx.send(Command::RefreshCatalog);
}

#[tauri::command]
fn restart_client(state: State<AppState>) {
    let _ = state.tx.send(Command::Restart);
}

#[tauri::command]
fn set_app_setting(state: State<AppState>, key: String, value: bool) {
    let _ = state.tx.send(Command::SetAppSetting { key, value });
}

#[tauri::command]
fn set_page_setting(state: State<AppState>, key: String, value: bool) {
    let _ = state.tx.send(Command::SetPageSetting { key, value });
}

#[tauri::command]
fn check_updates(state: State<AppState>) {
    let _ = state.tx.send(Command::CheckUpdates);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TelegramState {
    configured: bool,
    chat_id: String,
}

#[tauri::command]
fn get_telegram_state() -> TelegramState {
    let cfg = reports::load_config(&settings::data_dir());
    TelegramState {
        configured: reports::is_configured(&cfg),
        chat_id: cfg.chat_id,
    }
}

/// Сохранить токен бота и chat_id локально (telegram.json в каталоге данных).
/// Токен обратно фронтенду не возвращается: get_telegram_state отдаёт только
/// факт настройки и chat_id.
#[tauri::command]
fn set_telegram_config(token: String, chat_id: String) -> Result<(), String> {
    let token = token.trim().to_string();
    let chat_id = chat_id.trim().to_string();
    if token.is_empty() && chat_id.is_empty() {
        return reports::save_config(
            &settings::data_dir(),
            &reports::TelegramConfig::default(),
        );
    }
    // Пустой токен при уже сохранённом — оставить старый (поле в UI не показывает
    // существующий токен, меняется только chat_id).
    let dir = settings::data_dir();
    let existing = reports::load_config(&dir);
    let token = if token.is_empty() {
        existing.bot_token.clone()
    } else {
        token
    };
    if token.is_empty() || chat_id.is_empty() {
        return Err("Укажите и токен бота, и chat_id".to_string());
    }
    if !token.contains(':') || token.len() < 20 {
        return Err("Похоже, токен бота некорректен: ожидается формат 123456789:AA...".to_string());
    }
    reports::save_config(
        &dir,
        &reports::TelegramConfig { bot_token: token, chat_id },
    )
}

#[tauri::command]
fn test_telegram() -> Result<String, String> {
    let cfg = reports::load_config(&settings::data_dir());
    if !reports::is_configured(&cfg) {
        return Err("Сначала укажите токен бота и chat_id и сохраните их".to_string());
    }
    reports::send_telegram(&cfg, "Yunex: тестовое сообщение о цензуре — всё работает.")
        .map_err(|e| format!("Не удалось отправить в Telegram: {e}"))?;
    Ok("Тестовое сообщение отправлено в Telegram".to_string())
}

#[tauri::command]
fn show_status_window(app: tauri::AppHandle) {
    tray::show_status(&app);
}

#[tauri::command]
fn hide_status_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("status") {
        let _ = window.hide();
    }
}

/// Разобрать строку-акселератор (`Ctrl+Shift+Y`); не вышло — клавиша по умолчанию.
fn parse_hotkey(value: &str) -> Shortcut {
    Shortcut::from_str(value.trim()).unwrap_or_else(|_| {
        Shortcut::new(
            Some(
                tauri_plugin_global_shortcut::Modifiers::CONTROL
                    | tauri_plugin_global_shortcut::Modifiers::SHIFT,
            ),
            tauri_plugin_global_shortcut::Code::KeyY,
        )
    })
}

#[tauri::command]
fn set_hotkey(
    app: tauri::AppHandle,
    state: State<AppState>,
    accelerator: String,
) -> Result<String, String> {
    let accelerator = accelerator.trim().to_string();
    let new_shortcut = Shortcut::from_str(&accelerator)
        .map_err(|e| format!("Неверная комбинация клавиш: {e}"))?;
    if new_shortcut.mods.is_empty() {
        return Err("Нужен модификатор: Ctrl, Alt, Shift или Win".to_string());
    }
    let old = state
        .hotkey
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if old != new_shortcut {
        app.global_shortcut()
            .unregister(old.clone())
            .map_err(|e| format!("Не удалось снять старую комбинацию: {e}"))?;
        if let Err(e) = app.global_shortcut().register(new_shortcut.clone()) {
            // Вернуть прежнюю комбинацию, чтобы не остаться без клавиши.
            let _ = app.global_shortcut().register(old);
            return Err(format!("Не удалось зарегистрировать комбинацию: {e}"));
        }
        *state
            .hotkey
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = new_shortcut;
        crate::ylog!("hotkey changed: {}", accelerator);
    }
    state
        .settings
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .set_hotkey(&accelerator);
    Ok(accelerator)
}

/// Хвост журнала для окна статуса (последние ~48 КБ, пути отредактированы).
#[tauri::command]
fn get_log_tail() -> Result<String, String> {
    let path = settings::data_dir().join(config::LOG_FILE);
    let raw = std::fs::read(&path).map_err(|e| e.to_string())?;
    let start = raw.len().saturating_sub(48 * 1024);
    let mut text = String::from_utf8_lossy(&raw[start..]).into_owned();
    if start > 0 {
        if let Some(index) = text.find('\n') {
            text.drain(..=index);
        }
    }
    Ok(tray::redact_paths(&text))
}

#[tauri::command]
fn open_logs_folder() {
    let dir = settings::data_dir();
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer").arg(dir).spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = &dir;
    }
}

#[tauri::command]
fn open_download_page() {
    updates::open_url("https://music.yandex.ru/");
}

pub fn run() {
    // Единственный экземпляр: если Yunex уже запущен, этот процесс только
    // будит первый (панель в клиенте откроет он) и сразу завершается —
    // без второго значка в трее, watchdog и горячей клавиши.
    // Guard держит мьютекс до конца run(): пока жив кадр, второй запуск
    // видит, что слот занят.
    let _instance = match single_instance::claim() {
        Some(guard) => guard,
        None => return,
    };
    let activate_event = _instance.event_handle();

    // Глобальная горячая клавиша панели: настраивается в окне статуса,
    // по умолчанию Ctrl+Shift+Y, как в Electron-версии. Начальное значение
    // читаем из settings.json до Builder (setup загрузит хранилище ещё раз).
    let initial_hotkey =
        SettingsStore::load(settings::data_dir().join("settings.json")).hotkey();
    let shortcut = parse_hotkey(&initial_hotkey);
    let current_hotkey = Arc::new(Mutex::new(shortcut.clone()));
    let hotkey_state = current_hotkey.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    let is_current = {
                        let current = hotkey_state
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        shortcut == &*current
                    };
                    if is_current {
                        if let Some(state) = app.try_state::<AppState>() {
                            let _ = state.tx.send(Command::OpenPanel);
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let data_dir = settings::data_dir();
            let _ = std::fs::create_dir_all(&data_dir);
            log::init_log(&data_dir.join(config::LOG_FILE), config::LOG_MAX_BYTES);
            crate::ylog!(
                "Yunex starting {} {} {}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );

            let store = SettingsStore::load(data_dir.join("settings.json"));
            if store.get("autoStart").unwrap_or(false) {
                if let Ok(exe) = std::env::current_exe() {
                    settings::apply_autostart(true, &exe);
                }
            }
            let settings = Arc::new(Mutex::new(store));
            let status = Arc::new(Mutex::new(Status {
                state: "idle".to_string(),
                ..Default::default()
            }));

            let handle = app.handle().clone();
            let hb_port = heartbeat::start(Arc::new(reports::ReportService::new(
                data_dir.clone(),
            )));
            let tx = manager::spawn(handle.clone(), settings.clone(), status.clone(), hb_port);
            // Следующие запуски будят этот экземпляр через событие:
            // watcher превращает сигнал в открытие панели/окна статуса.
            single_instance::spawn_watcher(activate_event, handle.clone(), tx.clone());
            app.manage(AppState {
                tx,
                status,
                settings,
                hotkey: current_hotkey,
            });

            tray::create(&handle)?;

            match app.global_shortcut().register(shortcut.clone()) {
                Ok(()) => crate::ylog!("hotkey registered: {}", initial_hotkey),
                Err(e) => crate::ylog!("hotkey registration failed: {}", e),
            }

            // `yunex.exe --status` открывает окно статуса сразу: удобно для
            // проверки интерфейса без клика по трею.
            if std::env::args().any(|arg| arg == "--status") {
                tray::show_status(&handle);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_status,
            open_panel,
            refresh_catalog,
            restart_client,
            set_app_setting,
            set_page_setting,
            check_updates,
            get_telegram_state,
            set_telegram_config,
            test_telegram,
            show_status_window,
            hide_status_window,
            set_hotkey,
            get_log_tail,
            open_logs_folder,
            open_download_page
        ])
        .on_window_event(|window, event| {
            // Закрытие окна статуса прячет его в трей, а не завершает приложение.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Yunex");
}
