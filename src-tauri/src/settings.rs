// Настройки самого приложения (не страницы): JSON-файл в каталоге данных.
//
// Структура совместима с прежним `%APPDATA%\yunex\settings.json`, поэтому
// после миграции пользовательские настройки сохраняются.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::config;

/// Горячая клавиша панели по умолчанию (строка-акселератор global-hotkey).
pub const DEFAULT_HOTKEY: &str = "Ctrl+Shift+Y";
/// Как часто автоматическая проверка обновлений ходит на GitHub (сутки, мс).
pub const UPDATE_CHECK_INTERVAL_MS: u64 = 86_400_000;

/// Пора ли автоматически проверить обновления: автопроверка всегда включена,
/// но ходит на GitHub не чаще раза в сутки.
pub fn update_check_due(last_ms: u64, now_ms: u64) -> bool {
    last_ms == 0 || now_ms < last_ms || now_ms - last_ms >= UPDATE_CHECK_INTERVAL_MS
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// Запускать Яндекс Музыку при старте Yunex.
    pub start_client_with_app: bool,
    /// Показывать системное уведомление после подключения.
    pub notifications: bool,
    /// Автозапуск Yunex при входе в Windows.
    pub auto_start: bool,
    /// Строка-акселератор горячей клавиши панели, например `Ctrl+Shift+Y`.
    pub hotkey: String,
    /// Когда в последний раз проверялись обновления автоматически (мс, Unix).
    pub last_update_check_ms: u64,
    /// Изменённые в офлайне/до готовности страницы настройки страницы
    /// (`mirrors`/`badges`/`enabled`), ожидающие подтверждённого применения.
    #[serde(default)]
    pub pending_page_settings: BTreeMap<String, bool>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            start_client_with_app: true,
            notifications: true,
            auto_start: false,
            hotkey: DEFAULT_HOTKEY.to_string(),
            last_update_check_ms: 0,
            pending_page_settings: BTreeMap::new(),
        }
    }
}

pub struct SettingsStore {
    file: PathBuf,
    values: AppSettings,
}

impl SettingsStore {
    pub fn load(file: PathBuf) -> Self {
        let values = match fs::read_to_string(&file) {
            Ok(raw) => match serde_json::from_str::<AppSettings>(&raw) {
                Ok(values) => values,
                Err(_) => {
                    // Битый файл не затираем молча следующим save():
                    // оригинал уходит в settings.json.bak.
                    let backup = file.with_extension("json.bak");
                    let _ = fs::write(&backup, &raw);
                    AppSettings::default()
                }
            },
            Err(_) => AppSettings::default(),
        };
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
            _ => None,
        }
    }

    pub fn set(&mut self, key: &str, value: bool) {
        match key {
            "startClientWithApp" => self.values.start_client_with_app = value,
            "notifications" => self.values.notifications = value,
            "autoStart" => self.values.auto_start = value,
            _ => return,
        }
        self.save();
    }

    pub fn hotkey(&self) -> String {
        if self.values.hotkey.trim().is_empty() {
            DEFAULT_HOTKEY.to_string()
        } else {
            self.values.hotkey.clone()
        }
    }

    pub fn set_hotkey(&mut self, value: &str) {
        self.values.hotkey = value.trim().to_string();
        self.save();
    }

    pub fn last_update_check_ms(&self) -> u64 {
        self.values.last_update_check_ms
    }

    pub fn set_last_update_check_ms(&mut self, value: u64) {
        self.values.last_update_check_ms = value;
        self.save();
    }

    pub fn pending_page_settings(&self) -> BTreeMap<String, bool> {
        self.values.pending_page_settings.clone()
    }

    pub fn set_page_pending(&mut self, key: &str, value: bool) {
        if self.values.pending_page_settings.get(key) == Some(&value) {
            return;
        }
        self.values
            .pending_page_settings
            .insert(key.to_string(), value);
        self.save();
    }

    pub fn clear_page_pending(&mut self, key: &str) {
        if self.values.pending_page_settings.remove(key).is_some() {
            self.save();
        }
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

#[cfg(test)]
mod tests {
    use super::{AppSettings, SettingsStore};
    use std::fs;
    use std::path::PathBuf;

    fn temp_settings_path(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("yunex-settings-test-{}-{}-{}", tag, std::process::id(), nanos));
        fs::create_dir_all(&dir).expect("temp dir");
        dir.join("settings.json")
    }

    #[test]
    fn load_corrupt_file_keeps_backup_and_uses_defaults() {
        let file = temp_settings_path("corrupt");
        fs::write(&file, "{битый json").expect("write corrupt");
        let store = SettingsStore::load(file.clone());
        assert_eq!(store.all().hotkey, AppSettings::default().hotkey);
        let backup = file.with_extension("json.bak");
        assert_eq!(
            fs::read_to_string(&backup).expect("backup exists"),
            "{битый json"
        );
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn load_missing_file_uses_defaults_without_backup() {
        let file = temp_settings_path("missing");
        let store = SettingsStore::load(file.clone());
        assert_eq!(store.all().hotkey, AppSettings::default().hotkey);
        assert!(!file.with_extension("json.bak").exists());
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn legacy_check_updates_setting_is_ignored() {
        let file = temp_settings_path("updates-legacy");
        fs::write(&file, r#"{"checkUpdates":false,"notifications":false}"#)
            .expect("write saved settings");
        let store = SettingsStore::load(file.clone());
        assert_eq!(store.get("checkUpdates"), None);
        assert_eq!(store.get("notifications"), Some(false));
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn update_check_is_due_at_start_and_once_per_day() {
        use super::{update_check_due, UPDATE_CHECK_INTERVAL_MS};
        assert!(update_check_due(0, 5_000));
        assert!(!update_check_due(1_000, 1_000 + UPDATE_CHECK_INTERVAL_MS - 1));
        assert!(update_check_due(1_000, 1_000 + UPDATE_CHECK_INTERVAL_MS));
        assert!(update_check_due(10_000, 5_000));
    }

    #[test]
    fn pending_page_settings_persist_across_restart() {
        let file = temp_settings_path("pending");
        let mut store = SettingsStore::load(file.clone());
        store.set_page_pending("mirrors", true);
        store.set_page_pending("badges", false);
        store.set_page_pending("mirrors", false); // последнее явное действие

        let mut reloaded = SettingsStore::load(file.clone());
        let pending = reloaded.pending_page_settings();
        assert_eq!(pending.get("mirrors"), Some(&false));
        assert_eq!(pending.get("badges"), Some(&false));
        assert_eq!(pending.len(), 2);

        reloaded.clear_page_pending("mirrors");
        let after = SettingsStore::load(file.clone()).pending_page_settings();
        assert!(!after.contains_key("mirrors"));
        assert_eq!(after.get("badges"), Some(&false));
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }
}
