// Vault + file encryption for DotDrive.
//
// - The vault key is a 32-byte AES-256 key that protects the manifest. In host
//   mode it is derived from a one-time product-account signature, then
//   persisted in the per-device local K/V store so later sessions do not need
//   another signature. Dev mode (plain browser tab) falls back to a random key
//   persisted in the same store.
// - Every file gets its own random 32-byte key. Ciphertext wire format is
//   `nonce(12) || ciphertext+tag` (AES-256-GCM).
// - For sharing, a sender can wrap a file key with NaCl box (X25519) for a
//   recipient that has published a box key on the keybox channel. Recipients
//   without a box key fall back to plain key transport (documented MVP limit).

import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  nacl,
  randomBytes,
  sha256,
} from "@parity/product-sdk-crypto";
import type { KeyboxAnnouncement } from "./types";

export type { KeyboxAnnouncement };

const KEY_B64_PREFIX = "b64:";

export function toB64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return KEY_B64_PREFIX + btoa(binary);
}

export function fromB64(value: string): Uint8Array {
  const raw = value.startsWith(KEY_B64_PREFIX) ? value.slice(KEY_B64_PREFIX.length) : value;
  const binary = atob(raw);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Encrypt to the DotDrive wire format: 12-byte GCM nonce prepended. */
export function sealBytes(plaintext: Uint8Array, key: Uint8Array): Uint8Array {
  const { ciphertext, nonce } = aesGcmEncrypt(plaintext, key);
  return concatBytes([nonce, ciphertext]);
}

/** Decrypt DotDrive wire format (`nonce(12) || ct+tag`). Throws on auth failure. */
export function openBytes(sealed: Uint8Array, key: Uint8Array): Uint8Array {
  if (sealed.length < 13) throw new Error("ciphertext too short");
  const nonce = sealed.slice(0, 12);
  const ciphertext = sealed.slice(12);
  return aesGcmDecrypt(ciphertext, key, nonce);
}

export function newFileKey(): Uint8Array {
  return randomBytes(32);
}

/**
 * Domain-separated bytes for the vault derivation signature. Changing this
 * string invalidates every existing vault key (and every stored manifest).
 */
export const VAULT_DERIVATION_MESSAGE = "dotdrive vault key derivation v1";

export type RawSign = (data: Uint8Array) => Promise<Uint8Array>;

/** Vault key material source — persisted after first derivation. */
export async function ensureVaultKey(
  rawSign: RawSign | null,
  signerAddress: string,
  kv: {
    getJSON<T>(key: string): Promise<T | null>;
    setJSON<T>(key: string, value: T): Promise<void>;
  },
): Promise<Uint8Array> {
  const cached = await kv.getJSON<string>("vaultKey");
  if (cached) return fromB64(cached);

  let key: Uint8Array;
  if (rawSign) {
    const signature = await rawSign(new TextEncoder().encode(VAULT_DERIVATION_MESSAGE));
    const material = concatBytes([
      new TextEncoder().encode(VAULT_DERIVATION_MESSAGE),
      signature,
      new TextEncoder().encode(signerAddress),
    ]);
    key = sha256(material);
  } else {
    key = randomBytes(32);
  }
  await kv.setJSON("vaultKey", toB64(key));
  return key;
}

// ---------------------------------------------------------------------------
// Keybox: an X25519 keypair derived from the vault key, published to the
// statement store so other accounts can wrap file keys for us.
// ---------------------------------------------------------------------------

export interface BoxKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Deterministic X25519 keypair from the vault key + fixed app context. */
export function boxKeyFromVault(vaultKey: Uint8Array): BoxKeypair {
  const secret = sha256(
    concatBytes([new TextEncoder().encode("dotdrive boxkey v1"), vaultKey]),
  );
  const pair = nacl.box.keyPair.fromSecretKey(secret);
  return { publicKey: pair.publicKey, secretKey: pair.secretKey };
}

/** Channel the box public key is announced on (one live value per signer). */
export const KEYBOX_CHANNEL = "dotdrive/keybox";

/**
 * Wrap a per-file key for a recipient using NaCl box with a fresh ephemeral
 * key. Packed layout: `ephemeralPub(32) || nonce(24) || box.
 */
export function wrapKeyForRecipient(
  fileKey: Uint8Array,
  recipientBoxPub: Uint8Array,
): string {
  const ephemeral = nacl.box.keyPair();
  const nonce = randomBytes(nacl.box.nonceLength);
  const boxed = nacl.box(fileKey, nonce, recipientBoxPub, ephemeral.secretKey);
  if (!boxed) throw new Error("box encryption failed");
  return toB64(concatBytes([ephemeral.publicKey, nonce, boxed]));
}

/** Unwrap a wrapped file key (per {@link wrapKeyForRecipient}) for me. */
export function unwrapKeyForRecipient(
  packed: string,
  myBoxSecretKey: Uint8Array,
): Uint8Array {
  const bytes = fromB64(packed);
  const ephemeralPub = bytes.slice(0, 32);
  const nonceLen = nacl.box.nonceLength;
  const nonce = bytes.slice(32, 32 + nonceLen);
  const boxed = bytes.slice(32 + nonceLen);
  const opened = nacl.box.open(boxed, nonce, ephemeralPub, myBoxSecretKey);
  if (!opened) throw new Error("share key could not be unwrapped");
  return opened;
}

/** Statement channel that carries a share offer for one recipient. */
export function shareChannelFor(recipientAddress: string): string {
  return `share/${recipientAddress}`;
}
