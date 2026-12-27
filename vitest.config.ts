import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig, defineProject } from "vitest/config";
import { evalBridge } from "./test/support/eval-bridge";

// Never let Wrangler fall back to .env files for the test Worker.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

// Deterministic, obviously fake test secrets (base64 of 32 bytes).
const FAKE_SECRETS = {
  DATA_ENCRYPTION_KEY: "dGVzdC1kYXRhLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
  CREDENTIAL_ENCRYPTION_KEY: "dGVzdC1jcmVkLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
  IDENTITY_HMAC_KEY: "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
  CHAT_LINK_SECRET: "dGVzdC1saW5rLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
  WEBHOOK_SECRET: "dGVzdC13ZWJoLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
  OPERATOR_SESSION_SECRET: "dGVzdC1vcHMtc2Vzc2lvbi0wMDAwMDAwMDAwMDAwMDA=",
};

// Stage 3 gold-through-the-API (project "eval-api"): Node-side data/report bridge (test/support/eval-bridge.ts).
const { evalData, evalReport } = evalBridge(import.meta.dirname, "stage3");

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    test: {
      projects: [
        defineProject({
          test: {
            name: "unit",
            environment: "node",
            include: ["test/unit/**/*.test.ts"],
          },
        }),
        defineProject({
          test: {
            name: "eval",
            environment: "node",
            include: ["test/eval/**/*.eval.test.ts"],
            testTimeout: 120_000,
          },
        }),
        defineProject({
          plugins: [
            cloudflareTest({
              // Test-only Wrangler config in its own directory so the root
              // .dev.vars (which holds the sandbox key) is never loaded.
              wrangler: { configPath: "./test/workers/wrangler.test.jsonc" },
              miniflare: {
                bindings: { TEST_MIGRATIONS: migrations, ...FAKE_SECRETS },
              },
            }),
          ],
          test: {
            name: "workers",
            include: ["test/workers/**/*.test.ts"],
            setupFiles: ["./test/workers/apply-migrations.ts"],
          },
        }),
        defineProject({
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./test/workers/wrangler.test.jsonc" },
              miniflare: {
                bindings: { TEST_MIGRATIONS: migrations, ...FAKE_SECRETS },
                serviceBindings: { EVAL_DATA: evalData, EVAL_REPORT: evalReport },
              },
            }),
          ],
          test: {
            name: "eval-api",
            include: ["test/eval-api/**/*.eval-api.test.ts"],
            setupFiles: ["./test/workers/apply-migrations.ts"],
            testTimeout: 900_000,
          },
        }),
      ],
    },
  };
});
