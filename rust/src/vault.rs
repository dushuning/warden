//! Preserve version-1 Node vaults byte-for-byte at the cryptographic boundary.
use crate::reasons;
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use openssl::{
    pkcs5::scrypt,
    symm::{Cipher, decrypt_aead, encrypt_aead},
};
use serde_json::{Value, json};
use std::{fs, io::Write, path::PathBuf};
use zeroize::{Zeroize, Zeroizing};
const SCRYPT_N: u64 = 1 << 17;
const SCRYPT_R: u64 = 8;
const SCRYPT_P: u64 = 1;
const SCRYPT_MAXMEM: u64 = 256 * 1024 * 1024;
const KEY_SIZE: usize = 32;
const HANDOVER_TTL_SECONDS: i64 = 60;
const HANDOVER_MODE_LAUNCHD: &str = "launchd";
/// Request-owned JSON credentials must be wiped on every return path, including unwinding.
pub(crate) struct SensitiveJson(pub Value);
impl std::ops::Deref for SensitiveJson {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}
impl Drop for SensitiveJson {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}
pub struct Vault {
    pub dir: PathBuf,
    key: Option<[u8; KEY_SIZE]>,
    salt: String,
    pub data: Value,
}
impl Vault {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            key: None,
            salt: String::new(),
            data: Value::Null,
        }
    }
    pub fn initialized(&self) -> bool {
        self.dir.join("vault.json").exists()
    }
    pub fn unlocked(&self) -> bool {
        self.key.is_some()
    }
    fn derive(password: &str, salt: &str) -> Result<[u8; KEY_SIZE]> {
        let mut key = [0; KEY_SIZE];
        scrypt(
            password.as_bytes(),
            &B64.decode(salt)?,
            SCRYPT_N,
            SCRYPT_R,
            SCRYPT_P,
            SCRYPT_MAXMEM,
            &mut key,
        )?;
        Ok(key)
    }
    pub fn setup(&mut self, password: &str) -> Result<()> {
        ensure!(!self.initialized(), reasons::vault_exists());
        ensure!(password.chars().count() >= 8, reasons::master_too_short());
        let mut salt = [0; 16];
        openssl::rand::rand_bytes(&mut salt)?;
        self.salt = B64.encode(salt);
        self.key = Some(Self::derive(password, &self.salt)?);
        let data = json!({"connections":[],"tokens":[]});
        if let Err(e) = self.commit(data) {
            self.lock();
            return Err(e);
        }
        Ok(())
    }
    pub fn unlock(&mut self, password: &str) -> Result<()> {
        let file: Value = serde_json::from_slice(&fs::read(self.dir.join("vault.json"))?)?;
        ensure!(
            file["version"] == 1
                && file["kdf"]["name"] == "scrypt"
                && file["kdf"]["N"] == SCRYPT_N
                && file["kdf"]["r"] == SCRYPT_R
                && file["kdf"]["p"] == SCRYPT_P,
            reasons::vault_format_unsupported()
        );
        let salt = file["kdf"]["salt"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!(reasons::vault_salt_missing()))?;
        let key = Zeroizing::new(Self::derive(password, salt)?);
        self.unlock_key(&key)
    }
    fn unlock_key(&mut self, supplied: &[u8; KEY_SIZE]) -> Result<()> {
        let file: Value = serde_json::from_slice(&fs::read(self.dir.join("vault.json"))?)?;
        let salt = file["kdf"]["salt"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!(reasons::vault_salt_missing()))?;
        let mut key = Zeroizing::new(*supplied);
        let decode = |field: &str| -> Result<Vec<u8>> {
            Ok(B64.decode(file[field].as_str().unwrap_or(""))?)
        };
        let iv = decode("iv")?;
        let tag = decode("tag")?;
        ensure!(
            iv.len() == 12 && tag.len() == 16,
            reasons::vault_format_damaged()
        );
        let mut plain = match decrypt_aead(
            Cipher::aes_256_gcm(),
            key.as_ref(),
            Some(&iv),
            &[],
            &decode("data")?,
            &tag,
        ) {
            Ok(p) => p,
            Err(_) => {
                key.zeroize();
                bail!(reasons::master_wrong());
            }
        };
        let parsed = serde_json::from_slice::<Value>(&plain);
        plain.zeroize();
        let data = parsed?;
        ensure!(
            data["connections"].is_array() && data["tokens"].is_array(),
            reasons::vault_content_damaged()
        );
        self.lock();
        self.data = data;
        self.key = Some(*key);
        key.zeroize();
        self.salt = salt.into();
        Ok(())
    }
    /// Only the desktop holds the random wrapping key; the disk contains an expiring encrypted capability.
    pub fn prepare_handover(&self, mode: &str) -> Result<String> {
        // 只剩“交给 launchd 后台服务”这一种：NSH 界面拉起的子进程网关（child）已随 NSH 界面删除。
        ensure!(
            mode == HANDOVER_MODE_LAUNCHD,
            reasons::handover_mode_invalid()
        );
        let key = self
            .key
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!(reasons::vault_locked()))?;
        let mut wrapping = Zeroizing::new([0u8; KEY_SIZE]);
        openssl::rand::rand_bytes(wrapping.as_mut())?;
        let mut iv = [0u8; 12];
        openssl::rand::rand_bytes(&mut iv)?;
        let expires = chrono::Utc::now().timestamp() + HANDOVER_TTL_SECONDS;
        let revision = crate::hash_token(&B64.encode(fs::read(self.dir.join("vault.json"))?));
        let aad = format!("{mode}:{expires}:{revision}");
        let mut tag = [0u8; 16];
        let data = encrypt_aead(
            Cipher::aes_256_gcm(),
            wrapping.as_ref(),
            Some(&iv),
            aad.as_bytes(),
            key,
            &mut tag,
        )?;
        self.cancel_handover();
        let mut file =
            crate::platform::private_file(fs::OpenOptions::new().write(true).create_new(true))
                .open(self.dir.join("handover.json"))?;
        file.write_all(&serde_json::to_vec(&json!({"mode":mode,"expires":expires,"revision":revision,"iv":B64.encode(iv),"tag":B64.encode(tag),"data":B64.encode(data)}))?)?;
        file.sync_all()?;
        Ok(B64.encode(wrapping.as_ref()))
    }
    /// Validate everything before consuming, so a guessed ticket cannot invalidate a real transfer.
    pub fn resume_handover(&mut self, ticket: &str, mode: &str) -> Result<()> {
        ensure!(!self.unlocked(), reasons::vault_already_unlocked());
        let file: Value = serde_json::from_slice(&fs::read(self.dir.join("handover.json"))?)?;
        let expires = file["expires"].as_i64().unwrap_or(0);
        ensure!(
            expires >= chrono::Utc::now().timestamp()
                && expires <= chrono::Utc::now().timestamp() + HANDOVER_TTL_SECONDS,
            reasons::handover_expired()
        );
        ensure!(file["mode"] == mode, reasons::handover_mode_mismatch());
        let revision = crate::hash_token(&B64.encode(fs::read(self.dir.join("vault.json"))?));
        ensure!(
            file["revision"] == revision,
            reasons::handover_vault_changed()
        );
        let wrapping = Zeroizing::new(B64.decode(ticket)?);
        ensure!(wrapping.len() == KEY_SIZE, reasons::handover_invalid());
        let decode =
            |name: &str| -> Result<Vec<u8>> { Ok(B64.decode(file[name].as_str().unwrap_or(""))?) };
        let iv = decode("iv")?;
        let tag = decode("tag")?;
        ensure!(
            iv.len() == 12 && tag.len() == 16,
            reasons::handover_invalid()
        );
        let aad = format!("{mode}:{expires}:{revision}");
        let key = Zeroizing::new(decrypt_aead(
            Cipher::aes_256_gcm(),
            &wrapping,
            Some(&iv),
            aad.as_bytes(),
            &decode("data")?,
            &tag,
        )?);
        let key: &[u8; KEY_SIZE] = key.as_slice().try_into()?;
        // Consumption must succeed before granting access; a failed unlink cannot leave a replayable success.
        fs::remove_file(self.dir.join("handover.json"))?;
        self.unlock_key(key)?;
        Ok(())
    }
    pub fn cancel_handover(&self) {
        if let Err(error) = fs::remove_file(self.dir.join("handover.json"))
            && error.kind() != std::io::ErrorKind::NotFound
        {
            crate::log("handover_cleanup_failed", &error.to_string());
        }
    }
    pub fn verify(&self, password: &str) -> Result<bool> {
        let key = self
            .key
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!(reasons::vault_locked()))?;
        let mut candidate = Self::derive(password, &self.salt)?;
        let matches = openssl::memcmp::eq(&candidate, key);
        candidate.zeroize();
        Ok(matches)
    }
    /// Commit the candidate only after durable encryption succeeds, so failed writes cannot mutate live permissions.
    pub fn commit(&mut self, next: Value) -> Result<()> {
        let key = self
            .key
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!(reasons::vault_locked()))?;
        fs::create_dir_all(&self.dir)?;
        crate::platform::private_dir(&self.dir)?;
        let mut iv = [0; 12];
        openssl::rand::rand_bytes(&mut iv)?;
        let mut tag = [0; 16];
        let mut plain = serde_json::to_vec(&next)?;
        let encrypted = encrypt_aead(Cipher::aes_256_gcm(), key, Some(&iv), &[], &plain, &mut tag);
        plain.zeroize();
        let payload = json!({"version":1,"kdf":{"name":"scrypt","salt":self.salt,"N":SCRYPT_N,"r":SCRYPT_R,"p":SCRYPT_P},"iv":B64.encode(iv),"tag":B64.encode(tag),"data":B64.encode(encrypted?)});
        let tmp = self.dir.join("vault.json.tmp");
        // A unique writer owns the directory; reject symlinks rather than following a stale temp file.
        let _ = fs::remove_file(&tmp);
        let mut file =
            crate::platform::private_file(fs::OpenOptions::new().write(true).create_new(true))
                .open(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(&payload)?)?;
        file.sync_all()?;
        fs::rename(tmp, self.dir.join("vault.json"))?;
        crate::platform::sync_dir(&self.dir)?;
        wipe(&mut self.data);
        self.data = next;
        Ok(())
    }
    /// Change the master password: a fresh salt and key re-encrypt the same contents.
    /// On any failure the previous key stays live and the file on disk is untouched (commit is atomic).
    pub fn rekey(&mut self, password: &str) -> Result<()> {
        ensure!(self.unlocked(), reasons::vault_locked());
        ensure!(password.chars().count() >= 8, reasons::master_too_short());
        let mut salt = [0; 16];
        openssl::rand::rand_bytes(&mut salt)?;
        let new_salt = B64.encode(salt);
        let new_key = Self::derive(password, &new_salt)?;
        let old_key = self.key.replace(new_key);
        let old_salt = std::mem::replace(&mut self.salt, new_salt);
        if let Err(e) = self.commit(self.data.clone()) {
            if let Some(mut k) = self.key.take() {
                k.zeroize();
            }
            self.key = old_key;
            self.salt = old_salt;
            return Err(e);
        }
        if let Some(mut k) = old_key {
            k.zeroize();
        }
        Ok(())
    }
    pub fn lock(&mut self) {
        if let Some(mut key) = self.key.take() {
            key.zeroize();
        }
        wipe(&mut self.data);
        self.data = Value::Null;
        self.salt.clear();
    }
}
// serde_json does not zeroize strings itself; explicitly clear the live decrypted tree on lock/drop.
fn wipe(v: &mut Value) {
    match v {
        Value::String(s) => s.zeroize(),
        Value::Array(a) => a.iter_mut().for_each(wipe),
        Value::Object(o) => o.values_mut().for_each(wipe),
        _ => {}
    }
}
impl Drop for Vault {
    fn drop(&mut self) {
        self.lock();
    }
}

#[cfg(test)]
mod handover_tests {
    use super::*;
    #[test]
    fn rekey_replaces_the_password_and_keeps_contents() {
        let dir = std::env::temp_dir().join(format!("warden-rekey-{}", uuid::Uuid::new_v4()));
        let mut vault = Vault::new(dir.clone());
        vault.setup("old-master-1").unwrap();
        let mut data = vault.data.clone();
        data["connections"] = json!([{"id":"c1","name":"kept"}]);
        vault.commit(data).unwrap();
        assert!(vault.rekey("short").is_err());
        vault.rekey("new-master-2").unwrap();
        vault.lock();
        assert!(vault.unlock("old-master-1").is_err());
        vault.unlock("new-master-2").unwrap();
        assert_eq!(vault.data["connections"][0]["name"], "kept");
        vault.lock();
        assert!(vault.rekey("another-master").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn handover_is_bound_one_use_expiring_and_lock_cancellable() {
        let dir = std::env::temp_dir().join(format!("warden-handover-{}", uuid::Uuid::new_v4()));
        let mut old = Vault::new(dir.clone());
        old.setup("handover-test-password").unwrap();
        let ticket = old.prepare_handover("launchd").unwrap();
        let mut next = Vault::new(dir.clone());
        assert!(
            next.resume_handover(&B64.encode([0u8; 32]), "launchd")
                .is_err()
        );
        // 运行方式对不上的不能接手（child 是已删除的旧运行方式，也不能再用来发交接凭证）
        assert!(next.resume_handover(&ticket, "child").is_err());
        assert!(old.prepare_handover("child").is_err());
        assert!(!next.unlocked());
        next.resume_handover(&ticket, "launchd").unwrap();
        assert!(next.unlocked());
        assert!(next.verify("handover-test-password").unwrap());
        next.lock();
        assert!(next.resume_handover(&ticket, "launchd").is_err());
        let ticket = old.prepare_handover("launchd").unwrap();
        let path = dir.join("handover.json");
        let mut payload: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        payload["expires"] = json!(chrono::Utc::now().timestamp() - 1);
        fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();
        assert!(next.resume_handover(&ticket, "launchd").is_err());
        let ticket = old.prepare_handover("launchd").unwrap();
        old.commit(json!({"connections":[],"tokens":[]})).unwrap();
        assert!(next.resume_handover(&ticket, "launchd").is_err());
        let ticket = old.prepare_handover("launchd").unwrap();
        old.cancel_handover();
        old.lock();
        assert!(next.resume_handover(&ticket, "launchd").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
