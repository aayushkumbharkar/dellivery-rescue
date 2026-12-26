/** Argument and key checks of scripts/provision-operator.mjs; it exits before wrangler is started. */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const KEY = "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA="; // obviously fake
const run = (args: string[], key: string | undefined = KEY) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.IDENTITY_HMAC_KEY;
  if (key !== undefined) env.IDENTITY_HMAC_KEY = key;
  return spawnSync(process.execPath, ["scripts/provision-operator.mjs", ...args], { env, encoding: "utf8" });
};
const ok = ["--tenant", "tnt_synth_a", "--email", "a@ops.test", "--name", "Synthetic", "--role", "ops_lead"];

describe("provision-operator script", () => {
  it("refuses a missing key and bad arguments, naming them and printing no access key", () => {
    for (const [args, key, needle] of [
      [ok, "", "IDENTITY_HMAC_KEY"],
      [ok, "c2hvcnQ=", "IDENTITY_HMAC_KEY"],
      [ok.slice(2), KEY, "--tenant"],
      [[...ok.slice(0, -1), "root"], KEY, "--role"],
      [[...ok, "--force"], KEY, "--force"],
    ] as const) {
      const r = run([...args], key);
      expect(r.status, needle).toBe(2);
      expect(r.stderr).toContain(needle);
      expect(r.stdout + r.stderr).not.toContain("drk_");
    }
  });
});
