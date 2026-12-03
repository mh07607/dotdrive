> [!WARNING]
> The following is a prototype, reference implementation, and proof-of-concept. This open source code is provided for research, experimentation, and developer education only. This code has not been audited, is actively experimental, and may contain bugs, vulnerabilities, or incomplete features. Use at your own risk.

# DotDrive

A Google-Drive-style file app as a **Polkadot Product**: it runs inside a Polkadot host (Desktop / mobile App / web gateway), stores encrypted file bytes on the **Bulletin Chain** by CID, and uses the **Statement Store** for manifest pointers and share offers. No servers anywhere.

Built on the official [playground-app-template](https://github.com/Polkadot-Community-Foundation/playground-app-template) with the `@parity/product-sdk` packages at the host-0.34 lockstep pins (`cloud-storage` 0.13.10, `statement-store` 0.7.10), on `@parity/truapi` 0.31.

## Architecture

```
file bytes ──AES-GCM(fileKey)──▶ Bulletin Chain (ciphertext blob, CID)
manifest    ──AES-GCM(vaultKey)─▶ Bulletin Chain (one encrypted blob)
manifest CID ◀── pointer statement (channel dotdrive/pointer, TTL 1h)
share offer ◀── statement (channel share/<recipient>, TTL 1h, ≤512 B)
```

- **Manifest**: the list of files (name, size, CID, per-file key) as one AES-256-GCM-encrypted blob on Bulletin. Rewritten on every change; the new CID is announced on the pointer channel so the same account's next session (another device or a reload) can find it.
- **Vault key**: 32 bytes derived from a one-time product-account signature, persisted in the per-device K/V store.
- **Sharing**: per-file keys travel in statements. When the recipient has published a keybox (their X25519 public key on the keybox channel), the key is box-wrapped (real E2E); otherwise the key rides the statement in the clear — flagged in the UI as the MVP fallback.
- **Renewal**: Bulletin retention is ~2 weeks by default; the app renews files + manifest after ~6 days via `renew(block, index)` on boot/timer, consuming transactions from the storage allowance.

Source layout (from the template):

- `src/App.tsx` — the Drive UI (rail, file table, selection bar, share/rename dialogs, toasts).
- `src/lib/drive.ts` — `DriveService`: boot, manifest lifecycle, upload/download, share, renewal pass.
- `src/lib/storage.ts` — storage adapters: `BulletinAdapter` (real; container-only reads) and `MemoryAdapter` (dev).
- `src/lib/crypto.ts` — vault key, AES-GCM seal/open, keybox (X25519) wrap/unwrap.
- `src/lib/share.ts` — pure share-offer builders (512-byte statement budget).
- `src/lib/sync.ts` — `StatementSignals` (host mode) and `DevSignals` (BroadcastChannel dev bus).
- `src/utils.ts` — template signer stack (product-account derivation + host allowance negotiation). Unchanged.
- `tests/` — vitest: crypto/adapter/share units + real-DOM UI tests (happy-dom), 20 total.

## Running

```bash
./setup.sh    # installs deps + fetches the @parity/product-sdk skills
npm run dev   # vite dev server on :5173
npm test      # 20 vitest tests (units + DOM)
npm run build # tsc -b && vite build → dist/
```

A plain browser tab runs **dev mode**: in-memory storage, BroadcastChannel sharing, no chain writes — the full Drive UX is explorable without a host. Large dev blobs (>512 KiB) live only for the session.

Real chain mode needs Polkadot Desktop paired with your phone:

1. Install the Polkadot app on your phone and create an account.
2. Open Polkadot Desktop, pair it (QR), then load the product from `http://localhost:5173` (Desktop builds that accept localhost product IDs).
3. Approve the resource-allocation prompt (Bulletin + Statement Store allowances).
4. First upload: request a Bulletin storage authorization for the product account when the UI hints it — the Storage panel shows authorized/not, remaining bytes, and remaining transactions.

## Deploying

```bash
npm run build
playground deploy --no-build --buildDir dist --domain <name> --signer phone --playground --tag utility
# fully non-interactive CI flow with the shared dev key:
playground deploy --signer dev --suri "//Alice" --domain <name>
```

Pass the bare label; the CLI appends the env's TLD. `pg deploy` needs the `ipfs` CLI on PATH (installed by `playground login`). See [DEPLOYMENT.md](DEPLOYMENT.md) for the full walkthrough. Update this README before a `--playground` publish — it is inlined into the listing metadata.

## Security model (MVP, honest)

- Private by default **per device**: bytes + manifest are E2E-encrypted with keys that never leave the app; the chain stores ciphertext only.
- **Cross-device for the same account is not converged yet** — each device derives its own vault key; a second device starts its own manifest (roadmap: key-sync envelope statements).
- **Share to a keybox-registered recipient is E2E** (file key wrapped with X25519). Share to a recipient *without* a published keybox is **not private** (key in the statement) and the UI warns in yellow.
- Statements are signed but readable by anyone gossiping the app's topic; never put secrets other than box-wrapped keys in them.
- Deleting from the manifest does not delete chain bytes — the ciphertext lapses after retention.

## Known limitations

- Bulletin retention ≈ 2 weeks default + renewal; no auto-renew API on this SDK generation, so long inactivity can lapse data.
- Storage quota is an authorization quota (transactions + bytes), granted out-of-band; no pay-per-TB market yet.
- Flat namespace (no folders); chunked uploads (>2 MiB) work for store/fetch, but renewal is only wired for single-tx stores.
- Dev-mode blobs >512 KiB live only for the session.

## License

Licensed under the [GNU General Public License v3.0 or later](./LICENSE) (`GPL-3.0-or-later`).
