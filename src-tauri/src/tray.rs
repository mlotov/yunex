// Иконка и меню в трее.
//
// Галочки отражают реальное состояние: состояние страницы приходит из
// watchdog вместе с событием `yunex://status`, а настройки приложения
// читаются напрямую из хранилища.

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::manager::Command;

/// Чек-пункты меню и иконки трея, которые синхронизируются с состоянием.
pub struct TrayItems {
    pub mirrors: CheckMenuItem<Wry>,
    pub badges: CheckMenuItem<Wry>,
    pub start_with_app: CheckMenuItem<Wry>,
    pub auto_start: CheckMenuItem<Wry>,
    pub check_updates: CheckMenuItem<Wry>,
    pub notifications: CheckMenuItem<Wry>,
    /// Обычная иконка и иконка с жёлтой точкой «клиент подключён».
    pub icon_idle: Image<'static>,
    pub icon_active: Image<'static>,
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Открыть панель", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "Обновить базу", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let mirrors = CheckMenuItem::with_id(
        app,
        "mirrors",
        "Зеркала для аудио",
        true,
        false,
        None::<&str>,
    )?;
    let badges = CheckMenuItem::with_id(
        app,
        "badges",
        "Метки цензуры в списках",
        true,
        true,
        None::<&str>,
    )?;
    let start_with_app = CheckMenuItem::with_id(
        app,
        "start_with_app",
        "Запускать Яндекс Музыку вместе с Yunex",
        true,
        true,
        None::<&str>,
    )?;
    let auto_start = CheckMenuItem::with_id(
        app,
        "auto_start",
        "Автозапуск Yunex",
        true,
        false,
        None::<&str>,
    )?;
    let check_updates = CheckMenuItem::with_id(
        app,
        "check_updates",
        "Проверять обновления автоматически",
        true,
        false,
        None::<&str>,
    )?;
    let notifications = CheckMenuItem::with_id(
        app,
        "notifications",
        "Системные уведомления",
        true,
        true,
        None::<&str>,
    )?;
    let check_now =
        MenuItem::with_id(app, "check_now", "Проверить обновления…", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let restart = MenuItem::with_id(app, "restart", "Перезапустить клиент", true, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", "Статус…", true, None::<&str>)?;
    let diagnostics =
        MenuItem::with_id(app, "diagnostics", "Скопировать диагностику", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open,
            &refresh,
            &sep1,
            &mirrors,
            &badges,
            &start_with_app,
            &auto_start,
            &check_updates,
            &notifications,
            &check_now,
            &sep2,
            &restart,
            &status,
            &diagnostics,
            &sep3,
            &quit,
        ],
    )?;

    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    let icon_idle = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    let icon_active = Image::from_bytes(include_bytes!("../icons/tray-on.png"))?;

    // Меню создаётся уже после загрузки настроек: сразу выставляем галочки,
    // иначе до первого изменения статуса они показывали бы значения по
    // умолчанию вместо сохранённых пользователем.
    if let Some(state) = app.try_state::<crate::AppState>() {
        let settings = state
            .settings
            .lock()
            .map(|store| store.all())
            .unwrap_or_default();
        let status = state
            .status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_default();
        let _ = mirrors.set_checked(status.mirrors);
        let _ = badges.set_checked(status.badges);
        let _ = start_with_app.set_checked(settings.start_client_with_app);
        let _ = auto_start.set_checked(settings.auto_start);
        let _ = check_updates.set_checked(settings.check_updates);
        let _ = notifications.set_checked(settings.notifications);
    }

    TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip("Yunex")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                send(tray.app_handle(), Command::OpenPanel);
            }
        })
        .build(app)?;

    let _ = app.manage(TrayItems {
        mirrors,
        badges,
        start_with_app,
        auto_start,
        check_updates,
        notifications,
        icon_idle,
        icon_active,
    });
    Ok(())
}

fn send(app: &AppHandle, command: Command) {
    if let Some(state) = app.try_state::<crate::AppState>() {
        let _ = state.tx.send(command);
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    crate::ylog!("tray menu: {}", id);
    match id {
        "open" => send(app, Command::OpenPanel),
        "refresh" => send(app, Command::RefreshCatalog),
        "restart" => send(app, Command::Restart),
        "check_now" => send(app, Command::CheckUpdates),
        "mirrors" => {
            let next = toggle_page(app, "mirrors", |s| s.mirrors, |i| &i.mirrors);
            send(
                app,
                Command::SetPageSetting {
                    key: "mirrors".to_string(),
                    value: next,
                },
            );
        }
        "badges" => {
            let next = toggle_page(app, "badges", |s| s.badges, |i| &i.badges);
            send(
                app,
                Command::SetPageSetting {
                    key: "badges".to_string(),
                    value: next,
                },
            );
        }
        "start_with_app" => {
            let next = toggle_app(app, "startClientWithApp", |s| s.start_client_with_app, |i| &i.start_with_app);
            send(
                app,
                Command::SetAppSetting {
                    key: "startClientWithApp".to_string(),
                    value: next,
                },
            );
        }
        "auto_start" => {
            let next = toggle_app(app, "autoStart", |s| s.auto_start, |i| &i.auto_start);
            send(
                app,
                Command::SetAppSetting {
                    key: "autoStart".to_string(),
                    value: next,
                },
            );
        }
        "check_updates" => {
            let next = toggle_app(app, "checkUpdates", |s| s.check_updates, |i| &i.check_updates);
            send(
                app,
                Command::SetAppSetting {
                    key: "checkUpdates".to_string(),
                    value: next,
                },
            );
        }
        "notifications" => {
            toggle_app(app, "notifications", |s| s.notifications, |i| &i.notifications);
        }
        "status" => show_status(app),
        "diagnostics" => copy_diagnostics(app),
        "quit" => {
            // Менеджер сам снимет инжект/очистит страницу и выйдет (shutdown()).
            send(app, Command::Shutdown);
            // Страховка: если поток менеджера завис (например, на длинной
            // операции с клиентом) и штатный выход не начался, выходим
            // принудительно через 4 секунды — висящий Yunex хуже, чем
            // пропущенная очистка страницы (соединение с CDP всё равно
            // рвётся вместе с процессом, и скрипт не перерегистрируется).
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(4));
                crate::ylog!("quit: manager did not exit within 4s, forcing exit");
                app.exit(0);
            });
        }
        _ => {}
    }
}

fn toggle_page<SF, IF>(app: &AppHandle, key: &str, status_pick: SF, item_pick: IF) -> bool
where
    SF: Fn(&crate::manager::Status) -> bool,
    IF: Fn(&TrayItems) -> &CheckMenuItem<Wry>,
{
    let current = app
        .try_state::<crate::AppState>()
        .and_then(|state| state.status.lock().ok().map(|s| status_pick(&s)))
        .unwrap_or_else(|| {
            app.try_state::<TrayItems>()
                .and_then(|items| item_pick(&items).is_checked().ok())
                .unwrap_or(false)
        });
    let next = !current;
    if let Some(items) = app.try_state::<TrayItems>() {
        let _ = item_pick(&items).set_checked(next);
    }
    // Оптимистично обновляем общий статус, чтобы иконка/меню не "залипали".
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(mut status) = state.status.lock() {
            match key {
                "mirrors" => status.mirrors = next,
                "badges" => status.badges = next,
                _ => {}
            }
        }
    }
    next
}

fn toggle_app<SF, IF>(app: &AppHandle, key: &str, settings_pick: SF, item_pick: IF) -> bool
where
    SF: Fn(&crate::settings::AppSettings) -> bool,
    IF: Fn(&TrayItems) -> &CheckMenuItem<Wry>,
{
    let current = app
        .try_state::<crate::AppState>()
        .and_then(|state| state.settings.lock().ok().map(|s| settings_pick(&s.all())))
        .unwrap_or_else(|| {
            app.try_state::<TrayItems>()
                .and_then(|items| item_pick(&items).is_checked().ok())
                .unwrap_or(false)
        });
    let next = !current;
    if let Some(items) = app.try_state::<TrayItems>() {
        let _ = item_pick(&items).set_checked(next);
    }
    // Оптимистично обновляем локальную копию настроек.
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(mut settings) = state.settings.lock() {
            settings.set(key, next);
        }
    }
    next
}

pub fn show_status(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("status") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn copy_diagnostics(app: &AppHandle) {
    let status = app
        .try_state::<crate::AppState>()
        .map(|state| {
            let snapshot = state
                .status
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            format!(
                "Yunex {}\nСостояние: {}\nCDP: {}{}\nКлиент: {} {}\nБаза: {}",
                env!("CARGO_PKG_VERSION"),
                snapshot.state,
                if snapshot.connected { "активен" } else { "нет" },
                if snapshot.port > 0 {
                    format!(", порт {}", snapshot.port)
                } else {
                    String::new()
                },
                snapshot.exe,
                snapshot.version,
                snapshot.catalog
            )
        })
        .unwrap_or_else(|| "Yunex".to_string());
    // Диагностика уходит в буфер обмена (её часто вставляют в чаты):
    // не светим имя пользователя в полных путях.
    let status = redact_paths(&status);
    let copied = copy_to_clipboard(&status);
    crate::ylog!(
        "diagnostics{}:\n{}",
        if copied { " (скопированы)" } else { "" },
        status
    );
    show_status(app);
}

/// Заменить конкретные пути профиля пользователя на плейсхолдеры переменных
/// окружения (`%USERPROFILE%` и т.д.) — для текста, уходящего наружу.
pub fn redact_paths(text: &str) -> String {
    let mut out = text.to_string();
    for var in ["USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        if let Ok(value) = std::env::var(var) {
            if value.is_empty() {
                continue;
            }
            let placeholder = format!("%{var}%");
            out = out.replace(&value, &placeholder);
            let slashed = value.replace('\\', "/");
            if slashed != value {
                out = out.replace(&slashed, &placeholder);
            }
        }
    }
    out
}

/// Копирование текста через `clip.exe`: без лишних зависимостей.
fn copy_to_clipboard(text: &str) -> bool {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let Ok(mut child) = Command::new("clip.exe")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(stdin) = child.stdin.as_mut() {
        if stdin.write_all(text.as_bytes()).is_err() {
            return false;
        }
    }
    child.wait().map(|status| status.success()).unwrap_or(false)
}
