import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/**
 * Optional payload encryption for transport log lines.
 *
 * Each transport log line carries one Yjs update. Encrypting that update does
 * not change the line grammar or the CRDT merge: Relay still merges the text
 * line by line, and only devices with the same passphrase can turn the
 * payload back into a Yjs update.
 *
 * The cipher is AES-256-GCM. The key is derived from the passphrase with
 * scrypt and a fixed, public salt. A fixed salt is safe here because the key
 * is used only for one shared log format, and every payload gets its own
 * random 12-byte IV, so the same update never encrypts to the same bytes.
 *
 * Payload layout: `iv (12 bytes) || GCM tag (16 bytes) || ciphertext`.
 * A wrong key, a changed byte, or a truncated payload returns null instead of
 * throwing, so the parser can count the line as unreadable.
 */

const SALT = "synqra-relay-log-v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = IV_BYTES + TAG_BYTES;

/**
 * Derive the 32-byte log key from a passphrase.
 *
 * Every device must use the same passphrase to read the same log. An empty
 * passphrase is refused so a blank settings field cannot silently enable a
 * key everyone can guess.
 */
export function deriveLogKey(passphrase: string): Uint8Array {
  if (passphrase.length === 0) {
    throw new RangeError("the log passphrase must not be empty");
  }
  const key = scryptSync(passphrase, SALT, KEY_BYTES, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return new Uint8Array(key);
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) {
    throw new RangeError(`the log key must be ${KEY_BYTES} bytes`);
  }
}

/**
 * Encrypt one Yjs update. Returns `iv || tag || ciphertext`.
 *
 * A fresh random IV is generated for every call, so encrypting the same
 * update twice produces different payloads that both decrypt correctly.
 */
export function encryptLogPayload(
  update: Uint8Array,
  key: Uint8Array,
): Uint8Array {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(update),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return new Uint8Array(Buffer.concat([iv, tag, ciphertext]));
}

/**
 * Decrypt one payload produced by `encryptLogPayload`.
 *
 * Returns the plaintext update, or null when the key is wrong, the payload
 * was changed in transit, or the bytes are too short to hold an IV and tag.
 */
export function decryptLogPayload(
  payload: Uint8Array,
  key: Uint8Array,
): Uint8Array | null {
  assertKey(key);
  if (payload.length < HEADER_BYTES) return null;

  const iv = payload.subarray(0, IV_BYTES);
  const tag = payload.subarray(IV_BYTES, HEADER_BYTES);
  const ciphertext = payload.subarray(HEADER_BYTES);

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return new Uint8Array(plaintext);
  } catch {
    return null;
  }
}
