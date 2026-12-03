import { describe, expect, it } from "vitest";
import {
  concatBytes,
  ensureVaultKey,
  boxKeyFromVault,
  fromB64,
  newFileKey,
  openBytes,
  sealBytes,
  toB64,
  unwrapKeyForRecipient,
  wrapKeyForRecipient,
} from "../src/lib/crypto.ts";
import { fitShareInBudget, makeShareOffer } from "../src/lib/share.ts";
import { MemoryAdapter } from "../src/lib/storage.ts";

const utf8 = (s: string) => new TextEncoder().encode(s);

function kvStub(initial: Map<string, unknown> = new Map()) {
  return {
    getJSON: async <T,>(key: string): Promise<T | null> =>
      initial.has(key) ? (initial.get(key) as T) : null,
    setJSON: async <T,>(key: string, value: T): Promise<void> => void initial.set(key, value),
  };
}

describe("seal/open roundtrip", () => {
  it("round-trips bytes", () => {
    const key = newFileKey();
    const plain = utf8("hello dotdrive");
    const sealed = sealBytes(plain, key);
    expect(toB64(openBytes(sealed, key))).toBe(toB64(plain));
    expect(sealed.length).toBe(12 + plain.length + 16); // nonce + ct + tag
  });

  it("fails with the wrong key", () => {
    const sealed = sealBytes(utf8("secret"), newFileKey());
    const wrong = newFileKey();
    expect(() => openBytes(sealed, wrong)).toThrow();
  });

  it("never reuses a nonce", () => {
    const key = newFileKey();
    const a = sealBytes(utf8("same"), key);
    const b = sealBytes(utf8("same"), key);
    expect(Array.from(a)).not.toEqual(Array.from(b)); // random nonce
  });
});

describe("base64 armor", () => {
  it("round-trips with prefix", () => {
    const bytes = new Uint8Array(32).map((_, i) => i);
    expect(Array.from(fromB64(toB64(bytes)))).toEqual(Array.from(bytes));
  });
});

describe("keybox sharing", () => {
  it("wraps a file key that the recipient can unwrap", () => {
    const alice = boxKeyFromVault(newFileKey());
    const bob = boxKeyFromVault(newFileKey());
    const fileKey = newFileKey();
    const packed = wrapKeyForRecipient(fileKey, bob.publicKey);
    const unwrapped = unwrapKeyForRecipient(packed, bob.secretKey);
    expect(Array.from(unwrapped)).toEqual(Array.from(fileKey));
  });

  it("another recipient cannot unwrap", () => {
    const alice = boxKeyFromVault(newFileKey());
    const bob = boxKeyFromVault(newFileKey());
    const eve = boxKeyFromVault(newFileKey());
    void alice;
    const packed = wrapKeyForRecipient(newFileKey(), bob.publicKey);
    expect(() => unwrapKeyForRecipient(packed, eve.secretKey)).toThrow();
  });

  it("derives box keys deterministically from the vault key", () => {
    const vault = newFileKey();
    const a = boxKeyFromVault(vault);
    const b = boxKeyFromVault(vault);
    expect(Array.from(a.publicKey)).toEqual(Array.from(b.publicKey));
  });
});

describe("vault key", () => {
  it("derives from a signature and caches in the kv store", async () => {
    const signature = new Uint8Array(64).fill(7);
    const kv = kvStub();
    const first = await ensureVaultKey(
      async () => signature,
      "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      kv,
    );
    expect(first.length).toBe(32);
    // second call must come from the cache — the signer is not invoked again
    const second = await ensureVaultKey(
      async () => {
        throw new Error("signature requested twice");
      },
      "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      kv,
    );
    expect(Array.from(second)).toEqual(Array.from(first));
  });
});

describe("share offers", () => {
  const meta = {
    id: "f1",
    name: "quarterly-report.pdf",
    size: 1234567,
    mime: "application/pdf",
    cid: "bafk5zabcdef2s6m4iuyuvcyjkjgku6r2o6nd5b36mlnq5xizrc6mlnq5xiz",
    keyB64: toB64(new Uint8Array(32).fill(3)),
    createdAt: 1,
    updatedAt: 1,
  };

  it("stays under the statement cap with plain keys", () => {
    const offer = makeShareOffer(meta, "5Alice", "5Bob", {
      peerBoxB64: null,
      selfBoxSecret: null,
    });
    expect(offer.keyMode).toBe("plain");
    expect(JSON.stringify(offer).length).toBeLessThanOrEqual(512);
  });

  it("box-wraps when the recipient announced a keybox", async () => {
    const bobVault = newFileKey();
    const bobBox = boxKeyFromVault(bobVault);
    const offer = makeShareOffer(meta, "5Alice", "5Bob", {
      peerBoxB64: toB64(bobBox.publicKey),
      selfBoxSecret: boxKeyFromVault(newFileKey()).secretKey,
    });
    expect(offer.keyMode).toBe("box");
    expect(offer.key).not.toBe(meta.keyB64);
    expect(JSON.stringify(offer).length).toBeLessThanOrEqual(512);
    // The recipient can unwrap the file key.
    const fileKey = unwrapKeyForRecipient(offer.key, bobBox.secretKey);
    expect(Array.from(fileKey)).toEqual(Array.from(fromB64(meta.keyB64)));
  });

  it("truncates absurdly long names to stay in budget", () => {
    const huge = { ...meta, name: "x".repeat(400) + ".pdf" };
    const offer = fitShareInBudget({
      kind: "share",
      v: 1,
      from: "5Alice",
      to: "5Bob",
      fid: huge.id,
      name: huge.name,
      size: huge.size,
      mime: huge.mime,
      cid: huge.cid,
      key: huge.keyB64,
      keyMode: "plain",
      ts: 0,
    });
    expect(JSON.stringify(offer).length).toBeLessThanOrEqual(512);
    expect(offer.name.endsWith("…")).toBe(true);
  });
});

describe("memory adapter (dev path)", () => {
  it("stores and fetches by CID", async () => {
    const adapter = new MemoryAdapter();
    const bytes = new Uint8Array(64).map((_, i) => i * 3);
    const receipt = await adapter.store(bytes);
    expect(receipt.cid).toMatch(/^dev-/);
    const fetched = await adapter.fetchBytes(receipt.cid);
    expect(Array.from(fetched)).toEqual(Array.from(bytes));
  });

  it("throws on a missing CID", async () => {
    const adapter = new MemoryAdapter();
    await expect(adapter.fetchBytes("dev-unknown")).rejects.toThrow("not found");
  });

  it("always reports a usable allowance", async () => {
    const adapter = new MemoryAdapter();
    const info = await adapter.allowance();
    expect(info.ok).toBe(true);
    expect(info.kind).toBe("dev");
  });
});

describe("concatBytes", () => {
  it("concatenates", () => {
    const out = concatBytes([utf8("ab"), utf8("cd")]);
    expect(Array.from(out)).toEqual(Array.from(utf8("abcd")));
  });
});
