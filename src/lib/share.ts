// Pure share-offer helpers: build the 512-byte-budgeted statement payloads
// without touching any store, signer, or React singleton (unit-testable).

import { fromB64, wrapKeyForRecipient } from "./crypto";
import type { FileMeta, ShareOffer } from "./types";

/** JSON statement budget: keep ourselves well under the 512-byte cap. */
export const SHARE_STATEMENT_BUDGET = 480;

export interface ShareOfferKeys {
  /** Recipient's keybox announcement, if one is known. */
  peerBoxB64: string | null;
  /** Our box secret needed to open the ephemeral wrap. */
  selfBoxSecret: Uint8Array | null;
}

/** Build a share offer, box-wrapping the file key when the recipient published a keybox. */
export function makeShareOffer(
  meta: FileMeta,
  from: string,
  to: string,
  keys: ShareOfferKeys,
): ShareOffer {
  let key = meta.keyB64;
  let keyMode: ShareOffer["keyMode"] = "plain";
  if (keys.peerBoxB64 && keys.selfBoxSecret) {
    try {
      key = wrapKeyForRecipient(fromB64(meta.keyB64), fromB64(keys.peerBoxB64));
      keyMode = "box";
    } catch {
      key = meta.keyB64;
      keyMode = "plain";
    }
  }
  const offer: ShareOffer = {
    kind: "share",
    v: 1,
    from,
    to,
    fid: meta.id,
    name: meta.name,
    size: meta.size,
    mime: meta.mime,
    cid: meta.cid,
    key,
    keyMode,
    ts: Date.now(),
  };
  return fitShareInBudget(offer);
}

/** Truncate long names so the statement stays inside the 512-byte cap. */
export function fitShareInBudget(offer: ShareOffer): ShareOffer {
  let fitted = offer;
  while (JSON.stringify(fitted).length > SHARE_STATEMENT_BUDGET && fitted.name.length > 4) {
    fitted = {
      ...fitted,
      name: fitted.name.slice(0, Math.max(4, fitted.name.length - 8)) + "…",
    };
  }
  if (JSON.stringify(fitted).length > 512) {
    throw new Error("share payload exceeds the 512-byte statement cap");
  }
  return fitted;
}

/** Statement channel that carries a share offer for one recipient. */
export function shareChannelFor(recipientAddress: string): string {
  return `share/${recipientAddress}`;
}

/** Unwrap a box-mode share offer key for me (receipt in hand). */

