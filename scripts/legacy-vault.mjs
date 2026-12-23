// Writes and reads the version-1 vault exactly as the retired Node gateway did, so the Rust
// gateway keeps being tested against files produced by the format it inherited. Test-only:
// the live format is owned by rust/src/vault.rs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Same parameters the Node gateway used; changing them would silently stop testing compatibility.
const SCRYPT = {N: 2 ** 17, r: 8, p: 1};
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;

function deriveKey(password, salt) {
  return crypto.scryptSync(password, salt, KEY_BYTES, {...SCRYPT, maxmem: SCRYPT_MAXMEM});
}

/** Creates a fresh v1 vault at `file` holding `data` ({connections, tokens}). */
export function writeLegacyVault(file, password, data) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const salt = crypto.randomBytes(SALT_BYTES).toString('base64');
  const key = deriveKey(password, Buffer.from(salt, 'base64'));
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const payload = {
    version: 1,
    kdf: {name: 'scrypt', salt, ...SCRYPT},
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), {mode: 0o600});
}

/** Decrypts a v1 vault; a wrong password fails GCM authentication and throws. */
export function readLegacyVault(file, password) {
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = deriveKey(password, Buffer.from(payload.kdf.salt, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const dec = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
  return JSON.parse(dec.toString('utf8'));
}
