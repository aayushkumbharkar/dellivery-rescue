/**
 * ConversationActor — one instance per conversation (idFromName(conversationId)).
 *
 * Coordinates only:
 *  - serializes customer turns, operator takeover and reminder firing
 *    (a DO processes one event at a time between awaits; the turn epoch
 *    invalidates agent replies that began before a takeover);
 *  - owns the conversation's durable timer (one alarm: reminder, then Ops escalation).
 * D1 remains the source of truth for messages, actions, state and reminder_jobs;
 * this object stores only the lock epoch and the next timer.
 *
 * Stage 1: the alarm records that it fired and does not message anyone. Stage 3
 * wires it to decideReminderTimer() + suppression + the outbound channel.
 */
import { DurableObject } from "cloudflare:workers";
import { TurnLock, type TurnLockState, type TurnToken } from "../../domain/conversation/turn-lock";
import type { AppEnv } from "../env";

const LOCK_KEY = "turn_lock";
const TIMER_KEY = "timer";

export interface TimerState {
  kind: "reminder" | "escalation";
  dueAt: number;
  firedAt: number | null;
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

  async beginAgentTurn(): Promise<TurnToken | null> {
    return this.lock.beginAgentTurn();
  }

  /** Must be checked immediately before an agent message is sent. */
  async canAgentSend(token: TurnToken): Promise<boolean> {
    return this.lock.canAgentSend(token);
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

  async scheduleTimer(kind: TimerState["kind"], dueAt: number): Promise<void> {
    await this.ctx.storage.put<TimerState>(TIMER_KEY, { kind, dueAt, firedAt: null });
    await this.ctx.storage.setAlarm(dueAt);
  }

  async cancelTimer(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete(TIMER_KEY);
  }

  async timerState(): Promise<TimerState | null> {
    return (await this.ctx.storage.get<TimerState>(TIMER_KEY)) ?? null;
  }

  override async alarm(): Promise<void> {
    const t = await this.ctx.storage.get<TimerState>(TIMER_KEY);
    if (!t || t.firedAt !== null) return; // idempotent: an alarm retry never fires twice
    await this.ctx.storage.put<TimerState>(TIMER_KEY, { ...t, firedAt: Date.now() });
  }
}
