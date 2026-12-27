#!/usr/bin/env node
/**
 * Creates an Ops console operator in an EXISTING tenant and prints the access key ONCE.
 *
 *   IDENTITY_HMAC_KEY=<the Worker's value> npm run operator:provision -- \
 *     --tenant <id> --email <address> --name <display name> --role ops_agent|ops_lead|admin
 *
 * Writes the LOCAL D1 unless --remote is given. --persist-to <dir> and --config <file> are passed
 * to wrangler. The key is read from the environment only; this script opens no env file.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { b64ToBytes, hmacSha256Hex } from "../src/domain/privacy/crypto.ts";
import { inlineSql, operatorRecords } from "../src/worker/console/provisioning.ts";

const stop = (message) => {
  console.error(message);
  process.exit(2);
};

let args;
try {
  args = parseArgs({
    options: {
      tenant: { type: "string" },
      email: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      remote: { type: "boolean", default: false },
      "persist-to": { type: "string" },
      config: { type: "string" },
    },
  }).values;
} catch (e) {
  stop(e.message);
}

const rules = {
  tenant: (v) => /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(v),
  email: (v) => v.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(v),
  name: (v) => v.trim().length > 0 && v.length <= 80 && !/\p{Cc}/u.test(v),
  role: (v) => ["ops_agent", "ops_lead", "admin"].includes(v),
};
const bad = Object.entries(rules).filter(([k, ok]) => !args[k] || !ok(args[k]));
if (bad.length) stop(`Missing or invalid: ${bad.map(([k]) => `--${k}`).join(", ")}`);

const key = process.env.IDENTITY_HMAC_KEY ?? "";
let keyBytes = 0;
try {
  keyBytes = b64ToBytes(key).length;
} catch {
  // reported below, without the value
}
if (keyBytes !== 32) stop("IDENTITY_HMAC_KEY must be set in the environment (base64, 32 bytes, the Worker's value)");

const made = await operatorRecords(hmacSha256Hex, key, { tenantId: args.tenant, email: args.email, displayName: args.name.trim(), role: args.role, now: Date.now() });

// The file holds hashes only, never the access key.
const dir = mkdtempSync(path.join(tmpdir(), "dr-operator-"));
let status;
try {
  const file = path.join(dir, "operator.sql");
  writeFileSync(file, made.statements.map((s) => `${inlineSql(s)};\n`).join(""), { mode: 0o600 });
  // wrangler's own entry file, run by Node: `npx` cannot be started without a shell on Windows.
  const wrangler = [path.resolve("node_modules/wrangler/bin/wrangler.js"), "d1", "execute", "DB", args.remote ? "--remote" : "--local", "--yes", "--file", file];
  for (const flag of ["persist-to", "config"]) if (args[flag]) wrangler.push(`--${flag}`, args[flag]);
  status = spawnSync(process.execPath, wrangler, { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, CI: "1" } }).status;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (status !== 0) {
  console.error("Nothing was provisioned. Check that migrations are applied, the tenant exists and the email is not already in use.");
  process.exit(1);
}
console.log(`Operator ${made.userId} created (${args.remote ? "remote" : "local"} D1, role ${args.role}).`);
console.log("Access key (shown once; store it now):");
console.log(made.accessKey);
