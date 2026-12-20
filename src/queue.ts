export type Wake = {
  deliveryId: string;
  conversationId: string;
  prompt: string;
  payload: unknown;
  /** Set per machine in the agent's settings in Repliqo; unset = the runner's default. */
  model?: string;
  effort?: string;
  /**
   * Fix mode (CLI 0.3+): the machine's owner asked for a code change in a note
   * and let this machine open pull requests. Its prompt replaces `prompt`.
   */
  fix?: { prompt: string };
};

/**
 * One run per conversation, at most `maxRuns` at once. A conversation keeps only
 * its newest pending wake: the agent re-reads the whole thread anyway, so an older
 * pending wake is superseded (reported to the caller so the server can clear it).
 */
export class RunQueue {
  private readonly pending = new Map<string, Wake>();
  private readonly active = new Map<string, { deliveryId: string; done: Promise<void> }>();
  private stopped = false;

  constructor(
    private readonly maxRuns: number,
    private readonly run: (wake: Wake) => Promise<void>,
    private readonly onSuperseded: (wake: Wake) => void,
  ) {}

  /** "duplicate" when this delivery is already running or queued (a redelivery). */
  add(wake: Wake): "queued" | "duplicate" {
    const isKnown =
      this.pending.get(wake.conversationId)?.deliveryId === wake.deliveryId ||
      this.active.get(wake.conversationId)?.deliveryId === wake.deliveryId;
    if (isKnown) return "duplicate";
    const superseded = this.pending.get(wake.conversationId);
    // Map.set on an existing key keeps its place in line.
    this.pending.set(wake.conversationId, wake);
    if (superseded) this.onSuperseded(superseded);
    this.pump();
    return "queued";
  }

  get runningCount(): number {
    return this.active.size;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Stops starting runs and returns the wakes that will never run. */
  stop(): Wake[] {
    this.stopped = true;
    const dropped = [...this.pending.values()];
    this.pending.clear();
    return dropped;
  }

  /** Resolves when every run that has started has settled. */
  async idle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()].map((entry) => entry.done));
    }
  }

  private pump(): void {
    if (this.stopped) return;
    for (const [conversationId, wake] of this.pending) {
      if (this.active.size >= this.maxRuns) return;
      if (this.active.has(conversationId)) continue;
      this.pending.delete(conversationId);
      const done = this.run(wake)
        .catch(() => {})
        .finally(() => {
          this.active.delete(conversationId);
          this.pump();
        });
      this.active.set(conversationId, { deliveryId: wake.deliveryId, done });
    }
  }
}
