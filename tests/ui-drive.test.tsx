// @vitest-environment happy-dom
//
// Full-loop UI test in a real DOM (happy-dom): boot into dev mode, upload
// through the real file input, select/rename/delete, and run the share flow
// end to end against the in-memory adapters. No mocks of app code — the
// storage and signals adapters are the dev-mode versions that ship.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import App from "../src/App.tsx";
import { drive } from "../src/lib/drive.ts";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  drive.destroy();
});

const RECIPIENT = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

test("boots to dev mode with drive UI", async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByText(/Dev mode/)).toBeTruthy(), { timeout: 8000 });
  expect(screen.getAllByText("My Drive").length).toBeGreaterThan(0);
  expect(screen.getByText("＋ New")).toBeTruthy();
});

test("upload → select → rename → delete (dev loop)", { timeout: 25000 }, async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByText(/No files yet/)).toBeTruthy(), { timeout: 8000 });

  // Upload through the real <input type="file">
  const input = document.querySelector<HTMLInputElement>('input[type="file"][hidden]')!;
  expect(input).toBeTruthy();
  const file = new File(["quarterly numbers go here"], "quarterly-report.txt", { type: "text/plain" });
  const dt = new DataTransfer();
  dt.items.add(file);
  Object.defineProperty(input, "files", { value: dt.files, configurable: true });
  fireEvent.change(input);

  await waitFor(
    () => expect(screen.getByText(/quarterly-report\.txt/, { selector: "tbody td" })).toBeTruthy(),
    { timeout: 8000 },
  );

  // Select the row (single click)
  const row = screen.getByText(/quarterly-report\.txt/, { selector: "tbody td" }).closest("tr")!;
  fireEvent.click(row);
  await waitFor(() => expect(screen.getByText("1 selected")).toBeTruthy());

  // Rename
  fireEvent.click(screen.getByText("Rename"));
  const renameInput = document.querySelector<HTMLInputElement>(".modal input")!;
  fireEvent.change(renameInput, { target: { value: "q1-final.txt" } });
  fireEvent.click(screen.getByText("Rename", { selector: ".dialog-actions .btn-primary" }));
  await waitFor(() => expect(screen.getByText(/q1-final\.txt/)).toBeTruthy(), { timeout: 8000 });

  // Selection persists through the rename — go straight to Delete.
  await waitFor(() => expect(screen.getByText("Delete")).toBeTruthy());
  fireEvent.click(screen.getByText("Delete"));
  await waitFor(() => expect(screen.getByText(/No files yet/)).toBeTruthy(), { timeout: 8000 });
});

test("search filters the list", { timeout: 25000 }, async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByText(/No files yet/)).toBeTruthy(), { timeout: 8000 });

  const input = document.querySelector<HTMLInputElement>('input[type="file"][hidden]')!;
  const dt = new DataTransfer();
  dt.items.add(new File(["one"], "alpha.txt", { type: "text/plain" }));
  dt.items.add(new File(["two"], "beta.txt", { type: "text/plain" }));
  Object.defineProperty(input, "files", { value: dt.files, configurable: true });
  fireEvent.change(input);

  await waitFor(() => expect(screen.getByText(/beta\.txt/, { selector: "tbody td" })).toBeTruthy(), {
    timeout: 8000,
  });

  const search = screen.getByLabelText("Search files") as HTMLInputElement;
  fireEvent.change(search, { target: { value: "alpha" } });
  await waitFor(() =>
    expect(screen.queryByText(/beta\.txt/, { selector: "tbody td" })).toBeNull(),
  );
  expect(screen.getByText(/alpha\.txt/, { selector: "tbody td" })).toBeTruthy();
});

test("share flow: offer published and received (plain fallback)", { timeout: 25000 }, async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByText(/No files yet/)).toBeTruthy(), { timeout: 8000 });

  const input = document.querySelector<HTMLInputElement>('input[type="file"][hidden]')!;
  const dt = new DataTransfer();
  dt.items.add(new File(["secret payload"], "keys.txt", { type: "text/plain" }));
  Object.defineProperty(input, "files", { value: dt.files, configurable: true });
  fireEvent.change(input);
  await waitFor(() => expect(screen.getByText(/keys\.txt/, { selector: "tbody td" })).toBeTruthy(), {
    timeout: 8000,
  });

  fireEvent.click(screen.getByText(/keys\.txt/, { selector: "tbody td" }).closest("tr")!);
  fireEvent.click(screen.getByText("Share"));

  // Dialog shows the MVP fallback wording (no keybox known for the recipient)
  await waitFor(() => expect(screen.getByText(/Recipient key/)).toBeTruthy());
  const toInput = document.querySelector<HTMLInputElement>(".modal .text-input")!;
  fireEvent.change(toInput, { target: { value: RECIPIENT } });

  const shareBtn = screen.getByText("Share", { selector: ".dialog-actions .btn-primary" }) as HTMLButtonElement;
  fireEvent.click(shareBtn);

  // The share echoes through the dev bus loopback; the offer's `to` doesn't
  // match our address in dev (we're a nameless local vault), so nothing
  // should land in Shared with me — but the notice confirms the publish.
  await waitFor(
    () => expect(screen.getByText(/key transported in the statement/)).toBeTruthy(),
    { timeout: 8000 },
  );
  expect(screen.queryByText("Save to my Drive")).toBeNull();
});

test("cross-tab share: an offer addressed to us lands in Shared with me", { timeout: 25000 }, async () => {
  render(<App />);
  await waitFor(() => expect(screen.getAllByText("My Drive").length).toBeGreaterThan(0), {
    timeout: 8000,
  });

  // Simulate another device publishing an offer on our channel: publish
  // directly through the same DevSignals bus the app is subscribed to.
  const offer = {
    kind: "share",
    v: 1,
    from: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
    to: "dev-local",
    fid: "ext-1",
    name: "from-bob.txt",
    size: 12,
    mime: "text/plain",
    cid: "dev-ext00000000000000000000000000000000",
    key: "b64:AQIDBAUGBwgJCgsMDQ4PEA==",
    keyMode: "plain",
    ts: Date.now(),
  } as const;
  // DriveService filters by `to === address`; in dev our address is
  // "dev-local", so address the offer there.
  await (drive as unknown as {
    signals: { publish(p: unknown, c: string, t: number): Promise<boolean> };
  }).signals.publish(offer, "share/dev-local", 3600);

  // Offers render in the Shared view — switch to it.
  fireEvent.click(screen.getByText("Shared with me"));
  await waitFor(() => expect(screen.getByText(/from-bob\.txt/)).toBeTruthy(), { timeout: 8000 });
  expect(screen.getByText(/plain \(MVP\)/)).toBeTruthy();
});
