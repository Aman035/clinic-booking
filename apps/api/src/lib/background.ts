/**
 * Work that runs after a response has been sent (publishing events, offering a freed seat to the
 * waitlist). Tracked so graceful shutdown can let it finish before closing the database pool,
 * instead of cutting it off mid-transaction.
 */
export class Background {
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly onError: (err: unknown) => void) {}

  run(task: () => Promise<unknown>): void {
    const p = task()
      .catch(this.onError)
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** Resolves once everything started so far (and anything it starts) has finished. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}
