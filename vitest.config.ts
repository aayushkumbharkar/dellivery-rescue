import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig, defineProject } from "vitest/config";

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

/*
 * Stage 3 gold-through-the-API (project "eval-api"). workerd has no filesystem, so
 * two Node-side service bindings bridge it, in-process only:
 *  - EVAL_DATA serves the three JSONL inputs read-only (the gold file is gitignored
 *    pilot data: 404 when absent, and the suite skips);
 *  - EVAL_REPORT writes AGGREGATE, PII-free reports to eval-output/ (gitignored),
 *    only under fixed stage3-*.json names.
 */
const ROOT = import.meta.dirname;
const EVAL_INPUTS: Record<string, string> = {
  "/gold": path.join(ROOT, "data", "raw", "pilot_pack", "sample_conversations.jsonl"),
  "/fixtures/smoke": path.join(ROOT, "data", "fixtures", "synthetic_conversations.jsonl"),
  "/fixtures/heldout": path.join(ROOT, "data", "fixtures", "heldout_paraphrases.jsonl"),
};
async function evalData(request: Request): Promise<Response> {
  const file = EVAL_INPUTS[new URL(request.url).pathname];
  if (request.method !== "GET" || !file || !existsSync(file)) return new Response(null, { status: 404 });
  return new Response(readFileSync(file, "utf8"), { headers: { "content-type": "application/x-ndjson" } });
}
async function evalReport(request: Request): Promise<Response> {
  const name = new URL(request.url).pathname.slice(1);
  if (request.method !== "POST" || !/^stage3-[a-z0-9-]+\.json$/.test(name)) return new Response(null, { status: 400 });
  const dir = path.join(ROOT, "eval-output");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), await request.text());
  return new Response(null, { status: 204 });
}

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
