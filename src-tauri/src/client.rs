// Управление процессом клиента Яндекс Музыки и его отладочным портом.
//
// Горячие проверки (запущен ли клиент, его версия, закрытие) идут напрямую
// через Win32: запуск PowerShell на каждый тик стоил сотни миллисекунд и
// заметно тормозил старт. PowerShell остался только для сетевых запросов
// (проверка обновлений), где он вызывается редко и в отдельном потоке.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::config;

#[cfg(windows)]
use std::ffi::OsStr;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{
    CloseHandle, BOOL, FILETIME, HWND, INVALID_HANDLE_VALUE, LPARAM, RECT,
};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
#[cfg(windows)]
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, GetProcessTimes, OpenProcess, TerminateProcess,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
#[cfg(windows)]
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{keybd_event, KEYEVENTF_KEYUP, VK_MENU};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, PostMessageW, SetForegroundWindow, ShowWindow, SW_RESTORE, WM_CLOSE,
};

fn push_ps_command(cmd: &mut Command, script: &str) {
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ]);
}

pub(crate) fn powershell(script: &str) -> Option<String> {
    let mut cmd = Command::new("powershell.exe");
    push_ps_command(&mut cmd, script);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Найти установленный клиент Яндекс Музыки.
pub fn find_client() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program = std::env::var_os("PROGRAMFILES").map(PathBuf::from);
    let program_x86 = std::env::var_os("PROGRAMFILES(X86)").map(PathBuf::from);

    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(base) = &local {
        dirs.push(base.join("Programs").join("YandexMusic"));
        dirs.push(base.join("YandexMusic"));
    }
    if let Some(base) = &program {
        dirs.push(base.join("Yandex").join("YandexMusic"));
    }
    if let Some(base) = &program_x86 {
        dirs.push(base.join("Yandex").join("YandexMusic"));
    }

    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.ends_with(".exe") {
                continue;
            }
            if name.contains("uninstall") || name.contains("update") || name.contains("setup") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() && meta.len() > 80 * 1024 * 1024 {
                return Some(entry.path());
            }
        }
    }
    None
}

/// Минимальный HTTP GET по localhost (страница /json/list отдаёт JSON).
///
/// Важно: DevTools-сервер клиента не отвечает на HTTP/1.0 и держит соединение
/// открытым, поэтому используем HTTP/1.1 и завершаем чтение по Content-Length
/// или по последнему chunk, не дожидаясь закрытия сокета.
fn http_get(port: u16, path: &str, timeout: Duration) -> Option<Vec<u8>> {
    let addr = format!("127.0.0.1:{}", port);
    let socket = addr.parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&socket, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
        path, port
    );
    stream.write_all(request.as_bytes()).ok()?;

    let mut raw = Vec::with_capacity(16 * 1024);
    let mut buffer = [0u8; 8192];
    let mut eof = false;
    // Общий предохранитель: сервер может игнорировать Connection: close.
    let deadline = Instant::now() + timeout.max(Duration::from_millis(300)) * 4;
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => {
                eof = true;
                break;
            }
            Ok(read) => {
                raw.extend_from_slice(&buffer[..read]);
                if raw.len() > 4 * 1024 * 1024 {
                    break;
                }
                if let Some(done) = response_body(&raw, false) {
                    return Some(done);
                }
            }
            Err(_) => break,
        }
        if Instant::now() > deadline {
            break;
        }
    }
    response_body(&raw, eof)
}

/// Достаёт тело ответа, если оно получено целиком. `eof` — соединение
/// закрыто сервером (Ok(0)): без Content-Length и не chunked тело полное
/// только тогда; раньше частичное тело отдавалось по первому чтению.
fn response_body(raw: &[u8], eof: bool) -> Option<Vec<u8>> {
    let split = find_subsequence(raw, b"\r\n\r\n")?;
    let headers = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    if !headers.starts_with("http/") || !headers.contains(" 200 ") {
        return None;
    }
    let body = &raw[split + 4..];
    if headers.contains("transfer-encoding: chunked") {
        return decode_chunked(body);
    }
    for line in headers.split("\r\n") {
        if let Some(value) = line.strip_prefix("content-length:") {
            let length = value.trim().parse::<usize>().ok()?;
            if body.len() >= length {
                return Some(body[..length].to_vec());
            }
            return None;
        }
    }
    // Без длины тело доверяем только закрытию соединения (eof из Ok(0)).
    if eof && !body.is_empty() {
        Some(body.to_vec())
    } else {
        None
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = find_subsequence(data, b"\r\n")?;
        let size_line = String::from_utf8_lossy(&data[..line_end]);
        let size = usize::from_str_radix(size_line.trim(), 16).ok()?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if data.len() < size {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
}

/// Список целей CDP на порту или None, если порт не отвечает.
pub fn json_list(port: u16, timeout_ms: u64) -> Option<Value> {
    let body = http_get(port, "/json/list", Duration::from_millis(timeout_ms))?;
    serde_json::from_slice(&body).ok()
}

/// Страница клиента среди целей CDP.
pub fn page_target(list: &Value) -> Option<Value> {
    let arr = list.as_array()?;
    let is_page = |t: &Value| t.get("type").and_then(|v| v.as_str()) == Some("page");
    let url = |t: &Value| t.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if let Some(t) = arr.iter().find(|t| is_page(t) && url(t).to_ascii_lowercase().starts_with("music-application:")) {
        return Some(t.clone());
    }
    arr.iter()
        .find(|t| {
            let u = url(t).to_ascii_lowercase();
            is_page(t) && (u.contains("yandex") || u.contains("music"))
        })
        .cloned()
}

fn port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Простой xorshift: не тянем rand ради выбора порта.
fn next_random(state: &mut u64) -> u32 {
    let mut x = *state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    (x >> 32) as u32
}

fn seed() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9e37_79b9_7f4a_7c15);
    nanos | 1
}

/// Случайный свободный порт из ephemeral-диапазона.
pub fn pick_port() -> Option<u16> {
    let mut state = seed();
    let span = (config::PORT_MAX - config::PORT_MIN) as u32 + 1;
    for _ in 0..config::PORT_TRIES {
        let port = config::PORT_MIN + (next_random(&mut state) % span) as u16;
        if port_free(port) {
            return Some(port);
        }
    }
    // Крайний случай: старый диапазон, лишь бы не оставить без отладки.
    for port in config::LEGACY_PORT_MIN..config::LEGACY_PORT_MAX {
        if port_free(port) {
            return Some(port);
        }
    }
    None
}

/// Дождаться появления страницы клиента.
///
/// Если передан путь к exe, ожидание прерывается, когда процесс клиента
/// завершился (например, сработал single-instance и новый запуск просто
/// активировал старую копию без отладочного порта).
pub fn wait_for_page(port: u16, timeout_ms: u64, exe: Option<&Path>) -> Option<Value> {
    let started = Instant::now();
    let deadline = SystemTime::now() + Duration::from_millis(timeout_ms);
    while SystemTime::now() < deadline {
        if let Some(list) = json_list(port, 1200) {
            if let Some(page) = page_target(&list) {
                return Some(page);
            }
        }
        if let Some(exe) = exe {
            if started.elapsed() > Duration::from_millis(1500) && !is_client_running(exe) {
                return None;
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    None
}


/// Запустить клиент с отладочным портом. Возвращает PID.
pub fn start_client(exe: &Path, port: u16) -> std::io::Result<u32> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        let child = Command::new(exe)
            .arg(format!("--remote-debugging-port={}", port))
            .current_dir(exe.parent().unwrap_or_else(|| Path::new(".")))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NEW_PROCESS_GROUP)
            .spawn()?;
        Ok(child.id())
    }
    #[cfg(not(windows))]
    {
        let _ = (exe, port);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "only windows",
        ))
    }
}

#[cfg(windows)]
fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

/// Все PID процессов с тем же именем exe, что и у клиента.
#[cfg(windows)]
fn pids_for_exe(exe: &Path) -> Vec<u32> {
    let Some(name) = exe.file_name().and_then(|name| name.to_str()) else {
        return Vec::new();
    };
    let target = name.to_lowercase();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Vec::new();
    }
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut pids = Vec::new();
    let mut next = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
    while next {
        let end = entry
            .szExeFile
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(entry.szExeFile.len());
        let current = String::from_utf16_lossy(&entry.szExeFile[..end]).to_lowercase();
        if current == target {
            pids.push(entry.th32ProcessID);
        }
        next = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
    }
    unsafe {
        CloseHandle(snapshot);
    }
    pids
}

#[cfg(not(windows))]
fn pids_for_exe(_exe: &Path) -> Vec<u32> {
    Vec::new()
}

/// Запущен ли клиент (по имени исполняемого файла).
pub fn is_client_running(exe: &Path) -> bool {
    !pids_for_exe(exe).is_empty()
}

/// Время старта процесса в миллисекундах с Unix epoch.
///
/// Нужно, чтобы отличить клиент, который пользователь только что открыл
/// заново, от старого процесса, который ещё завершается: перезапускать
/// «умирающий» клиент нельзя, иначе Yunex не даст его закрыть.
#[cfg(windows)]
fn process_started_ms(pid: u32) -> Option<u64> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut creation = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exit = creation;
        let mut kernel = creation;
        let mut user = creation;
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ticks = ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        if ticks == 0 {
            return None;
        }
        // FILETIME считает 100-нс интервалы от 1601-01-01.
        Some(ticks / 10_000 - 11_644_473_600_000)
    }
}

#[cfg(not(windows))]
fn process_started_ms(_pid: u32) -> Option<u64> {
    None
}

/// Самое позднее время старта среди процессов клиента.
pub fn client_started_ms(exe: &Path) -> Option<u64> {
    pids_for_exe(exe)
        .into_iter()
        .filter_map(process_started_ms)
        .max()
}

/// Текущее время в миллисекундах с Unix epoch.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
struct CloseWindows {
    pid: u32,
    /// Сколько окон реально получили WM_CLOSE.
    posted: u32,
}

#[cfg(windows)]
unsafe extern "system" fn close_windows_for_pid(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let target = &mut *(lparam as *mut CloseWindows);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == target.pid && IsWindowVisible(hwnd) != 0 {
        if PostMessageW(hwnd, WM_CLOSE, 0, 0) != 0 {
            target.posted += 1;
        }
    }
    1
}

/// Аккуратно закрыть клиент: WM_CLOSE окнам, затем TerminateProcess.
pub fn stop_client(exe: &Path) -> bool {
    let pids = pids_for_exe(exe);
    if pids.is_empty() {
        return true;
    }
    #[cfg(windows)]
    let posted = unsafe {
        let mut posted = 0u32;
        for pid in &pids {
            let mut context = CloseWindows {
                pid: *pid,
                posted: 0,
            };
            EnumWindows(
                Some(close_windows_for_pid),
                &mut context as *mut CloseWindows as LPARAM,
            );
            posted += context.posted;
        }
        posted
    };
    #[cfg(not(windows))]
    let posted = 0u32;
    // Окна нет (клиент только запустился и ещё не показал интерфейс) —
    // ждать вежливого закрытия бессмысленно: сразу завершаем процесс.
    let deadline = if posted > 0 {
        Instant::now() + Duration::from_millis(config::CLIENT_STOP_WAIT_MS)
    } else {
        Instant::now()
    };
    while Instant::now() < deadline {
        if pids_for_exe(exe).is_empty() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    #[cfg(windows)]
    for pid in pids_for_exe(exe) {
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !handle.is_null() {
                TerminateProcess(handle, 0);
                CloseHandle(handle);
            }
        }
    }
    std::thread::sleep(Duration::from_millis(300));
    pids_for_exe(exe).is_empty()
}

/// Кандидат в главное окно клиента: самое большое видимое окно его
/// процессов (у Electron-клиента это главное окно, мелкие — тултипы
/// и служебные окна).
#[cfg(windows)]
struct FocusTarget {
    pids: Vec<u32>,
    hwnd: HWND,
    area: i64,
}

#[cfg(windows)]
unsafe extern "system" fn focus_candidate(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let target = &mut *(lparam as *mut FocusTarget);
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if !target.pids.contains(&pid) {
        return 1;
    }
    let mut rect: RECT = std::mem::zeroed();
    if GetWindowRect(hwnd, &mut rect) == 0 {
        return 1;
    }
    let width = (rect.right - rect.left).max(0) as i64;
    let height = (rect.bottom - rect.top).max(0) as i64;
    let area = width * height;
    if area > target.area {
        target.hwnd = hwnd;
        target.area = area;
    }
    1
}

/// Поднять окно уже запущенного клиента на передний план (свёрнуто —
/// развернуть). Нужно повторному запуску Yunex и клику по трею: панель
/// открывается внутри окна клиента, и без фокуса пользователь не видит,
/// что приложение уже работает.
pub fn focus_client_window(exe: &Path) -> bool {
    #[cfg(windows)]
    {
        let pids = pids_for_exe(exe);
        if pids.is_empty() {
            return false;
        }
        let mut target = FocusTarget {
            pids,
            hwnd: std::ptr::null_mut(),
            area: 0,
        };
        unsafe {
            EnumWindows(
                Some(focus_candidate),
                &mut target as *mut FocusTarget as LPARAM,
            );
            if target.hwnd.is_null() {
                return false;
            }
            if IsIconic(target.hwnd) != 0 {
                ShowWindow(target.hwnd, SW_RESTORE);
            }
            // Фоновому потоку Windows не даст стать foreground «просто
            // так»: Alt снимает foreground-lock (система разрешает
            // следующий SetForegroundWindow этому же процессу), а
            // присоединение к потоку активного окна добивает случай,
            // когда Alt не хватило. Один приём не всегда проходит
            // (рабочий стол оболочки — капризный случай), поэтому
            // повторяем с проверкой, пока окно не станет активным.
            let current = GetCurrentThreadId();
            let mut focused = false;
            let mut attached_any = false;
            for _ in 0..5 {
                keybd_event(VK_MENU as u8, 0, 0, 0);
                keybd_event(VK_MENU as u8, 0, KEYEVENTF_KEYUP, 0);
                let foreground = GetForegroundWindow();
                let mut foreground_pid = 0u32;
                let foreground_thread = if foreground.is_null() {
                    0
                } else {
                    GetWindowThreadProcessId(foreground, &mut foreground_pid)
                };
                let attached = foreground_thread != 0
                    && foreground_thread != current
                    && AttachThreadInput(current, foreground_thread, 1) != 0;
                attached_any |= attached;
                BringWindowToTop(target.hwnd);
                focused = SetForegroundWindow(target.hwnd) != 0;
                let confirmed = GetForegroundWindow() == target.hwnd;
                if attached {
                    AttachThreadInput(current, foreground_thread, 0);
                }
                if confirmed {
                    focused = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            crate::ylog!(
                "focus client window: hwnd={:?} attached={} set_foreground={} foreground={}",
                target.hwnd as usize,
                attached_any,
                focused,
                GetForegroundWindow() == target.hwnd
            );
            focused
        }
    }
    #[cfg(not(windows))]
    {
        let _ = exe;
        false
    }
}

/// Версия клиента из ресурсов exe (для диагностики).
#[cfg(windows)]
pub fn client_version(exe: &Path) -> String {
    unsafe {
        let path = wide(exe.as_os_str());
        let size = GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut());
        if size == 0 {
            return String::new();
        }
        let mut data = vec![0u8; size as usize];
        if GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr() as *mut _) == 0 {
            return String::new();
        }
        let mut block = (0x0409u16, 0x04b0u16);
        let translation = wide(OsStr::new("\\VarFileInfo\\Translation"));
        let mut pointer: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut length = 0u32;
        if VerQueryValueW(
            data.as_ptr() as *const _,
            translation.as_ptr(),
            &mut pointer,
            &mut length,
        ) != 0
            && length >= 4
        {
            let words = std::slice::from_raw_parts(pointer as *const u16, 2);
            block = (words[0], words[1]);
        }
        for key in ["FileVersion", "ProductVersion"] {
            let query = wide(OsStr::new(&format!(
                "\\StringFileInfo\\{:04x}{:04x}\\{}",
                block.0, block.1, key
            )));
            if VerQueryValueW(
                data.as_ptr() as *const _,
                query.as_ptr(),
                &mut pointer,
                &mut length,
            ) == 0
                || length == 0
            {
                continue;
            }
            let text = std::slice::from_raw_parts(pointer as *const u16, length as usize);
            let end = text.iter().position(|&ch| ch == 0).unwrap_or(text.len());
            let value: String = String::from_utf16_lossy(&text[..end])
                .chars()
                .take(80)
                .collect();
            if !value.is_empty() {
                return value;
            }
        }
        String::new()
    }
}

#[cfg(not(windows))]
pub fn client_version(_exe: &Path) -> String {
    String::new()
}

pub fn port_file(data_dir: &Path) -> PathBuf {
    data_dir.join(config::PORT_FILE)
}

pub fn write_port(data_dir: &Path, port: u16, pid: u32) {
    let _ = fs::create_dir_all(data_dir);
    let payload = serde_json::json!({
        "port": port,
        "pid": pid,
        "ts": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
    });
    let _ = fs::write(port_file(data_dir), payload.to_string());
}

fn read_port_file(data_dir: &Path) -> Option<u16> {
    let raw = fs::read_to_string(port_file(data_dir)).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let port = value.get("port").and_then(|v| v.as_u64())?;
    if !(1..=65535).contains(&port) {
        return None;
    }
    let ts = value.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if now.saturating_sub(ts) > 24 * 60 * 60 * 1000 {
        return None;
    }
    Some(port as u16)
}

/// Найти уже запущенный клиент с отладочным портом.
///
/// Источник истины — порт-файл: его пишут и Yunex, и инструменты разработки.
/// Перебор диапазона 9333–9399 убран: на Windows обращение к «мёртвому»
/// порту ждёт таймаута, и холодный старт тратил на это около двух секунд.
pub struct Found {
    pub port: u16,
    pub page: Value,
}

pub fn find_attachable_port(data_dir: &Path) -> Option<Found> {
    let saved = read_port_file(data_dir)?;
    let page = probe_page(saved)?;
    Some(Found { port: saved, page })
}

/// Проверить порт: отвечает ли на нём страница приложения.
fn probe_page(port: u16) -> Option<Value> {
    let list = json_list(port, 250)?;
    page_target(&list)
}

#[cfg(test)]
mod tests {
    use super::response_body;

    #[test]
    fn response_body_without_length_requires_eof() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[{\"a\":1}]";
        assert_eq!(response_body(raw, false), None, "частичное тело ещё не готово");
        assert_eq!(
            response_body(raw, true).map(|b| String::from_utf8_lossy(&b).into_owned()),
            Some("[{\"a\":1}]".to_string())
        );
    }

    #[test]
    fn response_body_with_length_truncates_to_declared() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabcdef";
        assert_eq!(response_body(raw, false), Some(b"abc".to_vec()));
    }

    #[test]
    fn response_body_chunked_requires_final_chunk() {
        let partial = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n";
        assert_eq!(response_body(partial, true), None);
        let full = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n";
        assert_eq!(response_body(full, false), Some(b"abc".to_vec()));
    }
}
