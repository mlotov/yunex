// Сообщения о цензуре из меню Яндекс Музыки («Сообщить о цензуре»):
// страница шлёт payload по heartbeat-WebSocket, здесь он валидируется,
// всегда пишется в локальный журнал и доставляется разработчику Yunex
// в публичную Google-форму «Цензура нашлась» (единственный внешний канал,
// работает у всех пользователей без настройки).
// Внешняя сеть — curl.exe, тем же приёмом, что и проверка обновлений,
// вместо полноценного HTTPS-стека в бинарнике.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::config;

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

/// Сообщение о битой записи («не играет» / «не та запись»). Как и цензура,
/// пишется в локальный журнал и доставляется в ту же Google-форму — подпись
/// кнопки едет префиксом в поле «Страница» (см. `broken_as_censor_report`).
#[derive(Clone, Debug, Default)]
pub struct BrokenReport {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub artists: String,
    pub url: String,
    pub source_page: String,
}

fn sanitize_broken(value: &Value) -> Option<BrokenReport> {
    let get = |key: &str| value.get(key).and_then(Value::as_str).unwrap_or("");
    let kind = clean(get("kind"), 20);
    if kind != "unplayable" && kind != "wrong" {
        return None;
    }
    let id = clean(get("id"), 20);
    if !id.is_empty() && !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let title = clean(get("title"), 300);
    if id.is_empty() && title.is_empty() {
        return None;
    }
    // URL источника — только GitHub raw из белого списка каталога.
    let mut url = clean(get("url"), 500);
    if !url.starts_with("https://raw.githubusercontent.com/") {
        url.clear();
    }
    Some(BrokenReport {
        kind,
        id,
        title,
        artists: clean(get("artists"), 300),
        url,
        source_page: clean(get("sourcePage"), 500),
    })
}

/// Ссылка на трек в Яндекс Музыке; для synthetic ID такой страницы нет.
fn track_page_url(id: &str) -> String {
    let synthetic = id.len() == 15
        && id.starts_with("6000000")
        && id.chars().all(|c| c.is_ascii_digit());
    if id.is_empty() || synthetic || !id.chars().all(|c| c.is_ascii_digit()) {
        String::new()
    } else {
        format!("https://music.yandex.ru/track/{id}")
    }
}

/// Битый отчёт → поля той же Google-формы, что у цензуры. Подпись нажатой
/// кнопки — префикс поля «Страница»: «[Не та запись] …» / «[Не играет] …»,
/// аудио-источник дописывается туда же (отдельного поля у формы нет).
fn broken_as_censor_report(report: &BrokenReport) -> CensorReport {
    let label = if report.kind == "wrong" {
        "Не та запись"
    } else {
        "Не играет"
    };
    let mut source_page = format!("[{}] {}", label, report.source_page);
    if !report.url.is_empty() {
        source_page.push_str(" | audio: ");
        source_page.push_str(&report.url);
    }
    // Длину режем с конца: префикс кнопки в начале не пострадает.
    let source_page: String = source_page.chars().take(700).collect();
    CensorReport {
        id: report.id.clone(),
        title: report.title.clone(),
        artists: report.artists.clone(),
        url: track_page_url(&report.id),
        source: format!("broken:{}", report.kind),
        source_page,
    }
}

fn display_title(report: &CensorReport) -> String {
    if !report.title.is_empty() {
        report.title.clone()
    } else {
        format!("Трек {}", report.id)
    }
}

/// Достать сессионный токен fbzx из HTML страницы формы. Google ротирует
/// его при каждом GET, поэтому брать его надо из свежего viewform
/// в той же сессии (куки), что и сам POST.
fn extract_fbzx(html: &str) -> Option<String> {
    let marker = "name=\"fbzx\" value=\"";
    let start = html.find(marker)? + marker.len();
    let rest = &html[start..];
    let end = rest.find('"')?;
    let token = &rest[..end];
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// Параметры POST в Google-форму (`--data-urlencode` для curl.exe; каждый
/// элемент — строка `имя=значение`, URL-кодирование делает curl).
/// Рецепт проверен вживую на форме «Цензура нашлась»: обязателен свежий
/// fbzx из GET той же сессии, куки между GET и POST и submissionTimestamp
/// в миллисекундах — без него Google молча перерисовывает форму с
/// сохранёнными значениями (HTTP 200, но ответ не записан).
fn google_form_data_args(report: &CensorReport, fbzx: &str) -> Vec<String> {
    let partial = serde_json::to_string(&json!([null, null, fbzx])).unwrap_or_default();
    // Удалённые треки: ID и ссылки на трек в интерфейсе нет, а поля формы
    // обязательны — с пустыми значениями Google ответ не записывает.
    // Плейсхолдер «—» только для формы; в журнале поля остаются пустыми.
    let id_entry = if report.id.is_empty() { "—" } else { &report.id };
    let url_entry = if report.url.is_empty() { "—" } else { &report.url };
    vec![
        format!("{}={}", config::FORM_ENTRY_TRACK, display_title(report)),
        format!("{}={}", config::FORM_ENTRY_ARTIST, report.artists),
        format!("{}={}", config::FORM_ENTRY_ID, id_entry),
        format!("{}={}", config::FORM_ENTRY_URL, url_entry),
        format!("{}={}", config::FORM_ENTRY_PAGE, report.source_page),
        format!("fbzx={fbzx}"),
        format!("partialResponse={partial}"),
        "pageHistory=0".to_string(),
        "fvv=1".to_string(),
        format!("submissionTimestamp={}", now_ms()),
    ]
}

fn run_curl(args: &[String]) -> Result<String, String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd
        .output()
        .map_err(|e| format!("curl.exe не запустился: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let last = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("curl отклонил запрос");
        return Err(last.trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Отправить отчёт в публичную Google-форму через curl.exe: GET viewform
/// (куки + свежий fbzx), затем POST formResponse в той же сессии.
fn send_google_form(data_dir: &Path, report: &CensorReport) -> Result<(), String> {
    const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                      (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    let jar = data_dir.join(format!(
        "gform-cookies-{}-{}.txt",
        std::process::id(),
        now_ms()
    ));
    let jar_arg = jar.to_string_lossy().to_string();

    let get_args: Vec<String> = vec![
        "-s".into(),
        "-L".into(),
        "--max-time".into(),
        "15".into(),
        "-A".into(),
        UA.into(),
        "-c".into(),
        jar_arg.clone(),
        "-b".into(),
        jar_arg.clone(),
        config::FORM_VIEW_URL.into(),
    ];
    let get_result = run_curl(&get_args);
    let html = match get_result {
        Ok(html) => html,
        Err(e) => {
            let _ = std::fs::remove_file(&jar);
            return Err(e);
        }
    };
    let Some(fbzx) = extract_fbzx(&html) else {
        let _ = std::fs::remove_file(&jar);
        return Err("Google-форма не отдала fbzx".to_string());
    };

    let mut post_args: Vec<String> = vec![
        "-s".into(),
        "--max-time".into(),
        "20".into(),
        "-A".into(),
        UA.into(),
        "-b".into(),
        jar_arg.clone(),
        "-c".into(),
        jar_arg.clone(),
        "-e".into(),
        config::FORM_VIEW_URL.into(),
        "-H".into(),
        "Origin: https://docs.google.com".into(),
        "-X".into(),
        "POST".into(),
    ];
    for field in google_form_data_args(report, &fbzx) {
        post_args.push("--data-urlencode".into());
        post_args.push(field);
    }
    post_args.push(config::FORM_RESPONSE_URL.into());

    let post_result = run_curl(&post_args);
    let _ = std::fs::remove_file(&jar);
    let body = post_result?;
    if body.contains("Ответ записан") || body.contains("Your response has been recorded") {
        Ok(())
    } else {
        Err("Google-форма не подтвердила запись ответа".to_string())
    }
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
    allow_google_form: bool,
}

impl ReportService {
    pub fn new(data_dir: PathBuf) -> Self {
        // Отключение внешней доставки для тестов и ручной проверки:
        // YUNEX_REPORT_NO_FORM=1 — только локальный журнал.
        let allow_google_form = std::env::var_os("YUNEX_REPORT_NO_FORM").is_none();
        Self {
            data_dir,
            allow_google_form,
        }
    }

    #[cfg(test)]
    fn with_form(data_dir: PathBuf, allow_google_form: bool) -> Self {
        // Тесты не ходят в сеть.
        Self {
            data_dir,
            allow_google_form,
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
        let mut detail = "Сохранено в журнал Yunex.".to_string();
        let mut errors: Vec<String> = Vec::new();

        if self.allow_google_form {
            match send_google_form(&self.data_dir, &report) {
                Ok(()) => {
                    delivered = "google_form";
                    detail = "Сообщение о цензуре отправлено разработчику Yunex через Google-форму и сохранено в журнал Yunex.".to_string();
                }
                Err(e) => errors.push(format!("Google-форма: {e}")),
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

    fn append_broken_log(&self, report: &BrokenReport) -> Result<(), String> {
        let _ = std::fs::create_dir_all(&self.data_dir);
        let line = json!({
            "ts": now_ms(),
            "kind": report.kind,
            "id": report.id,
            "title": report.title,
            "artists": report.artists,
            "url": report.url,
            "sourcePage": report.source_page,
        });
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.data_dir.join(config::BROKEN_REPORT_LOG_FILE))
            .map_err(|e| e.to_string())?;
        writeln!(file, "{line}").map_err(|e| e.to_string())
    }

    /// Обработать сообщение о битой записи; вернуть ack для WebSocket.
    /// Журнал — всегда; Google-форма — при разрешённой внешней доставке,
    /// с подписью кнопки в поле «Страница» (см. `broken_as_censor_report`).
    pub fn handle_broken(&self, value: &Value) -> Value {
        let Some(report) = sanitize_broken(value) else {
            return ack(false, "local", "Некорректное сообщение о битой записи — ничего не сохранено.");
        };
        if let Err(e) = self.append_broken_log(&report) {
            crate::ylog!("broken report journal write failed: {}", e);
            return ack(false, "local", "Не удалось записать сообщение в журнал Yunex.");
        }

        let mut delivered = "local";
        let mut detail = "Сообщение о битой записи сохранено в журнал Yunex.".to_string();
        let mut errors: Vec<String> = Vec::new();

        if self.allow_google_form {
            let censor = broken_as_censor_report(&report);
            match send_google_form(&self.data_dir, &censor) {
                Ok(()) => {
                    delivered = "google_form";
                    detail = "Сообщение о битой записи отправлено разработчику Yunex \
                              через Google-форму и сохранено в журнал Yunex."
                        .to_string();
                }
                Err(e) => errors.push(format!("Google-форма: {e}")),
            }
        }

        if delivered == "local" && !errors.is_empty() {
            detail = format!(
                "Сохранено только в журнал Yunex. Доставка не удалась — {}",
                errors.join("; ")
            );
        }

        crate::ylog!(
            "broken report: kind={} id={} delivered={}",
            report.kind,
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
    fn handle_saves_to_local_journal() {
        let dir = test_dir("local");
        let service = ReportService::with_form(dir.clone(), false);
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
        let service = ReportService::with_form(dir.clone(), false);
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

    #[test]
    fn extract_fbzx_reads_hidden_input() {
        let html = r#"<input type="hidden" name="fbzx" value="-1131835512984884658">"#;
        assert_eq!(
            extract_fbzx(html).as_deref(),
            Some("-1131835512984884658")
        );
        assert_eq!(extract_fbzx("<input name=\"other\" value=\"x\">"), None);
        assert_eq!(extract_fbzx(""), None);
    }

    #[test]
    fn google_form_args_carry_all_fields() {
        let report = CensorReport {
            id: "120344480".to_string(),
            title: "Song".to_string(),
            artists: "Artist".to_string(),
            url: "https://music.yandex.ru/track/120344480".to_string(),
            source: "track_menu".to_string(),
            source_page: "https://music.yandex.ru/album/28683194".to_string(),
        };
        let args = google_form_data_args(&report, "FBZXTOKEN");
        let joined = args.join("\n");
        assert!(joined.contains(&format!("{}=Song", config::FORM_ENTRY_TRACK)), "{joined}");
        assert!(joined.contains(&format!("{}=Artist", config::FORM_ENTRY_ARTIST)), "{joined}");
        assert!(joined.contains(&format!("{}=120344480", config::FORM_ENTRY_ID)), "{joined}");
        assert!(
            joined.contains(&format!(
                "{}=https://music.yandex.ru/track/120344480",
                config::FORM_ENTRY_URL
            )),
            "{joined}"
        );
        assert!(
            joined.contains(&format!(
                "{}=https://music.yandex.ru/album/28683194",
                config::FORM_ENTRY_PAGE
            )),
            "{joined}"
        );
        assert!(joined.contains("fbzx=FBZXTOKEN"), "{joined}");
        assert!(joined.contains(r#"partialResponse=[null,null,"FBZXTOKEN"]"#), "{joined}");
        assert!(joined.contains("pageHistory=0"), "{joined}");
        assert!(joined.contains("fvv=1"), "{joined}");
        assert!(
            args.iter().any(|a| a.starts_with("submissionTimestamp=")),
            "{joined}"
        );
    }

    #[test]
    fn google_form_args_deleted_track_placeholders() {
        let report = CensorReport {
            id: String::new(),
            title: "NO Cover".to_string(),
            artists: "Ofx 23".to_string(),
            url: String::new(),
            source: "deleted_row".to_string(),
            source_page: "music-application://desktop/playlists?playlistUuid=lk.x".to_string(),
        };
        let args = google_form_data_args(&report, "FBZXTOKEN");
        let joined = args.join("\n");
        assert!(joined.contains(&format!("{}=NO Cover", config::FORM_ENTRY_TRACK)), "{joined}");
        assert!(joined.contains(&format!("{}=Ofx 23", config::FORM_ENTRY_ARTIST)), "{joined}");
        assert!(joined.contains(&format!("{}=—", config::FORM_ENTRY_ID)), "{joined}");
        assert!(joined.contains(&format!("{}=—", config::FORM_ENTRY_URL)), "{joined}");
        assert!(
            joined.contains(&format!(
                "{}=music-application://desktop/playlists?playlistUuid=lk.x",
                config::FORM_ENTRY_PAGE
            )),
            "{joined}"
        );
    }

    #[test]
    fn broken_as_censor_report_carries_button_label_and_track_url() {
        let broken = BrokenReport {
            kind: "wrong".into(),
            id: "12345".into(),
            title: "Song".into(),
            artists: "Singer".into(),
            url: "https://raw.githubusercontent.com/a/b/main/tracks/12345.mp3".into(),
            source_page: "music-application://desktop/album".into(),
        };
        let censor = broken_as_censor_report(&broken);
        assert_eq!(censor.url, "https://music.yandex.ru/track/12345");
        assert!(
            censor
                .source_page
                .starts_with("[Не та запись] music-application://desktop/album")
        );
        assert!(
            censor
                .source_page
                .contains(" | audio: https://raw.githubusercontent.com/")
        );
        assert_eq!(censor.source, "broken:wrong");

        let unplayable = BrokenReport {
            kind: "unplayable".into(),
            ..broken.clone()
        };
        assert!(
            broken_as_censor_report(&unplayable)
                .source_page
                .starts_with("[Не играет] ")
        );

        let synthetic = BrokenReport {
            id: "600000001000274".into(),
            ..broken
        };
        assert_eq!(
            broken_as_censor_report(&synthetic).url,
            "",
            "synthetic ID ссылки на трек не имеет"
        );
    }

    #[test]
    fn handle_broken_saves_to_local_journal() {
        let dir = test_dir("broken");
        let service = ReportService::with_form(dir.clone(), false);
        let msg = json!({
            "type": "broken-report",
            "kind": "unplayable",
            "id": "600000001000274",
            "title": "Dead Track",
            "artists": "Artist",
            "url": "https://raw.githubusercontent.com/discography/data03/main/dead.mp3",
            "sourcePage": "https://music.yandex.ru/",
        });
        let res = service.handle_broken(&msg);
        assert_eq!(res["ok"], true);
        assert_eq!(res["delivered"], "local");
        let journal =
            std::fs::read_to_string(dir.join(config::BROKEN_REPORT_LOG_FILE)).expect("journal");
        assert!(journal.contains("\"kind\":\"unplayable\""), "journal: {journal}");
        assert!(journal.contains("Dead Track"), "journal: {journal}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn handle_broken_rejects_bad_kind_and_foreign_url_is_dropped() {
        let dir = test_dir("broken-reject");
        let service = ReportService::with_form(dir.clone(), false);
        let bad = service.handle_broken(&json!({"kind": "whatever", "id": "123"}));
        assert_eq!(bad["ok"], false);
        let msg = json!({
            "kind": "wrong",
            "id": "123",
            "title": "Song",
            "url": "https://evil.example/x.mp3",
        });
        let report = sanitize_broken(&msg).expect("report");
        assert_eq!(report.url, "");
        assert_eq!(report.kind, "wrong");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
