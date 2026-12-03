import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { truncateAddress } from "@parity/product-sdk-address";
import { isInsideContainerSync, subscribeConnectionStatus } from "@parity/product-sdk-host";
import { drive, shortAddr, useDriveState } from "./lib/drive.ts";
import type { FileMeta, ShareReceipt } from "./lib/types.ts";
import { signerManager, useSignerState } from "./utils.ts";

export default function App() {
  const state = useDriveState();

  useEffect(() => {
    let disposed = false;
    const inHost = isInsideContainerSync();
    drive.setBootStep(
      inHost ? "connecting signer & product account" : "preparing dev storage",
      inHost ? "host" : "dev",
    );
    void (async () => {
      if (inHost) {
        try {
          const result = await signerManager.connect();
          if (result.ok && result.value.length > 0) {
            signerManager.selectAccount(result.value[0].address);
          }
        } catch {
          // connect errors surface through signer state; dev fallback below
        }
        if (disposed) return;
        await drive.init({
          address: () => signerManager.getState().selectedAccount?.address ?? null,
          rawSign: async (data: Uint8Array) => {
            const result = await signerManager.signRaw(data);
            if (!result.ok) throw new Error(result.error.message);
            return result.value;
          },
        });
      } else {
        // Plain browser tab (no host): boot straight into dev mode. The host
        // path is exercised inside Polkadot Desktop / the mobile app.
        if (disposed) return;
        await drive.init({ address: () => null, rawSign: null });
      }
    })();
    return () => {
      disposed = true;
    };
  }, []);

  // Periodic housekeeping: allowance refresh + retention renewal pass.
  useEffect(() => {
    const timer = window.setInterval(() => {
      drive.refreshAllowance();
      void drive.renewPass();
    }, 10 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  if (state.status !== "ready") {
    return <BootScreen />;
  }

  return (
    <div className="app">
      <TopBar />
      {state.mode === "dev" && <DevBanner />}
      {!!state.lastError && <ErrorBanner message={state.lastError} />}
      <div className="content">
        <SideRail />
        <FileArea />
      </div>
      <Notices />
    </div>
  );
}

function TopBar() {
  const state = useDriveState();
  const account = signerManager.getState().selectedAccount;
  const label =
    state.mode === "host"
      ? (account?.name ?? (account ? truncateAddress(account.address) : "no account"))
      : "dev mode";
  return (
    <header className="topbar">
      <span className="logo">
        <span className="logo-mark">▲</span> DotDrive
      </span>
      <SearchBox />
      <span className="chip">
        <span className={`mode-dot mode-${state.mode}`} />
        {label}
      </span>
    </header>
  );
}

function SearchBox() {
  const query = useDriveState().searchQuery;
  return (
    <span className="search">
      <input
        aria-label="Search files"
        placeholder="Search files"
        value={query}
        onChange={e => drive.setSearch(e.target.value)}
      />
    </span>
  );
}

function DevBanner() {
  return (
    <div className="dev-banner">
      Dev mode — storage is local to this browser (no chain writes). Open inside
      Polkadot Desktop (paired with your phone) to store on the Bulletin Chain.
    </div>
  );
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="error-banner" role="alert">
      <span>{message}</span>
      <button aria-label="Dismiss error" onClick={() => drive.dismissError()}>
        ✕
      </button>
    </div>
  );
}

function SideRail() {
  const state = useDriveState();
  const allowance = state.allowance;
  return (
    <nav className="rail">
      <NewButton />
      <button
        className={`rail-item${state.view === "my-drive" ? " rail-item-active" : ""}`}
        onClick={() => drive.setView("my-drive")}
      >
        My Drive
      </button>
      <button
        className={`rail-item${state.view === "shared" ? " rail-item-active" : ""}`}
        onClick={() => drive.setView("shared")}
      >
        Shared with me
        {state.shares.length > 0 && <span className="counter">{state.shares.length}</span>}
      </button>
      <div className="rail-section">
        <div className="rail-heading">Storage</div>
        {allowance ? (
          <>
            <div className="rail-line">
              {allowance.kind === "dev" ? "Local (dev)" : "Bulletin Chain"}
              <span className={`pill${allowance.ok ? " pill-ok" : " pill-bad"}`}>
                {allowance.ok ? "authorized" : "not authorized"}
              </span>
            </div>
            {allowance.kind !== "dev" && (
              <div className="rail-line mono">
                {formatSize(Number(allowance.remainingBytes))} / {allowance.remainingTransactions} tx
                left
              </div>
            )}
            {allowance.hint && <div className="rail-line rail-hint">{allowance.hint}</div>}
          </>
        ) : (
          <div className="rail-line">checking…</div>
        )}
      </div>
      {state.manifestReceipt && (
        <div className="rail-section">
          <div className="rail-heading">Manifest</div>
          <div className="rail-line mono" title={state.manifestReceipt.cid}>
            {shortAddr(state.manifestReceipt.cid)}
          </div>
        </div>
      )}
      {state.mode === "host" && state.address && (
        <div className="rail-section">
          <div className="rail-heading">Vault (this device)</div>
          <button
            className="rail-line mono vault-address"
            title={`${state.address} — click to copy`}
            onClick={() =>
              void (async () => {
                try {
                  await navigator.clipboard.writeText(state.address!);
                  drive.notify("Product account address copied");
                } catch {
                  drive.notify("Copy failed — select the address from the tooltip");
                }
              })()
            }
          >
            {truncateAddress(state.address)}
          </button>
        </div>
      )}
    </nav>
  );
}

function NewButton() {
  const inputRef = useRef<HTMLInputElement>(null);
  const onFiles = async (list: FileList | null) => {
    if (!list) return;
    for (const file of Array.from(list)) {
      await drive.upload(file);
    }
  };
  return (
    <>
      <button className="new-btn" onClick={() => inputRef.current?.click()}>
        ＋ New
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={e => {
          void onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </>
  );
}

function FileArea() {
  const state = useDriveState();
  const [phoneHint, setPhoneHint] = useState(false);

  // Docs-recommended UX: signing happens on the phone with no push
  // notification — after 15s of an in-flight signable operation, say so
  // instead of looking frozen.
  useEffect(() => {
    setPhoneHint(false);
    if (!state.busy) return;
    const timer = window.setTimeout(() => setPhoneHint(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [state.busy]);

  return (
    <main className="main">
      <div className="main-head">
        <h1>{state.view === "my-drive" ? "My Drive" : "Shared with me"}</h1>
        {state.busy && <span className="busy mono">{state.busy}…</span>}
      </div>
      {phoneHint && state.mode === "host" && (
        <div className="phone-hint">
          Still waiting? Chain operations are signed on your phone — open the
          Polkadot App and check its requests list; prompts do not announce
          themselves. If a dialog is showing in Desktop, click it first: it
          forwards the request to your phone.
        </div>
      )}
      {state.view === "my-drive" ? <MyDrive /> : <SharedWithMe />}
    </main>
  );
}

function SelectionBar() {
  const state = useDriveState();
  const selected = state.files.filter(f => state.selection.includes(f.id));
  if (selected.length === 0) return null;
  const file = selected[0];
  return (
    <div className="selection-bar">
      <span>{selected.length} selected</span>
      <div className="selection-actions">
        {selected.map(f => (
          <button key={f.id} onClick={() => void drive.download(f)}>
            Download
          </button>
        ))}
        <button onClick={() => drive.openShare(file)}>Share</button>
        <button onClick={() => drive.openRename(file)}>Rename</button>
        {selected.map(f => (
          <button className="danger" key={`del-${f.id}`} onClick={() => void drive.delete(f)}>
            Delete
          </button>
        ))}
      </div>
      <button aria-label="Clear selection" onClick={() => drive.clearSelection()}>
        ✕
      </button>
    </div>
  );
}

function MyDrive() {
  const state = useDriveState();
  const query = state.searchQuery.toLowerCase();
  const files = state.files.filter(f => f.name.toLowerCase().includes(query));
  return (
    <>
      <SelectionBar />
      {files.length === 0 ? (
        <div className="empty">
          {state.files.length === 0
            ? "No files yet. Drop a file anywhere, or use ＋ New."
            : "No files match this search."}
          <p className="empty-sub">
            Files are encrypted with your vault key before they leave the app;
            the manifest of names and keys travels as one encrypted Bulletin blob.
          </p>
        </div>
      ) : (
        <table className="files">
          <thead>
            <tr>
              <th>Name</th>
              <th className="col-size">Size</th>
              <th className="col-date">Modified</th>
              <th className="col-cid">CID</th>
            </tr>
          </thead>
          <tbody>
            {files.map(file => (
              <FileRow key={file.id} file={file} selected={state.selection.includes(file.id)} />
            ))}
          </tbody>
        </table>
      )}
      <ShareDialog />
      <RenameDialog />
      <DropZone />
    </>
  );
}

const MIME_ICONS: Array<[string, string]> = [
  ["image/", "🖼"],
  ["video/", "🎬"],
  ["audio/", "🎧"],
  ["text/plain", "📄"],
  ["text/", "📝"],
  ["application/pdf", "📕"],
  ["application/zip", "🗜"],
  ["application/json", "🧾"],
];

function iconFor(mime: string): string {
  for (const [prefix, icon] of MIME_ICONS) {
    if (mime.startsWith(prefix)) return icon;
  }
  return "📁";
}

function FileRow({ file, selected }: { file: FileMeta; selected: boolean }) {
  return (
    <tr
      className={selected ? "selected" : ""}
      onClick={e => drive.toggleSelect(file.id, e.metaKey || e.ctrlKey)}
      onDoubleClick={() => void drive.download(file)}
    >
      <td>
        <span className="icon">{iconFor(file.mime)}</span>
        {file.name}
        {(file.sharedWith?.length ?? 0) > 0 && <span className="shared-badge">shared</span>}
      </td>
      <td className="col-size">{formatSize(file.size)}</td>
      <td className="col-date">{new Date(file.updatedAt).toLocaleString()}</td>
      <td className="col-cid mono" title={file.cid}>
        {shortenCid(file.cid)}
      </td>
    </tr>
  );
}

function SharedWithMe() {
  const state = useDriveState();
  if (state.shares.length === 0) {
    return (
      <div className="empty">
        Nothing shared with you yet.
        <p className="empty-sub">
          Share offers arrive as signed statements on channel{" "}
          <code className="mono">share/&lt;your address&gt;</code>.
        </p>
      </div>
    );
  }
  return (
    <table className="files">
      <thead>
        <tr>
          <th>Name</th>
          <th>From</th>
          <th className="col-size">Size</th>
          <th className="col-date">Received</th>
          <th>Key</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {state.shares.map(offer => (
          <ShareRow key={`${offer.fid}:${offer.ts}`} offer={offer} />
        ))}
      </tbody>
    </table>
  );
}

function ShareRow({ offer }: { offer: ShareReceipt }) {
  return (
    <tr>
      <td>
        <span className="icon">{iconFor(offer.mime)}</span>
        {offer.name}
      </td>
      <td className="mono">{shortAddr(offer.from)}</td>
      <td className="col-size">{formatSize(offer.size)}</td>
      <td className="col-date">{new Date(offer.receivedAt).toLocaleString()}</td>
      <td>
        <span className={`pill${offer.keyMode === "box" ? " pill-ok" : " pill-warn"}`}>
          {offer.keyMode === "box" ? "box-wrapped" : "plain (MVP)"}
        </span>
      </td>
      <td>
        <div className="selection-actions">
          <button onClick={() => void drive.downloadShared(offer)}>Download</button>
          <button onClick={() => void drive.saveSharedToDrive(offer)}>Save to my Drive</button>
        </div>
      </td>
    </tr>
  );
}

function ShareDialog() {
  const state = useDriveState();
  const [to, setTo] = useState("");
  const file = state.sharingFile;
  if (!file) return null;
  const boxReady = drive.peerBoxKey(to.trim()) !== null;
  return (
    <Modal title="Share file" onClose={() => drive.closeDialogs()}>
      <div className="field">
        <span className="field-label">File</span>
        <span>
          {iconFor(file.mime)} {file.name}
        </span>
      </div>
      <div className="field">
        <span className="field-label">Recipient account (SS58 address)</span>
        <input
          className="text-input"
          placeholder="5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"
          value={to}
          onChange={e => setTo(e.target.value)}
        />
      </div>
      <p className={`share-note${boxReady ? " share-note-ok" : ""}`}>
        {boxReady
          ? "Recipient has a keybox announcement — the file key will be encrypted to their X25519 public key."
          : "Recipient key: transported in the share statement (MVP fallback). Anyone listening to the gossip channel could decrypt this file. Recipients that publish a keybox get box-wrapped keys."}
      </p>
      <div className="dialog-actions">
        <button className="btn" onClick={() => drive.closeDialogs()}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={to.trim().length < 8 || !!state.busy}
          onClick={() =>
            void (async () => {
              const ok = await drive.share(file, to.trim());
              if (ok) drive.closeDialogs();
            })()
          }
        >
          Share
        </button>
      </div>
    </Modal>
  );
}

function RenameDialog() {
  const state = useDriveState();
  const [name, setName] = useState("");
  useEffect(() => {
    if (state.renamingFile) setName(state.renamingFile.name);
  }, [state.renamingFile]);
  if (!state.renamingFile) return null;
  return (
    <Modal title="Rename" onClose={() => drive.closeDialogs()}>
      <input
        className="text-input"
        value={name}
        onChange={e => setName(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && name.trim() && state.renamingFile) {
            void (async () => {
              if (state.renamingFile) await drive.rename(state.renamingFile, name.trim());
              drive.closeDialogs();
            })();
          }
        }}
      />
      <div className="dialog-actions">
        <button className="btn" onClick={() => drive.closeDialogs()}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={!name.trim()}
          onClick={() =>
            void (async () => {
              if (state.renamingFile) await drive.rename(state.renamingFile, name.trim());
              drive.closeDialogs();
            })()
          }
        >
          Rename
        </button>
      </div>
    </Modal>
  );
}

function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <span>{title}</span>
          <button aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

function DropZone() {
  const [hover, setHover] = useState(false);
  return (
    <div
      className={`dropzone${hover ? " dropzone-hover" : ""}`}
      onDragOver={e => {
        e.preventDefault();
        setHover(true);
      }}
      onDragLeave={() => setHover(false)}
      onDrop={e => {
        e.preventDefault();
        setHover(false);
        void (async () => {
          for (const file of Array.from(e.dataTransfer.files)) {
            await drive.upload(file);
          }
        })();
      }}
    >
      {hover ? "Drop to upload" : "Drop files here to upload"}
    </div>
  );
}

function Notices() {
  const state = useDriveState();
  if (state.notices.length === 0) return null;
  return (
    <div className="notices">
      {state.notices.map(notice => (
        <div className="notice" key={notice.id}>
          {notice.text}
        </div>
      ))}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function shortenCid(cid: string): string {
  return cid.startsWith("baf") ? `${cid.slice(0, 10)}…${cid.slice(-8)}` : shortAddr(cid);
}

// ---------------------------------------------------------------------------
// Boot screen with live diagnostics — the same pattern the template's
// NotConnectedHint uses, so a stuck boot always says WHERE it is stuck.
// ---------------------------------------------------------------------------
function BootScreen() {
  const state = useDriveState();
  const signer = useSignerState();
  const [elapsed, setElapsed] = useState(0);
  const [transport, setTransport] = useState("unknown");

  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(s => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Subscribing is itself a probe: the first subscribe builds the TruAPI
  // client + provider, so this row shows the transport-level truth even while
  // the signer's connect() is still pending.
  useEffect(() => {
    const unsubscribe = subscribeConnectionStatus(status => setTransport(status));
    return () => unsubscribe();
  }, []);

  const errored = state.status === "error";
  return (
    <div className="boot">
      <div className="boot-logo">
        <span className="logo-mark">▲</span> DotDrive
      </div>
      <div className="boot-title">
        {errored ? "Boot failed" : "Connecting to the Polkadot host…"}
      </div>
      {state.bootStep && <div className="boot-step mono">{state.bootStep}</div>}
      {state.mode === "host" && !errored && (
        <div className="boot-hint">
          Approve requests in the Polkadot App on your phone — prompts do not
          announce themselves. Keep the app in the foreground; if nothing is
          pending there, wait or retry.
        </div>
      )}
      <dl className="diag">
        <div>
          <dt>Host detected</dt>
          <dd className="mono">{isInsideContainerSync() ? "yes" : "no — plain browser tab"}</dd>
        </div>
        <div>
          <dt>Host transport</dt>
          <dd className="mono">{transport}</dd>
        </div>
        <div>
          <dt>dotNS ID</dt>
          <dd className="mono">{signerManager.productAccountIdentifier}</dd>
        </div>
        <div>
          <dt>Signer</dt>
          <dd className="mono">
            {signer.status}
            {signer.selectedAccount ? ` · ${truncateAddress(signer.selectedAccount.address)}` : ""}
          </dd>
        </div>
        {signer.error && (
          <div>
            <dt>Signer error</dt>
            <dd className="mono">{signer.error.message}</dd>
          </div>
        )}
        <div>
          <dt>Boot stage</dt>
          <dd className="mono">{state.bootStep ?? "starting"}</dd>
        </div>
        <div>
          <dt>Waiting</dt>
          <dd className="mono">{elapsed}s</dd>
        </div>
      </dl>
      {state.lastError && <div className="boot-error">{state.lastError}</div>}
      {errored && (
        <button className="btn btn-primary boot-retry" onClick={() => void drive.retryBoot()}>
          Retry
        </button>
      )}
    </div>
  );
}
