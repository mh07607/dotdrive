import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
    base: "./",
    plugins: [react()],
    optimizeDeps: {
        entries: ["index.html"],
    },
    server: {
        host: true,
        watch: {
            ignored: ["**/reference-repos/**"],
        },
    },
    test: {
        // Unit/DOM tests live in tests/; e2e/ holds the Playwright host-core
        // suite (`npx playwright test`), which vitest must not pick up.
        include: ["tests/**/*.test.{ts,tsx}"],
    },
});
