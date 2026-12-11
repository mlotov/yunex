// Внедряемый бандл страницы, собранный `npm run build:inject` (esbuild).
//
// Файл встраивается в бинарник на этапе компиляции: релизная сборка не
// зависит от devDependencies и не содержит внешних JS-файлов.

const RAW: &str = include_str!("../../inject/dist/bundle.js");

/// FNV-1a 64: стабильный идентификатор сборки (не криптография).
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

pub struct Bundle {
    pub id: String,
    pub code: String,
}

/// Собрать IIFE-обёртку с проверкой версии бандла.
pub fn build() -> Bundle {
    let id = format!("{:012x}", fnv1a(RAW.as_bytes()) & 0xffff_ffff_ffff);
    let mut code = String::with_capacity(RAW.len() + 320);
    code.push_str("(function(){'use strict';if(window.top!==window.self)return;");
    // Версия приложения для панели: страница не знает о Rust-сборке.
    code.push_str("window.__YUNEX_VERSION__=\"");
    code.push_str(env!("CARGO_PKG_VERSION"));
    code.push_str("\";");
    // Маркер ставит сам бандл после успешной установки (inject/index.js).
    // Если записать его здесь, неудачная или пропущенная установка (страница
    // уже была загружена старой сборкой) оставляла бы новый id при старом
    // коде — и инжектор больше не перезагружал бы страницу.
    //
    // Проверяем и `booted`: после выгрузки интерфейса (unmount) тот же бандл
    // должен ставиться заново без перезагрузки страницы.
    code.push_str("if(window.__YMU_BUNDLE__===\"");
    code.push_str(&id);
    code.push_str("\"&&window.__YMU&&window.__YMU.booted)return;window.__YUNEX_BUNDLE_ID__=\"");
    code.push_str(&id);
    code.push_str("\";try{\n");
    code.push_str(RAW);
    code.push_str("\n}catch(e){console.error('[Yunex] bundle failed',e)}})();");
    Bundle { id, code }
}
