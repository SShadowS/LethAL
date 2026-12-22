/**
 * PR-606 (PR-585 spec r4a §3, §3.1, §6; PR-577 r2 §3, §7): the bcdev reach prune's DECISION half, as pure functions.
 *
 * `LETHAL_BC_REACH_PRUNE`:
 * - `off` (or unset): nothing here runs;
 * - `plan`: each mutant runs in its planned calls at the prune's ceiling and P; no replay, no decision (legs A1, A1′);
 * - `shadow`: `plan`, plus the warm replay per key and the E0/SUFFIX decision per mutant, recorded; NOTHING is dropped,
 *   so every verdict comes from the same calls a `plan` run sends (legs A, A′);
 * - `on` (PR-671 step 3a): a file the qualification record admits runs the acting walk (a single replay or lent
 *   evidence, then the walk stops after c(r)); every other file runs as `plan`. `LETHAL_BC_REACH_PRUNE_AUDIT` sets its
 *   audit share N (default 10); it always reads the evidence store, so it needs `bcdev.replayEvidenceStore`.
 */
import { type BackendKind, type TestMethodRef, isBcdev } from "./backend";
import {
  type LineEvidence,
  type PlanSettings,
  type ReplayVerdict,
  capEdgeWouldStop,
} from "./bc-warm-evidence";
import type { PruneAuditReport } from "./events";
import type { MutantErrorCause } from "./report";
import { objectKeyOf } from "./selection";

export type PruneMode = "plan" | "shadow" | "on";

/** PR-671 §5: the `failure_note` prefix of a pruned survivor a prune-audit mismatch left unchecked (no cause column). */
export const PRUNE_UNCHECKED_NOTE_PREFIX = "[prune-unchecked]";

/** PR-671 §5: the note of every bucketed row, from the run's FIRST mismatch; the store and the fold both write it. */
export function pruneUncheckedNote(e: {
  readonly mutantId: string;
  readonly kind: string;
  readonly check: string;
  readonly test: string;
}): string {
  return `${PRUNE_UNCHECKED_NOTE_PREFIX} a prune audit disagreed this run (${e.kind} audit of ${e.mutantId}: ${e.check}, dropped test ${e.test}), so no pruned survivor of the run is trusted; its file is disqualified, so a fresh run runs every covering test (PR-671 §5).`;
}

export interface BcReachPruneSettings {
  readonly mode: PruneMode;
  /** Shadow only: each key's replay runs twice, both fresh, and the two must agree (spec §3 S7). */
  readonly doubleReplay: boolean;
  /** PR-653: `LETHAL_BC_REACH_PRUNE_REUSE=1`, with the evidence store's path (config `bcdev.replayEvidenceStore`). Absent: off. */
  readonly reuse?: { readonly storePath: string };
  /** PR-671 §4 (`on`): 1 in N pruned survivors is audited (N 1 to 100). Absent: `PRUNE_AUDIT_DEFAULT_N`. */
  readonly auditN?: number;
}

export const PRUNE_AUDIT_DEFAULT_N = 10;

/** PR-671 §4: the hash pick. A pruned survivor is audited when the sha256 of its full site key is 0 modulo N. */
export function pruneAuditPicked(siteKey: string, n: number): boolean {
  const h = new Bun.CryptoHasher("sha256").update(siteKey).digest("hex");
  return Number.parseInt(h.slice(0, 8), 16) % n === 0;
}

/**
 * PR-671 §4: the `error` causes that mean a test failed under the mutant without a confirmed kill. Every other cause (a
 * transport error, a lease or stop answer, a strand, a refusal, a group answer) gives no answer either way.
 */
export const AUDIT_FAILURE_CAUSES: ReadonlySet<string> = new Set<MutantErrorCause>([
  "unstable",
  "warm-prefix-unstable",
  "timeout-unconfirmed",
  "warm-timeout-unconfirmed",
  "kill-not-reproduced",
  "reused-budget-stale",
]);

export type PruneAuditResult =
  | { readonly result: "match" }
  | {
      readonly result: "mismatch";
      readonly check: "dropped-failed" | "dropped-reached";
      readonly test: string;
      /** Spec r8: the dropped test's failure was not a confirmed kill (counted on its own, to read flakes by). */
      readonly unconfirmed?: true;
    }
  | { readonly result: "inconclusive"; readonly cause: string };

/** PR-671 §9: an audit result as the report (and its `prune-audit` event) shows it. */
export function pruneAuditReport(
  kind: "walk" | "batch-end",
  r: PruneAuditResult,
): PruneAuditReport {
  if (r.result === "match") return { kind, result: "match" };
  if (r.result === "inconclusive") return { kind, result: "inconclusive", cause: r.cause };
  return {
    kind,
    result: "mismatch",
    check: r.check,
    test: r.test,
    ...(r.unconfirmed === true ? { unconfirmed: true as const } : {}),
  };
}

/**
 * PR-671 §4: an audited walk (the unpruned walk of a mutant the stop would have pruned), judged on its dropped tests.
 * Match: the verdict is still `survived` and every dropped test answered "did not reach". A kill by a dropped test, or a
 * dropped test that reached or gave no reach answer (never read as "did not reach"), is a mismatch. An `error` verdict
 * gives no answer either way: inconclusive, by cause.
 */
export function classifyPruneAudit(a: {
  readonly verdict: string;
  readonly cause: string | undefined;
  readonly killer: string | undefined;
  readonly dropped: readonly string[];
  readonly steps: readonly Pick<WalkStep, "test" | "reachedActive">[];
}): PruneAuditResult {
  if (a.verdict === "killed" || a.verdict === "timeout-killed") {
    const test = a.killer ?? "(unknown)";
    return a.dropped.includes(test)
      ? { result: "mismatch", check: "dropped-failed", test }
      : { result: "inconclusive", cause: `killed by a kept test ${test}` };
  }
  // A test that FAILED without a confirmed kill. The stop's checks proved every kept step up to c(r) passed, so on an
  // audited walk such a failure is a dropped test's: §1's "an `error` read as `survived`", the case the audit samples.
  if (a.verdict === "error" && a.cause !== undefined && AUDIT_FAILURE_CAUSES.has(a.cause))
    return {
      result: "mismatch",
      check: "dropped-failed",
      test: a.killer ?? `(a dropped test: ${a.cause})`,
      unconfirmed: true,
    };
  if (a.verdict !== "survived") return { result: "inconclusive", cause: a.cause ?? a.verdict };
  for (const test of a.dropped) {
    const ran = a.steps.filter((s) => s.test === test);
    if (ran.length === 0 || ran.some((s) => s.reachedActive !== false))
      return { result: "mismatch", check: "dropped-reached", test };
  }
  return { result: "match" };
}

/**
 * PR-671 §4 "at least one per acting file per batch": for each file with a pruned survivor and no conclusive audit this
 * batch, its candidates in the order they are tried: SUFFIX-C survivors in run order, then E0 ones. An inconclusive
 * audit moves on to the next.
 */
export function batchEndAuditCandidates<
  T extends { readonly file: string; readonly label: string },
>(survivors: readonly T[], audited: ReadonlySet<string>): Map<string, T[]> {
  const by = new Map<string, T[]>();
  for (const s of survivors) {
    if (audited.has(s.file)) continue;
    by.set(s.file, [...(by.get(s.file) ?? []), s]);
  }
  for (const [file, list] of by)
    by.set(file, [
      ...list.filter((s) => s.label !== "e0"),
      ...list.filter((s) => s.label === "e0"),
    ]);
  return by;
}

/**
 * PR-671 §4: a batch-end audit's re-run of the full S, mutated, judged step by step. It stops at the first test that did
 * not pass: a dropped test that failed or timed out is a mismatch; a kept test that did not pass (a later state than the
 * walk's own) and any other outcome (transport error, refusal, strand) give no answer: inconclusive.
 */
export function classifyBatchEndAudit(
  dropped: readonly string[],
  steps: readonly {
    readonly test: string;
    readonly outcome: string;
    readonly reachedActive: boolean | undefined;
  }[],
): PruneAuditResult {
  const bad = steps.find((s) => s.outcome !== "pass");
  if (bad !== undefined) {
    if (bad.outcome === "fail" || bad.outcome === "timeout")
      return dropped.includes(bad.test)
        ? { result: "mismatch", check: "dropped-failed", test: bad.test, unconfirmed: true }
        : { result: "inconclusive", cause: `kept test ${bad.test} did not pass (${bad.outcome})` };
    return { result: "inconclusive", cause: `${bad.test} ended ${bad.outcome}` };
  }
  return classifyPruneAudit({
    verdict: "survived",
    cause: undefined,
    killer: undefined,
    dropped,
    steps,
  });
}

/** Spec r4a: the prune's fixed ceiling, grace and P; a different value sends the spec back, never a quiet fallback. */
export const PRUNE_CEILING_MS = 420_000;
export const PRUNE_GRACE_MS = 30_000;
export const PRUNE_P_MS = 30_000;
/** The site key of a prune run's own marker row (mode "run"), written once before any mutant. */
export const PRUNE_RUN_MARKER = "(run)";
/** PR-653 (S4): a batch record (mode below) of one reuse audit's wall time, one per key; not a mutant's row. */
export const PRUNE_AUDIT_MARKER = "(reuse-audit)";
export const PRUNE_AUDIT_MODE = "reuse-audit";
/** Step 0's measured per-method overhead, and factor 1 (spec r4a §3.1). */
export const PRUNE_PLAN: PlanSettings = {
  plannedCapMs: PRUNE_P_MS,
  overheadFactor: 1,
  perMethodOverheadMs: 30,
  requestCeilingMs: PRUNE_CEILING_MS,
  stopGraceMs: PRUNE_GRACE_MS,
};

/** A prune setting LethAL will not run under, refused by name before any call. */
export class BcReachPruneRefusedError extends Error {
  constructor(
    readonly reason: string,
    detail: string,
  ) {
    super(`${reason}: ${detail} (LETHAL_BC_REACH_PRUNE, PR-606)`);
    this.name = "BcReachPruneRefusedError";
  }
}

/**
 * The knobs from the environment; `undefined` for off. PR-653: `replayEvidenceStore` is the config's
 * `bcdev.replayEvidenceStore`, which `LETHAL_BC_REACH_PRUNE_REUSE=1` needs.
 */
export function bcReachPruneFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  replayEvidenceStore?: string,
): BcReachPruneSettings | undefined {
  const raw = env.LETHAL_BC_REACH_PRUNE ?? "";
  const double = env.LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY ?? "";
  const reuse = env.LETHAL_BC_REACH_PRUNE_REUSE ?? "";
  if (double !== "" && double !== "1")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-bad-value",
      `LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=${double}; only 1 or unset`,
    );
  if (reuse !== "" && reuse !== "1")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-bad-value",
      `LETHAL_BC_REACH_PRUNE_REUSE=${reuse}; only 1 or unset`,
    );
  const auditN = env.LETHAL_BC_REACH_PRUNE_AUDIT ?? "";
  // PR-671 §4: the audit share N is `on`'s alone; its range (2 to 100) is `assertBcReachPruneOn`'s, below.
  if (auditN !== "" && raw !== "on")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-bad-value",
      `LETHAL_BC_REACH_PRUNE_AUDIT=${auditN} needs LETHAL_BC_REACH_PRUNE=on`,
    );
  if (auditN !== "" && !/^[0-9]+$/.test(auditN))
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-audit-n",
      `LETHAL_BC_REACH_PRUNE_AUDIT=${auditN}; a whole number from 2 to 100`,
    );
  if (reuse === "1" && raw !== "plan" && raw !== "shadow" && raw !== "on")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-reuse-needs-prune",
      "LETHAL_BC_REACH_PRUNE_REUSE=1 needs LETHAL_BC_REACH_PRUNE=shadow, plan or on",
    );
  if (reuse === "1" && (replayEvidenceStore === undefined || replayEvidenceStore === ""))
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-reuse-no-store",
      "LETHAL_BC_REACH_PRUNE_REUSE=1 needs replayEvidenceStore (the path of the evidence file) in the backend section of lethal.config.json",
    );
  if (raw === "" || raw === "off") {
    if (double === "1")
      throw new BcReachPruneRefusedError(
        "bc-reach-prune-bad-value",
        "LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1 needs LETHAL_BC_REACH_PRUNE=shadow",
      );
    return undefined;
  }
  // PR-671 §2: `on` reads its qualification from the evidence store, so it always uses it (REUSE=1 is implied).
  if (raw === "on") {
    if (replayEvidenceStore === undefined || replayEvidenceStore === "")
      throw new BcReachPruneRefusedError(
        "bc-reach-prune-reuse-no-store",
        "LETHAL_BC_REACH_PRUNE=on needs replayEvidenceStore (the path of the evidence file) in the backend section of lethal.config.json: the qualification lives there",
      );
    const s: BcReachPruneSettings = {
      mode: "on",
      doubleReplay: double === "1",
      reuse: { storePath: replayEvidenceStore },
      ...(auditN !== "" ? { auditN: Number(auditN) } : {}),
    };
    assertBcReachPruneOn(s); // a double replay, and N out of 2 to 100, by name
    return s;
  }
  if (raw !== "plan" && raw !== "shadow")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-bad-value",
      `LETHAL_BC_REACH_PRUNE=${raw}; one of off, plan, shadow, on`,
    );
  if (double === "1" && raw !== "shadow")
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-bad-value",
      "LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1 needs LETHAL_BC_REACH_PRUNE=shadow (plan runs no replay)",
    );
  return {
    mode: raw,
    doubleReplay: double === "1",
    ...(reuse === "1" && replayEvidenceStore !== undefined
      ? { reuse: { storePath: replayEvidenceStore } }
      : {}),
  };
}

/** R1450: said when a run uses the evidence store. Set in the config but not used, the store is never opened, so nothing is said. */
export function replayEvidenceWarning(s: BcReachPruneSettings | undefined): string | undefined {
  if (s?.reuse === undefined) return undefined;
  return "[lethal] replay evidence is on (bcdev.replayEvidenceStore): the slowdown check compares a run only with its own baseline, so it can miss a server that was slow from the start or got slower, and the stored evidence may be wrong (R1450).";
}

/** PR-671 §3 refusals of `on`, by name, before any call: it needs the evidence store (the qualification lives there) and never seeds. */
export function assertBcReachPruneOn(s: BcReachPruneSettings): void {
  if (s.mode !== "on") return;
  // N = 1 audits every pruned survivor, so rule 3's saving is 0 and `on` would silently run as `plan`: refused.
  if (s.auditN !== undefined && (!Number.isInteger(s.auditN) || s.auditN < 2 || s.auditN > 100))
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-audit-n",
      `the audit share N must be an integer from 2 to 100, got ${s.auditN} (N = 1 saves nothing: use plan)`,
    );
  if (s.reuse === undefined)
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-reuse-no-store",
      "`on` needs bcdev.replayEvidenceStore: the per-file qualification lives in the evidence store",
    );
  if (s.doubleReplay)
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-on-double-replay",
      "`on` never runs the double replay: acting never seeds",
    );
}

/**
 * PR-671 §3 step 4: the first of the acting stop's walk-state checks that fails, by name, or undefined when the walk may
 * stop at c(r). The plan checks (on plan, at the stop index) come before it; the cap edge is computed only when every
 * cheaper check holds.
 */
export function pruneStopFailure(s: {
  readonly held: boolean;
  readonly notReproduced: boolean;
  readonly refusedPending: boolean;
  readonly skipped: boolean;
  readonly aloneQueued: boolean;
  readonly walkClosed: boolean;
  readonly survived: boolean;
  readonly nonPass: boolean;
  readonly layout: boolean;
  readonly capEdge: () => boolean;
}): string | undefined {
  if (s.held) return "held";
  if (s.notReproduced) return "kill-not-reproduced";
  if (s.refusedPending) return "refused-pending";
  if (s.skipped) return "skipped-codeunit";
  if (s.aloneQueued) return "alone-queue";
  if (s.walkClosed) return "walk-closed";
  if (!s.survived) return "not-survived";
  // The catch-all: any step that was not a pass means the unpruned walk may still act on it.
  if (s.nonPass) return "step-not-pass";
  if (s.layout) return "layout";
  if (s.capEdge()) return "cap-edge";
  return undefined;
}

/**
 * PR-671 §3 (the attempted-set guard): the tests a survivor must have been attempted against are the full S minus the
 * skipped codeunits' tests and minus exactly the tests the walk dropped. Anything else missing, or any attempt beyond
 * what is wanted, is `group-coverage-incomplete` (R198). Keys are `testKeyOf` spellings.
 */
export function attemptedSetGap(a: {
  readonly ordered: readonly string[];
  readonly skipped: ReadonlySet<string>;
  readonly pruned: ReadonlySet<string>;
  readonly attempted: ReadonlySet<string>;
}): { readonly missing: readonly string[]; readonly wanted: number; readonly incomplete: boolean } {
  const wanted = new Set(a.ordered.filter((k) => !a.skipped.has(k) && !a.pruned.has(k)));
  const missing = [...wanted].filter((k) => !a.attempted.has(k));
  const counted = [...a.attempted].filter((k) => !a.skipped.has(k)).length;
  return {
    missing,
    wanted: wanted.size,
    incomplete: missing.length > 0 || counted !== wanted.size,
  };
}

/** Every refusal that needs no server, each by its own name. Called before any call. */
export function assertBcReachPruneConfig(a: {
  readonly backendKind: BackendKind;
  readonly hosted: boolean;
  readonly coverageMode: string | undefined;
  readonly group:
    | {
        readonly maxMethodsPerCall: number;
        readonly requestCeilingMs: number;
        readonly stopGraceMs: number;
      }
    | undefined;
  readonly resume: boolean;
  /** The hybrid gate (`--hybrid`): a planned layout can move a verdict (A0 vs A1), so the gate never runs with one. */
  readonly hybrid: boolean;
  /** `--skip-known-survivors` (history lending). */
  readonly lend: boolean;
}): void {
  const refuse = (reason: string, detail: string): never => {
    throw new BcReachPruneRefusedError(reason, detail);
  };
  if (!isBcdev(a.backendKind))
    refuse("bc-reach-prune-backend", `backend ${a.backendKind}; the prune is bcdev only`);
  if (a.hosted)
    refuse(
      "bc-reach-prune-hosted",
      "an envtool or SaaS target; the prune is for a dev server only",
    );
  if (a.coverageMode !== "fenced")
    refuse(
      "bc-reach-prune-coverage-mode",
      `bcdev.coverageMode ${a.coverageMode ?? "unset"}; the replay and the cold lines need fenced`,
    );
  const g = a.group;
  if (g === undefined) refuse("bc-reach-prune-no-group-runs", "group runs are off");
  else {
    if (Number.isFinite(g.maxMethodsPerCall))
      refuse(
        "bc-reach-prune-max-methods",
        `--max-methods-per-call ${g.maxMethodsPerCall}; the plan sets the calls`,
      );
    if (g.requestCeilingMs !== PRUNE_CEILING_MS || g.stopGraceMs !== PRUNE_GRACE_MS)
      refuse(
        "bc-reach-prune-ceiling",
        `ceiling ${g.requestCeilingMs} ms, grace ${g.stopGraceMs} ms; the spec fixes ${PRUNE_CEILING_MS} and ${PRUNE_GRACE_MS} (pass --request-ceiling-ms ${PRUNE_CEILING_MS})`,
      );
  }
  if (a.hybrid) refuse("bc-reach-prune-hybrid", "--hybrid; the hybrid gate runs unplanned");
  if (a.lend)
    refuse(
      "bc-reach-prune-lend",
      "--skip-known-survivors; a lent survivor never runs, so its pairs would leave the denominator",
    );
  if (a.resume)
    refuse(
      "bc-reach-prune-resume",
      "a resume; a shadow or plan run is measured from its start (its rows are not carried)",
    );
}

/** The per-test answer of the union rule for one mutant. */
export type PairState =
  | { readonly kind: "reached"; readonly by: "warm" | "cold" | "both" }
  | { readonly kind: "not-reached" }
  | { readonly kind: "undecided"; readonly why: string };

export interface ShadowMutant {
  readonly objectType: string;
  readonly objectId: number;
  readonly reachGrain: string | undefined;
  readonly reachLine: number | undefined;
  readonly bcReachLine: number | null | undefined;
  readonly attribution: string | undefined;
  readonly stranded: boolean;
}

/** PR-577 §3 eligibility (review B2: a null `bcReachLine` is NOT here; it makes each pair undecided instead). */
export function ineligibleBecause(m: ShadowMutant): readonly string[] {
  const why: string[] = [];
  if (m.reachGrain !== "statement" || m.reachLine === undefined) why.push("not-statement-grain");
  if (m.attribution !== "exact") why.push(`attribution-${m.attribution ?? "unknown"}`);
  if (m.objectType.toLowerCase() !== "codeunit") why.push(`object-${m.objectType.toLowerCase()}`);
  if (m.stranded) why.push("stranded");
  return why;
}

/** What the replay of this mutant's key gave: one verdict, or two under the double replay. */
export type WarmOutcome =
  | { readonly kind: "none"; readonly why: string }
  | { readonly kind: "one"; readonly verdict: ReplayVerdict }
  | { readonly kind: "two"; readonly first: ReplayVerdict; readonly second: ReplayVerdict };

/** One mutant's replay as its row records it (PR-646: every round's key, the re-plans, and what it added to `od`). */
export interface PruneReplay {
  readonly warm: WarmOutcome;
  readonly key: string | undefined;
  readonly keys: readonly string[];
  readonly replans: number;
  readonly odAdded: readonly string[];
  readonly ms: number;
  /** PR-653: set only with the reuse knob: what the evidence store did for this key, and the run that recorded a lent entry. */
  readonly reuse?: {
    readonly state: string;
    /** PR-671: the stable reuse key (PR-653 `reuseKeyOf`), never the per-artifact warm-replay key. */
    readonly key: string;
    readonly lendingRun?: number;
    /** The wall time (ms) of this key's audit before the walk, when it was audited. */
    readonly auditMs?: number;
  };
  /** PR-653: on a lent entry, the lines its two replays were compared on; a pair at any other line is undecided. */
  readonly checkedLines?: readonly string[];
}

/**
 * Review S1: two replays DISAGREE when one gives evidence and the other none, or when any test's hit at any of `lines`
 * (every eligible mutant's `bcReachLine` in the batch, as `<objectKey>:<line>`) differs.
 */
export function replaysDisagree(
  first: ReplayVerdict,
  second: ReplayVerdict,
  lines: readonly string[],
): string | undefined {
  if ("none" in first || "none" in second)
    return "none" in first && "none" in second
      ? undefined
      : `one replay gave evidence and the other none (${"none" in first ? first.none : (second as { none: string }).none})`;
  const keys = new Set([...first.evidence.keys(), ...second.evidence.keys()]);
  for (const test of keys) {
    const a = first.evidence.get(test);
    const b = second.evidence.get(test);
    if (a === undefined || b === undefined) return `${test} is in one replay only`;
    for (const at of lines) {
      const cut = at.lastIndexOf(":");
      const obj = at.slice(0, cut);
      const line = Number(at.slice(cut + 1));
      if ((a[obj]?.includes(line) ?? false) !== (b[obj]?.includes(line) ?? false))
        return `${test} differs at ${at}`;
    }
  }
  return undefined;
}

/** The evidence a key gives, or why it gives none (S1: evidence only when both replays give it and agree). */
export function warmEvidence(
  w: WarmOutcome,
  lines: readonly string[],
): { readonly evidence: ReadonlyMap<string, LineEvidence> } | { readonly none: string } {
  if (w.kind === "none") return { none: w.why };
  if (w.kind === "one") return w.verdict;
  const why = replaysDisagree(w.first, w.second, lines);
  if (why !== undefined) return { none: `double replay disagrees: ${why}` };
  return w.first;
}

export interface ShadowDecision {
  readonly eligible: boolean;
  readonly ineligible: readonly string[];
  /** One per test of the full ordered S, in order (empty for an ineligible mutant). */
  readonly pairs: readonly { readonly test: string; readonly state: PairState }[];
  readonly decision: "E0" | "SUFFIX" | "none" | "ineligible";
  /** The tests the rules would drop, in order (E0: all; SUFFIX: the tail). */
  readonly dropped: readonly string[];
}

/**
 * PR-577 §3 with PR-585's union (spec r4a §3): per test of S, reached when the warm replay OR the cold baseline line
 * hits `bcReachLine`; not reached only when the key gave warm evidence AND the cold row exists AND neither hits; else
 * undecided, with why. E0 when every test is not reached; SUFFIX when not-reached tests follow the last other one.
 */
export function decideShadow(a: {
  readonly mutant: ShadowMutant;
  readonly tests: readonly string[];
  readonly warm:
    | { readonly evidence: ReadonlyMap<string, LineEvidence> }
    | { readonly none: string };
  /** The test's cold line evidence; `undefined` when the batch has no usable cold row for it. */
  readonly cold: (test: string) => LineEvidence | undefined;
  /** Set when this mutant's run left its plan: every pair is undecided. */
  readonly deviated: string | undefined;
  /**
   * PR-646 (spec §3): the `od` this mutant's walk was planned with. Each of its tests is undecided ("order-dependent:
   * kept"), so neither E0 nor a SUFFIX can ever drop it, or any test before it.
   */
  readonly od: ReadonlySet<string>;
  /**
   * PR-653 (spec §2.3, S6): with lent evidence, the lines (`<objectKey>:<line>`) its replays were compared on. A mutant
   * at any other line has no evidence: every pair is undecided. Absent: no such limit (today's rows).
   */
  readonly checkedLines?: ReadonlySet<string>;
}): ShadowDecision {
  const ineligible = ineligibleBecause(a.mutant);
  if (ineligible.length > 0)
    return { eligible: false, ineligible, pairs: [], decision: "ineligible", dropped: [] };
  const line = a.mutant.bcReachLine;
  const key = objectKeyOf(a.mutant.objectType, a.mutant.objectId, "bc reach prune");
  const hit = (e: LineEvidence | undefined) =>
    line !== null && line !== undefined && e?.[key]?.includes(line) === true;
  const pairs = a.tests.map((test) => {
    const state = ((): PairState => {
      if (line === null || line === undefined)
        return { kind: "undecided", why: "null-bcReachLine" };
      if (a.checkedLines !== undefined && !a.checkedLines.has(`${key}:${line}`))
        return { kind: "undecided", why: "outside the stored evidence's checked lines" };
      if (a.od.has(test)) return { kind: "undecided", why: "order-dependent: kept" };
      if (a.deviated !== undefined) return { kind: "undecided", why: `deviated: ${a.deviated}` };
      if ("none" in a.warm) return { kind: "undecided", why: `no warm evidence: ${a.warm.none}` };
      const warm = a.warm.evidence.get(test);
      if (warm === undefined) return { kind: "undecided", why: "not in the replay" };
      const cold = a.cold(test);
      const w = hit(warm);
      const c = hit(cold);
      if (w || c) return { kind: "reached", by: w && c ? "both" : w ? "warm" : "cold" };
      if (cold === undefined) return { kind: "undecided", why: "no-cold-row" };
      return { kind: "not-reached" };
    })();
    return { test, state };
  });
  let lastOther = -1;
  for (const [i, p] of pairs.entries()) if (p.state.kind !== "not-reached") lastOther = i;
  const dropped = pairs.slice(lastOther + 1).map((p) => p.test);
  return {
    eligible: true,
    ineligible: [],
    pairs,
    decision: lastOther === -1 ? "E0" : dropped.length > 0 ? "SUFFIX" : "none",
    dropped,
  };
}

/**
 * PR-671 §1, SUFFIX-C: drop only the decided non-reaching tests in planned calls AFTER c(r), the call of the last test
 * that is reaching or undecided; a tail inside c(r) shares r's session and is kept. E0 and "none" are unchanged.
 * Throws when a test of S is in no planned call (a corrupt plan; the shadow writer warns by name).
 */
export function suffixByCall(
  d: ShadowDecision,
  calls: readonly (readonly number[])[],
): { readonly decisionC: ShadowDecision["decision"]; readonly droppedC: readonly string[] } {
  if (d.decision !== "SUFFIX") return { decisionC: d.decision, droppedC: d.dropped };
  const callOf = new Map<number, number>();
  for (const [ci, c] of calls.entries()) for (const i of c) callOf.set(i, ci);
  const r = d.pairs.length - d.dropped.length - 1;
  const cr = callOf.get(r);
  if (cr === undefined)
    throw new Error(`SUFFIX-C: test ${r} (the last kept) is in no planned call`);
  const droppedC = d.pairs.flatMap((p, i) => {
    if (i <= r) return [];
    const c = callOf.get(i);
    if (c === undefined) throw new Error(`SUFFIX-C: dropped test ${p.test} is in no planned call`);
    return c > cr ? [p.test] : [];
  });
  return { decisionC: droppedC.length > 0 ? "SUFFIX" : "none", droppedC };
}

/** One covering step of the mutant's own walk, as the shadow needs it. */
export interface WalkStep {
  readonly test: string;
  /** The planned call this step was sent in; `undefined` when it was not sent on the plan. */
  readonly planCall: number | undefined;
  readonly sessionId: number | undefined;
  readonly retried: boolean;
  /** The test's own server time. */
  readonly ownMs: number | undefined;
  /** The control's `elapsedMs` for the whole call (stamped at its end). */
  readonly callElapsedMs: number | undefined;
  /** The mutant's own warm reach at this test: true, false, or unanswered (`undefined`, never "not reached"). */
  readonly reachedActive: boolean | undefined;
}

/**
 * Spec §3.1 S2: the observed run left its plan when a step was not sent on the plan, a lost-ack retry happened, or the
 * session partition differs from the planned calls (one call in two sessions, or two calls in one).
 */
export function layoutDeviation(steps: readonly WalkStep[]): string | undefined {
  const sessionOfCall = new Map<number, number | undefined>();
  const callOfSession = new Map<number, number>();
  for (const s of steps) {
    if (s.planCall === undefined) return `${s.test} was not sent in its planned call`;
    if (s.retried) return `${s.test}'s call was retried after a lost answer`;
    if (s.sessionId === undefined) return `${s.test} has no session id`;
    const seen = sessionOfCall.get(s.planCall);
    if (seen !== undefined && seen !== s.sessionId)
      return `planned call ${s.planCall + 1} ran in two sessions`;
    sessionOfCall.set(s.planCall, s.sessionId);
    const other = callOfSession.get(s.sessionId);
    if (other !== undefined && other !== s.planCall)
      return `planned calls ${other + 1} and ${s.planCall + 1} shared session ${s.sessionId}`;
    callOfSession.set(s.sessionId, s.planCall);
  }
  return undefined;
}

/**
 * Spec §3.1 M2 with review S3: would the run have capped before the first dropped test d1? For SUFFIX, when the last
 * kept test r ran in d1's planned call, r's elapsed time is bounded above by the call's `elapsedMs` minus the own times
 * of the methods after r in that call (conservative: it over-states the elapsed time, so it errs toward "fires"). For
 * E0, d1 is the first test and the elapsed time is 0. `unobservable` when r did not run, or a figure is missing.
 */
export function capEdge(a: {
  readonly decision: ShadowDecision;
  readonly tests: readonly string[];
  readonly calls: readonly (readonly number[])[];
  readonly steps: readonly WalkStep[];
  readonly budgetMs: (test: string) => number;
}): "fires" | "clear" | "unobservable" | "n/a" {
  const d = a.decision;
  if (d.decision !== "E0" && d.decision !== "SUFFIX") return "n/a";
  const [d1] = d.dropped;
  if (d1 === undefined) return "n/a";
  const at = (elapsed: number) =>
    capEdgeWouldStop(elapsed, a.budgetMs(d1), PRUNE_GRACE_MS, PRUNE_CEILING_MS) ? "fires" : "clear";
  if (d.decision === "E0") return at(0);
  const rIndex = a.tests.indexOf(d1) - 1;
  const call = a.calls.find((c) => c.includes(rIndex));
  if (call === undefined || !call.includes(rIndex + 1)) return "clear"; // d1 starts its own call
  const r = a.tests[rIndex];
  const rStep = a.steps.find((s) => s.test === r);
  if (rStep?.callElapsedMs === undefined) return "unobservable";
  let after = 0;
  for (const i of call) {
    if (i <= rIndex) continue;
    const s = a.steps.find((x) => x.test === a.tests[i]);
    if (s?.ownMs === undefined) return "unobservable";
    after += s.ownMs;
  }
  return at(Math.max(0, rStep.callElapsedMs - after));
}

/** The pair state the scorer reads, beside the mutant's own warm reach at that test. */
export type OwnReach = "reached" | "not-reached" | "unanswered" | "not-run";

/**
 * PR-606: one mutant's `bc_prune_shadow` payload (read by scripts/p1-warm-score.ts). In `plan` mode only the layout is
 * recorded. In `shadow`: the decision from the FULL S, its deviation (layout, then the cap edge for d1), and per pair
 * the union's state beside the mutant's own reach, so a false drop (own reached, union not reached) is visible.
 */
export function pruneRowOf(a: {
  readonly mode: PruneMode;
  readonly mutant: ShadowMutant;
  readonly cold: (test: string) => LineEvidence | undefined;
  readonly reachLines: readonly string[];
  readonly walk: number;
  readonly verdict: string;
  readonly cause: string | undefined;
  readonly killer: string | undefined;
  /** Whether this run ran each replay twice (review S1: the scorer refuses a leg that did not). */
  readonly doubleReplay: boolean;
  readonly methods: readonly { readonly key: string; readonly budgetMs: number }[];
  readonly plan: {
    readonly calls: readonly (readonly number[])[];
    readonly offPlan: string | undefined;
  };
  readonly steps: readonly WalkStep[];
  /** PR-646: the `od` the walk was planned with (empty in `plan` mode, which runs no replay). */
  readonly od: ReadonlySet<string>;
  /** Each test in the batch's `od` -> the mutant whose replay added it. */
  readonly odFoundBy: ReadonlyMap<string, string>;
  readonly replay: PruneReplay | undefined;
  /** PR-671 (`on`): the file's qualification decision, and how the acting walk ended. Absent outside `on`. */
  readonly acting?: {
    readonly qualification: {
      readonly act: boolean;
      readonly why?: string;
      readonly netMs?: number;
    };
    /** Exactly the tests of the dropped planned calls; empty when the walk did not stop. */
    readonly prunedTests: readonly string[];
    /** `suffix N` or `e0`, set only when the walk stopped. */
    readonly pruned?: string;
    /** The first check that kept a decided drop from happening. */
    readonly notStopped?: string;
    /** §4: this walk was a picked audit (the stop was not taken), with its tests that would have been dropped. */
    readonly audit?: PruneAuditResult & {
      readonly kind: "walk";
      readonly dropped: readonly string[];
    };
  };
}) {
  const tests = a.methods.map((x) => x.key);
  const acting =
    a.acting === undefined
      ? {}
      : {
          qualification: a.acting.qualification,
          prunedTests: a.acting.prunedTests,
          pruned: a.acting.pruned ?? null,
          notStopped: a.acting.notStopped ?? null,
          audit: a.acting.audit ?? null,
        };
  const layout = layoutDeviation(a.steps);
  const od = [...a.od].sort();
  const base = {
    ...acting,
    od,
    odFoundBy: Object.fromEntries(od.map((t) => [t, a.odFoundBy.get(t) ?? null])),
    walk: a.walk,
    verdict: a.verdict,
    cause: a.cause ?? null,
    killer: a.killer ?? null,
    tests,
    calls: a.plan.calls,
    offPlan: a.plan.offPlan ?? null,
    layoutDeviation: layout ?? null,
    steps: a.steps,
  };
  if (a.mode === "plan")
    return a.replay?.reuse !== undefined ? { ...base, reuse: a.replay.reuse } : base;
  const warm: WarmOutcome = a.replay?.warm ?? {
    kind: "none",
    why: "no replay (ineligible, or a null bcReachLine)",
  };
  const ev = warmEvidence(warm, a.reachLines);
  const decide = (deviated: string | undefined) =>
    decideShadow({
      mutant: a.mutant,
      tests,
      warm: ev,
      cold: a.cold,
      deviated,
      od: a.od,
      ...(a.replay?.checkedLines !== undefined
        ? { checkedLines: new Set(a.replay.checkedLines) }
        : {}),
    });
  // Review S2: the decision as if the layout held, kept beside the scored one, so a deviation that came only in calls
  // the acting prune would never send can still be scored for false drops and dropped-test kills.
  const onPlan = decide(undefined);
  const budget = new Map(a.methods.map((x) => [x.key, x.budgetMs]));
  const edge = capEdge({
    decision: onPlan,
    tests,
    calls: a.plan.calls,
    steps: a.steps,
    budgetMs: (t) => budget.get(t) ?? Number.POSITIVE_INFINITY,
  });
  const deviated =
    layout ?? (edge === "fires" ? "the cap edge fires before the first dropped test" : undefined);
  const decision = deviated === undefined ? onPlan : decide(deviated);
  let firstDeviatingStep: number | null = null;
  if (layout !== undefined)
    for (let i = 0; i < a.steps.length && firstDeviatingStep === null; i++)
      if (layoutDeviation(a.steps.slice(0, i + 1)) !== undefined) firstDeviatingStep = i;
  const own = new Map(a.steps.map((s) => [s.test, s.reachedActive]));
  const ownOf = (t: string): OwnReach => {
    if (!own.has(t)) return "not-run";
    const r = own.get(t);
    return r === undefined ? "unanswered" : r ? "reached" : "not-reached";
  };
  return {
    ...base,
    replay:
      a.replay === undefined
        ? null
        : {
            key: a.replay.key ?? null,
            keys: a.replay.keys,
            replans: a.replay.replans,
            odAdded: a.replay.odAdded,
            ms: Math.round(a.replay.ms),
            ...(a.replay.reuse !== undefined ? { reuse: a.replay.reuse } : {}),
            kind: a.replay.warm.kind,
            none:
              a.replay.warm.kind === "none"
                ? a.replay.warm.why
                : a.replay.warm.kind === "one"
                  ? "none" in a.replay.warm.verdict
                    ? a.replay.warm.verdict.none
                    : null
                  : null,
            doubleDisagrees:
              a.replay.warm.kind === "two"
                ? (replaysDisagree(a.replay.warm.first, a.replay.warm.second, a.reachLines) ?? null)
                : null,
          },
    evidence: "none" in ev ? ev.none : "evidence",
    eligible: decision.eligible,
    ineligible: decision.ineligible,
    decision: decision.decision,
    dropped: decision.dropped,
    ...suffixByCall(decision, a.plan.calls),
    deviated: deviated ?? null,
    capEdge: edge,
    pairs: decision.pairs.map((p) => ({ test: p.test, state: p.state, own: ownOf(p.test) })),
    doubleReplay: a.doubleReplay,
    firstDeviatingStep,
    ifOnPlan:
      deviated === undefined
        ? null
        : {
            decision: onPlan.decision,
            dropped: onPlan.dropped,
            ...suffixByCall(onPlan, a.plan.calls),
            pairs: onPlan.pairs.map((p) => ({ test: p.test, state: p.state, own: ownOf(p.test) })),
          },
  };
}

/** The test key the prune uses (`<codeunitId>.<method>`, the replay's own spelling). */
export const pruneTestKey = (ref: TestMethodRef): string => `${ref.codeunitId}.${ref.method}`;
