// R1583: for each survivor, whether a baseline test that judged no mutant (not run to a verdict, or not passed) could have
// killed it. No verdict changes. The reach is worked out per batch from that batch's own baseline (`unjudgedReachOf`, sent
// as the `unjudged-tests` event) and never stored, so a carried row is judged by today's baseline.
import {
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_REACHED_TAG,
  onlyAloneCuts,
  refusedNearbyTests,
  refusedReachedTests,
} from "./al-runner-v3-backend";
import {
  type BackendKind,
  type TestMethodRef,
  type TestVerdict,
  isBcServer,
  isBcdevClient,
} from "./backend";
import { SURVIVING_VERDICTS } from "./equivalence-marks";
import type { RunEvent } from "./events";
import {
  type MemberSite,
  isBcdevNotRunBaselineRow,
  isNotRunBaselineRow,
  refusedReach,
} from "./not-run-survivors";
import type { MutantOutcome, SessionOutcome, SessionReport } from "./report";

/** On a surviving row. Absent in a report that has `failedAtBaseline`: every test of the row's batch passed, so no doubt. */
export interface Unjudged {
  /**
   * `reached`: such a test had run the mutant's procedure or trigger, or its statement when run alone. `nearby`: one is in
   * the codeunit of a covering test. `not-known`: the batch had such a test, and nothing ties it to this mutant.
   */
  readonly state: "reached" | "nearby" | "not-known";
  /** The tests behind the state that were not run to a verdict. */
  readonly notRun?: readonly string[];
  /** The tests behind the state that did not pass at this run's baseline. */
  readonly failed?: readonly string[];
  /** `lethal verify` only: tests that were not green in the source run, which does not say why, or not in which batch. */
  readonly reasonNotKnown?: readonly string[];
  /** On `reached` only: how many more such tests are nearby. */
  readonly alsoNearby?: number;
}

type BaselineEvent = Extract<RunEvent, { type: "baseline-batch-finished" }>;
export type UnjudgedTestsEvent = Extract<RunEvent, { type: "unjudged-tests" }>;

/**
 * Per covered mutant, the tests of this baseline that did not pass and reach it, or stand near it; `undefined` when every
 * test passed. `nearby` goes by codeunit id, never by a name. Limit, as for `refusedReach`: a test that was not first in
 * its codeunit's request lacks the start lines (R1431), so code only they reach reads `nearby`.
 */
export function unjudgedReachOf(
  baseline: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[],
  mutants: readonly (MemberSite & { readonly mutantId: string })[],
  covering: ReadonlyMap<string, readonly TestMethodRef[]>,
  /** Did coverage place the mutant? If not (coverage off, or `all-green`), every green test "covers" it and near says nothing. */
  placed: (mutantId: string) => boolean,
): Pick<UnjudgedTestsEvent, "tests" | "rows"> | undefined {
  const nonPass = baseline.filter((b) => b.verdict.outcome !== "pass");
  if (nonPass.length === 0) return undefined;
  const nameOf = (ref: TestMethodRef) => `${ref.codeunitName}.${ref.method}`; // `qualifiedTestName`
  const tests = [...new Set(nonPass.map((b) => nameOf(b.ref)))].sort();
  const index = new Map(tests.map((t, i) => [t, i]));
  const at = (name: string): number => {
    const i = index.get(name);
    if (i === undefined)
      throw new Error(`unjudgedReachOf: ${name} is not in the batch's list (a bug)`);
    return i;
  };
  const reach = refusedReach(
    nonPass.map(({ ref, verdict: v }) => ({
      ref,
      ...(v.coverage !== undefined ? { coverage: v.coverage } : {}),
      ...(typeof v.aloneCoverage === "object" ? { aloneCoverage: v.aloneCoverage } : {}),
    })),
  );
  const inCodeunit = new Map<number, Set<number>>();
  for (const { ref } of nonPass) {
    const set = inCodeunit.get(ref.codeunitId) ?? new Set<number>();
    inCodeunit.set(ref.codeunitId, set.add(at(nameOf(ref))));
  }
  const rows = mutants.flatMap((m) => {
    const tests = covering.get(m.mutantId);
    if (tests === undefined) return []; // not covered: never a survivor
    const reached = new Set(reach(m).map(at));
    const near = new Set<number>();
    if (placed(m.mutantId)) {
      for (const id of new Set(tests.map((t) => t.codeunitId))) {
        for (const i of inCodeunit.get(id) ?? []) if (!reached.has(i)) near.add(i);
      }
    }
    if (reached.size === 0 && near.size === 0) return [];
    const sorted = (s: ReadonlySet<number>) => [...s].sort((a, b) => a - b);
    return {
      mutantId: m.mutantId,
      ...(reached.size > 0 ? { reached: sorted(reached) } : {}),
      ...(near.size > 0 ? { near: sorted(near) } : {}),
    };
  });
  return { tests, rows };
}

/** Why a baseline row judges no mutant; `undefined` for a pass. Total: every other row gets a reason. */
export function unjudgedReason(
  kind: BackendKind,
  v: BaselineEvent["verdicts"][number],
): "notRun" | "failed" | undefined {
  if (v.outcome === "pass") return undefined;
  if (v.outcome !== "fail" && v.outcome !== "error") return "notRun";
  // The client path sets `notRun` on a test that ran and failed, for `notRunAtBaseline`.
  if (isBcdevClient(kind) && v.outcome === "fail") return "failed";
  return (isBcServer(kind) ? isBcdevNotRunBaselineRow(v) : isNotRunBaselineRow(v))
    ? "notRun"
    : "failed";
}

export interface FoldedUnjudged {
  readonly outcomes: readonly SessionOutcome[];
  /** Not run to a verdict in at least one batch. */
  readonly notRunTests: readonly string[];
  /** Did not pass in at least one batch, and in no batch were not run. */
  readonly failedTests: readonly string[];
  /** Surviving rows of a batch whose tests all passed. */
  readonly noDoubt: number;
}

/**
 * Puts `unjudged` on every surviving row. Call it after every step that changes a verdict. A missing or doubled event, or
 * one whose tests are not exactly the batch's tests that did not pass, throws: read as `not-known` it would hide a bug.
 */
export function foldUnjudged(
  kind: BackendKind,
  baselines: readonly BaselineEvent[],
  events: readonly UnjudgedTestsEvent[],
  outcomes: readonly SessionOutcome[],
): FoldedUnjudged {
  const bug = (batch: number, what: string) =>
    new Error(`foldUnjudged: batch ${batch}: ${what} (R1583, a bug)`);
  type Reasons = Map<string, Set<"notRun" | "failed">>;
  const reasonsOf = new Map<number, Reasons>();
  for (const b of baselines) {
    const reasons: Reasons = reasonsOf.get(b.batchIndex) ?? new Map();
    for (const v of b.verdicts) {
      const why = unjudgedReason(kind, v);
      // By name: two codeunits of one name can hold a green and a red test of the same full name.
      if (why !== undefined) reasons.set(v.name, (reasons.get(v.name) ?? new Set()).add(why));
    }
    reasonsOf.set(b.batchIndex, reasons);
  }
  const reachOf = new Map<
    number,
    {
      readonly tests: readonly string[];
      readonly rows: ReadonlyMap<string, UnjudgedTestsEvent["rows"][number]>;
    }
  >();
  for (const e of events) {
    if (reachOf.has(e.batchIndex)) throw bug(e.batchIndex, "two unjudged-tests events");
    const want = reasonsOf.get(e.batchIndex);
    const got = new Set(e.tests);
    if (want === undefined || got.size !== want.size || e.tests.some((t) => !want.has(t))) {
      throw bug(
        e.batchIndex,
        `the unjudged-tests event names ${got.size} test(s), and the baseline has ${want?.size ?? "no"} that did not pass, or other ones`,
      );
    }
    reachOf.set(e.batchIndex, {
      tests: e.tests,
      rows: new Map(e.rows.map((r) => [r.mutantId, r])),
    });
  }
  let noDoubt = 0;
  const out = outcomes.map((o) => {
    if (!SURVIVING_VERDICTS.has(o.verdict)) return o;
    const reasons = reasonsOf.get(o.batchIndex);
    if (reasons === undefined)
      throw bug(o.batchIndex, "a survivor, but no baseline-batch-finished event");
    if (reasons.size === 0) {
      noDoubt++;
      return o;
    }
    const batch = reachOf.get(o.batchIndex);
    if (batch === undefined)
      throw bug(
        o.batchIndex,
        "a survivor and a test that did not pass, but no unjudged-tests event",
      );
    const row = batch.rows.get(o.mutant.mutantId);
    const reached = row?.reached ?? [];
    const near = row?.near ?? [];
    const named = (reached.length > 0 ? reached : near).map((i) => {
      const name = batch.tests[i];
      if (name === undefined) throw bug(o.batchIndex, `the unjudged-tests event has no test ${i}`);
      return name;
    });
    const because = (why: "notRun" | "failed") =>
      named.filter((t) => reasons.get(t)?.has(why) === true);
    return {
      ...o,
      unjudged: unjudgedOf(reached.length, near.length, because("notRun"), because("failed")),
    };
  });
  const all = [...reasonsOf.values()].flatMap((r) => [...r]);
  const notRunTests = new Set(all.flatMap(([t, why]) => (why.has("notRun") ? [t] : [])));
  const failedTests = new Set(all.flatMap(([t]) => (notRunTests.has(t) ? [] : [t])));
  return {
    outcomes: out,
    notRunTests: [...notRunTests].sort(),
    failedTests: [...failedTests].sort(),
    noDoubt,
  };
}

/** The tests behind the state, in words; `""` for `not-known`. `most`: name at most so many per reason. */
export function unjudgedWhy(u: Unjudged, most = Number.POSITIVE_INFINITY): string {
  const names = (tests: readonly string[]) =>
    tests.length > most
      ? `${tests.slice(0, most).join(", ")} and ${tests.length - most} more test(s)`
      : tests.join(", ");
  return [
    ...(u.notRun !== undefined ? [`not run: ${names(u.notRun)}`] : []),
    ...(u.failed !== undefined ? [`did not pass: ${names(u.failed)}`] : []),
    ...(u.alsoNearby !== undefined ? [`and ${u.alsoNearby} test(s) near`] : []),
  ].join("; ");
}

/**
 * A row's `unjudged`, also from a report written before the field: there the notes give `reached` and `nearby`, and
 * without a note a row has no doubt only when the report says that every test was run and passed. `undefined`: no doubt.
 */
export function readUnjudged(
  r: Pick<SessionReport, "failedAtBaseline" | "notRunAtBaseline" | "stalePartRefused"> & {
    readonly unsupportedTests?: readonly string[];
    readonly testPageRefused?: SessionReport["testPageRefused"];
  },
  m: Pick<MutantOutcome, "verdict" | "failureNote" | "unjudged">,
): Unjudged | undefined {
  if (!SURVIVING_VERDICTS.has(m.verdict)) return undefined;
  if (r.failedAtBaseline !== undefined) return m.unjudged;
  const note = m.failureNote ?? "";
  const named = (tests: readonly string[] | undefined) =>
    tests !== undefined && tests.length > 0 ? { notRun: tests } : {};
  if (note.includes(V3_REFUSED_REACHED_TAG)) {
    return { state: "reached", ...named(refusedReachedTests(note)) };
  }
  if (note.includes(V3_REFUSED_NEARBY_TAG)) {
    return { state: "nearby", ...named(refusedNearbyTests(note)) };
  }
  if (note.includes(V3_ONLY_ALONE_TAG)) return { state: "nearby", ...named(onlyAloneCuts(note)) };
  const allPassed =
    r.notRunAtBaseline?.length === 0 &&
    r.unsupportedTests?.length === 0 &&
    r.stalePartRefused === undefined &&
    r.testPageRefused === undefined;
  return allPassed ? undefined : { state: "not-known" };
}

export function unjudgedOf(
  reached: number,
  near: number,
  notRun: readonly string[],
  failed: readonly string[],
): Unjudged {
  if (reached === 0 && near === 0) return { state: "not-known" };
  return {
    state: reached > 0 ? "reached" : "nearby",
    ...(notRun.length > 0 ? { notRun } : {}),
    ...(failed.length > 0 ? { failed } : {}),
    ...(reached > 0 && near > 0 ? { alsoNearby: near } : {}),
  };
}
