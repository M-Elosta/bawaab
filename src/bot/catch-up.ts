// Catching up after a connect: join requests that came in, or were handled in
// WhatsApp, while the bot was disconnected. Runs after every connect (not only the
// first after a start), one at a time. Approvals, rejections and messages it causes
// still wait for the hold after a connect and their own random times.

export class CatchUp {
  private running = false;
  private readonly run: () => Promise<unknown>;
  private readonly onError: (err: unknown) => void;

  constructor(run: () => Promise<unknown>, onError: (err: unknown) => void = () => undefined) {
    this.run = run;
    this.onError = onError;
  }

  /** Call on every (re)connect. A connect while one is still running is covered by it. */
  async onConnected(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch (err) {
      this.onError(err);
    } finally {
      this.running = false;
    }
  }
}
