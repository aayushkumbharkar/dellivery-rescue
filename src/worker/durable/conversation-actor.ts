/**
 * ConversationActor — one instance per conversation (idFromName(conversationId)).
 *
 * Coordinates only:
 *  - holds the takeover epoch, which invalidates agent replies that began before a
 *    takeover (the turn lease itself is a fenced D1 lease on the conversation row,
 *    see conversations/service.ts and db/commit-guard.ts);
 *  - owns the conversation's durable timer (one alarm: reminder, then Ops escalation).
 *
 * D1 remains the source of truth: messages, state, the lease and `reminder_jobs` live
 * there, and every timer effect is a fenced, conditional D1 transaction (processTimer).
 * This object stores only the lock epoch and the next timer, so a duplicate or replayed
 * alarm cannot send a second reminder, and an alarm lost in a restart is re-armed by
 * the cron sweep (ensureTimer).
 */
import { DurableObject } from "cloudflare:workers";
import { createLogger } from "../../domain/logging/logger";
import { TurnLock, type TurnLockState, type TurnToken } from "../../domain/conversation/turn-lock";
import { systemClock } from "../../domain/time/ist";
import { processTimer, type TimerOutcome } from "../conversations/service";
import type { AppEnv } from "../env";

const LOCK_KEY = "turn_lock";
const TIMER_KEY = "timer";
/** When a turn holds the D1 lease, the alarm retries shortly instead of racing it. */
export const ALARM_BUSY_RETRY_MS = 5_000;

export interface TimerMeta {
  tenantId: string;
  conversationId: string;
}

export interface TimerState {
  kind: "reminder" | "escalation";
  dueAt: number;
  firedAt: number | null;
  meta?: TimerMeta;
  /** "done:<result>" once the conversation needs no further timer. */
  result?: string;
}

export class ConversationActor extends DurableObject<AppEnv> {
  private lock = new TurnLock();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get<TurnLockState>(LOCK_KEY);
      if (s) this.lock = new TurnLock(s);
    });
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put(LOCK_KEY, this.lock.state);
  }

  // ------------------------------------------------------------ takeover epoch

  /** Takeover epoch token for an agent turn; null while a human has taken over. */
  async beginAgentTurn(): Promise<TurnToken | null> {
    return this.lock.beginAgentTurn();
  }

  /** Must be checked immediately before an agent message is persisted. */
  async canAgentSend(token: TurnToken | null): Promise<boolean> {
    return token !== null && this.lock.canAgentSend(token);
  }

  async takeover(operatorId: string): Promise<{ epoch: number }> {
    this.lock.takeover(operatorId, Date.now());
    await this.persist();
    return { epoch: this.lock.state.epoch };
  }

  async release(operatorId: string): Promise<boolean> {
    const ok = this.lock.release(operatorId, Date.now());
    if (ok) await this.persist();
    return ok;
  }

  async lockState(): Promise<TurnLockState> {
    return this.lock.state;
  }

  // ------------------------------------------------------------ timers

  /**
   * Records the next timer. `arm: false` (fake-clock tests and the gold API eval) records it
   * without a real alarm; the test drives it with runTimer at its own clock.
   */
  async scheduleTimer(kind: TimerState["kind"], dueAt: number, meta?: TimerMeta, opts: { arm?: boolean } = {}): Promise<void> {
    await this.ctx.storage.put<TimerState>(TIMER_KEY, meta ? { kind, dueAt, firedAt: null, meta } : { kind, dueAt, firedAt: null });
    if (opts.arm !== false) await this.ctx.storage.setAlarm(dueAt);
  }

  async cancelTimer(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete(TIMER_KEY);
  }

  async timerState(): Promise<TimerState | null> {
    return (await this.ctx.storage.get<TimerState>(TIMER_KEY)) ?? null;
  }

  /**
   * Alarm recovery (cron sweep): D1 says a job is overdue, so make sure an alarm exists.
   * Safe to call repeatedly; the D1 claims make the eventual firing at-most-once.
   */
  async ensureTimer(tenantId: string, conversationId: string): Promise<boolean> {
    const t = await this.ctx.storage.get<TimerState>(TIMER_KEY);
    if (!t || !t.meta) await this.ctx.storage.put<TimerState>(TIMER_KEY, { kind: t?.kind ?? "reminder", dueAt: Date.now(), firedAt: null, meta: { tenantId, conversationId } });
    if ((await this.ctx.storage.getAlarm()) !== null) return false;
    await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  /**
   * Runs the stored timer at `now` (default: wall clock). processTimer takes the fenced
   * D1 turn lease itself; "busy" means a turn holds it. Used by alarm() and, with a fake
   * clock, by tests and the gold API eval.
   */
  async runTimer(now?: number, opts: { arm?: boolean } = {}): Promise<TimerOutcome | { kind: "no_timer" }> {
    const t = await this.ctx.storage.get<TimerState>(TIMER_KEY);
    if (!t?.meta) return { kind: "no_timer" };
    const clock = now === undefined ? systemClock : { now: () => now };
    const out = await processTimer(this.env, { clock, armTimers: opts.arm !== false }, t.meta.tenantId, t.meta.conversationId);
    if (out.kind === "wait") {
      await this.ctx.storage.put<TimerState>(TIMER_KEY, { kind: out.timerKind, dueAt: out.dueAt, firedAt: null, meta: t.meta });
      if (opts.arm !== false) await this.ctx.storage.setAlarm(out.dueAt);
    } else if (out.kind === "done") {
      await this.ctx.storage.put<TimerState>(TIMER_KEY, { ...t, firedAt: clock.now(), result: `done:${out.result}` });
    }
    return out;
  }

  override async alarm(): Promise<void> {
    const t = await this.ctx.storage.get<TimerState>(TIMER_KEY);
    if (!t || t.firedAt !== null) return; // idempotent: an alarm retry never fires twice
    if (!t.meta) {
      // Coordination-only timer (no conversation attached): record that it fired.
      await this.ctx.storage.put<TimerState>(TIMER_KEY, { ...t, firedAt: Date.now() });
      return;
    }
    try {
      const out = await this.runTimer();
      if (out.kind === "busy") await this.ctx.storage.setAlarm(Date.now() + ALARM_BUSY_RETRY_MS);
    } catch (e) {
      // Names only. D1 still holds the job; the cron sweep re-arms it.
      createLogger(undefined, { base: { component: "conversation_actor" } }).error("timer_failed", { error: e instanceof Error ? e.name : "unknown" });
      throw e; // let the runtime retry the alarm (bounded); every effect is a conditional D1 claim
    }
  }
}
