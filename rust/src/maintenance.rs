//! Background upkeep that needs no vault key: log rotation and the signals behind optional auto-lock.
use anyhow::Result;
use std::{fs, path::Path};

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn warden_screen_locked() -> libc::c_int;
    fn warden_start_power_monitor(
        callback: extern "C" fn(*mut libc::c_void, libc::c_int),
        context: *mut libc::c_void,
    ) -> libc::c_int;
}

/// The native monitor acknowledges system sleep only after the callback has locked the vault.
/// Its context lives for the gateway lifetime; failed registration releases it immediately.
pub fn watch_power(callback: impl Fn(bool) + Send + Sync + 'static) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        type Callback = Box<dyn Fn(bool) + Send + Sync>;
        extern "C" fn dispatch(context: *mut libc::c_void, sleeping: libc::c_int) {
            let callback = unsafe { &*(context as *const Callback) };
            callback(sleeping != 0);
        }
        let context = Box::into_raw(Box::new(Box::new(callback) as Callback));
        let result = unsafe { warden_start_power_monitor(dispatch, context.cast()) };
        if result != 0 {
            drop(unsafe { Box::from_raw(context) });
            anyhow::bail!(crate::reasons::sleep_monitor_failed(result));
        }
    }
    #[cfg(not(target_os = "macos"))]
    drop(callback);
    Ok(())
}

/// 睡眠和锁屏只有 macOS 的原生监听；其他平台收不到这些事件，界面据此隐藏“自动锁定”，
/// 免得留一个选了不生效的开关。
pub fn auto_lock_supported() -> bool {
    cfg!(target_os = "macos")
}

/// 拿不到图形会话（如 SSH 登录、尚未登录）时按「未锁屏」处理，不误锁。
pub fn screen_locked() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { warden_screen_locked() == 1 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// 按设置决定是否锁定，返回写进日志和审计的原因（代码，不是给人看的句子）。
pub const LOCKED_BY_SLEEP: &str = "sleep";
pub const LOCKED_BY_SCREEN: &str = "screen_lock";
pub fn lock_reason(mode: &str, slept: bool, screen_locked: bool) -> Option<&'static str> {
    match mode {
        "sleep" if slept => Some(LOCKED_BY_SLEEP),
        "screen" if slept => Some(LOCKED_BY_SLEEP),
        "screen" if screen_locked => Some(LOCKED_BY_SCREEN),
        _ => None,
    }
}

/// launchd 一直以追加方式打开日志，不能改名换文件；超过上限时复制成 .1（旧的依次后移），再把原文件截断。
pub fn rotate_log(path: &Path, max_bytes: u64, keep: usize) -> Result<bool> {
    let Ok(meta) = fs::metadata(path) else {
        return Ok(false);
    };
    if meta.len() <= max_bytes || keep == 0 {
        return Ok(false);
    }
    let numbered = |n: usize| path.with_extension(format!("log.{n}"));
    let _ = fs::remove_file(numbered(keep));
    for n in (1..keep).rev() {
        let _ = fs::rename(numbered(n), numbered(n + 1));
    }
    fs::copy(path, numbered(1))?;
    fs::OpenOptions::new().write(true).open(path)?.set_len(0)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_reason_follows_setting() {
        assert_eq!(lock_reason("never", true, true), None);
        assert_eq!(lock_reason("sleep", false, true), None);
        assert_eq!(lock_reason("sleep", true, false), Some(LOCKED_BY_SLEEP));
        assert_eq!(lock_reason("screen", false, true), Some(LOCKED_BY_SCREEN));
        assert_eq!(lock_reason("screen", true, false), Some(LOCKED_BY_SLEEP));
        assert_eq!(lock_reason("screen", false, false), None);
    }

    #[test]
    fn rotation_keeps_bounded_history_and_truncates_in_place() {
        let dir = std::env::temp_dir().join(format!("warden-rotate-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("gateway.log");
        fs::write(&log, "small").unwrap();
        assert!(!rotate_log(&log, 10, 2).unwrap());
        for round in 0..3 {
            fs::write(&log, format!("round {round} with enough bytes")).unwrap();
            assert!(rotate_log(&log, 10, 2).unwrap());
            assert_eq!(fs::metadata(&log).unwrap().len(), 0);
        }
        assert!(
            fs::read_to_string(dir.join("gateway.log.1"))
                .unwrap()
                .starts_with("round 2")
        );
        assert!(
            fs::read_to_string(dir.join("gateway.log.2"))
                .unwrap()
                .starts_with("round 1")
        );
        assert!(!dir.join("gateway.log.3").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
