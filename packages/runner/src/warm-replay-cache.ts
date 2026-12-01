/**
 * PR-552 (R1278): a per-BATCH cache of the warm confirmation's UNMUTATED replays (R206 §2.2), keyed by the exact prefix
 * the replay runs. Spec: `docs/superpowers/specs/2026-11-30-pr552-warm-replay-cache.md`.
 *
 * A replay runs with no mutant active, so the same prefix on the same deployed build gives the same answer. Measured on
 * DO's E-Docs stores: 0 of 189 (prefix, failing method) points ever passed in another replay. So an `unstable` ending (the
 * suite's own order failure at the killer) can be served again instead of re-run. It is the only one ever served: a
 * `confirmed` ending stays live for every mutant, and a timeout, cap, lease, transport or strand ending is load-dependent.
 *
 * The built-in guard: a prefix is served only after TWO live replays of it ended with the same decision; if two live
 * replays of one prefix ever differ, the cache is off for the rest of the batch (a warning names it). Only a replay that
 * DECIDED about the killer is recorded (amendment 3, PR-565): one that never reached it, or answered in a form that
 * confirms nothing (`UNDECIDED_WARM_CAUSES`, or a transport ending), neither votes nor turns the cache off. Not by test alone:
 * under another prefix the same test may pass unmutated, and the batched failure would then be a real warm kill.
 */
import type { RunEventInput } from "./events";

/** The shape of the orchestrator's `WarmDecision` the cache needs (structurally the same type). */
export type CachedWarmDecision =
  | { readonly kind: "confirmed"; readonly killPosition: number }
  | {
      readonly kind: "error";
      readonly cause: string;
      readonly failureNote: string;
      readonly permissionRefusedTest?: string;
      readonly transportError: boolean;
    };

/**
 * The causes a hit may serve. Only `unstable`: the killer itself FAILED unmutated at its position in the replay (it is
 * returned only from a replay that ended by a failure). Amendment 1 narrows the spec: `warm-prefix-unstable` is also
 * returned when an EARLIER method timed out in the replay, which is load-dependent, so it is never served.
 */
export const SERVABLE_WARM_CAUSES: ReadonlySet<string> = new Set(["unstable"]);

/** The exact prefix: every method's `(codeunit, method, budget)` in order, and the call's ceiling and grace. */
export function warmReplayKey(
  prefix: readonly {
    readonly ref: { readonly codeunitId: number; readonly method: string };
    readonly budgetMs: number;
  }[],
  requestCeilingMs: number,
  stopGraceMs: number,
): string {
  // JSON of the tuples: a quoted AL method name may hold any separator character, so a joined string could collide.
  return JSON.stringify([
    prefix.map((m) => [m.ref.codeunitId, m.ref.method, m.budgetMs]),
    requestCeilingMs,
    stopGraceMs,
  ]);
}

/**
 * Amendment 3 (PR-565): endings that say nothing about whether the killer fails unmutated. The replay stopped at the cap
 * or answered in a form that confirms nothing (`warm-confirmation-incomplete`), never reached the killer
 * (`warm-prefix-unstable`), timed out (`warm-timeout-unconfirmed`, load-dependent), or did not start fresh
 * (`session-reused`). A deny-list on purpose: any other cause, a new one included, is recorded, so an unknown ending can
 * only turn the cache off, never let it serve.
 */
export const UNDECIDED_WARM_CAUSES: ReadonlySet<string> = new Set([
  "warm-confirmation-incomplete",
  "warm-prefix-unstable",
  "warm-timeout-unconfirmed",
  "session-reused",
]);

const decided = (d: CachedWarmDecision): boolean =>
  d.kind === "confirmed" || (!d.transportError && !UNDECIDED_WARM_CAUSES.has(d.cause));

const servable = (d: CachedWarmDecision): boolean =>
  d.kind === "error" && !d.transportError && SERVABLE_WARM_CAUSES.has(d.cause);

/**
 * The same ANSWER: the kind, the cause, the permission-refused test and the transport flag. Not the note's text
 * (amendment 2): it quotes the replay's failure message, which can carry a varying value (a number series, a GUID, a
 * time) while the answer is the same; comparing it would switch the cache off for nothing. A served decision carries
 * the first live replay's note.
 */
const same = (a: CachedWarmDecision, b: CachedWarmDecision): boolean => {
  if (a.kind === "confirmed" || b.kind === "confirmed")
    return a.kind === "confirmed" && b.kind === "confirmed" && a.killPosition === b.killPosition;
  return (
    a.cause === b.cause &&
    a.permissionRefusedTest === b.permissionRefusedTest &&
    a.transportError === b.transportError
  );
};

export class WarmReplayCache<D extends CachedWarmDecision> {
  private readonly entries = new Map<
    string,
    { decision: D; live: number; ms: number; last: string }
  >();
  private offReason: string | undefined;
  private hits = 0;
  private savedMs = 0;

  constructor(private readonly emit: (e: RunEventInput) => void) {}

  /** A served decision for this exact prefix, or `undefined` (run it live). */
  serve(key: string): D | undefined {
    if (this.offReason !== undefined) return undefined;
    const e = this.entries.get(key);
    if (e === undefined || e.live < 2 || !servable(e.decision)) return undefined;
    this.hits += 1;
    this.savedMs += e.ms;
    return e.decision;
  }

  /** Records one LIVE replay's decision and its wall time; two that differ switch the cache off for the batch. An
   *  undecided ending is not recorded (amendment 3). */
  record(key: string, decision: D, ms: number, lastMethod: string): void {
    if (this.offReason !== undefined || !decided(decision)) return;
    const e = this.entries.get(key);
    if (e === undefined) {
      this.entries.set(key, { decision, live: 1, ms, last: lastMethod });
      return;
    }
    if (!same(e.decision, decision)) {
      this.offReason = `two live replays of the same prefix (ending at ${lastMethod}) gave different answers`;
      this.emit({
        type: "warning",
        code: "warm-replay-cache-off",
        message: `[lethal] warm-replay-cache-off: ${this.offReason} (${describe(e.decision)}, then ${describe(decision)}); no replay of this batch is served from the cache any more, and every one runs live (PR-552)`,
      });
      return;
    }
    e.live += 1;
    e.ms = (e.ms * (e.live - 1) + ms) / e.live;
  }

  /** Once per batch, at its end: says how many replays were served, or nothing when none was. */
  finish(): void {
    if (this.hits === 0) return;
    this.emit({
      type: "warning",
      code: "warm-replay-cache",
      message: `[lethal] warm-replay-cache: ${this.hits} warm confirmation replay(s) of this batch were served from the cache (each prefix ran live twice with the same unmutated answer first; R1278), saving about ${Math.round(this.savedMs / 1000)} s; only unstable endings are ever served (PR-552)`,
    });
  }
}

const describe = (d: CachedWarmDecision): string =>
  d.kind === "confirmed" ? "confirmed" : d.cause;
