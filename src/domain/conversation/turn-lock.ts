/**
 * Human-takeover lock with epochs. Lives inside the per-conversation Durable
 * Object, so takeover and agent turns are serialized. Any takeover or release
 * bumps the epoch, invalidating agent turns that began earlier.
 */
export interface TurnToken {
  epoch: number;
}

export interface TurnLockState {
  epoch: number;
  takeover: { operatorId: string; at: number } | null;
}

export class TurnLock {
  private s: TurnLockState;
  constructor(state?: TurnLockState) {
    this.s = state ? { ...state } : { epoch: 0, takeover: null };
  }
  get state(): TurnLockState {
    return { ...this.s };
  }
  get takenOverBy(): string | null {
    return this.s.takeover?.operatorId ?? null;
  }
  beginAgentTurn(): TurnToken | null {
    return this.s.takeover ? null : { epoch: this.s.epoch };
  }
  canAgentSend(token: TurnToken): boolean {
    return this.s.takeover === null && token.epoch === this.s.epoch;
  }
  takeover(operatorId: string, at: number): void {
    this.s = { epoch: this.s.epoch + 1, takeover: { operatorId, at } };
  }
  release(operatorId: string, _at: number): boolean {
    if (!this.s.takeover || this.s.takeover.operatorId !== operatorId) return false;
    this.s = { epoch: this.s.epoch + 1, takeover: null };
    return true;
  }
}
