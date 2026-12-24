/**
 * Local runtime measurement (CPU proxy). Runs in Node/V8 on the dev machine, which
 * approximates — but is NOT — Workers CPU time (Free plan: 10 ms CPU per request).
 * Measures the pure per-turn pipeline: extraction + gateway(mock) + policy + engine
 * (+ in-process FakeTms for confirmation turns). Network/D1 time is excluded by design.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { extractSensitive } from "../../src/domain/privacy/extract";
import { FIXTURES_DIR, loadGold } from "../../eval/gold";
import { runConversation } from "../../eval/runner";

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 1000) / 1000;
};

it("per-conversation and per-extraction timings", async () => {
  const convs = loadGold(path.join(FIXTURES_DIR, "synthetic_conversations.jsonl")).filter((c) => c.customer_turns.length > 0);
  const start = Date.parse("2026-12-23T10:00:00+05:30");
  for (const c of convs) await runConversation(c, start); // warm-up (JIT)

  const convMs: number[] = [];
  const perTurnMs: number[] = [];
  for (let i = 0; i < 30; i++) {
    for (const c of convs) {
      const t0 = performance.now();
      await runConversation(c, start);
      const dt = performance.now() - t0;
      convMs.push(dt);
      perTurnMs.push(dt / c.customer_turns.length);
    }
  }
  const addr = "The address is wrong. It is Flat 4, Synth Lane, Block 2, near Test Gate, pincode 110099";
  const exMs: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t0 = performance.now();
    extractSensitive(addr, { awaitingField: null, knownValues: { name: "Evaltest Customerone", phone: "9000000001", city: "Testpur" } });
    exMs.push(performance.now() - t0);
  }
  const report = {
    note: "Node/V8 wall time on the dev machine; a proxy for Workers CPU, excludes network and D1.",
    node: process.version,
    conversation_ms: { n: convMs.length, p50: pct(convMs, 50), p95: pct(convMs, 95), max: pct(convMs, 100) },
    per_turn_ms: { p50: pct(perTurnMs, 50), p95: pct(perTurnMs, 95), max: pct(perTurnMs, 100) },
    extraction_ms: { n: exMs.length, p50: pct(exMs, 50), p95: pct(exMs, 95), max: pct(exMs, 100) },
  };
  const dir = path.resolve(import.meta.dirname, "..", "..", "eval-output");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "stage1-measure.json"), JSON.stringify(report, null, 2));
  expect(report.per_turn_ms.p95).toBeLessThan(10);
});
