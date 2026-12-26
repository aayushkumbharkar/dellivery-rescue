#!/usr/bin/env node
/**
 * Validates a local env file BY NAME. Never prints, logs or returns a value.
 *
 *   node scripts/check-env.mjs                       # checks .dev.vars (what `wrangler dev` loads)
 *   node scripts/check-env.mjs --file config/smoke.env
 *   node scripts/check-env.mjs --profile live        # TMS key required (live sandbox tests)
 *   node scripts/check-env.mjs --init-missing        # generate MISSING/placeholder local keys once
 *
 * --init-missing writes random base64 32-byte keys for the four local secrets
 * that are missing or still placeholders, into the same (gitignored) file, and
 * prints only their NAMES. Existing valid values are never changed, so local
 * ciphertext stays readable across restarts. It refuses to touch a tracked file.
 *
 * Exit code: 0 = all required names valid, 1 = problems (names listed).
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const file = opt("--file", ".dev.vars");
const profile = opt("--profile", "dev"); // dev | live | smoke

const isB64Key32 = (v) => {
  try {
    return /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32;
  } catch {
    return false;
  }
};
const isPlaceholder = (v) => /^(replace-|changeme|todo|xxx)/i.test(v) || v === "";
const isHttpsUrl = (v) => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};

/** name -> { required(profile), check(value) -> boolean, generate? } */
const SPEC = {
  DATA_ENCRYPTION_KEY: { required: () => true, check: isB64Key32, generate: true },
  CREDENTIAL_ENCRYPTION_KEY: { required: () => true, check: isB64Key32, generate: true },
  IDENTITY_HMAC_KEY: { required: () => true, check: isB64Key32, generate: true },
  CHAT_LINK_SECRET: { required: () => true, check: isB64Key32, generate: true },
  WEBHOOK_SECRET: { required: () => false, check: isB64Key32, generate: true },
  OPERATOR_SESSION_SECRET: { required: () => false, check: isB64Key32, generate: true },
  TMS_API_KEY: { required: (p) => p === "live", check: (v) => v.length >= 16 && !isPlaceholder(v) },
  TMS_BASE_URL: { required: (p) => p === "live", check: isHttpsUrl },
  // R4 (Stage 3): explicit tenant ids, never derived from a key. Same rule as src/worker/config/tenants.ts.
  TMS_TENANT_ID: { required: (p) => p === "live", check: (v) => /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(v) },
  EVAL_TENANT_ID: { required: () => false, check: (v) => /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(v) },
  CREDENTIAL_KEY_VERSION: { required: () => false, check: (v) => /^[1-9]\d*$/.test(v) },
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: { required: () => false, check: isB64Key32 },
  ANTHROPIC_API_KEY: { required: () => false, check: (v) => v.length > 0 },
};

function parse(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out.set(m[1], v);
  }
  return out;
}

function isTracked(path) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", path], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const exists = existsSync(file);
const text = exists ? readFileSync(file, "utf8") : "";
const vars = parse(text);

if (flag("--init-missing")) {
  if (isTracked(file)) {
    console.error(`refusing: ${file} is tracked by git`);
    process.exit(2);
  }
  let next = text;
  const generated = [];
  for (const [name, s] of Object.entries(SPEC)) {
    if (!s.generate) continue;
    const v = vars.get(name);
    if (v !== undefined && s.check(v)) continue; // keep valid keys: never rotate silently
    const key = randomBytes(32).toString("base64");
    if (v !== undefined) next = next.replace(new RegExp(`^(\\s*(?:export\\s+)?${name}\\s*=).*$`, "m"), `$1${key}`);
    else next += `${next.length && !next.endsWith("\n") ? "\n" : ""}${name}=${key}\n`;
    vars.set(name, key);
    generated.push(name);
  }
  if (generated.length) writeFileSync(file, next, { encoding: "utf8", mode: 0o600 });
  console.log(`generated (names only): ${generated.join(", ") || "none"}`);
}

const rows = [];
let bad = 0;
for (const [name, s] of Object.entries(SPEC)) {
  const v = vars.get(name);
  const req = s.required(profile);
  let state;
  if (v === undefined || v === "") state = "missing";
  else if (isPlaceholder(v)) state = "placeholder";
  else state = s.check(v) ? "ok" : "invalid";
  if (req && state !== "ok") bad++;
  rows.push(`${req ? "required" : "optional"}  ${state.padEnd(11)} ${name}`);
}
console.log(`env file: ${file}${exists ? "" : " (not found)"}  profile: ${profile}`);
for (const r of rows) console.log(`  ${r}`);
const unknown = [...vars.keys()].filter((k) => !(k in SPEC) && !["APP_ENV", "EVAL_API_ENABLED", "LLM_PROVIDER", "LLM_MODEL", "TMS_RATE_LIMIT_PER_MINUTE"].includes(k));
if (unknown.length) console.log(`  other names present: ${unknown.join(", ")}`);
if (bad) {
  console.log(`${bad} required name(s) missing or invalid.${profile !== "live" ? " Run with --init-missing to generate local keys." : ""}`);
  process.exit(1);
}
console.log("all required names valid");
