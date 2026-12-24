/**
 * LIVE sandbox suite (Stage 2 §10). Opt-in only: `npm run test:live`.
 * Runs in workerd so the real D1 ledger and TmsKeyGate DO are exercised.
 *
 * The sandbox key is read IN-PROCESS from the gitignored .dev.vars.stage2
 * (created by scripts/live/create-sandbox-tenant.mjs) and handed to miniflare
 * as a binding. It is never printed; errors name the missing variable only.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

function readLiveVars(file: string): Record<string, string> {
  if (!existsSync(file)) throw new Error(`${file} not found: run node scripts/live/create-sandbox-tenant.mjs first`);
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  for (const k of ["TMS_API_KEY", "TMS_BASE_URL", "TMS_TENANT_ID"]) if (!out[k]) throw new Error(`${file} is missing ${k}`);
  return out;
}

export default defineConfig(async () => {
  const live = readLiveVars(path.join(import.meta.dirname, ".dev.vars.stage2"));
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./test/workers/wrangler.test.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            LIVE_TMS_API_KEY: live.TMS_API_KEY!,
            LIVE_TMS_BASE_URL: live.TMS_BASE_URL!,
            LIVE_TMS_TENANT_ID: live.TMS_TENANT_ID!,
            // Local-only fake keys (the live suite stores nothing outside local D1).
            DATA_ENCRYPTION_KEY: "dGVzdC1kYXRhLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            CREDENTIAL_ENCRYPTION_KEY: "dGVzdC1jcmVkLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            IDENTITY_HMAC_KEY: "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            CHAT_LINK_SECRET: "dGVzdC1saW5rLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
          },
        },
      }),
    ],
    test: {
      name: "live",
      include: ["test/live/**/*.live.test.ts"],
      setupFiles: ["./test/workers/apply-migrations.ts"],
      testTimeout: 20 * 60_000,
      hookTimeout: 5 * 60_000,
      fileParallelism: false,
      sequence: { concurrent: false },
    },
  };
});
