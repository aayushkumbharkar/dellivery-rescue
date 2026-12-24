import type { AppEnv } from "../../src/worker/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** eval-api project only (vitest.config.ts): Node-side bridges for gold input and aggregate reports. */
      EVAL_DATA?: Fetcher;
      EVAL_REPORT?: Fetcher;
    }
  }
}
