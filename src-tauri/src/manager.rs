// Жизненный цикл клиента Яндекс Музыки: idle → launching → attached → injected.
//
// Watchdog не перезапускает клиент после того, как пользователь закрыл его
// вручную, но раз в 10 секунд ищет уже запущенный отладочный порт и
// переподключается, если цель CDP была пересоздана.
//
// Весь цикл живёт в одном фоновом потоке. Интерфейс (окно статуса и трей)
// получает состояние через общий `Status` и событие `yunex://status`.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager as TauriManager};

use crate::client;
use crate::config;
use crate::injector::Injector;
use crate::settings::SettingsStore;

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: String,
    pub connected: bool,
    pub port: u16,
    pub exe: String,
    pub version: String,
    pub catalog: String,
    pub playlist_kind: String,
    pub mirrors: bool,
    pub badges: bool,
    pub enabled: bool,
    /// Настройки страницы, выбранные, но ещё не подтверждённые на странице.
    pub pending_page_settings: Vec<String>,
    /// Исключения антицензуры со страницы (только количество, без содержимого).
    pub excluded_count: u32,
    pub running: bool,
}

/// Ключи настроек, которые живут на странице клиента.
const PAGE_SETTING_KEYS: [&str; 3] = ["mirrors", "badges", "enabled"];

fn is_page_setting_key(key: &str) -> bool {
    PAGE_SETTING_KEYS.contains(&key)
}

fn page_setting_expression(key: &str, value: bool) -> String {
    let mut patch = serde_json::Map::new();
    patch.insert(key.to_string(), Value::Bool(value));
    format!(
        "(function(){{try{{var Y=window.__YMU;if(!Y||!Y.booted||!Y.settings)return false;return Y.settings.set({});}}catch(e){{return false;}}}})()",
        Value::Object(patch)
    )
}

/// Подтверждение только по реальному результату `settings.set()`: объект
/// настроек с нужным ключом и значением, а не любой `Ok(_)` от evaluate.
fn page_setting_confirmed(raw: &Value, key: &str, value: bool) -> bool {
    raw.as_object()
        .and_then(|obj| obj.get(key))
        .and_then(Value::as_bool)
        == Some(value)
}

/// Применяет все pending-настройки через `apply`; удаляет только
/// подтверждённые. Ошибка/false/неподтверждённый ответ оставляют pending.
fn apply_pending_page<F>(
    pending: &mut BTreeMap<String, bool>,
    mut apply: F,
) -> Vec<(String, bool)>
where
    F: FnMut(&str, bool) -> Result<Value, String>,
{
    let entries: Vec<(String, bool)> = pending.iter().map(|(k, v)| (k.clone(), *v)).collect();
    let mut applied = Vec::new();
    for (key, value) in entries {
        match apply(&key, value) {
            Ok(raw) if page_setting_confirmed(&raw, &key, value) => {
                pending.remove(&key);
                applied.push((key, value));
            }
            Ok(raw) => crate::ylog!("page setting not confirmed: {}={} ({})", key, value, raw),
            Err(e) => crate::ylog!("page setting apply failed: {}={} ({})", key, value, e),
        }
    }
    applied
}

/// Синхронизирует значения страницы в трей/статус, не перезаписывая
/// ожидающие подтверждения настройки старыми значениями страницы.
fn sync_page_settings<F>(page: &Value, pending: &BTreeMap<String, bool>, mut apply: F)
where
    F: FnMut(&str, bool),
{
    for key in PAGE_SETTING_KEYS {
        if pending.contains_key(key) {
            continue;
        }
        if let Some(value) = page.get(key).and_then(Value::as_bool) {
            apply(key, value);
        }
    }
}

fn page_setting_label(key: &str) -> &str {
    match key {
        "mirrors" => "зеркала",
        "badges" => "метки",
        "enabled" => "антицензура",
        other => other,
    }
}

fn pending_page_label(keys: &[String]) -> String {
    keys.iter()
        .map(|key| page_setting_label(key))
        .collect::<Vec<_>>()
        .join(", ")
}

pub enum Command {
    OpenPanel,
    RefreshCatalog,
    Restart,
    SetPageSetting { key: String, value: bool },
    SetAppSetting { key: String, value: bool },
    CheckUpdates,
    Shutdown,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct Manager {
    app: AppHandle,
    settings: Arc<Mutex<SettingsStore>>,
    status: Arc<Mutex<Status>>,
    injector: Injector,
    data_dir: PathBuf,
    exe: Option<PathBuf>,
    port: u16,
    version: String,
    catalog: String,
    state: String,
    auto_started: bool,
    quit_requested: bool,
    last_attach_try: Instant,
    last_status_query: Instant,
    last_status_key: String,
    last_recover: Instant,
    recover_attempts: u32,
    ever_attached: bool,
    /// Время последнего успешного обмена с клиентом (мс с Unix epoch).
    /// Клиент, запущенный позже этого момента, считается новым экземпляром.
    last_alive_ms: u64,
    mirrors: bool,
    badges: bool,
    /// Антицензура страницы (`settings.enabled` в localStorage клиента):
    /// синкается из состояния страницы, как mirrors/badges. Раньше здесь
    /// читался SettingsStore приложения, который такого ключа не знает, —
    /// статус всегда был включён.
    enabled: bool,
    /// Изменения настроек страницы, ожидающие подтверждённого применения.
    pending_page: BTreeMap<String, bool>,
    /// Страница готова (`ready && booted`): только тогда применяем pending.
    page_ready: bool,
    excluded_count: u32,
    playlist_kind: String,
}

pub fn spawn(
    app: AppHandle,
    settings: Arc<Mutex<SettingsStore>>,
    status: Arc<Mutex<Status>>,
    hb_port: u16,
    hb_token: String,
) -> Sender<Command> {
    let (tx, rx) = std::sync::mpsc::channel::<Command>();
    std::thread::spawn(move || {
        let mut manager = Manager::new(app, settings, status, hb_port, hb_token);
        manager.run(rx);
    });
    tx
}

impl Manager {
    fn new(
        app: AppHandle,
        settings: Arc<Mutex<SettingsStore>>,
        status: Arc<Mutex<Status>>,
        hb_port: u16,
        hb_token: String,
    ) -> Self {
        let bundle = crate::bundle::build();
        let status_state = lock(&status).state.clone();
        let pending_page = lock(&settings).pending_page_settings();
        Self {
            app,
            settings,
            status,
            injector: Injector::new(bundle, hb_port, hb_token),
            data_dir: crate::settings::data_dir(),
            exe: None,
            port: 0,
            version: String::new(),
            catalog: "—".to_string(),
            state: if status_state.is_empty() {
                "idle".to_string()
            } else {
                status_state
            },
            auto_started: false,
            quit_requested: false,
            last_attach_try: Instant::now(),
            last_status_query: Instant::now() - Duration::from_secs(60),
            last_status_key: String::new(),
            last_recover: Instant::now() - Duration::from_secs(60),
            recover_attempts: 0,
            ever_attached: false,
            last_alive_ms: 0,
            mirrors: false,
            badges: true,
            enabled: true,
            pending_page,
            page_ready: false,
            excluded_count: 0,
            playlist_kind: String::new(),
        }
    }

    fn run(&mut self, rx: Receiver<Command>) {
        let start_client = lock(&self.settings)
            .get("startClientWithApp")
            .unwrap_or(true);
        if start_client {
            self.ensure();
        }
        // Повторный запуск процесса — только по явной команде: иначе любая
        // неудача ожидания страницы перезапускала бы клиент каждые 5 секунд.
        self.auto_started = true;
        if lock(&self.settings).get("checkUpdates").unwrap_or(false) {
            // Автоматическая проверка — не чаще раза в сутки: метка времени
            // переживает перезапуски в settings.json, иначе каждый старт
            // Yunex дёргал GitHub API (у него лимит на IP).
            let now = client::now_ms();
            let last = lock(&self.settings).last_update_check_ms();
            if last == 0
                || now.saturating_sub(last) >= crate::settings::UPDATE_CHECK_INTERVAL_MS
            {
                lock(&self.settings).set_last_update_check_ms(now);
                self.check_updates(false);
            } else {
                crate::ylog!("update check skipped (checked {} ms ago)", now - last);
            }
        }
        loop {
            // Без подключения просыпаемся чаще: так новый клиент, который
            // пользователь открыл вручную, замечается примерно за секунду,
            // а не за пять.
            let wait = if self.injector.connected() {
                config::WATCHDOG_MS
            } else {
                config::IDLE_TICK_MS
            };
            match rx.recv_timeout(Duration::from_millis(wait)) {
                Ok(Command::Shutdown) => break,
                Ok(command) => self.handle(command),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if self.quit_requested {
                break;
            }
            if !self.handle_check_requests() {
                self.tick();
            }
        }
        self.shutdown();
    }

    /// Выход: убираем UI/патчи из страницы, снимаем инжект и закрываем приложение.
    /// Основная чистка живёт в JS `Y.unmount` (таймеры, патчи плеера, маркеры);
    /// выражение ниже — только она плюс страховочная зачистка DOM на случай
    /// старой сборки в странице без unmount.
    fn shutdown(&mut self) {
        let expr = "(function(){try{\
            var Y=window.__YMU;\
            if(Y&&Y.unmount)Y.unmount();\
            document.querySelectorAll('[data-ymu],[data-ymu-track]').forEach(function(n){n.removeAttribute('data-ymu');n.removeAttribute('data-ymu-track');});\
            document.querySelectorAll('.ymu-cbadge').forEach(function(n){n.remove();});\
            var h=document.getElementById('ymu-host'); if(h) h.remove();\
            var s=document.getElementById('ymu-style'); if(s) s.remove();\
            var c=document.getElementById('ymu-censor-style'); if(c) c.remove();\
            if(window.__YMU)delete window.__YMU;\
            delete window.__YMU_BUNDLE__;\
            return !window.__YMU;\
        }catch(e){return false;}})()";
        match self.injector.evaluate(expr, false) {
            // Выражение возвращает true только если дошло до конца: false
            // означает исключение на раннем шаге, и страница не очищена.
            Ok(value) => crate::ylog!("page cleanup on exit: {}", value),
            Err(e) => crate::ylog!("page cleanup on exit failed: {}", e),
        }
        self.injector.detach();
        crate::ylog!("shutdown: injector detached, page cleaned");
        self.app.exit(0);
    }

    fn handle(&mut self, command: Command) {
        match command {
            Command::OpenPanel => self.open_panel(),
            Command::RefreshCatalog => self.refresh_catalog(),
            Command::Restart => self.restart(),
            Command::SetPageSetting { key, value } => self.set_page_setting(&key, value),
            Command::SetAppSetting { key, value } => self.set_app_setting(&key, value),
            Command::CheckUpdates => self.check_updates(true),
            Command::Shutdown => {
                // Очистка страницы и выход выполняются в run() -> shutdown().
                self.quit_requested = true;
            }
        }
    }

    fn log(&self, message: &str) {
        crate::ylog!("{}", message);
    }

    fn set_state(&mut self, next: &str) {
        if self.state == next {
            return;
        }
        let prev = self.state.clone();
        crate::ylog!("state {} → {}", self.state, next);
        self.state = next.to_string();
        match next {
            // «Системное уведомление после подключения» — как обещает настройка.
            "injected" => {
                crate::notify(&self.app, "Яндекс Музыка подключена, антицензура работает")
            }
            "closed" if prev == "injected" || prev == "attached" => {
                crate::notify(&self.app, "Яндекс Музыка закрыта, Yunex отключён")
            }
            _ => {}
        }
        self.notify_status();
    }

    fn build_status(&self) -> Status {
        Status {
            state: self.state.clone(),
            connected: self.injector.connected(),
            port: self.port,
            exe: self
                .exe
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_default(),
            version: self.version.clone(),
            catalog: self.catalog.clone(),
            playlist_kind: self.playlist_kind.clone(),
            mirrors: self.mirrors,
            badges: self.badges,
            enabled: self.enabled,
            pending_page_settings: self.pending_page.keys().cloned().collect(),
            excluded_count: self.excluded_count,
            running: self
                .exe
                .as_ref()
                .map(|exe| client::is_client_running(exe))
                .unwrap_or(false),
        }
    }

    fn notify_status(&mut self) {
        let status = self.build_status();
        let key = serde_json::to_string(&status).unwrap_or_default();
        if key == self.last_status_key {
            return;
        }
        self.last_status_key = key;
        *lock(&self.status) = status.clone();
        let _ = self.app.emit("yunex://status", &status);
        // Тултип трея: клиент и база.
        if let Some(tray) = self.app.tray_by_id("main") {
            let client = if status.connected {
                "подключён"
            } else {
                "не подключён"
            };
            let pending = pending_page_label(&status.pending_page_settings);
            let pending_line = if pending.is_empty() {
                String::new()
            } else {
                format!("\nОжидает подключения: {}", pending)
            };
            let _ = tray.set_tooltip(Some(format!(
                "Yunex\nКлиент: {}\nБаза: {}{}",
                client, status.catalog, pending_line
            )));
        }
        sync_tray_checks(&self.app, &status);
    }

    fn handle_check_requests(&mut self) -> bool {
        if self.injector.take_check_request() {
            self.check_updates(true);
            return true;
        }
        false
    }

    /* ── процесс клиента ─────────────────────────────────── */

    /// Путь к exe клиента с учётом YMU_EXE. Кэшируется в self.exe и
    /// перепроверяется, если клиент обновился и старый путь исчез.
    fn client_exe(&mut self) -> Option<PathBuf> {
        let missing = self.exe.as_ref().map_or(true, |path| !path.exists());
        if missing {
            let override_exe = std::env::var_os("YMU_EXE")
                .map(PathBuf::from)
                .filter(|path| path.exists());
            let found = override_exe.or_else(client::find_client);
            if found != self.exe {
                self.version.clear();
            }
            self.exe = found;
        }
        self.exe.clone()
    }

    fn ensure_version(&mut self, exe: &PathBuf) {
        if self.version.is_empty() {
            self.version = client::client_version(exe);
            if !self.version.is_empty() {
                crate::ylog!("client version {}", self.version);
            }
        }
    }

    fn ensure(&mut self) -> bool {
        if self.injector.connected() {
            return true;
        }
        let exe = self.client_exe();
        // Порт опрашиваем, только если клиент действительно запущен (или его
        // путь не найден): на холодном старте без клиента это десятки
        // бесполезных подключений к закрытым портам.
        let running = exe
            .as_ref()
            .map(|path| client::is_client_running(path))
            .unwrap_or(true);
        if running && self.attach_existing() {
            return true;
        }

        let Some(exe) = exe else {
            self.log("client not found");
            self.set_state("closed");
            return false;
        };
        self.ensure_version(&exe);
        if running {
            self.log("client is running without debug port; restarting");
            client::stop_client(&exe);
        }
        if client::is_client_running(&exe) {
            // Клиент не закрылся: второй экземпляр всё равно не получит порт,
            // поэтому не ждём 20 секунд впустую.
            self.log("client did not close; launch cancelled");
            self.set_state("closed");
            return false;
        }

        let override_port: u16 = std::env::var("YMU_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let port = if override_port > 0 {
            override_port
        } else {
            match client::pick_port() {
                Some(port) => port,
                None => {
                    self.log("no free debug port");
                    self.set_state("closed");
                    return false;
                }
            }
        };

        self.set_state("launching");
        crate::ylog!("starting client: {} port {}", exe.display(), port);
        let pid = match client::start_client(&exe, port) {
            Ok(pid) => pid,
            Err(e) => {
                crate::ylog!("start failed: {}", e);
                self.set_state("closed");
                return false;
            }
        };
        client::write_port(&self.data_dir, port, pid);

        let Some(page) = client::wait_for_page(port, config::WAIT_PAGE_MS, Some(&exe)) else {
            self.log("page target not found");
            self.set_state("closed");
            return false;
        };
        self.attach(&page, port);
        if self.injector.connected() {
            self.notify_launched();
        }
        self.injector.connected()
    }

    fn attach_existing(&mut self) -> bool {
        let Some(found) = client::find_attachable_port(&self.data_dir) else {
            return false;
        };
        crate::ylog!("found running client on port {}", found.port);
        self.attach(&found.page, found.port);
        self.injector.connected()
    }

    fn attach(&mut self, page: &Value, port: u16) {
        self.port = port;
        client::write_port(&self.data_dir, port, 0);
        // Подключение к уже запущенному клиенту не проходило через ensure(),
        // поэтому версию и путь добираем здесь.
        if self.version.is_empty() {
            if let Some(exe) = self.client_exe() {
                self.ensure_version(&exe);
            }
        }
        let url = page
            .get("webSocketDebuggerUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let page_url = page
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        self.set_state("attached");
        if url.is_empty() {
            self.log("page has no webSocketDebuggerUrl");
            self.set_state("closed");
            return;
        }
        if let Err(e) = self.injector.attach(&url, &page_url) {
            crate::ylog!("CDP attach failed: {}", e);
            self.set_state("closed");
            return;
        }
        self.ever_attached = true;
        self.last_alive_ms = client::now_ms();
        self.recover_attempts = 0;
        self.page_ready = false;
        self.log("client ready");
        self.set_state("injected");
        self.notify_status();
    }

    fn restart(&mut self) {
        self.log("restart requested");
        self.injector.detach();
        self.set_state("idle");
        self.page_ready = false;
        self.recover_attempts = 0;
        self.ever_attached = false;
        self.last_recover = Instant::now();
        if let Some(exe) = self.client_exe() {
            client::stop_client(&exe);
        }
        self.auto_started = true;
        self.ensure();
    }

    fn notify_launched(&self) {
        crate::ylog!("Яндекс Музыка подключена — панель Yunex доступна в клиенте");
    }

    /* ── действия через страницу ─────────────────────────── */

    fn open_panel(&mut self) {
        if !self.ensure() {
            return;
        }
        match self.injector.evaluate(
            "window.__YMU&&window.__YMU.uiOpen?window.__YMU.uiOpen():false",
            false,
        ) {
            Ok(_) => {
                // Панель живёт в окне клиента: показываем и само окно,
                // иначе повторный запуск Yunex «ничего не делает» —
                // панель открывается где-то под другими окнами.
                if let Some(exe) = self.client_exe() {
                    client::focus_client_window(&exe);
                }
            }
            Err(e) => crate::ylog!("open panel failed: {}", e),
        }
    }

    fn refresh_catalog(&mut self) {
        if !self.ensure() {
            return;
        }
        let expr = "window.__YMU&&window.__YMU.catalog?window.__YMU.catalog.refresh().then(function(s){return {ok:true,count:s?[...s.entries.keys()].length:0}}):{ok:false}";
        match self.injector.evaluate(expr, true) {
            Ok(value) => crate::ylog!("catalog refresh: {}", value),
            Err(e) => crate::ylog!("catalog refresh failed: {}", e),
        }
    }

    fn set_page_value(&mut self, key: &str, value: bool) {
        match key {
            "mirrors" => self.mirrors = value,
            "badges" => self.badges = value,
            "enabled" => self.enabled = value,
            _ => {}
        }
    }

    fn apply_pending_page_settings(&mut self) {
        let applied = {
            let pending = &mut self.pending_page;
            let injector = &mut self.injector;
            apply_pending_page(pending, |key, value| {
                injector.evaluate(&page_setting_expression(key, value), true)
            })
        };
        for (key, value) in applied {
            self.set_page_value(&key, value);
            lock(&self.settings).clear_page_pending(&key);
        }
    }

    fn set_page_setting(&mut self, key: &str, value: bool) {
        if !is_page_setting_key(key) {
            return;
        }
        // Последнее явное действие побеждает: сохраняем желаемое значение в
        // pending и в SettingsStore до подтверждения страницей.
        self.pending_page.insert(key.to_string(), value);
        lock(&self.settings).set_page_pending(key, value);
        self.set_page_value(key, value);
        if self.injector.connected() && self.page_ready {
            self.apply_pending_page_settings();
        } else if !self.injector.connected() {
            self.log(&format!(
                "page setting queued (disconnected, waiting for client): {}={}",
                key, value
            ));
        } else {
            self.log(&format!(
                "page setting queued (waiting for page ready): {}={}",
                key, value
            ));
        }
        self.notify_status();
    }

    fn set_app_setting(&mut self, key: &str, value: bool) {
        {
            let mut settings = lock(&self.settings);
            // set() сам сохраняет файл настроек.
            settings.set(key, value);
        }
        if key == "autoStart" {
            if let Ok(exe) = std::env::current_exe() {
                crate::settings::apply_autostart(value, &exe);
            }
        }
        if key == "checkUpdates" && value {
            self.check_updates(true);
        }
        // Статус не содержит этих настроек, поэтому changed-key в
        // notify_status может не сработать — галочки трея обновляем явно.
        sync_tray_checks(&self.app, &self.build_status());
        self.notify_status();
    }

    fn check_updates(&mut self, manual: bool) {
        crate::updates::check(self.app.clone(), manual);
    }

    /* ── watchdog ────────────────────────────────────────── */

    fn tick(&mut self) {
        if self.quit_requested {
            return;
        }
        if !self.injector.connected() {
            self.page_ready = false;
            if !self.auto_started {
                self.auto_started = true;
                self.ensure();
                return;
            }
            if self.last_attach_try.elapsed() >= Duration::from_millis(config::REATTACH_MS) {
                self.last_attach_try = Instant::now();
                if self.attach_existing() {
                    return;
                }
            }
            if self.try_recover() {
                return;
            }
            if self.state != "closed" {
                self.log("client is closed; waiting for manual launch");
                self.set_state("closed");
            }
            return;
        }

        self.auto_started = true;
        if self.last_status_query.elapsed() < Duration::from_millis(config::STATUS_EVERY_MS) {
            return;
        }
        self.last_status_query = Instant::now();

        let Some(state) = self.injector.state() else {
            self.page_ready = false;
            // Даже пустой ответ страницы означает живой канал: запоминаем
            // момент, чтобы не путать его с перезапуском клиента.
            if self.injector.connected() {
                self.last_alive_ms = client::now_ms();
            }
            return;
        };
        self.last_alive_ms = client::now_ms();
        let ready = state.get("ready").and_then(|v| v.as_bool()).unwrap_or(false);
        let booted = state.get("booted").and_then(|v| v.as_bool()).unwrap_or(false);
        if !ready || !booted {
            self.page_ready = false;
            self.set_state("attached");
            if let Err(e) = self.injector.inject("watchdog") {
                crate::ylog!("inject failed: {}", e);
            }
            return;
        }
        self.page_ready = true;
        if let Some(catalog) = state.get("catalog") {
            if let Some(count) = catalog.get("count").and_then(|v| v.as_u64()) {
                self.catalog = if count > 0 {
                    format!("{} записей", count)
                } else {
                    "пусто".to_string()
                };
            }
        }
        if let Some(settings) = state.get("settings") {
            let changes = {
                let mut changes = Vec::new();
                sync_page_settings(settings, &self.pending_page, |key, value| {
                    changes.push((key.to_string(), value));
                });
                changes
            };
            for (key, value) in changes {
                self.set_page_value(&key, value);
            }
            if let Some(count) = settings.get("excludedCount").and_then(|v| v.as_u64()) {
                self.excluded_count = count.min(u32::MAX as u64) as u32;
            }
        }
        // Pending применяем после синхронизации и только при готовой странице;
        // пока не подтверждено — старые значения страницы их не перезаписывают.
        self.apply_pending_page_settings();
        if let Some(playlist) = state.get("playlist") {
            if let Some(kind) = playlist.get("kind").and_then(|v| v.as_str()) {
                // Пустая строка = плейлист удалён/сброшен.
                self.playlist_kind = kind.to_string();
            } else {
                self.playlist_kind.clear();
            }
        }
        self.set_state("injected");
        self.notify_status();
    }

    /// Пользователь закрыл и снова открыл Яндекс Музыку: новый процесс не
    /// знает про отладочный порт. Перезапускаем его под контролем Yunex.
    fn try_recover(&mut self) -> bool {
        if !self.ever_attached || self.recover_attempts >= config::MAX_RECOVER_ATTEMPTS {
            return false;
        }
        if self.last_recover.elapsed() < Duration::from_millis(config::RECOVER_COOLDOWN_MS) {
            return false;
        }
        let Some(exe) = self.client_exe() else {
            return false;
        };
        if !client::is_client_running(&exe) {
            return false;
        }
        // Процесс, запущенный до последнего успешного обмена, — это тот же
        // клиент (возможно, уже закрывается). Перезапускаем только новый:
        // иначе Yunex мешал бы пользователю закрыть Яндекс Музыку.
        let started = client::client_started_ms(&exe).unwrap_or(0);
        if started <= self.last_alive_ms {
            return false;
        }
        self.last_recover = Instant::now();
        self.recover_attempts += 1;
        self.log("client restarted outside Yunex; relaunching with debug port");
        self.ensure()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        apply_pending_page, is_page_setting_key, page_setting_confirmed, pending_page_label,
        sync_page_settings, Status,
    };
    use serde_json::{json, Value};
    use std::collections::BTreeMap;

    fn confirmed_patch(key: &str, value: bool) -> Value {
        let mut map = serde_json::Map::new();
        map.insert(key.to_string(), Value::Bool(value));
        Value::Object(map)
    }

    #[test]
    fn pending_page_settings_last_explicit_value_wins_and_clears_on_confirm() {
        let mut pending = BTreeMap::new();
        pending.insert("mirrors".to_string(), true);
        pending.insert("mirrors".to_string(), false); // последнее действие
        pending.insert("badges".to_string(), false);

        let mut seen = Vec::new();
        let applied = apply_pending_page(&mut pending, |key, value| {
            seen.push((key.to_string(), value));
            if key == "badges" {
                Ok(json!({ "badges": true })) // страница не применила значение
            } else {
                Ok(confirmed_patch(key, value))
            }
        });
        assert!(seen.contains(&("mirrors".to_string(), false)));
        assert_eq!(applied, vec![("mirrors".to_string(), false)]);
        assert!(!pending.contains_key("mirrors"), "подтверждённое снято");
        assert_eq!(
            pending.get("badges"),
            Some(&false),
            "неподтверждённое осталось для повтора"
        );
    }

    #[test]
    fn failed_or_unconfirmed_pending_is_retried_on_next_ready_page() {
        let mut pending = BTreeMap::new();
        pending.insert("mirrors".to_string(), true);

        // Первая готовая страница: ошибка evaluate / false — pending не теряется.
        let first = apply_pending_page(&mut pending, |_, _| Err("CDP timeout".to_string()));
        assert!(first.is_empty());
        assert_eq!(pending.get("mirrors"), Some(&true));

        let second = apply_pending_page(&mut pending, |_, _| Ok(json!(false)));
        assert!(second.is_empty());
        assert_eq!(pending.get("mirrors"), Some(&true));

        // Следующая попытка после успешного применения — очищает.
        let third = apply_pending_page(&mut pending, |key, value| {
            Ok(confirmed_patch(key, value))
        });
        assert_eq!(third, vec![("mirrors".to_string(), true)]);
        assert!(pending.is_empty());
    }

    #[test]
    fn page_settings_sync_skips_pending_and_confirms_only_matching_value() {
        let page = json!({ "mirrors": true, "badges": false, "enabled": true });
        let mut pending = BTreeMap::new();
        pending.insert("badges".to_string(), true);

        let mut synced = Vec::new();
        sync_page_settings(&page, &pending, |key, value| {
            synced.push((key.to_string(), value));
        });
        assert_eq!(
            synced,
            vec![
                ("mirrors".to_string(), true),
                ("enabled".to_string(), true)
            ],
            "pending-ключ не перезаписывается старым значением страницы"
        );

        assert!(page_setting_confirmed(
            &json!({ "mirrors": false }),
            "mirrors",
            false
        ));
        assert!(!page_setting_confirmed(
            &json!({ "mirrors": true }),
            "mirrors",
            false
        ));
        assert!(!page_setting_confirmed(&json!(true), "mirrors", true));
        assert!(!page_setting_confirmed(&json!(false), "mirrors", false));
        assert!(is_page_setting_key("enabled"));
        assert!(!is_page_setting_key("downloads"));
    }

    #[test]
    fn status_exposes_pending_keys_and_labels() {
        let status = Status {
            state: "idle".to_string(),
            pending_page_settings: vec!["mirrors".to_string(), "badges".to_string()],
            ..Default::default()
        };
        let payload = serde_json::to_value(&status).expect("serialize status");
        assert_eq!(
            payload.get("pendingPageSettings"),
            Some(&json!(["mirrors", "badges"]))
        );
        assert_eq!(
            pending_page_label(&status.pending_page_settings),
            "зеркала, метки"
        );
    }
}

fn sync_tray_checks(app: &AppHandle, status: &Status) {
    if let Some(items) = app.try_state::<crate::tray::TrayItems>() {
        let _ = items.mirrors.set_checked(status.mirrors);
        let _ = items.badges.set_checked(status.badges);
        if let Some(state) = app.try_state::<crate::AppState>() {
            let settings = lock(&state.settings).all();
            let _ = items.start_with_app.set_checked(settings.start_client_with_app);
            let _ = items.auto_start.set_checked(settings.auto_start);
            let _ = items.check_updates.set_checked(settings.check_updates);
            let _ = items.notifications.set_checked(settings.notifications);
        }
        if let Some(tray) = app.tray_by_id("main") {
            let icon = if status.connected && status.enabled {
                items.icon_active.clone()
            } else {
                items.icon_idle.clone()
            };
            let _ = tray.set_icon(Some(icon));
        }
    }
}
