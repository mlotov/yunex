// Точка входа Windows: без консольного окна в релизе.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    yunex_lib::run();
}
