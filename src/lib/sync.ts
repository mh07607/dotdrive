// Signals for DotDrive: how the app announces manifest pointers and share
// offers, and how it receives them.
//
// Host mode: the Statement Store (People_chain gossip, 512-byte statements,
// allowance-gated, channel = last-write-wins per signer). Each payload is a
// small signed JSON statement on a named channel.
//
// Dev mode: a BroadcastChannel so two browser tabs on the same machine can
// demo the full share flow without a host or a chain.

import {
  StatementStoreClient,
  type Unsubscribable,
} from "@parity/product-sdk-statement-store";
import type { KeyboxAnnouncement, ShareOffer } from "./types";

export const POINTER_CHANNEL = "dotdrive/pointer";

export type SignalPayload = ShareOffer | KeyboxAnnouncement | { kind: "pointer"; cid: string; updatedAt: number };

export interface Signals {
  publish(payload: SignalPayload, channel: string, ttlSeconds: number): Promise<boolean>;
  subscribe(listener: (payload: SignalPayload, fromAddress: string | null) => void): () => void;
  destroy(): void;
}

/** Host-mode signals via the Statement Store. */
export class StatementSignals implements Signals {
  private client: StatementStoreClient | null = null;

  async connect(address: string, ss58Prefix = 42): Promise<void> {
    this.client = new StatementStoreClient({ appName: "dotdrive" });
    await this.client.connect({ mode: "host", accountId: [address, ss58Prefix] });
  }

  async publish(payload: SignalPayload, channel: string, ttlSeconds: number): Promise<boolean> {
    if (!this.client) return false;
    const result = await this.client.publish<SignalPayload>(payload, { channel, ttlSeconds });
    return result.ok;
  }

  subscribe(listener: (payload: SignalPayload, fromAddress: string | null) => void): () => void {
    if (!this.client) return () => undefined;
    const sub: Unsubscribable = this.client.subscribe<SignalPayload>(statement => {
      if (statement.data && typeof statement.data === "object") {
        listener(statement.data, statement.signerHex ?? null);
      }
    });
    return () => sub.unsubscribe();
  }

  destroy(): void {
    this.client?.destroy();
    this.client = null;
  }
}

/** Dev-mode signals over BroadcastChannel (same-browser tabs only). */
export class DevSignals implements Signals {
  private readonly channel: BroadcastChannel | null =
    typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("dotdrive-signals") : null;
  private readonly listeners = new Set<(p: SignalPayload, from: string | null) => void>();
  private selfId = Math.random().toString(36).slice(2);

  constructor() {
    if (!this.channel) return;
    this.channel.onmessage = event => {
      const { payload, from, selfId } = event.data as {
        payload: SignalPayload;
        from: string | null;
        selfId: string;
      };
      if (selfId === this.selfId) return; // echo of our own post
      for (const listener of this.listeners) listener(payload, from);
    };
  }

  async publish(payload: SignalPayload, channel: string): Promise<boolean> {
    void channel;
    if (!this.channel) {
      // No cross-tab bus available (e.g. tests): loop back to local listeners.
      for (const listener of this.listeners) listener(payload, null);
      return true;
    }
    this.channel.postMessage({ payload, from: null, selfId: this.selfId });
    // Local echo so the sender's own listeners reconcile immediately.
    for (const listener of this.listeners) listener(payload, null);
    return true;
  }

  subscribe(listener: (payload: SignalPayload, fromAddress: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    this.channel?.close();
    this.listeners.clear();
  }
}

// NOTE: the Statement Store lives on the People Chain in earlier docs
// generations; on the template's pinned SDK the transport details are handled
// by the package — this file only frames the payload shapes.
const PEOPLE_CHAIN_NOTE = "people chain";
export { PEOPLE_CHAIN_NOTE };
