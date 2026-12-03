// Host-mode e2e for DotDrive, on the real TruAPI core (@parity/truapi-host).
//
// What this exercises that unit/DOM tests cannot:
// - the real host container detection + transport (isInsideContainer, TruAPI)
// - product-account derivation for the identifier the app signs as
// - the vault-key signature (auto-signed by the dev account, no phone)
// - resource allocation requests (fixture answers "granted")
// - Bulletin chain I/O through the host's chain proxy (live paseo RPC)
//
// Prereqs (run by `npm run e2e`):
//   VITE_PRODUCT_ACCOUNT_ID=dotdrive-dev.paseo npm run build
//   npx vite preview --port 4174   # serves dist/
import { test as base, expect } from "@playwright/test";
import {
  createTestHostFixture,
  PASEO_ASSET_HUB,
  type TestHost,
} from "@parity/truapi-host/testing/playwright";
import type { ProductId } from "@parity/truapi";

// From @parity/product-sdk-cloud-storage's own paseo preset (the values the
// product validates against) and @parity/product-sdk-host's BULLETIN_RPCS.
const PASEO_BULLETIN = {
  id: "paseo-bulletin",
  name: "Paseo Bulletin",
  genesisHash: "0x8cfe6717dc4becfda2e13c488a1e2061ff2dfee96e7d031157f72d36716c0a22",
  rpcUrl: "wss://paseo-bulletin-next-rpc.polkadot.io",
  tokenSymbol: "PAS",
  tokenDecimals: 10,
} as const;

const PRODUCT_URL = process.env.DOTDRIVE_PRODUCT_URL ?? "http://localhost:4174";

const test = base.extend<{ testHost: TestHost }>(
  createTestHostFixture({
    productUrl: PRODUCT_URL,
    // Must match the identifier the app requests (VITE_PRODUCT_ACCOUNT_ID at
    // build time): the core rejects a signing request scoped to another
    // product.
    productId: "dotdrive-dev.paseo" as ProductId,
    accounts: ["alice"],
    // Auto-grant Bulletin/StatementStore/AutoSigning allocations.
    allowances: "granted",
    // main-thread topology so the core's own logs reach the page console and
    // Playwright captures why a call fails instead of a bare outcome.
    topology: "main-thread",
    logLevel: "debug",
    networks: [PASEO_ASSET_HUB, PASEO_BULLETIN],
  }),
);

test.beforeEach(async ({ testHost }) => {
  // Surface the core's log lines inline for triage.
  testHost.page.on("console", message => {
    const text = message.text();
    if (/truapi|core|error|warn/i.test(text)) {
      console.log(`[host-core] ${text.slice(0, 400)}`);
    }
  });
});

test("boots to the Drive UI inside the real host core", async ({ testHost }) => {
  const frame = testHost.productFrame();

  // The boot screen must give way to the real UI: signer connect, product
  // account for dotdrive-dev.paseo, vault-key auto-signature, allowances.
  await expect(frame.getByRole("heading", { name: "My Drive" })).toBeVisible({
    timeout: 90_000,
  });
  await expect(
    frame.getByText("Connecting to the Polkadot host…"),
  ).toHaveCount(0);

  // Dev-mode banner must NOT be there: this is the real host path.
  await expect(frame.getByText(/Dev mode —/)).toHaveCount(0);

  const signing = await testHost.getSigningLog();
  expect(signing.length).toBeGreaterThan(0); // at least the vault-key signature
  console.log("signing types:", signing.map(entry => entry.type));
});

test("upload → Bulletin store → file listed", async ({ testHost }) => {
  const frame = testHost.productFrame();
  await expect(frame.getByRole("heading", { name: "My Drive" })).toBeVisible({
    timeout: 90_000,
  });

  const input = frame.locator('input[type="file"]');
  await input.setInputFiles({
    name: "hello-host.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("stored through the real host core", "utf8"),
  });

  // Either the row lands (dev account may store on paseo bulletin) or the app
  // surfaces the chain's refusal — both are informative, but we assert the
  // happy path: this is the MVP's core loop.
  await expect(frame.getByText("hello-host.txt", { exact: false })).toBeVisible({
    timeout: 90_000,
  });

  const signing = await testHost.getSigningLog();
  console.log("signing entries:", signing.length);
});
