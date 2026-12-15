// SPDX-License-Identifier: Apache-2.0

/** What happened to the spans handed to Tessary since the previous flush. */
export interface FlushResult {
  /** Spans the server accepted. */
  readonly exported: number;
  /** Spans in batches the server refused or that could not be sent. */
  readonly failed: number;
  /** Spans the queue discarded because it was full. */
  readonly dropped: number;
  /** Spans still queued when the flush returned. */
  readonly pending: number;
  /** Whether the flush stopped waiting at its deadline. */
  readonly timedOut: boolean;
  /** Every span handed over since the previous flush reached the server. */
  readonly ok: boolean;
}

/** Counts spans handed to Tessary and what became of them. Not part of the public API. */
export class DeliveryCounter {
  private submittedCount = 0;
  private exported = 0;
  private failed = 0;
  private dropped = 0;
  private reported = { exported: 0, failed: 0, dropped: 0 };

  submitted(): void {
    this.submittedCount++;
  }

  finished(count: number, ok: boolean): void {
    if (ok) this.exported += count;
    else this.failed += count;
  }

  snapshot(): number {
    return this.submittedCount;
  }

  private pendingNow(): number {
    return Math.max(0, this.submittedCount - this.exported - this.failed - this.dropped);
  }

  /** What is outstanding right now, without closing a flush window. */
  peek(timedOut: boolean): FlushResult {
    return result(0, 0, 0, this.pendingNow(), timedOut);
  }

  /**
   * `snapshot` is the submitted count taken before the flush started. After a complete flush, anything submitted by
   * then that never reached the exporter was dropped by a full queue; spans submitted later may still be queued.
   */
  report(snapshot: number, complete: boolean, timedOut: boolean): FlushResult {
    if (complete) {
      this.dropped += Math.max(0, snapshot - this.exported - this.failed - this.dropped);
    }
    const out = result(
      this.exported - this.reported.exported,
      this.failed - this.reported.failed,
      this.dropped - this.reported.dropped,
      this.pendingNow(),
      timedOut,
    );
    this.reported = { exported: this.exported, failed: this.failed, dropped: this.dropped };
    return out;
  }
}

function result(exported: number, failed: number, dropped: number, pending: number, timedOut: boolean): FlushResult {
  return Object.freeze({
    exported,
    failed,
    dropped,
    pending,
    timedOut,
    ok: !timedOut && failed === 0 && dropped === 0 && pending === 0,
  });
}
