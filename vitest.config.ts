import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig, defineProject } from "vitest/config";

// Never let Wrangler fall back to .env files for the test Worker.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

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
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  // Deterministic, obviously fake test secrets (base64 of 32 bytes).
                  DATA_ENCRYPTION_KEY: "dGVzdC1kYXRhLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
                  CREDENTIAL_ENCRYPTION_KEY: "dGVzdC1jcmVkLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
                  IDENTITY_HMAC_KEY: "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
                  CHAT_LINK_SECRET: "dGVzdC1saW5rLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
                  WEBHOOK_SECRET: "dGVzdC13ZWJoLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
                },
              },
            }),
          ],
          test: {
            name: "workers",
            include: ["test/workers/**/*.test.ts"],
            setupFiles: ["./test/workers/apply-migrations.ts"],
          },
        }),
      ],
    },
  };
});
