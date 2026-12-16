// The one waiting reconnect after the WhatsApp connection closes. Only one can wait
// at a time: scheduling a new one, or a manual reconnect, unlink or stop, cancels it,
// so two connections never open side by side (WhatsApp would close one as "replaced").

type Handle = unknown;

export interface TimerFns {
  set(fn: () => void, ms: number): Handle;
  clear(handle: Handle): void;
}

const realTimers: TimerFns = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ReconnectTimer {
  private handle: Handle | undefined;
  private readonly timers: TimerFns;

  constructor(timers: TimerFns = realTimers) {
    this.timers = timers;
  }

  /** Run `fn` after `ms`, replacing any reconnect still waiting. */
  schedule(ms: number, fn: () => void): void {
    this.cancel();
    const handle = this.timers.set(() => {
      if (this.handle !== handle) return; // cancelled or replaced meanwhile
      this.handle = undefined;
      fn();
    }, ms);
    this.handle = handle;
  }

  /** Drop the waiting reconnect, if any. */
  cancel(): void {
    if (this.handle === undefined) return;
    this.timers.clear(this.handle);
    this.handle = undefined;
  }

  /** Is a reconnect waiting? */
  pending(): boolean {
    return this.handle !== undefined;
  }
}
