import type { AppEnv } from "../../src/worker/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** eval-api project only (vitest.config.ts): Node-side bridges for gold input and aggregate reports. */
      EVAL_DATA?: Fetcher;
      EVAL_REPORT?: Fetcher;
      /** eval-llm project only (vitest.llm.config.ts): how much of the real-model gate to run. */
      LLM_EVAL_SCOPE?: "smoke" | "latency" | "heldout" | "sample" | "full";
      LLM_EVAL_MODEL?: string;
      LLM_EVAL_LATENCY_CALLS?: string;
    }
  }
}
