#!/usr/bin/env node
/**
 * Creates ONE isolated TMS sandbox tenant for Stage 2 live tests and stores its
 * key in the gitignored .dev.vars.stage2. Prints the tenant id and seeded NDR
 * count only, never the key. Refuses to run if the file already exists, so
 * re-running cannot create tenants by accident.
 *
 *   node scripts/live/create-sandbox-tenant.mjs [--name dr-stage2-live]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const OUT = ".dev.vars.stage2";
const args = process.argv.slice(2);
const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : "dr-stage2-live";

if (existsSync(OUT)) {
  console.error(`${OUT} already exists; not creating another tenant.`);
  process.exit(2);
}
try {
  execFileSync("git", ["check-ignore", "-q", OUT], { stdio: "ignore" });
} catch {
  console.error(`${OUT} is not gitignored; refusing to write a key there.`);
  process.exit(2);
}

// The base URL is public configuration (wrangler.jsonc vars).
const wr = readFileSync("wrangler.jsonc", "utf8");
const base = /"TMS_BASE_URL"\s*:\s*"([^"]+)"/.exec(wr)?.[1];
if (!base || !base.startsWith("https://")) {
  console.error("TMS_BASE_URL not found in wrangler.jsonc");
  process.exit(2);
}

const res = await fetch(`${base}/v1/sandbox/tenants`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify({ name }),
});
const json = await res.json().catch(() => null);
if (!res.ok || !json || typeof json.api_key !== "string" || typeof json.tenant_id !== "string") {
  console.error(`tenant creation failed: HTTP ${res.status} ${json?.error?.code ?? ""}`);
  process.exit(1);
}
writeFileSync(OUT, `# Stage 2 live sandbox tenant (gitignored). Never print or commit.\nTMS_TENANT_ID=${json.tenant_id}\nTMS_API_KEY=${json.api_key}\nTMS_BASE_URL=${base}\n`, { encoding: "utf8", mode: 0o600 });
console.log(JSON.stringify({ tenant_id: json.tenant_id, ndr_events: json.ndr_events, stored_in: OUT }));
