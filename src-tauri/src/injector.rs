// Подключение к странице клиента по CDP, внедрение бандла и диагностика.
//
// Внедрение идёт через Page.addScriptToEvaluateOnNewDocument (срабатывает до
// кода приложения на каждой навигации). Watchdog дополнительно проверяет
// состояние и повторяет внедрение, если страница перезагрузилась.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::bundle::Bundle;
use crate::cdp::Cdp;
use crate::config;

pub struct Injector {
    bundle: Bundle,
    cdp: Option<Cdp>,
    script_id: Option<String>,
    /// Порт heartbeat-сервера: передаётся бандлу префиксом перед кодом.
    hb_port: u16,
    /// Токен авторизации heartbeat на этот запуск (см. heartbeat.rs).
    hb_token: String,
    last_reload: Instant,
    page_url: String,
    check_requested: Arc<AtomicBool>,
}

impl Injector {
    pub fn new(bundle: Bundle, hb_port: u16, hb_token: String) -> Self {
        Self {
            bundle,
            cdp: None,
            script_id: None,
            hb_port,
            hb_token,
            last_reload: Instant::now() - Duration::from_secs(60),
            page_url: String::new(),
            check_requested: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Код бандла с префиксом порта и токена heartbeat: страница читает их
    /// до установки и дальше авторизуется на сервере (см. inject/heartbeat.js).
    fn with_hb_port(&self, code: &str) -> String {
        if self.hb_port > 0 {
            format!(
                "window.__YUNEX_HB_PORT__={};window.__YUNEX_HB_TOKEN__={};\n{}",
                self.hb_port,
                serde_json::to_string(&self.hb_token).unwrap_or_else(|_| "\"\"".to_string()),
                code
            )
        } else {
            code.to_string()
        }
    }

    pub fn connected(&self) -> bool {
        self.cdp.is_some()
    }

    pub fn page_url(&self) -> &str {
        &self.page_url
    }

    pub fn take_check_request(&self) -> bool {
        self.check_requested.swap(false, Ordering::Relaxed)
    }

    pub fn attach(&mut self, ws_url: &str, page_url: &str) -> Result<(), String> {
        if self.connected() {
            return Ok(());
        }
        let mut cdp = Cdp::open(ws_url)?;
        let flag = self.check_requested.clone();
        let dedup = Arc::new(Mutex::new(ConsoleDedup {
            entries: HashMap::new(),
        }));
        cdp.set_handler(Box::new(move |method: &str, params: &Value| {
            handle_event(method, params, &flag, &dedup);
        }));
        self.cdp = Some(cdp);
        self.page_url = page_url.to_string();
        self.script_id = None;

        let result = (|| -> Result<(), String> {
            let _ = self.send("Page.enable", json!({}));
            let _ = self.send("Runtime.enable", json!({}));
            // Кнопка панели «Проверить версию» вызывает эту функцию из страницы.
            let _ = self.send("Runtime.addBinding", json!({ "name": "__yunexCheckUpdates" }));
            self.register_bundle()?;
            self.inject("attach")?;
            Ok(())
        })();
        if result.is_err() {
            // Не оставляем «полуподключённый» CDP: иначе watchdog считал бы
            // клиент подключённым и никогда не переподключался.
            self.detach();
        }
        result
    }

    fn send(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let cdp = self.cdp.as_mut().ok_or("CDP is not connected")?;
        cdp.send(method, params)
    }

    /// Ставит бандл на выполнение в каждом новом документе.
    fn register_bundle(&mut self) -> Result<(), String> {
        if let (Some(id), Some(_)) = (self.script_id.take(), self.cdp.as_ref()) {
            let _ = self.send(
                "Page.removeScriptToEvaluateOnNewDocument",
                json!({ "identifier": id }),
            );
        }
        let source = self.with_hb_port(&self.bundle.code);
        let result = self.send(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": source, "runImmediately": true }),
        );
        match result {
            Ok(value) => {
                self.script_id = value
                    .get("identifier")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                Ok(())
            }
            Err(_) => {
                // Старые сборки Chromium не знают runImmediately.
                let value = self.send(
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": source }),
                )?;
                self.script_id = value
                    .get("identifier")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                Ok(())
            }
        }
    }

    pub fn evaluate(&mut self, expression: &str, await_promise: bool) -> Result<Value, String> {
        let result = match self.cdp.as_mut() {
            Some(cdp) => cdp.evaluate(expression, await_promise),
            None => return Err("CDP is not connected".into()),
        };
        if let Err(error) = &result {
            if is_transport_error(error) {
                crate::ylog!("CDP disconnected: {}", error);
                self.cdp = None;
                self.script_id = None;
            }
        }
        result
    }

    pub fn inject(&mut self, reason: &str) -> Result<bool, String> {
        if !self.connected() {
            return Ok(false);
        }
        let current = self.evaluate("window.__YMU_BUNDLE__||0", false)?;
        let current_id = current.as_str().unwrap_or("");
        if current_id == self.bundle.id {
            // Маркер мог остаться от неудачной установки: доверяем ему только
            // когда бандл действительно работает.
            let booted = self
                .evaluate("!!(window.__YMU&&window.__YMU.booted)", false)
                .ok()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if booted {
                return Ok(true);
            }
        }
        if !current_id.is_empty() {
            // В странице живёт другая (старая) сборка: без перезагрузки новая
            // не применится.
            if self.last_reload.elapsed() < Duration::from_millis(config::RELOAD_COOLDOWN_MS) {
                return Ok(false);
            }
            self.last_reload = Instant::now();
            crate::ylog!("bundle changed, reloading client page");
            let _ = self.send("Page.reload", json!({ "ignoreCache": false }));
            return Ok(false);
        }
        let code = self.with_hb_port(&self.bundle.code);
        self.evaluate(&code, false)?;
        crate::ylog!("injected ({})", reason);
        Ok(true)
    }

    /// Компактное состояние для watchdog.
    pub fn state(&mut self) -> Option<Value> {
        self.evaluate(
            "(function(){try{var Y=window.__YMU;return {\
                href:location.href,\
                ready:!!Y,\
                booted:!!(Y&&Y.booted),\
                catalog:Y&&Y.catalog?Y.catalog.state():null,\
                settings:Y&&Y.settings?Y.settings.all():null,\
                playlist:Y&&Y.playlist?Y.playlist.status():null\
            }}catch(e){return null}})()",
            false,
        )
        .ok()
    }

    /// Полная диагностика по запросу пользователя.
    pub fn diagnostics(&mut self) -> Option<Value> {
        self.evaluate(
            "(function(){try{\
                var Y=window.__YMU;\
                return {\
                    href:location.href,\
                    bundle:window.__YMU_BUNDLE__||0,\
                    ready:!!Y,\
                    booted:!!(Y&&Y.booted),\
                    webpack:!!window.webpackChunk_N_E,\
                    catalog:Y&&Y.catalog?Y.catalog.state():null,\
                    player:Y&&Y.player?Y.player.status():null,\
                    native:Y&&Y.native&&Y.native.status?Y.native.status():null,\
                    fast:Y&&Y.fast?Y.fast.status():null,\
                    ui:Y&&Y.uiState?Y.uiState():null,\
                    settings:Y&&Y.settings?Y.settings.all():null,\
                    userAgent:navigator.userAgent\
                }}catch(e){return {error:String(e&&e.message||e)}}})()",
            false,
        )
        .ok()
    }

    pub fn detach(&mut self) {
        if let Some(mut cdp) = self.cdp.take() {
            // Снимаем регистрацию скрипта до закрытия соединения: иначе
            // после выхода бандл продолжит внедряться на каждой навигации.
            if let Some(id) = self.script_id.take() {
                let _ = cdp.send(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    json!({ "identifier": id }),
                );
            }
            cdp.close();
        }
        self.script_id = None;
    }
}

fn is_transport_error(message: &str) -> bool {
    message.starts_with("WS ")
        || message == "CDP closed"
        || message.starts_with("CDP timeout")
}

fn describe_arg(arg: &Value) -> String {
    if let Some(value) = arg.get("value") {
        return match value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
    }
    if let Some(description) = arg.get("description").and_then(|v| v.as_str()) {
        return description.to_string();
    }
    arg.get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Подавляет повторяющиеся сообщения страницы: одинаковый текст за окно
/// пишется один раз, остальные считаются и сбрасываются одной сводкой.
/// Страница Яндекс Музыки на каждую навигацию шумит служебными ошибками
/// вида `No dataRenderingStartTime...` — без этого лог ими забит.
struct ConsoleDedup {
    entries: HashMap<String, (Instant, u32)>,
}

fn log_page_console(kind: &str, short: &str, dedup: &Mutex<ConsoleDedup>) {
    const WINDOW: Duration = Duration::from_secs(60);
    let now = Instant::now();
    let key = format!("{kind}|{short}");
    let suppressed: Option<u32> = {
        let mut guard = dedup.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.entries.contains_key(&key) {
            let (since, count) = guard.entries.get_mut(&key).expect("checked above");
            if now.duration_since(*since) < WINDOW {
                *count += 1;
                return;
            }
            let extra = *count;
            *since = now;
            *count = 1;
            Some(extra)
        } else {
            guard.entries.insert(key, (now, 1));
            // Грубая защита от роста карты в долгой сессии.
            if guard.entries.len() > 128 {
                guard.entries.clear();
            }
            None
        }
    };
    if let Some(extra) = suppressed {
        if extra > 1 {
            crate::ylog!("[page:{kind}] ещё {} повторов: {}", extra - 1, short);
        }
    }
    crate::ylog!("[page:{kind}] {}", short);
}

fn handle_event(
    method: &str,
    params: &Value,
    check_requested: &AtomicBool,
    dedup: &Mutex<ConsoleDedup>,
) {
    match method {
        "Runtime.consoleAPICalled" => {
            let kind = params.get("type").and_then(|v| v.as_str()).unwrap_or("log");
            let args = params.get("args").and_then(|v| v.as_array());
            let text = args
                .map(|items| {
                    items
                        .iter()
                        .map(describe_arg)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let yunex = text.contains("[Yunex]") || text.contains("[YMU]");
            if !yunex && kind != "error" && kind != "assert" {
                return;
            }
            let short: String = text.chars().take(2000).collect();
            log_page_console(kind, &short, dedup);
        }
        "Runtime.exceptionThrown" => {
            let text = params
                .get("exceptionDetails")
                .and_then(|d| {
                    d.get("exception")
                        .and_then(|e| e.get("description"))
                        .and_then(|v| v.as_str())
                        .or_else(|| d.get("text").and_then(|v| v.as_str()))
                })
                .unwrap_or("unknown exception");
            let short: String = text.split('\n').take(6).collect::<Vec<_>>().join(" | ").chars().take(800).collect();
            log_page_console("exception", &short, dedup);
        }
        "Runtime.bindingCalled" => {
            if params.get("name").and_then(|v| v.as_str()) == Some("__yunexCheckUpdates") {
                crate::ylog!("check updates requested from panel");
                check_requested.store(true, Ordering::Relaxed);
            }
        }
        _ => {}
    }
}
