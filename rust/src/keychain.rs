//! The master password never crosses the HTTP boundary on a Keychain unlock.
use crate::reasons;
use anyhow::{Result, ensure};
use std::path::Path;
use zeroize::Zeroizing;

pub fn supported() -> bool {
    cfg!(target_os = "macos") && std::env::var("WARDEN_KEYCHAIN_MODE").as_deref() != Ok("disabled")
}
/// Bind records to both the vault location and its random KDF salt, so reinitialization cannot reuse old credentials.
pub fn account(dir: &Path) -> Result<String> {
    let file: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join("vault.json"))?)?;
    Ok(crate::hash_token(&format!(
        "{}:{}",
        dir.canonicalize()?.display(),
        file["kdf"]["salt"]
    )))
}
#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn warden_keychain(
        account: *const libc::c_char,
        action: libc::c_int,
        input: *const u8,
        length: usize,
        output: *mut *mut u8,
        out_length: *mut usize,
    ) -> libc::c_int;
}
fn call(account: &str, action: i32, input: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(supported(), reasons::keychain_unsupported());
    #[cfg(target_os = "macos")]
    {
        let account = std::ffi::CString::new(account)?;
        let mut output = std::ptr::null_mut();
        let mut length = 0;
        let status = unsafe {
            warden_keychain(
                account.as_ptr(),
                action,
                input.as_ptr(),
                input.len(),
                &mut output,
                &mut length,
            )
        };
        ensure!(status == 0, reasons::keychain_failed(status));
        let mut bytes = Zeroizing::new(Vec::new());
        if !output.is_null() {
            // Copy into zeroizing ownership before clearing the native allocation.
            unsafe {
                let native = std::slice::from_raw_parts_mut(output, length);
                bytes.extend_from_slice(native);
                use zeroize::Zeroize;
                native.zeroize();
                libc::free(output.cast());
            }
        }
        Ok(bytes)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (account, action, input);
        anyhow::bail!(reasons::keychain_unsupported())
    }
}
pub fn saved(account: &str) -> bool {
    call(account, 0, &[]).is_ok()
}
pub fn save(account: &str, password: &str) -> Result<()> {
    call(account, 1, password.as_bytes()).map(|_| ())
}
pub fn read(account: &str) -> Result<Zeroizing<Vec<u8>>> {
    call(account, 2, &[])
}
pub fn forget(account: &str) -> Result<()> {
    call(account, 3, &[]).map(|_| ())
}
