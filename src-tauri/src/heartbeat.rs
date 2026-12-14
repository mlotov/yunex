// Heartbeat для страницы: крошечный WebSocket-сервер только для того,
// чтобы внедрённый бандл знал, жив ли процесс Yunex.
//
// Зачем: если приложение завершится жёстко (снятие задачи в Диспетчере
// задач, аварийное завершение), штатная очистка страницы не выполнится
// и в Яндекс Музыке останется интерфейс Yunex. Бандл пингует этот
// сервер; если соединение уже устанавливалось и отвечать перестало,
// страница снимает UI сама (см. inject/heartbeat.js).
//
// Fail-open: пока первое соединение не установилось ни разу, бандл
// ничего не делает — если среда запрещает ws://127.0.0.1, Yunex
// работает как раньше, без ложных самоуничтожений.
//
// Авторизация: порт эфемерный, но любой локальный процесс может его
// просканировать и от имени страницы слать отчёты в Google-форму.
// Поэтому страница первым сообщением шлёт `auth:<token>` (токен на
// запуск, инжектор кладёт его в префикс бандла рядом с портом), а
// ping и отчёты сервер обрабатывает только после авторизации.
// Отчёты дополнительно ограничены скользящим лимитом на процесс.

use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tungstenite::Message;

use crate::reports::ReportService;

/// Токен запуска для heartbeat-соединений (см. заголовок модуля).
pub fn new_token() -> String {
    use std::collections::hash_map::DefaultHasher;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let heap = vec![0u8; 1];
    let make = |salt: u64| {
        let mut hasher = DefaultHasher::new();
        salt.hash(&mut hasher);
        nanos.hash(&mut hasher);
        std::process::id().hash(&mut hasher);
        (heap.as_ptr() as usize).hash(&mut hasher);
        hasher.finish()
    };
    format!("{:016x}{:016x}", make(0x9e37_79b9_7f4a_7c15), make(0x51ed_5e4b_2a6d_3c19))
}

fn is_auth_message(text: &str, token: &str) -> bool {
    !token.is_empty() && text.strip_prefix("auth:") == Some(token)
}

/// Скользящий лимит отчётов на процесс: не чаще 20 в минуту. Каждый
/// отчёт — это запуск curl.exe и сетевой запрос, без лимита локальный
/// процесс мог бы положить форму/Google и журнал.
struct ReportLimiter {
    hits: VecDeque<Instant>,
}

impl ReportLimiter {
    fn new() -> Self {
        Self {
            hits: VecDeque::new(),
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        while matches!(self.hits.front(), Some(t) if now.duration_since(*t) >= Duration::from_secs(60))
        {
            self.hits.pop_front();
        }
        if self.hits.len() >= 20 {
            return false;
        }
        self.hits.push_back(now);
        true
    }
}

/// Поднять сервер на случайном порту и вернуть номер порта
/// (0 — не удалось, бандл тогда работает без heartbeat).
pub fn start(reports: Arc<ReportService>, token: String) -> u16 {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(listener) => listener,
        Err(e) => {
            crate::ylog!("heartbeat listen failed: {}", e);
            return 0;
        }
    };
    let port = listener.local_addr().map(|addr| addr.port()).unwrap_or(0);
    let limiter = Arc::new(Mutex::new(ReportLimiter::new()));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let reports = reports.clone();
                    let token = token.clone();
                    let limiter = limiter.clone();
                    std::thread::spawn(move || handle(stream, reports, token, limiter));
                }
                Err(_) => continue,
            }
        }
    });
    crate::ylog!("heartbeat listening on 127.0.0.1:{}", port);
    port
}

fn handle(
    stream: TcpStream,
    reports: Arc<ReportService>,
    token: String,
    limiter: Arc<Mutex<ReportLimiter>>,
) {
    // Таймаут чтения больше интервала пинга страницы (5 секунд), но
    // конечный: висящий сокет после перезагрузки страницы не копит потоки.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let mut ws = match tungstenite::accept(stream) {
        Ok(ws) => ws,
        Err(_) => return,
    };
    let mut authed = false;
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                let trimmed = text.as_str().trim();
                if is_auth_message(trimmed, &token) {
                    authed = true;
                    if ws.send(Message::Text("pong".into())).is_err() {
                        break;
                    }
                } else if trimmed == "ping" {
                    if authed && ws.send(Message::Text("pong".into())).is_err() {
                        break;
                    }
                } else if trimmed.starts_with('{') {
                    // Сообщение о цензуре или битой записи со страницы: ответ — report-ack.
                    let ack = if !authed {
                        Some(serde_json::json!({
                            "type": "report-ack",
                            "ok": false,
                            "saved": false,
                            "delivered": "local",
                            "detail": "Сессия не авторизована — сообщение отклонено.",
                        }))
                    } else if !limiter
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .allow(Instant::now())
                    {
                        Some(serde_json::json!({
                            "type": "report-ack",
                            "ok": false,
                            "saved": false,
                            "delivered": "local",
                            "detail": "Слишком много сообщений за короткое время — попробуйте позже.",
                        }))
                    } else if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
                        let msg_type = value.get("type").and_then(|t| t.as_str()).unwrap_or("");
                        match msg_type {
                            "censor-report" => Some(reports.handle(&value)),
                            "broken-report" => Some(reports.handle_broken(&value)),
                            _ => None,
                        }
                    } else {
                        None
                    };
                    if let Some(ack) = ack {
                        if ws.send(Message::Text(ack.to_string())).is_err() {
                            break;
                        }
                    }
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{is_auth_message, ReportLimiter};
    use std::time::{Duration, Instant};

    #[test]
    fn auth_requires_exact_token() {
        assert!(is_auth_message("auth:secret-token", "secret-token"));
        assert!(!is_auth_message("auth:other", "secret-token"));
        assert!(!is_auth_message("ping", "secret-token"));
        assert!(!is_auth_message("auth:secret-token", ""));
    }

    #[test]
    fn report_limiter_allows_burst_then_window() {
        let mut limiter = ReportLimiter::new();
        let now = Instant::now();
        for _ in 0..20 {
            assert!(limiter.allow(now));
        }
        assert!(!limiter.allow(now), "21-й отчёт в минуту отклоняется");
        assert!(limiter.allow(now + Duration::from_secs(61)), "окно скользящее");
    }
}
