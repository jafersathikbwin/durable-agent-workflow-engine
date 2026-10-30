import type { Leadership, Store } from './store.js';

/**
 * Cluster-wide housekeeping that must run in only one process. Timers do not
 * depend on it: any worker claims them from the task table when they are due.
 */
export class Scheduler {
  private leadership?: Leadership;
  private timer?: NodeJS.Timeout;

  constructor(
    private store: Store,
    private jobs: Array<(now: number) => Promise<void>> = [(now) => store.prune(now)],
    private now: () => number = Date.now,
  ) {}

  get isLeader(): boolean {
    return this.leadership !== undefined;
  }

  async tick(): Promise<void> {
    if (this.leadership && !(await this.leadership.alive())) {
      await this.leadership.release();
      this.leadership = undefined;
    }
    this.leadership ??= await this.store.tryLead('scheduler');
    if (this.leadership) for (const job of this.jobs) await job(this.now());
  }

  start(intervalMs = 5000, onError: (e: Error) => void = console.error): void {
    this.timer = setInterval(() => void this.tick().catch(onError), intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.leadership?.release();
    this.leadership = undefined;
  }
}
