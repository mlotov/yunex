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

use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Duration;

use tungstenite::Message;

use crate::reports::ReportService;

/// Поднять сервер на случайном порту и вернуть номер порта
/// (0 — не удалось, бандл тогда работает без heartbeat).
pub fn start(reports: Arc<ReportService>) -> u16 {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(listener) => listener,
        Err(e) => {
            crate::ylog!("heartbeat listen failed: {}", e);
            return 0;
        }
    };
    let port = listener.local_addr().map(|addr| addr.port()).unwrap_or(0);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let reports = reports.clone();
                    std::thread::spawn(move || handle(stream, reports));
                }
                Err(_) => continue,
            }
        }
    });
    crate::ylog!("heartbeat listening on 127.0.0.1:{}", port);
    port
}

fn handle(stream: TcpStream, reports: Arc<ReportService>) {
    // Таймаут чтения больше интервала пинга страницы (5 секунд), но
    // конечный: висящий сокет после перезагрузки страницы не копит потоки.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let mut ws = match tungstenite::accept(stream) {
        Ok(ws) => ws,
        Err(_) => return,
    };
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                let trimmed = text.as_str().trim();
                // send, а не write: write() только кладёт кадр в буфер и
                // без flush() pong никогда не уйдёт клиенту.
                if trimmed == "ping" {
                    if ws.send(Message::Text("pong".into())).is_err() {
                        break;
                    }
                } else if trimmed.starts_with('{') {
                    // Сообщение о цензуре со страницы: ответ — report-ack.
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
                        if value.get("type").and_then(|t| t.as_str()) == Some("censor-report") {
                            let ack = reports.handle(&value);
                            if ws.send(Message::Text(ack.to_string())).is_err() {
                                break;
                            }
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
