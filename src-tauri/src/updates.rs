// Проверка версии приложения по последнему релизу GitHub.
//
// TLS отдаём системному PowerShell (.NET), чтобы не тянуть в бинарник
// полноценный HTTPS-стек: запрос редкий, цена запуска процесса незаметна.

use std::process::Command;

use serde_json::json;
use tauri::{AppHandle, Emitter};

use crate::client;
use crate::config;

pub fn compare_versions(a: &str, b: &str) -> i32 {
    let norm = |value: &str| {
        value
            .trim_start_matches(['v', 'V'])
            .split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|part| part.parse::<i64>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    let pa = norm(a);
    let pb = norm(b);
    let len = pa.len().max(pb.len());
    for index in 0..len {
        let left = pa.get(index).copied().unwrap_or(0);
        let right = pb.get(index).copied().unwrap_or(0);
        if left != right {
            return if left > right { 1 } else { -1 };
        }
    }
    0
}

fn latest_version() -> Option<String> {
    let script = format!(
        "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;$r=Invoke-RestMethod -Uri 'https://api.github.com/repos/{}/releases/latest' -Headers @{{'User-Agent'='Yunex'}} -TimeoutSec 10;$r.tag_name",
        config::UPDATE_REPO
    );
    let raw = client::powershell(&script)?;
    let version = raw.trim().trim_start_matches(['v', 'V']).to_string();
    if version.is_empty() {
        None
    } else {
        Some(version)
    }
}

pub fn open_url(url: &str) {
    let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
}

pub fn check(app: AppHandle, manual: bool) {
    // Сетевой запрос через PowerShell может идти секунды: не блокируем
    // watchdog и запуск клиента, проверяем версию в отдельном потоке.
    std::thread::spawn(move || check_now(app, manual));
}

fn check_now(app: AppHandle, manual: bool) {
    let current = env!("CARGO_PKG_VERSION");
    let Some(latest) = latest_version() else {
        crate::ylog!("update check failed");
        if manual {
            let _ = app.emit(
                "yunex://update",
                json!({ "available": false, "error": "network", "current": current }),
            );
            // Ручная проверка из трея обязана отвечать всегда: иначе при
            // актуальной версии и при ошибке сети — полная тишина.
            crate::notify(
                &app,
                "Не удалось проверить обновления. Проверьте интернет и попробуйте ещё раз.",
            );
        }
        return;
    };
    let diff = compare_versions(&latest, current);
    crate::ylog!("update check: {} → GitHub {}", current, latest);
    if diff > 0 {
        if manual {
            open_url(config::RELEASES_URL);
        }
        let _ = app.emit(
            "yunex://update",
            json!({ "available": true, "version": latest, "current": current, "url": config::RELEASES_URL }),
        );
        crate::notify(&app, &format!("Доступна версия Yunex {latest}"));
    } else if manual {
        let _ = app.emit(
            "yunex://update",
            json!({ "available": false, "version": current, "current": current }),
        );
        crate::notify(
            &app,
            &format!("У вас актуальная версия Yunex {current} — обновление не требуется."),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::compare_versions;

    #[test]
    fn compares_semver_like_versions() {
        assert_eq!(compare_versions("0.2.1", "0.2.0"), 1);
        assert_eq!(compare_versions("v0.2.1", "0.2.1"), 0);
        assert_eq!(compare_versions("0.2", "0.2.0"), 0);
        assert_eq!(compare_versions("0.10.0", "0.9.9"), 1);
        assert_eq!(compare_versions("1.0.0", "1.0.1"), -1);
        assert_eq!(compare_versions("0.2.1-beta", "0.2.1"), 0);
    }
}
