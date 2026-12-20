/**
 * R1488: where the test rows an al-runner v3 session is answered go. Events only: nothing here changes a verdict, an
 * order or a request.
 *
 * Every row is counted ONCE as answered and settled ONCE into a bucket (`settle` ignores a row that is no longer open),
 * so a sweep may run twice over the same rows. `balanced` per (kind, source) says the two sums agree: it is a
 * measurement, so a false value is reported, never thrown.
 */
import type {
  V3RowsAccounting,
  V3RowsBucket,
  V3RowsKind,
  V3RowsLine,
  V3RowsSource,
} from "./backend";

/** A row as the ledger sees it: only its method (for the covering check). Identity is the key. */
interface LedgerRow {
  readonly method: string;
}

interface Meta {
  readonly kind: V3RowsKind;
  readonly source: V3RowsSource;
  readonly lane: number;
  /** The mutant the request was made for (`NONE` for a confirm); absent: no covering check. */
  readonly mutantId?: string;
  readonly cu?: number;
  /** A prefetched row's call became the active mutant's (`activate`): it can no longer be `unactivated`. */
  activated: boolean;
  /** A kill pair's row, or not. */
  readonly pair: boolean;
}

export const V3_ROWS_BUCKETS: readonly V3RowsBucket[] = [
  "readMutant",
  "readConfirm",
  "nonCovering",
  "afterKill",
  "unactivated",
  "discarded",
  "echo",
  "pairUnused",
  "lost",
  "readRepro",
  "warmup",
  "baseline",
  "window",
];

type Counts = Record<V3RowsBucket | "answered", number>;
const emptyCounts = (): Counts => ({
  answered: 0,
  readMutant: 0,
  readConfirm: 0,
  nonCovering: 0,
  afterKill: 0,
  unactivated: 0,
  discarded: 0,
  echo: 0,
  pairUnused: 0,
  lost: 0,
  readRepro: 0,
  warmup: 0,
  baseline: 0,
  window: 0,
});

/** Why a row left its container unread: it is swept into the bucket that says so. */
export type RowsLeave = "unread" | "lost" | "discarded";

export class RowsLedger {
  private readonly open = new Map<LedgerRow, Meta>();
  /** The open rows by `${lane}|${kind}`, so `sweepLane` (on every activation) touches only its own rows. */
  private readonly byLane = new Map<string, Set<LedgerRow>>();
  private counts = new Map<string, Counts>();
  /** The sessions already finished, for the stats line. */
  private readonly total = new Map<string, Counts>();

  constructor(
    /** Is `row` (of `cu`'s call) one of the tests that cover `mutantId`? */
    private readonly covers: (mutantId: string, cu: number, method: string) => boolean,
  ) {}

  /**
   * Rows still open. The ledger holds each open row, so every place that drops rows must sweep them, or they stay
   * in memory until the session ends: the reset sweeps change no count, only this.
   */
  get openRows(): number {
    return this.open.size;
  }

  private bucketOf(kind: V3RowsKind, source: V3RowsSource): Counts {
    const key = `${kind}|${source}`;
    let c = this.counts.get(key);
    if (c === undefined) {
      c = emptyCounts();
      this.counts.set(key, c);
    }
    return c;
  }

  /** `n` rows the daemon (or a one-shot process) returned for one request. */
  answered(kind: V3RowsKind, source: V3RowsSource, n: number): void {
    this.bucketOf(kind, source).answered += n;
  }

  /** Rows that are never mutant rows by design (a warm-up, a baseline): answered and settled at once. */
  direct(
    kind: V3RowsKind,
    source: V3RowsSource,
    n: number,
    bucket: "warmup" | "baseline" | "window",
  ): void {
    const c = this.bucketOf(kind, source);
    c.answered += n;
    c[bucket] += n;
  }

  /** Rows that enter the ledger open. Their `answered` count is the caller's (`answered`). */
  enter(
    rows: readonly LedgerRow[],
    meta: {
      readonly kind: V3RowsKind;
      readonly source: V3RowsSource;
      readonly lane: number;
      readonly mutantId?: string;
      readonly cu?: number;
    },
  ): void {
    const key = `${meta.lane}|${meta.kind}`;
    let set = this.byLane.get(key);
    if (set === undefined) {
      set = new Set();
      this.byLane.set(key, set);
    }
    for (const r of rows) {
      const old = this.open.get(r);
      if (old !== undefined) this.byLane.get(`${old.lane}|${old.kind}`)?.delete(r);
      this.open.set(r, {
        ...meta,
        activated: meta.kind !== "prefetch",
        pair: meta.kind === "pair",
      });
      set.add(r);
    }
  }

  /** The rows of a prefetched call became the active mutant's. */
  activated(rows: readonly LedgerRow[]): void {
    for (const r of rows) {
      const m = this.open.get(r);
      if (m !== undefined) m.activated = true;
    }
  }

  /** Settle `rows` (those still open) into `bucket`. */
  settle(rows: readonly LedgerRow[], bucket: V3RowsBucket): void {
    for (const r of rows) {
      const m = this.open.get(r);
      if (m === undefined) continue;
      this.open.delete(r);
      this.byLane.get(`${m.lane}|${m.kind}`)?.delete(r);
      this.bucketOf(m.kind, m.source)[bucket] += 1;
    }
  }

  /** The walk read `row`: under a mutant, under NONE (a confirmation), or as a reproduction's re-read. Reads only. */
  read(row: LedgerRow, how: "readMutant" | "readConfirm" | "readRepro"): void {
    this.settle([row], how);
  }

  /** `rows` left their container unread. */
  sweep(rows: readonly LedgerRow[], why: RowsLeave = "unread"): void {
    for (const r of rows) {
      const m = this.open.get(r);
      if (m === undefined) continue;
      this.settle([r], why === "unread" ? this.unreadBucket(r, m) : why);
    }
  }

  /** Every open row of `lane` of these kinds (the lane's live answers are over when the next mutant is activated). */
  sweepLane(lane: number, kinds: readonly V3RowsKind[]): void {
    for (const kind of kinds) {
      const set = this.byLane.get(`${lane}|${kind}`);
      if (set !== undefined) this.sweep([...set]);
    }
  }

  private unreadBucket(r: LedgerRow, m: Meta): V3RowsBucket {
    if (m.pair) return "pairUnused";
    if (!m.activated) return "unactivated";
    if (m.mutantId !== undefined && m.cu !== undefined && this.covers(m.mutantId, m.cu, r.method))
      return "afterKill";
    return "nonCovering";
  }

  /**
   * The session's end: every row still open is unread (swept by its kind), the lines are built and the session's
   * counts start again. `complete` false: the session did not end normally.
   */
  finish(complete: boolean): V3RowsAccounting {
    this.sweep([...this.open.keys()]);
    const lines: V3RowsLine[] = [];
    for (const [key, c] of [...this.counts].sort(([a], [b]) => a.localeCompare(b))) {
      const [kind, source] = key.split("|") as [V3RowsKind, V3RowsSource];
      lines.push(lineOf(kind, source, c));
      const t = this.total.get(key) ?? emptyCounts();
      for (const k of Object.keys(c) as (keyof Counts)[]) t[k] += c[k];
      this.total.set(key, t);
    }
    this.counts = new Map();
    return { complete, balanced: lines.every((l) => l.balanced), lines };
  }

  /** The stats line's clause: what finished sessions and the one in progress hold, in words; none before a row. */
  text(): string | undefined {
    const sum = emptyCounts();
    for (const m of [this.total, this.counts])
      for (const c of m.values())
        for (const k of Object.keys(c) as (keyof Counts)[]) sum[k] += c[k];
    if (sum.answered === 0) return undefined;
    const unread = V3_ROWS_BUCKETS.filter(
      (b) => b !== "readMutant" && b !== "readConfirm" && sum[b] > 0,
    ).map((b) => `${b} ${sum[b]}`);
    const balanced = [...this.total, ...this.counts].every(([, c]) => isBalanced(c));
    return `rows answered ${sum.answered}: read under a mutant ${sum.readMutant}, read as a confirmation ${sum.readConfirm}${unread.length > 0 ? `, other (${unread.join(", ")})` : ""}, ${balanced ? "balanced" : "NOT balanced"} (R1488)`;
  }
}

const isBalanced = (c: Counts): boolean =>
  c.answered === V3_ROWS_BUCKETS.reduce((n, b) => n + c[b], 0);

function lineOf(kind: V3RowsKind, source: V3RowsSource, c: Counts): V3RowsLine {
  return { kind, source, ...c, balanced: isBalanced(c) };
}
