// DriveService — the observable model behind the DotDrive UI.
//
// Responsibilities:
// - boot: mode detection (host vs dev), vault key, storage adapter, signals
// - manifest lifecycle: load / save as one encrypted Bulletin blob, announce
//   the CID on the pointer channel (statements = index, Bulletin = data)
// - file lifecycle: upload (encrypt → store → manifest), download (fetch →
//   open), rename, delete (manifest-only; bytes lapse via retention)
// - sharing: share offers on channel `share/<recipient>` (box-wrapped key when
//   the recipient published a keybox announcement, plain fallback otherwise),
//   "Shared with me" receipts, save-into-my-drive
// - retention: renewal pass for files + manifest approaching the window

import { isInsideContainer } from "@parity/product-sdk-host";
import { createLocalKvStore } from "@parity/product-sdk-local-storage";
import { useSyncExternalStore } from "react";
import { signerManager } from "../utils.ts";
import {
  KEYBOX_CHANNEL,
  boxKeyFromVault,
  ensureVaultKey,
  fromB64,
  newFileKey,
  openBytes,
  sealBytes,
  toB64,
  unwrapKeyForRecipient,
} from "./crypto";
import {
  makeShareOffer,
  shareChannelFor,
} from "./share";
import {
  MemoryAdapter,
  RENEW_AFTER_MS,
  BulletinAdapter,
  type AllowanceInfo,
  type StorageAdapter,
} from "./storage";
import {
  DevSignals,
  POINTER_CHANNEL,
  StatementSignals,
  type SignalPayload,
  type Signals,
} from "./sync";
import type {
  FileMeta,
  KeyboxAnnouncement,
  Manifest,
  ManifestReceipt,
  ManifestPointer,
  ShareOffer,
  ShareReceipt,
  StorageKind,
} from "./types";

export { POINTER_CHANNEL, KEYBOX_CHANNEL };

export type DriveMode = "host" | "dev";

export interface DriveState {
  status: "idle" | "booting" | "ready" | "error";
  mode: DriveMode;
  storageKind: StorageKind;
  address: string | null;
  /** Truncated product-account address or display name for the header chip. */
  label: string | null;
  files: FileMeta[];
  shares: ShareReceipt[];
  selection: string[];
  view: "my-drive" | "shared";
  allowance: AllowanceInfo | null;
  manifestReceipt: ManifestReceipt | null;
  busy: string | null;
  lastError: string | null;
  searchQuery: string;
  sharingFile: FileMeta | null;
  renamingFile: FileMeta | null;
  /** Current boot stage — shown on the boot screen while non-ready. */
  bootStep: string | null;
  notices: Array<{ id: number; text: string }>;
}

const POINTER_TTL_SECONDS = 3600;
const SHARE_TTL_SECONDS = 3600;

interface KvLike {
  getJSON<T>(key: string): Promise<T | null>;
  setJSON<T>(key: string, value: T): Promise<void>;
}

function emptyState(): DriveState {
  return {
    status: "idle",
    mode: "dev",
    storageKind: "dev",
    address: null,
    label: null,
    files: [],
    shares: [],
    selection: [],
    view: "my-drive",
    allowance: null,
    manifestReceipt: null,
    busy: null,
    lastError: null,
    searchQuery: "",
    sharingFile: null,
    renamingFile: null,
    bootStep: null,
    notices: [],
  };
}

export class DriveService {
  private state: DriveState = emptyState();
  private readonly listeners = new Set<() => void>();
  private kv: KvLike | null = null;
  private storage: StorageAdapter | null = null;
  private signals: Signals | null = null;
  private vaultKey: Uint8Array | null = null;
  private boxKeypair: { publicKey: Uint8Array; secretKey: Uint8Array } | null = null;
  private peerBoxKeys = new Map<string, string>();
  private noticeId = 0;
  private unsubscribeSignals: (() => void) | null = null;
  private bootOpts: {
    address: () => string | null;
    rawSign: ((data: Uint8Array) => Promise<Uint8Array>) | null;
  } | null = null;

  getState(): DriveState {
    return this.state;
  }

  /** Tear down long-lived connections and reset to the unbooted state. */
  destroy(): void {
    this.unsubscribeSignals?.();
    this.unsubscribeSignals = null;
    this.signals?.destroy();
    this.signals = null;
    void this.storage?.destroy();
    this.storage = null;
    this.kv = null;
    this.vaultKey = null;
    this.boxKeypair = null;
    this.peerBoxKeys.clear();
    this.state = emptyState();
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private patch(part: Partial<DriveState>): void {
    this.state = { ...this.state, ...part };
    for (const listener of this.listeners) listener();
  }

  notify(text: string): void {
    const notices = [...this.state.notices, { id: ++this.noticeId, text }];
    this.patch({ notices });
    setTimeout(() => {
      const remaining = this.getState().notices.filter(n => n.id !== this.noticeId);
      this.patch({ notices: remaining });
    }, 6000);
  }

  private fail(error: unknown, where: string): void {
    const message = error instanceof Error ? error.message : String(error);
    this.patch({ lastError: `${where}: ${message}`, busy: null });
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  async init(opts: {
    address: () => string | null;
    rawSign: ((data: Uint8Array) => Promise<Uint8Array>) | null;
  }): Promise<void> {
    this.bootOpts = opts;
    if (this.state.status === "booting" || this.state.status === "ready") return;
    this.patch({ status: "booting", lastError: null, bootStep: "starting" });
    this.patch({ address: opts.address() ?? null });

    const step = (s: string) => this.patch({ bootStep: s });

    try {
      step("checking host environment");
      const inHost = await withDeadline(isInsideContainer(), 8000, "host environment check");
      const mode: DriveMode = inHost ? "host" : "dev";
      // createLocalKvStore hangs or throws outside a host container — that's
      // a plain browser tab. Race it, then fall back to localStorage.
      step("opening per-device storage");
      try {
        this.kv = await withDeadline(createLocalKvStore({ prefix: "dotdrive" }), 10_000, "local storage (host)");
      } catch {
        this.kv = browserKvStore();
      }

      const address = opts.address() ?? "dev-local";
      this.patch({ address });
      step(
        inHost
          ? "deriving vault key — approve the signature on your phone if prompted"
          : "creating dev vault key",
      );
      this.vaultKey = await withDeadline(
        ensureVaultKey(inHost ? opts.rawSign : null, address, this.kv),
        70_000,
        "vault key signature",
      );
      this.boxKeypair = boxKeyFromVault(this.vaultKey);

      if (inHost) {
        // The template's product-account signer manager: getSigner() resolves
        // the CommonSignerTxCreator once an account is selected.
        this.storage = new BulletinAdapter(
          () => signerManager.getSigner(),
          () => this.state.address,
        );
        this.signals = new StatementSignals();
      } else {
        this.storage = new MemoryAdapter();
        this.signals = new DevSignals();
      }

      this.patch({ mode, storageKind: this.storage.kind });

      // Subscribe before any publishes so our own pointer announcement echoes
      // into this session's state machine.
      this.unsubscribeSignals = this.signals.subscribe((payload, _from) => this.onSignal(payload));

      if (this.signals instanceof StatementSignals) {
        const ss58 = opts.address();
        try {
          step("connecting statement store");
          if (ss58) await withDeadline(this.signals.connect(ss58, 42), 15_000, "statement store connect");
        } catch (error) {
          // Statement store is optional at boot: the manifest pointer also
          // persists in local K/V. Surface it, keep going.
          this.fail(error, "statement store connect");
        }
      }

      // Publish our keybox so peers can box-wrap file keys for us.
      step("announcing keybox");
      if (this.boxKeypair) {
        const keybox: KeyboxAnnouncement = {
          kind: "keybox",
          v: 1,
          boxPubB64: toB64(this.boxKeypair.publicKey),
          ts: Date.now(),
        };
        try {
          await withDeadline(this.signals.publish(keybox, KEYBOX_CHANNEL, POINTER_TTL_SECONDS), 10_000, "keybox announcement");
        } catch (error) {
          this.fail(error, "keybox announcement");
        }
      }

      // Boot the manifest: local pointer first, else wait briefly for a signal.
      step("loading manifest");
      await this.loadLocalPointer();

      if (this.storage.kind === "bulletin" && this.state.address) {
        step("checking Bulletin storage allowance");
        try {
          const allowance = await withDeadline(this.storage.allowance(0), 30_000, "Bulletin allowance");
          this.patch({ allowance });
        } catch (error) {
          // Non-fatal: the panel keeps its "checking…" state and the upload
          // path re-checks with actionable hints.
          this.fail(error, "Bulletin allowance");
        }
      }

      step("ready");
      this.patch({ status: "ready", busy: null });
      // Reconcile a manifest announced on the pointer channel (other device).
      window.setTimeout(() => void this.requestRemotePointer(), 2500);
      window.setTimeout(() => void this.renewPass(), 1500);
    } catch (error) {
      this.fail(error, "boot");
      // Keep the boot screen up with the error + Retry instead of a dead UI.
      this.patch({ status: "error" });
    }
  }

  setBootStep(step: string, mode?: DriveMode): void {
    this.patch({ bootStep: step, ...(mode ? { mode } : {}) });
  }

  /** Re-run the boot from the stored options (boot-screen Retry button). */
  async retryBoot(): Promise<void> {
    if (!this.bootOpts) return;
    this.patch({ status: "idle", lastError: null, bootStep: null });
    await this.init(this.bootOpts);
  }

  private async loadLocalPointer(): Promise<void> {
    const pointer = await this.kv?.getJSON<ManifestPointer>("pointer");
    if (pointer?.cid) {
      await this.pullManifest(pointer.cid);
    }
    const receipt = await this.kv?.getJSON<ManifestReceipt>("manifestReceipt");
    if (receipt?.cid) this.patch({ manifestReceipt: receipt });
    const shares = await this.kv?.getJSON<ShareReceipt[]>("shareReceipts");
    if (shares) this.patch({ shares });
  }

  private async pullManifest(cid: string): Promise<void> {
    if (!this.storage || !this.vaultKey) return;
    try {
      const sealed = await this.storage.fetchBytes(cid);
      const json = new TextDecoder().decode(openBytes(sealed, this.vaultKey));
      const manifest = JSON.parse(json) as Manifest;
      if (manifest.v !== 1) throw new Error(`unknown manifest version ${manifest.v}`);
      this.patch({ files: manifest.files });
    } catch (error) {
      // A wrong vault key or a lapsed CID shows up here — surface, don't die.
      this.fail(error, `manifest ${cid}`);
    }
  }

  private async requestRemotePointer(): Promise<void> {
    // The statement store replays the latest live value for a channel to new
    // subscribers; StatementSignals.subscribe already fired for anything live
    // at connect time. Dev mode has no replay — nothing to do.
    if (this.state.files.length === 0 && this.kv) {
      const pointer = await this.kv.getJSON<ManifestPointer>("pointer");
      if (pointer) {
        this.patch({ status: "ready" });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Signal handling
  // -------------------------------------------------------------------------

  private onSignal(payload: SignalPayload): void {
    if (payload.kind === "pointer") {
      const current = currentUpdatedAt(this.state);
      if (payload.updatedAt > current) {
        void this.pullManifest(payload.cid);
      }
      return;
    }
    if (payload.kind === "keybox") {
      // The announcement's signer is proven by the statement store; the
      // payload itself is just the wrapped-public-key carrier.
      return; // peer key binding arrives with share offers (payload.from)
    }
    if (payload.kind === "share") {
      const myAddress = this.state.address;
      if (myAddress && payload.to === myAddress) {
        void this.receiveShare(payload);
      }
      // Cache the sender's box key when the offer is box-mode and we can
      // resolve their keybox: MVP peer-key learning happens on receipt.
    }
  }

  private async receiveShare(offer: ShareOffer): Promise<void> {
    const receipt: ShareReceipt = { ...offer, receivedAt: Date.now() };
    const existing = this.state.shares.find(s => s.fid === offer.fid && s.ts === offer.ts);
    if (existing) return;
    const shares = [receipt, ...this.state.shares].slice(0, 200);
    this.patch({ shares });
    await this.kv?.setJSON("shareReceipts", shares);
    this.notify(`Shared with you: ${offer.name}`);
  }

  // -------------------------------------------------------------------------
  // Manifest + file operations
  // -------------------------------------------------------------------------

  private async saveManifest(): Promise<void> {
    if (!this.storage || !this.vaultKey || !this.signals) {
      throw new Error("drive not ready");
    }
    const manifest: Manifest = {
      v: 1,
      files: this.state.files,
      updatedAt: Date.now(),
    };
    const sealed = sealBytes(new TextEncoder().encode(JSON.stringify(manifest)), this.vaultKey);
    const receipt = await this.storage.store(sealed);
    const pointer: ManifestPointer = { cid: receipt.cid, updatedAt: manifest.updatedAt };
    const manifestReceipt: ManifestReceipt = {
      cid: receipt.cid,
      block: receipt.block,
      index: receipt.index,
      savedAt: Date.now(),
    };
    this.patch({ manifestReceipt });
    await this.kv?.setJSON("pointer", pointer);
    await this.kv?.setJSON("manifestReceipt", manifestReceipt);
    const published = await this.signals.publish(
      { ...pointer, kind: "pointer" } as SignalPayload,
      POINTER_CHANNEL,
      POINTER_TTL_SECONDS,
    );
    if (!published) this.notify("Pointer announcement rejected (statement store allowance?)");
    void this.renewPass();
  }

  async upload(file: File): Promise<FileMeta | null> {
    if (!this.storage) return null;
    this.patch({ busy: `Uploading ${file.name}` });
    try {
      const allowance = await this.storage.allowance(file.size);
      this.patch({ allowance });
      if (!allowance.ok) {
        throw new Error(allowance.hint ?? "storage not available for this size");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fileKey = newFileKey();
      const sealed = sealBytes(bytes, fileKey);
      const receipt = await this.storage.store(sealed);
      const meta: FileMeta = {
        id: crypto.randomUUID(),
        name: file.name,
        size: bytes.length,
        mime: file.type || "application/octet-stream",
        cid: receipt.cid,
        keyB64: toB64(fileKey),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        storeBlock: receipt.block,
        storeIndex: receipt.index,
      };
      this.patch({ files: [meta, ...this.state.files] });
      await this.saveManifest();
      this.notify(`Uploaded ${file.name}`);
      return meta;
    } catch (error) {
      this.fail(error, `upload ${file.name}`);
      return null;
    } finally {
      this.patch({ busy: null });
    }
  }

  async download(meta: FileMeta): Promise<void> {
    if (!this.storage) return;
    this.patch({ busy: `Downloading ${meta.name}` });
    try {
      const sealed = await this.storage.fetchBytes(meta.cid);
      const bytes = openBytes(sealed, fromB64(meta.keyB64));
      const blob = new Blob([bytes as unknown as BlobPart], { type: meta.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = meta.name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      this.fail(error, `download ${meta.name}`);
    } finally {
      this.patch({ busy: null });
    }
  }

  async rename(meta: FileMeta, name: string): Promise<void> {
    this.patch({
      files: this.state.files.map(f =>
        f.id === meta.id ? { ...f, name, updatedAt: Date.now() } : f,
      ),
    });
    try {
      await this.saveManifest();
    } catch (error) {
      this.fail(error, "rename");
    }
  }

  async delete(meta: FileMeta): Promise<void> {
    this.patch({ files: this.state.files.filter(f => f.id !== meta.id) });
    try {
      await this.saveManifest();
      this.notify(`${meta.name} removed — the stored ciphertext lapses after retention.`);
    } catch (error) {
      this.fail(error, "delete");
    }
  }

  toggleSelect(id: string, additive: boolean): void {
    const selection = additive
      ? this.state.selection.includes(id)
        ? this.state.selection.filter(sid => sid !== id)
        : [...this.state.selection, id]
      : this.state.selection.length === 1 && this.state.selection[0] === id
        ? []
        : [id];
    this.patch({ selection });
  }

  clearSelection(): void {
    this.patch({ selection: [] });
  }

  setView(view: DriveState["view"]): void {
    this.patch({ view, selection: [] });
  }

  setSearch(query: string): void {
    this.patch({ searchQuery: query });
  }

  openShare(file: FileMeta): void {
    this.patch({ sharingFile: file });
  }

  openRename(file: FileMeta): void {
    this.patch({ renamingFile: file });
  }

  closeDialogs(): void {
    this.patch({ sharingFile: null, renamingFile: null });
  }

  dismissError(): void {
    this.patch({ lastError: null });
  }

  refreshAllowance(): void {
    void (async () => {
      if (!this.storage) return;
      const allowance = await this.storage.allowance(0);
      this.patch({ allowance });
    })();
  }

  // -------------------------------------------------------------------------
  // Sharing
  // -------------------------------------------------------------------------

  async share(meta: FileMeta, to: string): Promise<boolean> {
    if (!this.signals) return false;
    try {
      const peerBox = this.peerBoxKeys.get(to);
      const offer = makeShareOffer(
        meta,
        this.state.address ?? "dev-local",
        to,
        {
          peerBoxB64: peerBox ?? null,
          selfBoxSecret: this.boxKeypair?.secretKey ?? null,
        },
      );
      const published = await this.signals.publish(
        offer,
        shareChannelFor(to),
        SHARE_TTL_SECONDS,
      );
      if (!published) {
        throw new Error(
          offer.keyMode === "box"
            ? "statement rejected"
            : "statement rejected (statement store allowance missing, or gossip unavailable)",
        );
      }
      this.patch({
        files: this.state.files.map(f =>
          f.id === meta.id
            ? {
                ...f,
                sharedWith: [
                  ...(f.sharedWith ?? []),
                  { to, keyMode: offer.keyMode, ts: offer.ts },
                ],
              }
            : f,
        ),
      });
      await this.saveManifest();
      this.notify(
        offer.keyMode === "box"
          ? `Shared ${offer.name} with ${shortAddr(to)} (box-encrypted key)`
          : `Shared ${offer.name} with ${shortAddr(to)} (key transported in the statement — MVP fallback)`,
      );
      return true;
    } catch (error) {
      this.fail(error, `share ${meta.name}`);
      return false;
    }
  }

  async saveSharedToDrive(receipt: ShareReceipt): Promise<void> {
    if (!this.storage || !this.vaultKey) return;
    this.patch({ busy: `Saving ${receipt.name} to My Drive` });
    try {
      const sealed = await this.storage.fetchBytes(receipt.cid);
      let fileKey: Uint8Array;
      if (receipt.keyMode === "box") {
        if (!this.boxKeypair) throw new Error("no box keypair for this device");
        fileKey = unwrapKeyForRecipient(receipt.key, this.boxKeypair.secretKey);
      } else {
        fileKey = fromB64(receipt.key);
      }
      const bytes = openBytes(sealed, fileKey);
      const myKey = newFileKey();
      const mySealed = sealBytes(bytes, myKey);
      const stored = await this.storage.store(mySealed);
      const meta: FileMeta = {
        id: crypto.randomUUID(),
        name: receipt.name,
        size: bytes.length,
        mime: receipt.mime,
        cid: stored.cid,
        keyB64: toB64(myKey),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        storeBlock: stored.block,
        storeIndex: stored.index,
      };
      this.patch({ files: [meta, ...this.state.files] });
      await this.saveManifest();
      this.notify(`${receipt.name} saved to My Drive (re-encrypted with your key)`);
    } catch (error) {
      this.fail(error, `save ${receipt.name}`);
    } finally {
      this.patch({ busy: null });
    }
  }

  async downloadShared(receipt: ShareReceipt): Promise<void> {
    if (!this.storage) return;
    this.patch({ busy: `Downloading ${receipt.name}` });
    try {
      const sealed = await this.storage.fetchBytes(receipt.cid);
      let fileKey: Uint8Array;
      if (receipt.keyMode === "box") {
        if (!this.boxKeypair) throw new Error("no box keypair for this device");
        fileKey = unwrapKeyForRecipient(receipt.key, this.boxKeypair.secretKey);
      } else {
        fileKey = fromB64(receipt.key);
      }
      const bytes = openBytes(sealed, fileKey);
      const blob = new Blob([bytes as unknown as BlobPart], { type: receipt.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = receipt.name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      this.fail(error, `download ${receipt.name}`);
    } finally {
      this.patch({ busy: null });
    }
  }

  learnPeerBoxKey(address: string, boxPubB64: string): void {
    this.peerBoxKeys.set(address, boxPubB64);
  }

  peerBoxKey(address: string): string | null {
    return this.peerBoxKeys.get(address) ?? null;
  }

  // -------------------------------------------------------------------------
  // Renewal
  // -------------------------------------------------------------------------

  async renewPass(): Promise<void> {
    const storage = this.storage;
    if (!storage || storage.kind !== "bulletin") return;
    const now = Date.now();
    let changed = false;

    const files: FileMeta[] = [];
    for (const meta of this.state.files) {
      const lastRenew = meta.lastRenewAt ?? meta.updatedAt;
      const needsRenewal = meta.storeBlock !== undefined && now - lastRenew > RENEW_AFTER_MS;
      if (needsRenewal) {
        const ok = await storage.renew({
          cid: meta.cid,
          block: meta.storeBlock,
          index: meta.storeIndex,
        });
        if (ok) {
          files.push({ ...meta, lastRenewAt: now });
          changed = true;
          continue;
        }
      }
      files.push(meta);
    }
    if (changed) this.patch({ files });

    const manifestReceipt = this.state.manifestReceipt;
    if (
      manifestReceipt &&
      manifestReceipt.block !== undefined &&
      manifestReceipt.index !== undefined &&
      now - manifestReceipt.savedAt > RENEW_AFTER_MS
    ) {
      const ok = await storage.renew({
        cid: manifestReceipt.cid,
        block: manifestReceipt.block,
        index: manifestReceipt.index,
      });
      if (ok) {
        const next = { ...manifestReceipt, savedAt: now };
        this.patch({ manifestReceipt: next });
        await this.kv?.setJSON("manifestReceipt", next);
      }
    }
  }
}

function currentUpdatedAt(state: DriveState): number {  return state.files.reduce(
    (latest, file) => Math.max(latest, file.updatedAt),
    0,
  );
}

export function shortAddr(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

// ---------------------------------------------------------------------------
// Pure share builders live in ./share.ts (unit-testable without the signer).
// ---------------------------------------------------------------------------

/** Race a promise against a deadline so a silent stage can't hang the boot. */
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms),
    ),
  ]);
}

/** localStorage-backed K/V fallback for non-host (dev) environments. */
function browserKvStore(): KvLike {
  const P = "dotdrive:";
  return {
    async getJSON<T>(key: string): Promise<T | null> {
      const raw = localStorage.getItem(P + key);
      return raw === null ? null : (JSON.parse(raw) as T);
    },
    async setJSON(key: string, value: unknown): Promise<void> {
      localStorage.setItem(P + key, JSON.stringify(value));
    },
  };
}

// Kept here so the constant travels with the store wiring. `KEY_BOX_UNAVAILABLE`
// is intentional surface: a share falls back to plain transport when the
// recipient never announced a keybox — the UI explains it, we don't fail.
export const KEY_BOX_UNAVAILABLE = "recipient has no keybox announcement (MVP: plain key fallback)";

/** React binding: re-render on every DriveService state transition. */
export function useDriveState(): DriveState {
  return useSyncExternalStore(
    listener => drive.subscribe(listener),
    () => drive.getState(),
  );
}

// App-facing singleton: the UI talks to exactly one DriveService instance.
export const drive = new DriveService();

if (import.meta.hot) {
  import.meta.hot.dispose(() => drive.destroy());
}

