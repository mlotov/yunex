// Один запущенный экземпляр Yunex.
//
// Без этого каждый `yunex.exe` плодил свой значок в трее, свой watchdog и
// свою горячую клавишу: повторный запуск из ярлыка выглядел как ещё один
// Yunex, хотя пользователь просто хотел вернуться к уже открытому.
// Первый экземпляр держит именованный мьютекс; последующие только будят
// его через именованное событие и сразу завершаются, а первый открывает
// панель в уже запущенном клиенте (для `--status` — окно статуса).

use std::path::PathBuf;
use std::sync::mpsc::Sender;

use tauri::AppHandle;

use crate::manager::Command;

#[cfg(windows)]
const MUTEX_NAME: &str = "Local\\YunexSingleInstance";
#[cfg(windows)]
const EVENT_NAME: &str = "Local\\YunexActivate";
const REQUEST_FILE: &str = "activate.request";

/// Захваченный первым экземпляром «слот». Мьютекс живёт, пока жив Guard:
/// он хранится в кадре `run()` до самого конца работы приложения, а
/// Windows освобождает именованные объекты при завершении процесса.
pub struct Guard {
    #[allow(dead_code)]
    mutex: usize,
    event: usize,
}

impl Guard {
    pub fn event_handle(&self) -> usize {
        self.event
    }
}

/// Занять слот единственного экземпляра.
///
/// `Some` — мы первые, событие создано и по нему можно будить watcher.
/// `None` — экземпляр уже работает: ему уже послали сигнал активации,
/// этот процесс должен просто завершиться, не создавая ни трея, ни окна.
pub fn claim() -> Option<Guard> {
    #[cfg(windows)]
    {
        claim_windows()
    }
    #[cfg(not(windows))]
    {
        Some(Guard { mutex: 0, event: 0 })
    }
}

/// Поток, который ждёт сигнал от следующих запусков и превращает его в
/// команду уже работающему приложению: открыть панель (или окно статуса,
/// если второй запуск был с `--status`).
pub fn spawn_watcher(event: usize, app: AppHandle, tx: Sender<Command>) {
    #[cfg(windows)]
    {
        spawn_watcher_windows(event, app, tx, crate::settings::data_dir());
    }
    #[cfg(not(windows))]
    {
        let _ = (event, app, tx);
    }
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn claim_windows() -> Option<Guard> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW};

    let mutex_name = wide(MUTEX_NAME);
    let mutex = unsafe { CreateMutexW(std::ptr::null_mut(), 1, mutex_name.as_ptr()) };
    if mutex.is_null() {
        // Создать мьютекс не удалось — не мешаем приложению работать:
        // второй экземпляр в этом случае просто запустится как раньше.
        crate::ylog!("single-instance: CreateMutexW failed, continuing without guard");
        return Some(Guard { mutex: 0, event: 0 });
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        signal_existing();
        unsafe {
            CloseHandle(mutex);
        }
        return None;
    }
    let event_name = wide(EVENT_NAME);
    // Событие с ручным сбросом: watcher сам снимает сигнал после обработки.
    let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, event_name.as_ptr()) };
    Some(Guard {
        mutex: mutex as usize,
        event: event as usize,
    })
}

/// Второй запуск: записать действие и разбудить первый экземпляр.
/// Файл пишется ДО события — watcher читает его сразу после пробуждения.
#[cfg(windows)]
fn signal_existing() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE};

    let action = if std::env::args().any(|arg| arg == "--status") {
        "status"
    } else {
        "open"
    };
    let dir = crate::settings::data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join(REQUEST_FILE), action);

    let name = wide(EVENT_NAME);
    let event = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
    if !event.is_null() {
        unsafe {
            SetEvent(event);
            CloseHandle(event);
        }
    }
}

#[cfg(windows)]
fn spawn_watcher_windows(event: usize, app: AppHandle, tx: Sender<Command>, data_dir: PathBuf) {
    use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{ResetEvent, WaitForSingleObject};

    if event == 0 {
        return;
    }
    std::thread::spawn(move || {
        let event = event as HANDLE;
        loop {
            // u32::MAX — INFINITE: ждём сигнала до завершения приложения.
            if unsafe { WaitForSingleObject(event, u32::MAX) } != WAIT_OBJECT_0 {
                break;
            }
            let _ = unsafe { ResetEvent(event) };
            let request = data_dir.join(REQUEST_FILE);
            let action = std::fs::read_to_string(&request).unwrap_or_default();
            let _ = std::fs::remove_file(&request);
            if action.trim() == "status" {
                crate::ylog!("single-instance: second launch with --status");
                crate::tray::show_status(&app);
            } else {
                crate::ylog!("single-instance: second launch, opening panel");
                let _ = tx.send(Command::OpenPanel);
            }
        }
    });
}
