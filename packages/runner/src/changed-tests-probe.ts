/**
 * The probe: what the changed tests reach NOW, asked once on the app without mutants, before the
 * run knows which mutants to build. Its answer only chooses mutants; it is never a verdict. A
 * probe that looks wrong stops the run (`ProbeFailedError`), and what it cannot say is "unknown",
 * never "reaches nothing".
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { ExecutionBackend, TestMethodRef, TestVerdict } from "./backend";
import type { PlanInputs } from "./changed-tests-plan";
import { buildCoverageIndex, coverageSplitter, testKeyOf, unreachedTables } from "./selection";
import type { MutantVerdictRow } from "./store";
import { testDigestKey } from "./test-digest";

export class ProbeFailedError extends Error {
  constructor(message: string) {
    super(`the probe of the changed tests failed: ${message}`);
    this.name = "ProbeFailedError";
  }
}

export interface ProbeRow {
  readonly ref: TestMethodRef;
  readonly verdict: Pick<TestVerdict, "outcome" | "coverage" | "startCoverage" | "runnerRow">;
}

/** The green tests (`testDigestKey`) that reach a mutant's procedure, or its object for a trigger. */
export type Reach = PlanInputs["reach"];

export const qualified = (t: TestMethodRef): string => `${t.codeunitName}.${t.method}`;
const some = (names: readonly string[]): string =>
  `${names.slice(0, 5).join(", ")}${names.length > 5 ? `, and ${names.length - 5} more` : ""}`;

/**
 * Runs `tests` once on the artifact in `dir`, which holds no mutant. The backend is the run's own,
 * so build, settings and isolation are the run's. `undefined`: `spent` ended it.
 */
export async function runProbe(a: {
  readonly backend: Pick<
    ExecutionBackend,
    "baselinePhase" | "capabilities" | "deploy" | "useSessionTests"
  >;
  /** What a test is run on: `backend`, or its lane 0 once it has lanes (R766). */
  readonly runsOn: Pick<ExecutionBackend, "activate" | "run">;
  readonly dir: string;
  readonly tests: readonly TestMethodRef[];
  /** The run's whole suite and its undecided tests: the backend gets them back at the end. */
  readonly suite: readonly TestMethodRef[];
  readonly undecidedKept: readonly TestMethodRef[];
  readonly timeoutMs: number;
  readonly spent: () => boolean;
}): Promise<readonly ProbeRow[] | undefined> {
  const { backend } = a;
  const { coverage } = backend.capabilities();
  const rows: ProbeRow[] = [];
  backend.useSessionTests?.(a.tests, a.undecidedKept);
  try {
    await backend.deploy(a.dir);
    backend.baselinePhase?.(true);
    try {
      await a.runsOn.activate(null);
      for (const ref of a.tests) {
        if (a.spent()) return undefined;
        rows.push({ ref, verdict: await a.runsOn.run(ref, { coverage, timeoutMs: a.timeoutMs }) });
      }
      // A call that was cut by the stop is no answer.
      return a.spent() ? undefined : rows;
    } finally {
      await backend.baselinePhase?.(false, rows.length === a.tests.length);
    }
  } finally {
    backend.useSessionTests?.(a.suite, a.undecidedKept);
  }
}

/** Refuses rows that are not one per test. */
function assertWhole(tests: readonly TestMethodRef[], rows: readonly ProbeRow[]): void {
  const count = new Map(tests.map((t) => [testDigestKey(t), 0]));
  for (const { ref } of rows) {
    const n = count.get(testDigestKey(ref));
    if (n === undefined) throw new ProbeFailedError(`${qualified(ref)} was not asked for`);
    count.set(testDigestKey(ref), n + 1);
  }
  const odd = tests.filter((t) => count.get(testDigestKey(t)) !== 1).map(qualified);
  if (odd.length > 0) throw new ProbeFailedError(`not exactly one answer for ${some(odd)}`);
}

const placed = (r: MutantVerdictRow): boolean =>
  r.coverageAttribution === "exact" || r.coverageAttribution === "line";

/**
 * Whether tests passed and none of them has a line of the app in its coverage. An edit can do that to the tests it
 * touched. If one of `unchanged` reached the app in the older run, it is the probe that is wrong.
 */
export function noneReaches(
  was: readonly MutantVerdictRow[],
  unchanged: readonly TestMethodRef[],
  rows: readonly ProbeRow[],
): boolean {
  const green = rows.filter((r) => r.verdict.outcome === "pass");
  if (green.length === 0 || green.some((r) => (r.verdict.coverage?.entries.length ?? 0) > 0))
    return false;
  const reachedThen = new Set(was.filter(placed).flatMap((r) => r.coveringTests ?? []));
  const lost = unchanged.map(qualified).filter((t) => reachedThen.has(t));
  if (lost.length > 0)
    throw new ProbeFailedError(
      `${green.length} test(s) passed, and none has a line of the app in its coverage; unchanged ones had: ${some(lost)}`,
    );
  return true;
}

/** What `rows` say of `mutants`. */
export interface SuiteReach {
  readonly reach: Reach;
  /**
   * `reach`, only where a test's own lines name the mutant's procedure. A trigger is placed by its object, and what ran
   * before the test holds the whole body of its codeunit's first one (R1431).
   */
  readonly enters: Reach;
  /** A green test's coverage, or what ran before it, is not known: its absence proves nothing. */
  readonly blind: boolean;
}

/**
 * By procedure and by object, never by line: the lines of these rows are not those of the build
 * `mutants` came from. `refused`: `coverageFilter`'s.
 */
export function suiteReach(
  tests: readonly TestMethodRef[],
  rows: readonly ProbeRow[],
  mutants: readonly MutantManifestEntry[],
  refused: ReadonlyMap<string, string>,
): SuiteReach {
  assertWhole(tests, rows);
  const green = rows.filter((r) => r.verdict.outcome === "pass");
  const splitter = coverageSplitter({
    baseline: rows,
    green,
    nonGreenIndex: buildCoverageIndex([]),
    lineTrusted: () => false,
    localsAreUnnameable: false,
    refused,
    isUnreached: unreachedTables(rows, { tests: tests.length, lineTrusted: () => true }),
  });
  const split = splitter.split(mutants, () => {});
  const blind =
    splitter.unknownStarts.length > 0 || green.some((r) => r.verdict.coverage === undefined);
  const reach: Reach = ({ mutantId }) => {
    // "all-green" is what the split says when it could place the mutant nowhere.
    const guessed = split.attribution.get(mutantId) === "all-green";
    const by = guessed ? undefined : split.covered.get(mutantId);
    if (by !== undefined) return by.map(testDigestKey);
    const cannotSay =
      blind || guessed || split.refused.has(mutantId) || split.unplaceable.has(mutantId);
    return cannotSay ? "unknown" : [];
  };
  const named = (id: string) => !split.covered.has(id) || split.attribution.get(id) === "exact";
  const enters: Reach = (m) => {
    const by = named(m.mutantId) ? reach(m) : "unknown";
    const before = split.added.get(m.mutantId);
    if (by === "unknown" || before === undefined) return by;
    const own = split.covered.get(m.mutantId) ?? [];
    return own.filter((t) => !before.has(testKeyOf(t))).map(testDigestKey);
  };
  return { reach, enters, blind };
}

export const reachOf = (...a: Parameters<typeof suiteReach>): Reach => suiteReach(...a).reach;

/**
 * The probe against the run's own baseline. `flipped`: green in one and not in the other, so what
 * the probe said of them is not known. `missed`: mutants the probe said no changed test reaches,
 * and the baseline says one does.
 */
export function compareWithBaseline(a: {
  readonly tests: readonly TestMethodRef[];
  readonly probe: readonly ProbeRow[];
  /** The run's baseline; rows of other tests are left out here. */
  readonly baseline: readonly ProbeRow[];
  readonly mutants: readonly MutantManifestEntry[];
  readonly refused: ReadonlyMap<string, string>;
}): { readonly flipped: readonly TestMethodRef[]; readonly missed: ReadonlySet<string> } {
  const wanted = new Set(a.tests.map(testDigestKey));
  const rows = a.baseline.filter((r) => wanted.has(testDigestKey(r.ref)));
  const then = reachOf(a.tests, a.probe, a.mutants, a.refused);
  const now = reachOf(a.tests, rows, a.mutants, a.refused);
  const green = new Map(rows.map((r) => [testDigestKey(r.ref), r.verdict.outcome === "pass"]));
  return {
    flipped: a.probe
      .filter((r) => green.get(testDigestKey(r.ref)) !== (r.verdict.outcome === "pass"))
      .map((r) => r.ref),
    missed: new Set(
      a.mutants
        .filter((m) => {
          const by = now(m);
          return then(m).length === 0 && by !== "unknown" && by.length > 0;
        })
        .map((m) => m.mutantId),
    ),
  };
}
