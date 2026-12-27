import { defineConfig } from "@playwright/test";

// Runs against `wrangler dev` with placeholder config from .env.example (never .dev.vars).
export default defineConfig({
  testDir: "test/e2e",
  timeout: 30_000,
  use: { baseURL: "http://127.0.0.1:8788" },
  webServer: {
    command: "npm run build:web && npx wrangler d1 migrations apply DB --local && npx wrangler dev --local --env-file config/smoke.env --port 8788 --ip 127.0.0.1",
    url: "http://127.0.0.1:8788/api/health",
    timeout: 180_000,
    reuseExistingServer: false,
  },
});
