/**
 * Stage 4 real-model gate (opt-in): `npm run eval:llm`.
 * Runs a smoke request, the held-out paraphrases and the gold conversations through the
 * actual evaluator API (workerd + local D1 + DOs + fake TMS) with the real
 * CloudflareWorkersAIProvider (@cf/zai-org/glm-4.7-flash).
 *
 * The AI binding is a remote binding (test/eval-llm/wrangler.llm.jsonc): only inference
 * runs on Cloudflare, through the developer's Wrangler login. No API key is read and
 * .dev.vars is never loaded. No TMS credential is used: the TMS is the fake one.
 *
 * LLM_EVAL_MODEL selects the candidate (default GLM-4.7-Flash). LLM_EVAL_SCOPE: latency = smoke + 12
 * synthetic calls in one session (not cumulative). Otherwise cumulative: smoke = one request; heldout = + the 8
 * held-out paraphrases; sample = + the gold sample (3 replays); full (default) = + 300 gold
 * x 3 clocks with the mock baseline alongside.
 */
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { evalBridge } from "./test/support/eval-bridge";

process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

const SCOPES = ["smoke", "latency", "heldout", "sample", "full"] as const;
/** Candidate models this gate may evaluate (each verified in official docs first; see docs/stage-4-decisions.md). */
const MODELS = ["@cf/zai-org/glm-4.7-flash", "@cf/meta/llama-3.1-8b-instruct", "@cf/ibm-granite/granite-4.0-h-micro"] as const;

export default defineConfig(async () => {
  const root = import.meta.dirname;
  const scope = SCOPES.find((s) => s === process.env.LLM_EVAL_SCOPE) ?? "full";
  if (process.env.LLM_EVAL_MODEL && !MODELS.some((m) => m === process.env.LLM_EVAL_MODEL)) throw new Error(`LLM_EVAL_MODEL must be one of ${MODELS.join(", ")}`);
  const model = MODELS.find((m) => m === process.env.LLM_EVAL_MODEL) ?? MODELS[0];
  const migrations = await readD1Migrations(path.join(root, "migrations"));
  const { evalData, evalReport } = evalBridge(root, "stage4");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./test/eval-llm/wrangler.llm.jsonc" },
        remoteBindings: true,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            LLM_EVAL_SCOPE: scope,
            LLM_EVAL_MODEL: model,
            LLM_EVAL_LATENCY_CALLS: process.env.LLM_EVAL_LATENCY_CALLS ?? "13",
            DATA_ENCRYPTION_KEY: "dGVzdC1kYXRhLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            CREDENTIAL_ENCRYPTION_KEY: "dGVzdC1jcmVkLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            IDENTITY_HMAC_KEY: "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
            CHAT_LINK_SECRET: "dGVzdC1saW5rLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=",
          },
          serviceBindings: { EVAL_DATA: evalData, EVAL_REPORT: evalReport },
        },
      }),
    ],
    test: {
      name: "eval-llm",
      include: ["test/eval-llm/**/*.eval-llm.test.ts"],
      setupFiles: ["./test/workers/apply-migrations.ts"],
      testTimeout: 4 * 60 * 60_000,
      fileParallelism: false,
      sequence: { concurrent: false },
    },
  };
});
