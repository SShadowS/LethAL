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

export class ProbeFailedError extends Error {
  constructor(message: string) {
    super(`the probe of the changed tests failed: ${message}`);
    this.name = "ProbeFailedError";
  }
}

export interface ProbeRow {
  readonly ref: TestMethodRef;
  readonly verdict: Pick<TestVerdict, "outcome" | "coverage" | "startCoverage">;
}

/** The green tests (`testKeyOf`) that reach a mutant's procedure, or its object for a trigger. */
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
    "activate" | "baselinePhase" | "capabilities" | "deploy" | "run" | "useSessionTests"
  >;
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
      await backend.activate(null);
      for (const ref of a.tests) {
        if (a.spent()) return undefined;
        rows.push({ ref, verdict: await backend.run(ref, { coverage, timeoutMs: a.timeoutMs }) });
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
  const count = new Map(tests.map((t) => [testKeyOf(t), 0]));
  for (const { ref } of rows) {
    const n = count.get(testKeyOf(ref));
    if (n === undefined) throw new ProbeFailedError(`${qualified(ref)} was not asked for`);
    count.set(testKeyOf(ref), n + 1);
  }
  const odd = tests.filter((t) => count.get(testKeyOf(t)) !== 1).map(qualified);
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

/**
 * What `rows` say of `mutants`. By procedure and by object, never by line: the lines of these rows
 * are not those of the build `mutants` came from. `refused`: `coverageFilter`'s.
 */
export function reachOf(
  tests: readonly TestMethodRef[],
  rows: readonly ProbeRow[],
  mutants: readonly MutantManifestEntry[],
  refused: ReadonlyMap<string, string>,
): Reach {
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
  return ({ mutantId }) => {
    // "all-green" is what the split says when it could place the mutant nowhere.
    const guessed = split.attribution.get(mutantId) === "all-green";
    const by = guessed ? undefined : split.covered.get(mutantId);
    if (by !== undefined) return by.map(testKeyOf);
    const cannotSay =
      blind || guessed || split.refused.has(mutantId) || split.unplaceable.has(mutantId);
    return cannotSay ? "unknown" : [];
  };
}

const memberOf = (file: string, object: string, procedure: string | null): string =>
  [file.replaceAll("\\", "/"), object, procedure ?? ""].join("\0");

/**
 * Only where no file of the app changed: the green tests of `unchanged` that no longer reach a procedure the older
 * run saw them reach. A changed test before them in the codeunit can do that, and so can a probe that is wrong.
 */
export function reachesLess(
  was: readonly MutantVerdictRow[],
  unchanged: readonly TestMethodRef[],
  mutants: readonly MutantManifestEntry[],
  reach: Reach,
): readonly string[] {
  const names = new Map(unchanged.map((t) => [qualified(t), testKeyOf(t)]));
  const now = new Map<string, Set<string> | "unknown">();
  for (const m of mutants) {
    const member = memberOf(m.file, m.codeunitName, m.procedureName);
    const by = reach(m);
    const known = now.get(member);
    if (by === "unknown" || known === "unknown") now.set(member, "unknown");
    else now.set(member, new Set([...(known ?? []), ...by]));
  }
  const lost = new Set<string>();
  for (const r of was) {
    if (!placed(r)) continue;
    const by = now.get(memberOf(r.file, r.codeunitName, r.procedureName));
    if (by === undefined || by === "unknown") continue;
    for (const t of r.coveringTests ?? []) {
      const key = names.get(t);
      if (key !== undefined && !by.has(key))
        lost.add(`${t} (${r.codeunitName}.${r.procedureName || "a trigger"})`);
    }
  }
  return [...lost];
}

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
  const wanted = new Set(a.tests.map(testKeyOf));
  const rows = a.baseline.filter((r) => wanted.has(testKeyOf(r.ref)));
  const then = reachOf(a.tests, a.probe, a.mutants, a.refused);
  const now = reachOf(a.tests, rows, a.mutants, a.refused);
  const green = new Map(rows.map((r) => [testKeyOf(r.ref), r.verdict.outcome === "pass"]));
  return {
    flipped: a.probe
      .filter((r) => green.get(testKeyOf(r.ref)) !== (r.verdict.outcome === "pass"))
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
