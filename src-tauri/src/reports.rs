// Сообщения о цензуре из меню Яндекс Музыки («Сообщить о цензуре»):
// страница шлёт payload по heartbeat-WebSocket, здесь он валидируется,
// всегда пишется в локальный журнал и по возможности доставляется дальше:
// сначала в Telegram боту пользователя (токен хранится только локально,
// в telegram.json окна статуса), иначе — GitHub Issue через `gh`.
// Внешняя сеть — тем же приёмом, что и проверка обновлений: системный
// PowerShell (.NET) вместо полноценного HTTPS-стека в бинарнике.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config;

/// Локальная конфигурация Telegram-бота (файл telegram.json в каталоге данных).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TelegramConfig {
    pub bot_token: String,
    pub chat_id: String,
}

pub fn load_config(dir: &Path) -> TelegramConfig {
    std::fs::read_to_string(dir.join(config::TELEGRAM_CONFIG_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<TelegramConfig>(&raw).ok())
        .unwrap_or_default()
}

pub fn save_config(dir: &Path, cfg: &TelegramConfig) -> Result<(), String> {
    let _ = std::fs::create_dir_all(dir);
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(config::TELEGRAM_CONFIG_FILE), raw).map_err(|e| e.to_string())
}

pub fn is_configured(cfg: &TelegramConfig) -> bool {
    !cfg.bot_token.trim().is_empty() && !cfg.chat_id.trim().is_empty()
}

/// Сообщение о цензуре от страницы (поля уже обрезаны на клиенте, но
/// серверной валидации это не отменяет).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CensorReport {
    pub id: String,
    pub title: String,
    pub artists: String,
    pub url: String,
    #[allow(dead_code)]
    pub source: String,
    pub source_page: String,
}

fn clean(value: &str, max_chars: usize) -> String {
    let collapsed: String = value.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max_chars).collect()
}

fn sanitize(value: &Value) -> Option<CensorReport> {
    let get = |key: &str| value.get(key).and_then(Value::as_str).unwrap_or("");
    let id = clean(get("id"), 20);
    if !id.is_empty() && !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let title = clean(get("title"), 300);
    if id.is_empty() && title.is_empty() {
        return None;
    }
    let mut url = clean(get("url"), 500);
    if !url.starts_with("https://music.yandex.ru/") {
        url.clear();
    }
    Some(CensorReport {
        id,
        title,
        artists: clean(get("artists"), 300),
        url,
        source: clean(get("source"), 40),
        source_page: clean(get("sourcePage"), 500),
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn display_title(report: &CensorReport) -> String {
    if !report.title.is_empty() {
        report.title.clone()
    } else {
        format!("Трек {}", report.id)
    }
}

pub fn format_telegram_text(report: &CensorReport) -> String {
    let mut lines = vec![
        "Сообщить о цензуре".to_string(),
        String::new(),
        format!("Трек: {}", display_title(report)),
    ];
    if !report.artists.is_empty() {
        lines.push(format!("Исполнитель: {}", report.artists));
    }
    if !report.id.is_empty() {
        lines.push(format!("ID: {}", report.id));
    }
    if !report.url.is_empty() {
        lines.push(format!("Ссылка: {}", report.url));
    }
    if !report.source_page.is_empty() {
        lines.push(format!("Страница: {}", report.source_page));
    }
    lines.push(String::new());
    lines.push("Отправлено из Yunex (меню «Сообщить о цензуре» в Яндекс Музыке)".to_string());
    lines.join("\n")
}

fn format_issue_body(report: &CensorReport) -> String {
    let mut lines = vec![
        "Сообщение о цензуре из Яндекс Музыки (кнопка Yunex «Сообщить о цензуре»)".to_string(),
        String::new(),
        format!("**Трек:** {}", display_title(report)),
    ];
    if !report.artists.is_empty() {
        lines.push(format!("**Исполнитель:** {}", report.artists));
    }
    if !report.id.is_empty() {
        lines.push(format!("**ID:** {}", report.id));
    }
    if !report.url.is_empty() {
        lines.push(format!("**Ссылка:** {}", report.url));
    }
    if !report.source_page.is_empty() {
        lines.push(format!("**Страница:** {}", report.source_page));
    }
    lines.join("\n")
}

/// Отправка в Telegram через PowerShell (.NET): тело собирается в JSON на
/// стороне PowerShell из env-переменных, токен не светится в командной строке.
pub fn send_telegram(cfg: &TelegramConfig, text: &str) -> Result<(), String> {
    const SCRIPT: &str = concat!(
        "$ErrorActionPreference='Stop'; ",
        "try { ",
        "$body = @{ chat_id=$env:YUNEX_TG_CHAT; text=$env:YUNEX_TG_TEXT } | ConvertTo-Json -Compress; ",
        "$url = 'https://api.telegram.org/bot' + $env:YUNEX_TG_TOKEN + '/sendMessage'; ",
        "$bytes = [System.Text.Encoding]::UTF8.GetBytes($body); ",
        "$r = Invoke-RestMethod -Uri $url -Method Post -Body $bytes ",
        "-ContentType 'application/json; charset=utf-8' -TimeoutSec 15; ",
        "if ($r.ok) { 'TELEGRAM_OK' } else { 'TELEGRAM_ERROR' } ",
        "} catch { ",
        "$msg = $_.Exception.Message; ",
        "if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $msg = $msg + ' ' + $_.ErrorDetails.Message }; ",
        "Write-Output ('ERROR: ' + $msg) }"
    );
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        SCRIPT,
    ])
    .env("YUNEX_TG_TOKEN", cfg.bot_token.trim())
    .env("YUNEX_TG_CHAT", cfg.chat_id.trim())
    .env("YUNEX_TG_TEXT", text);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().map_err(|e| format!("не удалось запустить PowerShell: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if stdout.contains("TELEGRAM_OK") {
        return Ok(());
    }
    let last = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    Err(if last.is_empty() {
        "Telegram отклонил запрос".to_string()
    } else {
        last
    })
}

/// GitHub Issue через gh с таймаутом: gh без авторизации завершается быстро,
/// но зависший процесс не должен держать ответ странице минутами.
fn gh_issue(report: &CensorReport) -> Result<String, String> {
    let title: String = {
        let base = if report.artists.is_empty() {
            format!("Цензура: {}", display_title(report))
        } else {
            format!("Цензура: {} — {}", display_title(report), report.artists)
        };
        base.chars().take(120).collect()
    };
    let body = format_issue_body(report);
    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let mut cmd = Command::new("gh");
        cmd.args([
            "issue",
            "create",
            "--repo",
            config::REPORT_REPO,
            "--title",
            &title,
            "--body",
            &body,
        ]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let result = match cmd.output() {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                Ok(stdout
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .unwrap_or("")
                    .trim()
                    .to_string())
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                let last = stderr
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .unwrap_or("gh отклонил запрос");
                Err(last.trim().to_string())
            }
            Err(e) => Err(format!("gh не запустился: {e}")),
        };
        let _ = tx.send(result);
    });
    rx.recv_timeout(Duration::from_secs(12))
        .map_err(|_| "gh issue create завис (таймаут 12 секунд)".to_string())?
}

fn ack(ok: bool, delivered: &str, detail: &str) -> Value {
    json!({
        "type": "report-ack",
        "ok": ok,
        "saved": ok,
        "delivered": delivered,
        "detail": detail,
    })
}

pub struct ReportService {
    data_dir: PathBuf,
    allow_gh_issue: bool,
}

impl ReportService {
    pub fn new(data_dir: PathBuf) -> Self {
        // Отключение fallback'а для тестов и ручной проверки: YUNEX_REPORT_NO_GH=1.
        let allow_gh_issue = std::env::var_os("YUNEX_REPORT_NO_GH").is_none();
        Self {
            data_dir,
            allow_gh_issue,
        }
    }

    #[cfg(test)]
    fn with_gh(data_dir: PathBuf, allow_gh_issue: bool) -> Self {
        Self {
            data_dir,
            allow_gh_issue,
        }
    }

    fn append_log(&self, report: &CensorReport) -> Result<(), String> {
        let _ = std::fs::create_dir_all(&self.data_dir);
        let line = json!({
            "ts": now_ms(),
            "id": report.id,
            "title": report.title,
            "artists": report.artists,
            "url": report.url,
            "source": report.source,
            "sourcePage": report.source_page,
        });
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.data_dir.join(config::REPORT_LOG_FILE))
            .map_err(|e| e.to_string())?;
        writeln!(file, "{line}").map_err(|e| e.to_string())
    }

    /// Обработать одно сообщение со страницы; вернуть ack для WebSocket.
    pub fn handle(&self, value: &Value) -> Value {
        let Some(report) = sanitize(value) else {
            return ack(false, "local", "Некорректное сообщение о цензуре — ничего не отправлено.");
        };
        if let Err(e) = self.append_log(&report) {
            crate::ylog!("censor report journal write failed: {}", e);
            return ack(false, "local", "Не удалось записать сообщение в журнал Yunex.");
        }

        let mut delivered = "local";
        let mut detail = "Сохранено в журнал Yunex. Telegram не настроен — укажите токен бота в окне статуса Yunex.".to_string();
        let mut errors: Vec<String> = Vec::new();

        let cfg = load_config(&self.data_dir);
        if is_configured(&cfg) {
            match send_telegram(&cfg, &format_telegram_text(&report)) {
                Ok(()) => {
                    delivered = "telegram";
                    detail = "Сообщение о цензуре отправлено в Telegram и сохранено в журнал Yunex.".to_string();
                }
                Err(e) => errors.push(format!("Telegram: {e}")),
            }
        }

        if delivered == "local" && self.allow_gh_issue {
            match gh_issue(&report) {
                Ok(url) => {
                    delivered = "github";
                    detail = format!(
                        "Создан GitHub Issue: {url}. Также сохранено в журнал Yunex."
                    );
                }
                Err(e) => errors.push(format!("GitHub: {e}")),
            }
        }

        if delivered == "local" && !errors.is_empty() {
            detail = format!(
                "Сохранено только в журнал Yunex. Доставка не удалась — {}",
                errors.join("; ")
            );
        }

        crate::ylog!(
            "censor report: id={} delivered={}",
            report.id,
            delivered
        );
        ack(true, delivered, &detail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("yunex-reports-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn handle_saves_to_local_journal_without_telegram() {
        let dir = test_dir("local");
        let service = ReportService::with_gh(dir.clone(), false);
        let msg = json!({
            "type": "censor-report",
            "id": "156281940",
            "title": "Maphupho (Dreams Come True)",
            "artists": "Artist",
            "url": "https://music.yandex.ru/track/156281940",
            "sourcePage": "music-application://desktop/album?albumId=44161530",
        });
        let res = service.handle(&msg);
        assert_eq!(res["ok"], true);
        assert_eq!(res["delivered"], "local");
        let journal = std::fs::read_to_string(dir.join(config::REPORT_LOG_FILE)).expect("journal");
        assert!(journal.contains("\"id\":\"156281940\""), "journal: {journal}");
        assert!(journal.contains("Maphupho"), "journal: {journal}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn handle_rejects_empty_report_and_bad_id() {
        let dir = test_dir("reject");
        let service = ReportService::with_gh(dir.clone(), false);
        let empty = service.handle(&json!({"type": "censor-report"}));
        assert_eq!(empty["ok"], false);
        let bad = service.handle(&json!({"id": "not-digits", "title": "X"}));
        assert_eq!(bad["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_drops_foreign_url() {
        let msg = json!({
            "id": "123",
            "title": "Song",
            "url": "https://evil.example/track/123",
        });
        let report = sanitize(&msg).expect("report");
        assert_eq!(report.url, "");
    }
}
