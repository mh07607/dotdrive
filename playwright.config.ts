import { defineConfig } from "@playwright/test";

// DotDrive host-mode e2e: @parity/truapi-host's test host runs the REAL host
// core (WASM) with auto-signing dev accounts — no Desktop, no phone.
// NixOS: Playwright's own browser download lacks system libs, so we point it
// at the nixpkgs chromium on PATH.
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    launchOptions: {
      executablePath: "/run/current-system/sw/bin/chromium",
    },
  },
});
