// Файловый лог с ротацией. Пишет и в stdout, и в файл.
//
// Глобальный логгер инициализируется один раз при старте; до этого
// сообщения просто уходят в консоль.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

struct Logger {
    file: Option<PathBuf>,
    limit: u64,
    written: Mutex<u64>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

/// Формат UTC-времени вида `2026-12-08T12:34:56Z` без внешних крейтов.
fn stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year,
        month,
        day,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Алгоритм Howard Hinnant: дни от 1970-01-01 → (год, месяц, день).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn init_log(file: &Path, limit: u64) {
    if let Some(dir) = file.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let logger = Logger {
        file: Some(file.to_path_buf()),
        limit,
        written: Mutex::new(fs::metadata(file).map(|m| m.len()).unwrap_or(0)),
    };
    let _ = LOGGER.set(logger);
    rotate_if_needed(file, limit);
}

fn rotate_if_needed(file: &Path, limit: u64) {
    if let Ok(meta) = fs::metadata(file) {
        if meta.len() > limit {
            let _ = fs::rename(file, file.with_extension("log.1"));
        }
    }
}

/// Записать строку в лог. Аргументы склеиваются через пробел.
pub fn log(args: &[&str]) {
    let line = format!("[{}] {}", stamp(), args.join(" "));
    println!("{}", line);
    let Some(logger) = LOGGER.get() else {
        return;
    };
    let Some(path) = &logger.file else {
        return;
    };
    let bytes = line.len() as u64 + 1;
    let Ok(mut written) = logger.written.lock() else {
        return;
    };
    if *written + bytes > logger.limit {
        let _ = fs::rename(path, path.with_extension("log.1"));
        *written = 0;
    }
    if let Ok(mut handle) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(handle, "{}", line);
        *written += bytes;
    }
}

/// Удобный макрос: log!("текст", переменная).
#[macro_export]
macro_rules! ylog {
    ($($arg:tt)*) => {
        $crate::log::log(&[&format!($($arg)*)])
    };
}
