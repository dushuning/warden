//! 登录时启动：网关随界面运行，电脑重启后忘了打开 Warden，AI 工具就连不上。
//!
//! 只登记“登录后打开这个程序”，不带任何参数、不保存任何凭据：打开后仍然是锁定的，
//! 要输入主密码（或用钥匙串）解锁，和手动打开完全一样。
//!
//! 没有用现成的自启插件：两个平台各自只需要写一个登记项，不值得为此加一个依赖。
//! - macOS：`~/Library/LaunchAgents/<标识>.autostart.plist`，登录时用系统的 `open` 打开应用包。
//! - Windows：当前用户的 `Run` 注册表项，用系统自带的 `reg.exe` 读写。
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// 返回给界面的是错误代号：显示文字集中在前端的文案文件里。
const ERR_UNSUPPORTED: &str = "autostart_unsupported";
const ERR_FAILED: &str = "autostart_failed";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    /// 开发运行（不是安装好的应用）时不提供：登记一个随时会消失的程序路径没有意义。
    supported: bool,
    enabled: bool,
}

/// 登记项指向的东西：macOS 是应用包（`Warden.app`），其他平台是程序文件本身。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    // 包内的程序在 <名字>.app/Contents/MacOS/ 下；不在这个位置就不是安装好的应用。
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let is_bundle = macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app";
    is_bundle.then(|| bundle.to_path_buf())
}

/// plist 是 XML：应用路径里可能有 `&`、`<` 这类字符，原样写进去文件就坏了。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn xml_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agent_plist(label: &str, bundle: &Path) -> String {
    // 用 open 而不是直接运行包里的程序：走系统正常的启动路径，已经在运行时只是把它带到前面。
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{}</string>
<key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-a</string><string>{}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
"#,
        xml_text(label),
        xml_text(&bundle.to_string_lossy())
    )
}

/// 登记项的名字跟着应用标识走：开发用的包（Warden Next）和正式版各管各的，互不覆盖。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agent_file(agents_dir: &Path, identifier: &str) -> PathBuf {
    agents_dir.join(format!("{identifier}.autostart.plist"))
}

/// 目录由调用方传入：测试用临时目录，不会碰真实的 `~/Library/LaunchAgents`。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn write_agent(agents_dir: &Path, identifier: &str, bundle: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(agents_dir)?;
    let label = format!("{identifier}.autostart");
    std::fs::write(
        agent_file(agents_dir, identifier),
        agent_plist(&label, bundle),
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn remove_agent(agents_dir: &Path, identifier: &str) -> std::io::Result<()> {
    match std::fs::remove_file(agent_file(agents_dir, identifier)) {
        // 本来就没有登记：关掉一个没开的开关不算失败。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    fn agents_dir() -> PathBuf {
        warden_core::service::home().join("Library/LaunchAgents")
    }
    fn bundle() -> Option<PathBuf> {
        bundle_of(&std::env::current_exe().ok()?)
    }
    pub fn supported() -> bool {
        bundle().is_some()
    }
    pub fn enabled(identifier: &str, _name: &str) -> bool {
        agent_file(&agents_dir(), identifier).is_file()
    }
    pub fn set(identifier: &str, _name: &str, on: bool) -> Result<(), String> {
        let result = if on {
            let bundle = bundle().ok_or_else(|| ERR_UNSUPPORTED.to_string())?;
            write_agent(&agents_dir(), identifier, &bundle)
        } else {
            remove_agent(&agents_dir(), identifier)
        };
        result.map_err(|e| {
            warden_core::log("autostart_failed", &e.to_string());
            ERR_FAILED.to_string()
        })
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use std::os::windows::process::CommandExt;

    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    /// 界面程序没有控制台；不加这个标志，每次调用 reg.exe 都会闪一下黑窗口。
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn reg(arguments: &[&str]) -> std::io::Result<std::process::Output> {
        std::process::Command::new("reg.exe")
            .args(arguments)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
    }
    pub fn supported() -> bool {
        // 开发运行的程序在构建目录里，登记它没有意义。
        !cfg!(debug_assertions)
    }
    fn registered(name: &str) -> bool {
        reg(&["query", RUN_KEY, "/v", name]).is_ok_and(|output| output.status.success())
    }
    pub fn enabled(_identifier: &str, name: &str) -> bool {
        registered(name)
    }
    pub fn set(_identifier: &str, name: &str, on: bool) -> Result<(), String> {
        let failed = |detail: String| {
            warden_core::log("autostart_failed", &detail);
            ERR_FAILED.to_string()
        };
        if !on {
            // 本来就没有登记时 reg delete 会报错：关掉一个没开的开关不算失败。
            if !registered(name) {
                return Ok(());
            }
            let output =
                reg(&["delete", RUN_KEY, "/v", name, "/f"]).map_err(|e| failed(e.to_string()))?;
            return output
                .status
                .success()
                .then_some(())
                .ok_or_else(|| failed(format!("reg delete exit={}", output.status)));
        }
        let exe = std::env::current_exe().map_err(|e| failed(e.to_string()))?;
        // 路径加引号：安装目录里常有空格（Program Files）。
        let command = format!("\"{}\"", exe.display());
        let output = reg(&[
            "add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", &command, "/f",
        ])
        .map_err(|e| failed(e.to_string()))?;
        output
            .status
            .success()
            .then_some(())
            .ok_or_else(|| failed(format!("reg add exit={}", output.status)))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::*;
    pub fn supported() -> bool {
        false
    }
    pub fn enabled(_identifier: &str, _name: &str) -> bool {
        false
    }
    pub fn set(_identifier: &str, _name: &str, _on: bool) -> Result<(), String> {
        Err(ERR_UNSUPPORTED.to_string())
    }
}

/// 应用标识和显示名：登记项用它们命名，正式版和开发包各管各的。
fn names(app: &AppHandle) -> (String, String) {
    let config = app.config();
    (
        config.identifier.clone(),
        config
            .product_name
            .clone()
            .unwrap_or_else(|| app.package_info().name.clone()),
    )
}

fn status(app: &AppHandle) -> AutostartStatus {
    let (identifier, name) = names(app);
    let supported = platform::supported();
    AutostartStatus {
        supported,
        enabled: supported && platform::enabled(&identifier, &name),
    }
}

#[tauri::command]
pub fn autostart_status(app: AppHandle) -> AutostartStatus {
    status(&app)
}

/// 返回改完之后的实际状态，界面以它为准，而不是假定请求一定成功。
#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> Result<AutostartStatus, String> {
    if !platform::supported() {
        return Err(ERR_UNSUPPORTED.to_string());
    }
    let (identifier, name) = names(&app);
    platform::set(&identifier, &name, enabled)?;
    warden_core::log("autostart_changed", &format!("enabled={enabled}"));
    Ok(status(&app))
}

/// 应用被挪了位置（从下载目录拖进“应用程序”）之后，旧的登记项指向的是原来的路径：
/// 启动时按当前位置重写一次，开关就不会悄悄失效。
pub fn refresh(app: &AppHandle) {
    let (identifier, name) = names(app);
    if platform::supported()
        && platform::enabled(&identifier, &name)
        && let Err(e) = platform::set(&identifier, &name, true)
    {
        warden_core::log("autostart_refresh_failed", &e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_program_inside_an_app_bundle_has_a_bundle() {
        assert_eq!(
            bundle_of(Path::new(
                "/Applications/Warden.app/Contents/MacOS/warden-app"
            )),
            Some(PathBuf::from("/Applications/Warden.app"))
        );
        // 开发运行、命令行网关都不在应用包里。
        for exe in [
            "/Users/dev/warden/target/release/warden-app",
            "/Applications/Warden.app/Contents/Resources/warden-app",
            "/opt/MacOS/warden-app",
        ] {
            assert_eq!(bundle_of(Path::new(exe)), None, "{exe}");
        }
    }

    #[test]
    fn the_agent_opens_the_bundle_and_escapes_the_path() {
        let text = agent_plist(
            "dev.local.warden.autostart",
            Path::new("/Applications/R&D <tools>/Warden.app"),
        );
        assert!(text.contains("<string>dev.local.warden.autostart</string>"));
        assert!(text.contains("<string>/usr/bin/open</string><string>-a</string>"));
        assert!(text.contains("<string>/Applications/R&amp;D &lt;tools&gt;/Warden.app</string>"));
        assert!(text.contains("<key>RunAtLoad</key><true/>"));
        // 只登记“打开应用”，不带任何参数或凭据。
        assert!(!text.contains("KeepAlive"));
        assert!(!text.contains("EnvironmentVariables"));
    }

    #[test]
    fn writing_and_removing_stay_inside_the_given_directory() {
        let dir = std::env::temp_dir().join(format!("warden-autostart-{}", std::process::id()));
        let agents = dir.join("LaunchAgents");
        let file = agent_file(&agents, "dev.local.fixture");
        assert_eq!(
            file,
            agents.join("dev.local.fixture.autostart.plist"),
            "one entry per application identifier"
        );
        write_agent(
            &agents,
            "dev.local.fixture",
            Path::new("/Applications/Fixture.app"),
        )
        .unwrap();
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .contains("/Applications/Fixture.app")
        );
        // 挪了位置之后重写：还是同一个文件，内容换成新路径。
        write_agent(
            &agents,
            "dev.local.fixture",
            Path::new("/Users/me/Applications/Fixture.app"),
        )
        .unwrap();
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .contains("/Users/me/Applications/Fixture.app")
        );
        remove_agent(&agents, "dev.local.fixture").unwrap();
        assert!(!file.exists());
        // 没有登记时再关一次不算失败。
        remove_agent(&agents, "dev.local.fixture").unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
