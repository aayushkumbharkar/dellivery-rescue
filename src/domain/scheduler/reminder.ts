/**
 * No-reply policy (kickoff: "One reminder. Then it comes to my team. We don't spam.").
 * Pure decision function, driven by a durable timer (Durable Object alarm) and
 * testable with a fake clock. Suppression is checked AT FIRE TIME so an opt-out
 * racing the reminder always wins.
 */
import type { BrandConfig } from "../../shared/contracts/brand";

export interface ReminderState {
  openedAt: number;
  lastInboundAt: number | null;
  reminderSentAt: number | null;
  escalatedAt: number | null;
  closed: boolean;
}

export type ReminderDecision =
  | { kind: "wait"; dueAt: number }
  | { kind: "send_reminder" }
  | { kind: "escalate" }
  | { kind: "suppressed" }
  | { kind: "none" };

const MIN = 60_000;

export function decideReminderTimer(
  s: ReminderState,
  now: number,
  cfg: Pick<BrandConfig, "reminderDelayMinutes" | "escalateAfterReminderMinutes">,
  suppressed: boolean,
): ReminderDecision {
  if (s.closed || s.lastInboundAt !== null || s.escalatedAt !== null) return { kind: "none" };
  if (suppressed) return { kind: "suppressed" };
  if (s.reminderSentAt === null) {
    const due = s.openedAt + cfg.reminderDelayMinutes * MIN;
    return now >= due ? { kind: "send_reminder" } : { kind: "wait", dueAt: due };
  }
  const due = s.reminderSentAt + cfg.escalateAfterReminderMinutes * MIN;
  return now >= due ? { kind: "escalate" } : { kind: "wait", dueAt: due };
}
