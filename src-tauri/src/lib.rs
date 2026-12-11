// Yunex: компаньон для Яндекс Музыки на Tauri 2.
//
// Приложение не патчит клиент: оно запускает официальный Яндекс Музыку с
// отладочным портом и внедряет свой бандл через CDP. Вся логика страницы
// живёт в inject/ и собирается esbuild; здесь — только процесс, CDP и трей.

pub mod bundle;
pub mod cdp;
pub mod client;
pub mod config;
pub mod injector;
pub mod log;
pub mod manager;
pub mod settings;
pub mod single_instance;
pub mod tray;
pub mod updates;

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Manager, State};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

use manager::{Command, Status};
use settings::{AppSettings, SettingsStore};

pub struct AppState {
    pub tx: std::sync::mpsc::Sender<Command>,
    pub status: Arc<Mutex<Status>>,
    pub settings: Arc<Mutex<SettingsStore>>,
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

    // Глобальная горячая клавиша панели: Ctrl+Shift+Y, как в Electron-версии.
    let shortcut = tauri_plugin_global_shortcut::Shortcut::new(
        Some(
            tauri_plugin_global_shortcut::Modifiers::CONTROL
                | tauri_plugin_global_shortcut::Modifiers::SHIFT,
        ),
        tauri_plugin_global_shortcut::Code::KeyY,
    );
    let hotkey = shortcut.clone();

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut == &hotkey
                        && event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed
                    {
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
            let tx = manager::spawn(handle.clone(), settings.clone(), status.clone());
            // Следующие запуски будят этот экземпляр через событие:
            // watcher превращает сигнал в открытие панели/окна статуса.
            single_instance::spawn_watcher(activate_event, handle.clone(), tx.clone());
            app.manage(AppState {
                tx,
                status,
                settings,
            });

            tray::create(&handle)?;

            match app.global_shortcut().register(shortcut.clone()) {
                Ok(()) => crate::ylog!("hotkey registered: Ctrl+Shift+Y"),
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
            show_status_window,
            hide_status_window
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
