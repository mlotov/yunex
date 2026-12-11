// Минимальный CDP-клиент поверх WebSocket (ws://127.0.0.1, без TLS).
//
// Соединение синхронное: менеджер дергает его из своего фонового потока,
// поэтому мьютексы и каналы не нужны. События страницы, пришедшие во время
// ожидания ответа, складываются и раздаются обработчику после ответа.

use std::net::TcpStream;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

pub struct Cdp {
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
    seq: u64,
    pub url: String,
    events: Vec<(String, Value)>,
    handler: Option<Box<dyn Fn(&str, &Value) + Send>>,
}

impl Cdp {
    pub fn open(url: &str) -> Result<Self, String> {
        let (ws, _response) = tungstenite::connect(url).map_err(|e| format!("WS: {}", e))?;
        if let MaybeTlsStream::Plain(stream) = ws.get_ref() {
            // Короткий таймаут чтения: watchdog не должен зависать на минуты,
            // если страница перестала отвечать. Полный дедлайн — CDP_TIMEOUT_MS.
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        }
        Ok(Self {
            ws,
            seq: 0,
            url: url.to_string(),
            events: Vec::new(),
            handler: None,
        })
    }

    pub fn set_handler(&mut self, handler: Box<dyn Fn(&str, &Value) + Send>) {
        self.handler = Some(handler);
    }

    /// Отправить команду и дождаться ответа с тем же id.
    pub fn send(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.seq += 1;
        let id = self.seq;
        let payload = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::Text(payload.to_string()))
            .map_err(|e| format!("WS send: {}", e))?;

        let deadline = Instant::now() + Duration::from_millis(crate::config::CDP_TIMEOUT_MS);
        loop {
            if Instant::now() > deadline {
                return Err(format!("CDP timeout: {}", method));
            }
            let message = match self.ws.read() {
                Ok(message) => message,
                Err(tungstenite::Error::Io(error))
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    // Промежуточный таймаут чтения — просто ждём дальше.
                    continue;
                }
                Err(e) => return Err(format!("WS read: {}", e)),
            };
            match message {
                Message::Text(text) => {
                    let Ok(value) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    if value.get("id").and_then(|v| v.as_u64()) == Some(id) {
                        if let Some(error) = value.get("error") {
                            let text = error
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("CDP error");
                            return Err(text.to_string());
                        }
                        self.dispatch();
                        return Ok(value.get("result").cloned().unwrap_or(Value::Null));
                    }
                    if let Some(method) = value.get("method").and_then(|v| v.as_str()) {
                        self.events.push((
                            method.to_string(),
                            value.get("params").cloned().unwrap_or(Value::Null),
                        ));
                    }
                }
                Message::Close(_) => return Err("CDP closed".into()),
                _ => {}
            }
        }
    }

    fn dispatch(&mut self) {
        if self.events.is_empty() {
            return;
        }
        let events = std::mem::take(&mut self.events);
        if let Some(handler) = &self.handler {
            for (method, params) in &events {
                handler(method, params);
            }
        }
    }

    pub fn evaluate(&mut self, expression: &str, await_promise: bool) -> Result<Value, String> {
        let result = self.send(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": await_promise,
                "allowUnsafeEvalBlockedByCSP": true
            }),
        )?;
        if let Some(details) = result.get("exceptionDetails") {
            let text = details
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(|v| v.as_str())
                .or_else(|| details.get("text").and_then(|v| v.as_str()))
                .unwrap_or("page exception");
            return Err(text.to_string());
        }
        Ok(result
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub fn close(&mut self) {
        let _ = self.ws.close(None);
    }
}
