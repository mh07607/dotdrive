// DotDrive data model.
//
// The drive is a manifest of encrypted files. File bytes are encrypted with a
// per-file key (AES-256-GCM); the manifest (file list + keys) is encrypted with
// a per-device vault key and stored as one Bulletin blob. The manifest CID
// changes on every write, so a "pointer" statement (statement store channel)
// announces the latest manifest — this is the platform pattern: the channel is
// the index, the Bulletin Chain is the data.

/** Metadata for one file in the drive. */
export interface FileMeta {
  /** Stable ID for selection/shares. */
  id: string;
  name: string;
  /** Byte length of the *plaintext* file. */
  size: number;
  mime: string;
  /** CID of the stored ciphertext blob (single-tx store). */
  cid: string;
  /** Per-file AES-256 key, base64. Stored inside the encrypted manifest only. */
  keyB64: string;
  createdAt: number;
  updatedAt: number;
  /** Position receipt for the ciphertext store — needed for renewal. */
  storeBlock?: number;
  storeIndex?: number;
  /** Wall-clock ms of the last renewal we registered (ours). */
  lastRenewAt?: number;
  /** Where we shared this file (local UI state only). */
  sharedWith?: Array<{ to: string; keyMode: "box" | "plain"; ts: number }>;
}

export interface Manifest {
  v: 1;
  files: FileMeta[];
  updatedAt: number;
}

/** Latest encrypted-manifest location, announced on the pointer channel. */
export interface ManifestPointer {
  cid: string;
  updatedAt: number;
}

/** Receipt of an encoded manifest store on Bulletin, for renewal + boot. */
export interface ManifestReceipt {
  cid: string;
  block?: number;
  index?: number;
  savedAt: number;
}

/**
 * Share offer delivered as a statement on channel `share/<recipient>`.
 * Kept deliberately small: the statement cap is 512 bytes of JSON.
 */
export interface ShareOffer {
  kind: "share";
  v: 1;
  /** Sender's SS58 account. */
  from: string;
  /** Recipient's SS58 account — the recipient filters statements on this. */
  to: string;
  /** Matches FileMeta.id so the receiver can dedupe. */
  fid: string;
  /** Display name (truncated by the sender to keep the payload in budget). */
  name: string;
  /** Plaintext size, so the receiver can render before fetching. */
  size: number;
  /** MIME hint so the receiver can render before fetching. */
  mime: string;
  /** CID of the ciphertext blob — permissionless to fetch by design. */
  cid: string;
  /** Plain key (base64) or box-wrapped key, per `keyMode`. */
  key: string;
  /** "box" = wrapped to the recipient's published X25519 key; "plain" = MVP fallback. */
  keyMode: "box" | "plain";
  ts: number;
}

/** A share we received and kept locally (statements expire; receipts persist). */
export interface ShareReceipt extends ShareOffer {
  receivedAt: number;
}

/** Keybox announcement — our X25519 public key for real E2E share wrapping. */
export interface KeyboxAnnouncement {
  kind: "keybox";
  v: 1;
  boxPubB64: string;
  ts: number;
}

export type StorageKind = "bulletin" | "dev";

export interface AllowanceStatus {
  authorized: boolean;
  remainingTransactions: number;
  remainingBytes: bigint;
  expiration: number;
  ok: boolean;
  detail: string;
}
