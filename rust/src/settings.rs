//! Non-secret preferences live outside the encrypted vault: cleanup and auto-lock run while it is locked.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::Path};

/// 审计保留天数的可选值；0 表示永久保留。
pub const RETENTION_CHOICES: &[u32] = &[7, 15, 30, 90, 0];
/// never：从不自动锁定；sleep：Mac 睡眠时；screen：Mac 锁屏或睡眠时。
pub const AUTO_LOCK_CHOICES: &[&str] = &["never", "sleep", "screen"];
const FILE: &str = "settings.json";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub audit_retention_days: u32,
    pub auto_lock: String,
    pub require_write_approval: bool,
    /// Runtime diagnostic cannot be forged or persisted through the settings payload.
    #[serde(skip)]
    pub load_warning: Option<crate::reasons::Reason>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            audit_retention_days: 15,
            auto_lock: "never".into(),
            require_write_approval: false,
            load_warning: None,
        }
    }
}

impl Settings {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            RETENTION_CHOICES.contains(&self.audit_retention_days),
            crate::reasons::retention_invalid()
        );
        ensure!(
            AUTO_LOCK_CHOICES.contains(&self.auto_lock.as_str()),
            crate::reasons::auto_lock_invalid()
        );
        Ok(())
    }
}

/// Old installations keep defaults; damaged preferences require approval so corruption cannot enable writes.
pub fn load(dir: &Path) -> Settings {
    let path = dir.join(FILE);
    let failure = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Settings>(&bytes) {
            Ok(s) if s.validate().is_ok() => return s,
            _ => crate::reasons::settings_file_damaged(),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Settings::default(),
        Err(e) => crate::reasons::settings_file_unreadable(&e),
    };
    crate::log(
        "settings_invalid",
        &format!(
            "path={} reason={failure} require_write_approval=true",
            path.display()
        ),
    );
    Settings {
        require_write_approval: true,
        load_warning: Some(failure),
        ..Settings::default()
    }
}

pub fn save(dir: &Path, settings: &Settings) -> Result<()> {
    settings.validate()?;
    let tmp = dir.join("settings.json.tmp");
    let _ = fs::remove_file(&tmp);
    let mut file =
        crate::platform::private_file(fs::OpenOptions::new().write(true).create_new(true))
            .open(&tmp)?;
    file.write_all(&serde_json::to_vec_pretty(settings)?)?;
    file.sync_all()?;
    fs::rename(tmp, dir.join(FILE))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_validation_and_round_trip() {
        let dir = std::env::temp_dir().join(format!("warden-settings-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir), Settings::default());
        let s = Settings {
            audit_retention_days: 30,
            auto_lock: "screen".into(),
            require_write_approval: true,
            ..Settings::default()
        };
        save(&dir, &s).unwrap();
        assert_eq!(load(&dir), s);
        assert!(
            save(
                &dir,
                &Settings {
                    audit_retention_days: 3,
                    ..s.clone()
                }
            )
            .is_err()
        );
        assert!(
            save(
                &dir,
                &Settings {
                    auto_lock: "idle".into(),
                    ..s.clone()
                }
            )
            .is_err()
        );
        fs::write(dir.join(FILE), b"{broken").unwrap();
        assert!(load(&dir).require_write_approval);
        assert_eq!(
            load(&dir).load_warning.unwrap().code,
            "settings_file_damaged"
        );
        fs::remove_file(dir.join(FILE)).unwrap();
        fs::create_dir(dir.join(FILE)).unwrap();
        assert_eq!(
            load(&dir).load_warning.unwrap().code,
            "settings_file_unreadable"
        );
        fs::remove_dir(dir.join(FILE)).unwrap();
        save(&dir, &s).unwrap();
        assert!(load(&dir).load_warning.is_none());
        fs::remove_dir_all(dir).unwrap();
    }
}
