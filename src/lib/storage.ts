// Storage adapters for DotDrive.
//
// BulletinAdapter is the real path: content-addressed ciphertext blobs on the
// Bulletin Chain via @parity/product-sdk-cloud-storage, container-routed reads
// (host preimage lookup — no public gateway fallback), plus an allowance
// pre-flight and position-based renewal.
//
// MemoryAdapter is the dev-mode path: in-memory blobs so the full Drive UX
// works in a plain browser tab (no host). Small blobs are mirrored to
// localStorage so a reload keeps them; larger ones live for the session only.

import {
  CloudStorageClient,
  createLazySigner,
} from "@parity/product-sdk-cloud-storage";
import type { CommonSignerTxCreator } from "@polkadot-api/signers-common";
import type { StorageKind } from "./types";

export interface StoreReceipt {
  cid: string;
  /** Chain position of the store — needed for renewal. */
  block?: number;
  index?: number;
}

export interface AllowanceInfo {
  kind: StorageKind;
  authorized: boolean;
  remainingTransactions: number;
  remainingBytes: bigint;
  expiration: number;
  /** Ready to store this many bytes right now. */
  ok: boolean;
  /** Human hint shown in the UI when not usable. */
  hint?: string;
}

export interface StorageAdapter {
  readonly kind: StorageKind;
  store(data: Uint8Array): Promise<StoreReceipt>;
  fetchBytes(cid: string): Promise<Uint8Array>;
  allowance(dataBytes: number): Promise<AllowanceInfo>;
  /** Extend retention of a stored entry by its chain position. */
  renew(receipt: StoreReceipt): Promise<boolean>;
  destroy(): Promise<void>;
}

type SignerGetter = () => CommonSignerTxCreator | null;

// Bulletin retention is ~2 weeks (14 days) by default; renew when the data is
// older than a week so a lapsed renewal never kills reachable files.
const RENEW_AFTER_MS = 6 * 24 * 60 * 60 * 1000;
export { RENEW_AFTER_MS };

export class BulletinAdapter implements StorageAdapter {
  readonly kind = "bulletin" as const;
  private client: CloudStorageClient | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(
    private readonly getSigner: SignerGetter,
    private readonly address: () => string | null,
    private readonly environment: "paseo" | "devnet" = "paseo",
  ) {}

  private async ensureClient(): Promise<CloudStorageClient> {
    if (this.client) return this.client;
    if (!this.initPromise) {
      this.initPromise = CloudStorageClient.create({
        environment: this.environment,
        signer: createLazySigner(this.getSigner, "DotDrive: waiting for product account"),
      })
        .then(client => {
          this.client = client;
        })
        .finally(() => {
          this.initPromise = null;
        });
    }
    await this.initPromise;
    return this.client!;
  }

  async store(data: Uint8Array): Promise<StoreReceipt> {
    const client = await this.ensureClient();
    const result = await client.store(data).send();
    if (!result.cid) {
      throw new Error("store returned no CID (chunked upload without manifest?)");
    }
    return {
      cid: result.cid.toString(),
      block: result.blockNumber,
      index: result.extrinsicIndex,
    };
  }

  async fetchBytes(cid: string): Promise<Uint8Array> {
    const client = await this.ensureClient();
    const result = await client.fetchBytes(cid);
    if (!result.ok) throw new Error(`fetch ${cid} failed: ${result.error.message}`);
    return result.value;
  }

  async allowance(dataBytes: number): Promise<AllowanceInfo> {
    const client = await this.ensureClient();
    const address = this.address();
    if (!address) {
      return { kind: this.kind, authorized: false, remainingTransactions: 0, remainingBytes: 0n, expiration: 0, ok: false, hint: "no product account" };
    }
    const status = await client.checkAuthorization(address);
    if (!status.ok) {
      const message =
        typeof status.error === "object" && status.error !== null && "message" in status.error
          ? String((status.error as { message?: unknown }).message)
          : String(status.error);
      return { kind: this.kind, authorized: false, remainingTransactions: 0, remainingBytes: 0n, expiration: 0, ok: false, hint: message };
    }
    const a = status.value;
    const sizeExceeded = a.remainingBytes < BigInt(dataBytes);
    const ok = a.authorized && !sizeExceeded && a.remainingTransactions >= 1;
    let hint: string | undefined;
    if (!a.authorized) {
      hint = "No Bulletin authorization — request one, then reload.";
    } else if (sizeExceeded) {
      hint = `File exceeds remaining allowance bytes (${a.remainingBytes.toString()}).`;
    } else if (a.remainingTransactions < 1) {
      hint = "Allowance has no transactions left — request more.";
    }
    return { kind: this.kind, ...a, ok, hint };
  }

  async renew(receipt: StoreReceipt): Promise<boolean> {
    if (receipt.block === undefined || receipt.index === undefined) return false;
    const client = await this.ensureClient();
    try {
      await client.renew(receipt.block, receipt.index).send();
      return true;
    } catch {
      return false;
    }
  }

  async destroy(): Promise<void> {
    await this.client?.destroy();
    this.client = null;
  }
}

const DEV_BYTES_STORE_KEY = "dotdrive.devBlobs";
const DEV_PERSIST_LIMIT = 512 * 1024;

interface DevBlobRecord {
  cid: string;
  b64: string | null;
  block: number;
  index: number;
  savedAt: number;
}

/**
 * Dev-mode adapter: Map cid -> bytes, best-effort mirroring to localStorage
 * for blobs under 512 KiB so the demo survives a reload. Everything is
 * local to this browser; no chain, no allowances; renewal is a no-op.
 */
export class MemoryAdapter implements StorageAdapter {
  readonly kind = "dev" as const;
  private readonly blobs = new Map<string, Uint8Array>();

  constructor() {
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(DEV_BYTES_STORE_KEY);
        if (raw) {
          const records: DevBlobRecord[] = JSON.parse(raw);
          for (const rec of records) {
            if (rec.b64) {
              const binary = atob(rec.b64);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              this.blobs.set(rec.cid, bytes);
            }
          }
        }
      } catch {
        // corrupted dev mirror — start clean
      }
    }
  }

  async store(data: Uint8Array): Promise<StoreReceipt> {
    const digest = await crypto.subtle.digest("SHA-256", data as unknown as ArrayBuffer);
    const cid = "dev-" + Array.from(new Uint8Array(digest.slice(0, 16)))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
    this.blobs.set(cid, data);
    this.persist();
    return { cid, block: 0, index: 0 };
  }

  async fetchBytes(cid: string): Promise<Uint8Array> {
    const bytes = this.blobs.get(cid);
    if (!bytes) throw new Error(`dev blob ${cid} not found (large blobs live only for this browser session)`);
    return bytes;
  }

  async allowance(): Promise<AllowanceInfo> {
    return { kind: this.kind, authorized: true, remainingTransactions: Number.MAX_SAFE_INTEGER, remainingBytes: 9007199254740991n, expiration: 0, ok: true };
  }

  async renew(): Promise<boolean> {
    return true;
  }

  async destroy(): Promise<void> {
    this.blobs.clear();
  }

  private persist(): void {
    if (typeof localStorage === "undefined") return;
    try {
      const records: DevBlobRecord[] = [];
      for (const [cid, bytes] of this.blobs) {
        if (bytes.length <= DEV_PERSIST_LIMIT) {
          let binary = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          records.push({
            cid,
            b64: btoa(binary),
            block: 0,
            index: 0,
            savedAt: Date.now(),
          });
        } else {
          records.push({ cid, b64: null, block: 0, index: 0, savedAt: 0 });
        }
      }
      localStorage.setItem(DEV_BYTES_STORE_KEY, JSON.stringify(records));
    } catch {
      // localStorage full — dev mode tolerates it
    }
  }
}
