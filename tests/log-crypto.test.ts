import { describe, expect, test } from "bun:test";
import {
  decryptLogPayload,
  deriveLogKey,
  encryptLogPayload,
} from "../src/relay/LogCrypto";

const sample = new TextEncoder().encode("a Yjs update with drawing bytes");

describe("log crypto", () => {
  test("encrypts and decrypts an update with the same passphrase", () => {
    const key = deriveLogKey("correct horse battery staple");
    const payload = encryptLogPayload(sample, key);
    const plain = decryptLogPayload(payload, key);

    expect(plain).toEqual(sample);
    expect(payload.length).toBe(12 + 16 + sample.length);
  });

  test("accepts a unicode passphrase", () => {
    const key = deriveLogKey("Zeichnung-Übung-日本語-🔒");
    const payload = encryptLogPayload(sample, key);
    expect(decryptLogPayload(payload, key)).toEqual(sample);
  });

  test("returns null for a wrong passphrase", () => {
    const key = deriveLogKey("one passphrase");
    const other = deriveLogKey("another passphrase");
    const payload = encryptLogPayload(sample, key);
    expect(decryptLogPayload(payload, other)).toBeNull();
  });

  test("returns null when the tag or ciphertext is changed", () => {
    const key = deriveLogKey("passphrase");
    const payload = encryptLogPayload(sample, key);

    const badTag = payload.slice();
    badTag[12] = (badTag[12] ?? 0) ^ 0xff;
    expect(decryptLogPayload(badTag, key)).toBeNull();

    const badBody = payload.slice();
    badBody[badBody.length - 1] = (badBody[badBody.length - 1] ?? 0) ^ 0xff;
    expect(decryptLogPayload(badBody, key)).toBeNull();
  });

  test("returns null for a truncated payload", () => {
    const key = deriveLogKey("passphrase");
    const payload = encryptLogPayload(sample, key);
    expect(decryptLogPayload(payload.subarray(0, 10), key)).toBeNull();
    expect(decryptLogPayload(payload.subarray(0, 28), key)).toBeNull();
    expect(decryptLogPayload(new Uint8Array(0), key)).toBeNull();
  });

  test("refuses an empty passphrase and non-32-byte keys", () => {
    expect(() => deriveLogKey("")).toThrow(RangeError);
    expect(() => encryptLogPayload(sample, new Uint8Array(16))).toThrow(
      RangeError,
    );
    expect(() => decryptLogPayload(new Uint8Array(40), new Uint8Array(16))).toThrow(
      RangeError,
    );
  });

  test("uses a fresh IV so the same update encrypts differently", () => {
    const key = deriveLogKey("passphrase");
    const first = encryptLogPayload(sample, key);
    const second = encryptLogPayload(sample, key);

    expect(first).not.toEqual(second);
    expect(decryptLogPayload(first, key)).toEqual(sample);
    expect(decryptLogPayload(second, key)).toEqual(sample);
  });
});
