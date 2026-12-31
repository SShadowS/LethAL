/**
 * `SessionReport.changedTests.older`: what became of every kill and every error of the older run.
 * Each row starts as "not known". `settle` is the only way out of that state, and only with a proof,
 * so a case nobody thought of is named and never lost in silence.
 */
import { WHY } from "./changed-tests-plan";
import { resolveKiller } from "./hybrid-gate";
import type { SessionOutcome } from "./report";
import { noCoverageDoubt, survivorDoubt } from "./survivor-doubt";

// Flat on purpose: scripts/generate-schemas.ts reads members, not heritage.
/** A kill or an error of the older run, before any test of this run was asked. */
export interface ChangedTestsOlderRow {
  /** Its row in the store. */
  readonly row: number;
  readonly was: "kill" | "error";
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly codeunitName: string;
  readonly procedureName: string;
  /** The test that killed it then, under its name of today. Absent: the older run does not say which. */
  readonly killer?: string;
  /** The kill needed several test codeunits in one session. */
  readonly together: boolean;
  /** Today's mutants it can be: the proven one alone, else every one. */
  readonly mutants: readonly string[];
  /** Measured again with every covering test. */
  readonly asked: boolean;
  /** Why it cannot be held. Absent: the baselines decide. */
  readonly notHeld?: string;
  /** Why no result of its mutants can settle it. */
  readonly noAnswer?: string;
}

export interface ChangedTestsRowNote {
  readonly row: number;
  readonly why: string;
}

export interface ChangedTestsRedCover {
  readonly mutantCode: string;
  readonly tests: readonly string[];
}

/** What one batch's baseline says of the older rows. */
export interface ChangedTestsRowCheck {
  /** Kills whose killer passes here and enters the mutant's procedure. */
  readonly holds: readonly number[];
  readonly fails: readonly ChangedTestsRowNote[];
  /** Asked rows where "nobody kills it now" is no lost kill, and why. */
  readonly noLoss: readonly ChangedTestsRowNote[];
  /** Asked rows with a test in their older killer's codeunit that does not pass: it can spoil what a later test shows. */
  readonly spoiled: readonly number[];
  /** Tests that do not pass now, and may reach an asked mutant or stand in the codeunit that killed it then. */
  readonly redCovers: readonly ChangedTestsRedCover[];
}

/** An older row that this run answered. */
export interface ChangedTestsSettledRow {
  readonly was: "kill" | "error";
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly codeunitName: string;
  readonly procedureName: string;
  readonly killer?: string;
  readonly mutants: readonly string[];
  /** For a kill, `not-killed` and `not-reached` are a LOST kill. */
  readonly now: "killed" | "not-killed" | "not-reached";
  /** The test that kills it now, when that is known. */
  readonly by?: string;
  /**
   * With a lost kill: changed or new tests that did not run to their end, so whether they reach the mutant is not known. With
   * an older error that is `not-killed`: these, and the other tests that do not pass now and may reach it (R1588).
   */
  readonly redTests?: readonly string[];
  /** With `not-killed`: what LethAL marks the survivor with. It does not take the answer away. */
  readonly note?: string;
}

/** An older row this run does not settle: `why` says what stands against an answer. */
export interface ChangedTestsUnknownRow {
  readonly was: "kill" | "error";
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly codeunitName: string;
  readonly procedureName: string;
  readonly killer?: string;
  readonly mutants: readonly string[];
  readonly why: string;
}

/** `all` = the others together. */
export interface ChangedTestsKillSum {
  readonly all: number;
  /** Not measured: an unchanged test had killed it, passes now and enters its procedure, and the app did not change. */
  readonly held: number;
  /** The same, but `apart` says why that is no full proof in this run. */
  readonly heldApart: number;
  /** A test killed it in this run. */
  readonly killed: number;
  /** No covering test kills it any more. */
  readonly lost: number;
  /** Survived every covering test that passes, but a refused test of another codeunit runs its procedure: perhaps lost (R1570). */
  readonly inDoubt: number;
  readonly notKnown: number;
}

/** `all` = the others together. The older run did not say "killed", so none of these is a lost kill. */
export interface ChangedTestsErrorSum {
  readonly all: number;
  readonly killed: number;
  readonly notKilled: number;
  readonly notKnown: number;
}

export interface ChangedTestsOlder {
  readonly kills: ChangedTestsKillSum;
  readonly errors: ChangedTestsErrorSum;
  /** Why what holds is counted as `heldApart`. Empty: it is counted as `held`. */
  readonly apart: readonly string[];
  readonly settled: readonly ChangedTestsSettledRow[];
  /** The kills of `kills.inDoubt`: survived now, and neither lost nor held. `why` names the refused tests. */
  readonly inDoubt: readonly ChangedTestsUnknownRow[];
  readonly notKnown: readonly ChangedTestsUnknownRow[];
}

export class LedgerSumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerSumError";
  }
}

export interface LedgerFacts {
  readonly older: readonly ChangedTestsOlderRow[];
  /** Counted from the older run's own rows. */
  readonly olderKills: number;
  readonly olderErrors: number;
  /** Why no kill holds that was not measured now: this run is not proven to have built the older run's app (R1565). */
  readonly noneHolds: string | undefined;
  readonly apart: readonly string[];
  /** Every batch's; `stands: false` when the batch was taken back. */
  readonly checks: ReadonlyArray<{
    readonly rows: ChangedTestsRowCheck;
    readonly stands: boolean;
  }>;
  /** Changed or new tests that do not pass in a baseline of this run. */
  readonly editedRed: readonly string[];
  readonly outcomes: ReadonlyArray<
    Pick<SessionOutcome, "mutant" | "verdict" | "failureNote" | "killingTest" | "coveringTests">
  >;
  /** The mutants a changed test alone killed, and which one. */
  readonly answeredKilled: ReadonlyMap<string, string | undefined>;
}

export const LEDGER_WHY = {
  noBaseline: "no run of the whole suite stands, so nobody knows whether its killer still passes",
  noReason: "nothing in this run proves it",
  notMeasured: "its mutant has no result in this run",
  noWalk: "it needed several test codeunits, and they were not tried together now",
  mayReach:
    "no test that passes kills it, but tests that do not pass now may reach it, or stand in the codeunit that killed it then: ",
  appChanged:
    "the app changed since, or that is not known, so its old killer may not kill it any more, and this run did not measure it",
  buildChanged:
    "a file of the build changed during this run, so its old killer may not kill it any more, and this run did not measure it",
} as const;

/** The mark of a survivor whose covering codeunits also ran in one session, in order (R1173). */
const WALKED = "[singleinstance-carry-walked]";

type Now =
  | {
      readonly now: ChangedTestsSettledRow["now"];
      readonly by?: string | undefined;
      readonly note?: string;
    }
  | { readonly inDoubt: string }
  | { readonly why: string };
type State = "held" | Now;

export function ledgerOf(f: LedgerFacts): ChangedTestsOlder {
  const standing = f.checks
    .filter((c) => c.stands)
    .map((c) => ({
      holds: new Set(c.rows.holds),
      fails: new Map(c.rows.fails.map((n) => [n.row, n.why])),
    }));
  // What any baseline found against the word "lost" counts, also one that was taken back.
  // The time limit first, so that any other reason for the same row replaces it: it alone lets `no-coverage` be a loss.
  const notes = f.checks.flatMap((c) => c.rows.noLoss);
  const noLoss = new Map(
    [
      ...notes.filter((n) => n.why === WHY.timeLimit),
      ...notes.filter((n) => n.why !== WHY.timeLimit),
    ].map((n) => [n.row, n.why]),
  );
  const spoiled = new Set(f.checks.flatMap((c) => c.rows.spoiled));
  const redCovers = new Map<string, readonly string[]>();
  for (const { mutantCode, tests } of f.checks.flatMap((c) => c.rows.redCovers))
    redCovers.set(mutantCode, [...new Set([...(redCovers.get(mutantCode) ?? []), ...tests])]);
  const outcomes = new Map(f.outcomes.map((o) => [o.mutant.mutantId, o]));

  /** Why the older kill is not proven to hold; `undefined` is the proof. */
  const notHeld = (r: ChangedTestsOlderRow): string | undefined => {
    if (r.was !== "kill" || r.asked || r.notHeld !== undefined)
      return r.notHeld ?? LEDGER_WHY.noReason;
    if (standing.length === 0) return LEDGER_WHY.noBaseline;
    const against = standing.find((c) => !c.holds.has(r.row));
    if (against !== undefined) return against.fails.get(r.row) ?? LEDGER_WHY.noReason;
    // Last, so that a reason of the row's own is said first. The killer passing without the mutant proves nothing here:
    // with the mutant it may run into the changed code (R1565).
    return f.noneHolds;
  };
  const nowOf = (r: ChangedTestsOlderRow, code: string): Now => {
    if (f.answeredKilled.has(code)) return { now: "killed", by: f.answeredKilled.get(code) };
    const o = outcomes.get(code);
    if (o === undefined) return { why: LEDGER_WHY.notMeasured };
    if (o.verdict === "killed" || o.verdict === "timeout-killed") {
      const { killingTest, coveringTests = [] } = o;
      // The row names the method alone. Where two covering tests have that name, nobody can say which it was.
      const by = resolveKiller({
        coveringTests,
        ...(killingTest !== undefined ? { killingTest } : {}),
      });
      return { now: "killed", by };
    }
    if (o.verdict !== "survived" && o.verdict !== "no-coverage")
      return { why: o.failureNote ?? `its mutant ended as ${o.verdict}` };
    const against = noLoss.get(r.row);
    // No time limit has a part in a mutant that no test reaches: it did not run.
    const byLimit = o.verdict === "no-coverage" && against === WHY.timeLimit;
    if (against !== undefined && !byLimit) return { why: against };
    if (o.verdict === "no-coverage") {
      const unsure = noCoverageDoubt(o.failureNote);
      return unsure === undefined ? { now: "not-reached" } : { why: unsure };
    }
    // Only a survivor ran every test that covers it, and each one passed (R198).
    if (r.together && o.failureNote?.includes(WALKED) !== true) return { why: LEDGER_WHY.noWalk };
    const doubt = survivorDoubt(o.failureNote);
    if (doubt === undefined) return { now: "not-killed" };
    if ("beside" in doubt) return { now: "not-killed", note: doubt.beside };
    // R1570: the older killer's codeunit ran clean, so only a refused test of another codeunit stands against "lost". A
    // kill by several codeunits is left out: the walk puts them into one entry, so a refused test in any of them counts.
    const clean = standing.length > 0 && !spoiled.has(r.row) && r.killer !== undefined;
    return doubt.reached !== undefined && clean && r.was === "kill" && !r.together
      ? { inDoubt: doubt.why }
      : { why: doubt.why };
  };
  const settle = (r: ChangedTestsOlderRow): State => {
    const why = notHeld(r);
    if (why === undefined) return "held";
    if (r.noAnswer !== undefined) return { why: r.noAnswer };
    const each = r.mutants.map((code) => nowOf(r, code));
    const killed = each.filter((x) => "now" in x && x.now === "killed");
    const [first] = killed;
    if (first !== undefined && "now" in first && killed.length === each.length)
      return each.length === 1 ? first : { now: "killed" };
    // It was not asked with every covering test, so that no changed test kills it says nothing.
    if (!r.asked) return { why };
    const open = each.find((x) => "why" in x);
    if (open !== undefined) return open;
    if (killed.length > 0)
      return { why: `it can be ${each.length} mutants of today, and ${killed.length} are killed` };
    if (each.length === 0) return { why: LEDGER_WHY.noReason };
    const inDoubt = each.find((x) => "inDoubt" in x);
    if (inDoubt !== undefined) return inDoubt;
    const reached = each.some((x) => "now" in x && x.now === "not-killed");
    const notes = [...new Set(each.flatMap((x) => ("now" in x ? (x.note ?? []) : [])))];
    return {
      now: reached ? "not-killed" : "not-reached",
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  };

  const kills = { held: 0, heldApart: 0, killed: 0, lost: 0, inDoubt: 0, notKnown: 0 };
  const errors = { killed: 0, notKilled: 0, notKnown: 0 };
  const settled: ChangedTestsSettledRow[] = [];
  const inDoubt: ChangedTestsUnknownRow[] = [];
  const notKnown: ChangedTestsUnknownRow[] = [];
  for (const r of f.older) {
    const { row: _row, together: _t, asked: _a, notHeld: _n, noAnswer: _na, ...named } = r;
    const sum = r.was === "kill" ? kills : errors;
    const may = [...new Set(r.mutants.flatMap((m) => redCovers.get(m) ?? []))];
    const red = [...new Set([...may, ...f.editedRed])];
    const said = settle(r);
    // R1588: "lost" speaks of the codeunit that killed it and of the tests that may reach it: a changed test of another
    // codeunit that stopped early elsewhere stands beside it. That no test reaches an older error speaks of every test.
    const against =
      said === "held" || !("now" in said) || said.now === "killed"
        ? []
        : r.was === "kill"
          ? may
          : said.now === "not-reached"
            ? red
            : [];
    const state: State =
      against.length > 0 ? { why: `${LEDGER_WHY.mayReach}${against.join(", ")}` } : said;
    if (state === "held") {
      kills[f.apart.length > 0 ? "heldApart" : "held"] += 1;
    } else if ("inDoubt" in state) {
      kills.inDoubt += 1;
      inDoubt.push({ ...named, why: state.inDoubt });
    } else if ("why" in state) {
      sum.notKnown += 1;
      notKnown.push({ ...named, why: state.why });
    } else {
      if (state.now === "killed") sum.killed += 1;
      else if (r.was === "kill") kills.lost += 1;
      else errors.notKilled += 1;
      settled.push({
        ...named,
        now: state.now,
        ...(state.by !== undefined ? { by: state.by } : {}),
        ...(state.now !== "killed" && red.length > 0 ? { redTests: red } : {}),
        ...(state.note !== undefined ? { note: state.note } : {}),
      });
    }
  }
  checkSum("kill", f.olderKills, kills);
  checkSum("error", f.olderErrors, errors);
  return {
    kills: { all: f.olderKills, ...kills },
    errors: { all: f.olderErrors, ...errors },
    apart: f.apart,
    settled,
    inDoubt,
    notKnown,
  };
}

/** A row that reached none of the states is a fault of LethAL, never a smaller number in a report. */
function checkSum(what: string, all: number, parts: Readonly<Record<string, number>>): void {
  const sum = Object.values(parts).reduce((n, x) => n + x, 0);
  if (sum !== all)
    throw new LedgerSumError(
      `the older run has ${all} ${what}(s), and the report accounts for ${sum} of them`,
    );
}
