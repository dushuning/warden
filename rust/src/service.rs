//! Keep launchd separate from the UI so closing a window never silently changes the selected lifecycle.
use crate::reasons;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};
pub fn home() -> PathBuf {
    std::env::var_os(crate::platform::HOME_VAR)
        .map(PathBuf::from)
        .expect("home directory is required")
}
fn label(port: u16) -> String {
    if port == crate::DEFAULT_PORT {
        "dev.local.warden".into()
    } else {
        format!("dev.local.warden.{port}")
    }
}
fn plist(port: u16) -> PathBuf {
    home()
        .join("Library/LaunchAgents")
        .join(format!("{}.plist", label(port)))
}
fn domain() -> String {
    #[cfg(unix)]
    {
        format!("gui/{}", unsafe { libc::getuid() })
    }
    // launchd 只在 macOS 上有；其他平台的 install 在用到这里之前就已拒绝。
    #[cfg(not(unix))]
    {
        String::new()
    }
}
fn target(port: u16) -> String {
    format!("{}/{}", domain(), label(port))
}
fn ctl(args: &[&str]) -> Result<String> {
    let output = Command::new("/bin/launchctl").args(args).output()?;
    ensure!(
        output.status.success(),
        "launchctl: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8_lossy(&output.stdout).into())
}
fn loaded(port: u16) -> bool {
    ctl(&["print", &target(port)]).is_ok()
}
fn xml(s: impl AsRef<str>) -> String {
    s.as_ref()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
fn bootstrap(port: u16) -> Result<()> {
    let mut error = None;
    for _ in 0..3 {
        match ctl(&["bootstrap", &domain(), &plist(port).to_string_lossy()]) {
            Ok(_) => return Ok(()),
            Err(e) => error = Some(e),
        }
        thread::sleep(Duration::from_millis(500));
    }
    Err(error.unwrap())
}
/// 后台服务只有 launchd 一种实现；其他平台网关只随 App 运行，界面据此隐藏“退出后保持运行”。
pub fn supported() -> bool {
    cfg!(target_os = "macos")
}
pub fn install(dir: &Path, port: u16, handover: bool) -> Result<Value> {
    ensure!(supported(), reasons::service_macos_only());
    if !handover && std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
        bail!(reasons::service_port_in_use(port));
    }
    if loaded(port) {
        ctl(&["bootout", &target(port)])?;
        for _ in 0..50 {
            if !loaded(port) {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    std::fs::create_dir_all(dir)?;
    let path = plist(port);
    std::fs::create_dir_all(path.parent().unwrap())?;
    let executable = std::env::current_exe()?;
    let log = crate::log_path(dir);
    let content = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{label}</string><key>ProgramArguments</key><array><string>{exe}</string><string>serve</string><string>{port}</string></array>
<key>EnvironmentVariables</key><dict><key>WARDEN_HOME</key><string>{dir}</string><key>WARDEN_PORT</key><string>{port}</string><key>WARDEN_SERVICE</key><string>launchd</string><key>PATH</key><string>/usr/bin:/bin</string>{keychain_env}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>2</integer>
<key>StandardOutPath</key><string>{log}</string><key>StandardErrorPath</key><string>{log}</string>
</dict></plist>"#,
        keychain_env = if std::env::var("WARDEN_KEYCHAIN_MODE").as_deref() == Ok("disabled") {
            "<key>WARDEN_KEYCHAIN_MODE</key><string>disabled</string>"
        } else {
            ""
        },
        label = xml(label(port)),
        exe = xml(executable.to_string_lossy()),
        dir = xml(dir.to_string_lossy()),
        log = xml(log.to_string_lossy())
    );
    std::fs::write(&path, content)?;
    bootstrap(port)?;
    Ok(json!({"plist":path,"log":log,"port":port,"dev":false}))
}
/// How long the old background service gets to release the port after being booted out.
const RETIRE_WAIT: Duration = Duration::from_secs(5);
const RETIRE_POLL: Duration = Duration::from_millis(100);

/// The desktop shell now runs the gateway itself, so a background service left over from an
/// earlier version must go: it would keep the port, and the shell could never start its own.
/// Returns whether a service was found and removed. Only this port's service is touched, and
/// the data directory is left alone.
pub fn retire(port: u16) -> Result<bool> {
    if !supported() || (!plist(port).exists() && !loaded(port)) {
        return Ok(false);
    }
    control("uninstall", port)?;
    let deadline = std::time::Instant::now() + RETIRE_WAIT;
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
        ensure!(
            std::time::Instant::now() < deadline,
            reasons::service_port_still_in_use(port)
        );
        thread::sleep(RETIRE_POLL);
    }
    Ok(true)
}
pub fn control(action: &str, port: u16) -> Result<Value> {
    match action {
        "uninstall" => {
            if plist(port).exists() {
                std::fs::remove_file(plist(port))?;
            }
            if loaded(port) {
                ctl(&["bootout", &target(port)])?;
            }
        }
        "stop" => {
            if loaded(port) {
                ctl(&["bootout", &target(port)])?;
            }
        }
        "start" => {
            ensure!(plist(port).exists(), reasons::service_missing());
            if loaded(port) {
                ctl(&["kickstart", &target(port)])?;
            } else {
                bootstrap(port)?;
            }
        }
        "restart" => {
            if loaded(port) {
                ctl(&["kickstart", "-k", &target(port)])?;
            } else {
                bootstrap(port)?;
            }
        }
        "status" => {
            let output = ctl(&["print", &target(port)]).ok();
            let pid = output.as_ref().and_then(|s| {
                s.lines().find_map(|l| {
                    l.trim()
                        .strip_prefix("pid = ")
                        .and_then(|p| p.parse::<u32>().ok())
                })
            });
            return Ok(
                json!({"installed":plist(port).exists(),"loaded":output.is_some(),"pid":pid,"dev":false,"plist":plist(port)}),
            );
        }
        _ => bail!(reasons::service_action_unknown()),
    }
    Ok(json!({"ok":true}))
}
