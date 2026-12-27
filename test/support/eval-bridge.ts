/**
 * Node-side service bindings for the workerd eval suites (workerd has no filesystem).
 * In-process only:
 *  - evalData serves the three JSONL inputs read-only (the gold file is gitignored pilot
 *    data: 404 when absent, and the suites skip);
 *  - evalReport writes AGGREGATE, PII-free reports to eval-output/ (gitignored), only
 *    under fixed `<prefix>-*.json` names.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function evalBridge(root: string, reportPrefix: "stage3" | "stage4") {
  const inputs: Record<string, string> = {
    "/gold": path.join(root, "data", "raw", "pilot_pack", "sample_conversations.jsonl"),
    "/fixtures/smoke": path.join(root, "data", "fixtures", "synthetic_conversations.jsonl"),
    "/fixtures/heldout": path.join(root, "data", "fixtures", "heldout_paraphrases.jsonl"),
  };
  const namePattern = new RegExp(`^${reportPrefix}-[a-z0-9-]+\\.json$`);
  return {
    async evalData(request: Request): Promise<Response> {
      const file = inputs[new URL(request.url).pathname];
      if (request.method !== "GET" || !file || !existsSync(file)) return new Response(null, { status: 404 });
      return new Response(readFileSync(file, "utf8"), { headers: { "content-type": "application/x-ndjson" } });
    },
    async evalReport(request: Request): Promise<Response> {
      const name = new URL(request.url).pathname.slice(1);
      if (request.method !== "POST" || !namePattern.test(name)) return new Response(null, { status: 400 });
      const dir = path.join(root, "eval-output");
      mkdirSync(dir, { recursive: true });
      // EVAL_REPORT_TAG: runs split by clock (separate processes) must not overwrite each other's report.
      const tag = /^[a-z0-9]{1,12}$/.test(process.env.EVAL_REPORT_TAG ?? "") ? `-${process.env.EVAL_REPORT_TAG}` : "";
      writeFileSync(path.join(dir, name.replace(/\.json$/, `${tag}.json`)), await request.text());
      return new Response(null, { status: 204 });
    },
  };
}
