/**
 * Gold loader (Node only). The gold file (data/raw/pilot_pack/sample_conversations.jsonl,
 * gitignored) is READ ONLY. Interpretation lives in gold-core.ts so the workerd
 * API runner can share it.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseGold, type GoldConversation } from "./gold-core";

export * from "./gold-core";

export const PILOT_DIR = path.resolve(import.meta.dirname, "..", "data", "raw", "pilot_pack");
export const GOLD_FILE = path.join(PILOT_DIR, "sample_conversations.jsonl");

export function goldAvailable(): boolean {
  return existsSync(GOLD_FILE);
}

export const FIXTURES_DIR = path.resolve(import.meta.dirname, "..", "data", "fixtures");

export function loadGold(file: string = GOLD_FILE): GoldConversation[] {
  return parseGold(readFileSync(file, "utf8"));
}
