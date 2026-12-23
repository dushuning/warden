/// 命令行网关在资源管理器里显示应用图标而不是默认图标。图标与界面程序用同一份。
#[cfg(windows)]
fn embed_windows_icon() {
    const ICON: &str = "app/src-tauri/icons/icon.ico";
    println!("cargo:rerun-if-changed={ICON}");
    winresource::WindowsResource::new()
        .set_icon(ICON)
        .compile()
        .expect("embed the application icon");
}
#[cfg(not(windows))]
fn embed_windows_icon() {}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_windows_icon();
    }
    println!("cargo:rerun-if-changed=rust/native/keychain.m");
    println!("cargo:rerun-if-changed=rust/native/session.c");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("rust/native/keychain.m")
            .flag("-fobjc-arc")
            .compile("warden_keychain");
        cc::Build::new()
            .file("rust/native/session.c")
            .compile("warden_session");
        for framework in [
            "Foundation",
            "Security",
            "LocalAuthentication",
            "CoreGraphics",
            "CoreFoundation",
            "IOKit",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
}
