// Подключение к странице клиента по CDP, внедрение бандла и диагностика.
//
// Внедрение идёт через Page.addScriptToEvaluateOnNewDocument (срабатывает до
// кода приложения на каждой навигации). Watchdog дополнительно проверяет
// состояние и повторяет внедрение, если страница перезагрузилась.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::bundle::Bundle;
use crate::cdp::Cdp;
use crate::config;

pub struct Injector {
    bundle: Bundle,
    cdp: Option<Cdp>,
    script_id: Option<String>,
    last_reload: Instant,
    page_url: String,
    check_requested: Arc<AtomicBool>,
}

impl Injector {
    pub fn new(bundle: Bundle) -> Self {
        Self {
            bundle,
            cdp: None,
            script_id: None,
            last_reload: Instant::now() - Duration::from_secs(60),
            page_url: String::new(),
            check_requested: Arc::new(AtomicBool::new(false)),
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
        cdp.set_handler(Box::new(move |method: &str, params: &Value| {
            handle_event(method, params, &flag);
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
        let source = self.bundle.code.clone();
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
                    json!({ "source": self.bundle.code }),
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
        let code = self.bundle.code.clone();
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

fn handle_event(method: &str, params: &Value, check_requested: &AtomicBool) {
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
            crate::ylog!("[page:{}] {}", kind, short);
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
            crate::ylog!("[page:exception] {}", short);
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
