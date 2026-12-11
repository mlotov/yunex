// Настройки самого приложения (не страницы): JSON-файл в каталоге данных.
//
// Структура совместима с прежним `%APPDATA%\yunex\settings.json`, поэтому
// после миграции пользовательские настройки сохраняются.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::config;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// Запускать Яндекс Музыку при старте Yunex.
    pub start_client_with_app: bool,
    /// Показывать системное уведомление после подключения.
    pub notifications: bool,
    /// Автозапуск Yunex при входе в Windows.
    pub auto_start: bool,
    /// Проверять новые релизы на GitHub (не чаще раза в сутки).
    pub check_updates: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            start_client_with_app: true,
            notifications: true,
            auto_start: false,
            check_updates: true,
        }
    }
}

pub struct SettingsStore {
    file: PathBuf,
    values: AppSettings,
}

impl SettingsStore {
    pub fn load(file: PathBuf) -> Self {
        let values = fs::read_to_string(&file)
            .ok()
            .and_then(|raw| serde_json::from_str::<AppSettings>(&raw).ok())
            .unwrap_or_default();
        Self { file, values }
    }

    pub fn all(&self) -> AppSettings {
        self.values.clone()
    }

    pub fn get(&self, key: &str) -> Option<bool> {
        match key {
            "startClientWithApp" => Some(self.values.start_client_with_app),
            "notifications" => Some(self.values.notifications),
            "autoStart" => Some(self.values.auto_start),
            "checkUpdates" => Some(self.values.check_updates),
            _ => None,
        }
    }

    pub fn set(&mut self, key: &str, value: bool) {
        match key {
            "startClientWithApp" => self.values.start_client_with_app = value,
            "notifications" => self.values.notifications = value,
            "autoStart" => self.values.auto_start = value,
            "checkUpdates" => self.values.check_updates = value,
            _ => return,
        }
        self.save();
    }

    fn save(&self) {
        if let Some(dir) = self.file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(raw) = serde_json::to_string_pretty(&self.values) {
            if let Err(e) = fs::write(&self.file, raw) {
                crate::ylog!("settings save failed: {}", e);
            }
        }
    }
}

/// Каталог данных: `%APPDATA%\yunex` (или YMU_DATA).
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("YMU_DATA") {
        return PathBuf::from(dir);
    }
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return PathBuf::from(appdata).join(config::DATA_DIR_NAME);
    }
    PathBuf::from(config::DATA_DIR_NAME)
}

/// Включить/выключить автозапуск через HKCU\...\Run (без сторонних крейтов).
pub fn apply_autostart(enabled: bool, exe: &Path) {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let mut cmd = Command::new("reg");
    if enabled {
        let value = format!("\"{}\"", exe.display());
        cmd.args(["add", key, "/v", "Yunex", "/t", "REG_SZ", "/d", &value, "/f"]);
    } else {
        cmd.args(["delete", key, "/v", "Yunex", "/f"]);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let _ = cmd.output();
}
