import type { SessionConfig } from "./orchestrator";

/**
 * R1538: what each session setting leaves out of a run: `mutants`, `tests` (`runs.test_narrowing` records them, R759, but
 * not `keepOnlyTests`, which only a nested run with a store of its own sets) or `none`. The ONE list. It names every setting, so a new one does not typecheck until somebody has decided.
 */
export const SETTING_NARROWS: Readonly<Record<keyof SessionConfig, "mutants" | "tests" | "none">> =
  {
    only: "mutants",
    exclude: "mutants",
    operators: "mutants",
    excludeOperators: "mutants",
    profile: "mutants",
    lines: "mutants",
    changedSince: "mutants",
    exactSites: "mutants",
    confirm: "mutants",
    changedTests: "mutants",
    // The rows a hybrid run trusts, and a known survivor, are not measured in the run.
    hybrid: "mutants",
    skipKnownSurvivors: "mutants",
    testsOnly: "tests",
    excludeTests: "tests",
    keepOnlyTests: "tests",
    keepCompanyTests: "none", // it leaves in what a run leaves out by itself
    backend: "none",
    store: "none",
    projectDir: "none",
    source: "none",
    freezeWatch: "none",
    testDir: "none",
    instrumentedDir: "none",
    excludeOutputs: "none",
    configPath: "none",
    selectorIds: "none",
    baselineTimeoutMs: "none",
    bcdevWarmUp: "none",
    ciSessionKind: "none",
    experimentalClientMode: "none",
    recheck: "none",
    shapedRecheck: "none",
    maxGuardsPerBatch: "none",
    mutantTimeoutMs: "none",
    lethalWatch: "none",
    timeBudgetSeconds: "none", // a run it stops is never finished
    rescaleTimeBudget: "none",
    nestedRecheck: "none",
    registerStopSignal: "none",
    clockMs: "none",
    stopHungSessions: "none",
    killLedger: "none",
    tierSlowdownStop: "none",
    groupRuns: "none",
    bcReachPrune: "none", // fewer tests for a mutant, never fewer mutants; the store marks such a run
    equivalenceMarks: "none",
    preprocessorSymbols: "none",
    assemblyProbingPaths: "none",
    afterLeaseAcquired: "none",
    afterLeaseAcquiredPublishes: "none",
    allowLargeRun: "none",
    resume: "none",
    dependencyPackageDirs: "none",
    retryStranded: "none",
    acceptBaselineDrift: "none",
    appVersion: "none",
    workers: "none",
    tierSlowdownLine: "none",
    tierSlowdownHost: "none",
    quarantineDir: "none",
    quarantineStore: "none",
    resourceServer: "none",
    resourceServerInstance: "none",
    lease: "none",
    permissionCanary: "none",
    nowIso: "none",
    emit: "none",
    reachTrace: "none",
    reachPrune: "none",
  };

/**
 * R1538: `runs.mutant_scope`: the settings that left mutants out of a run, `{}` for a run over every mutant. That is not
 * yet a full run: `test_narrowing` must be known and empty too. A text or a list of texts is kept as given (a project can exclude the same files in every run); of any other setting only that it
 * was on.
 */
export type MutantScope = Readonly<Record<string, true | string | readonly string[]>>;

const isTexts = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

export function mutantScopeOf(cfg: Partial<SessionConfig>): MutantScope {
  const scope: Record<string, true | string | readonly string[]> = {};
  for (const [name, value] of Object.entries(cfg)) {
    if (SETTING_NARROWS[name as keyof SessionConfig] !== "mutants") continue;
    if (value === undefined || value === false) continue;
    // An empty exclusion leaves nothing out; an empty `only` or `lines` leaves everything out.
    if (name.startsWith("exclude") && Array.isArray(value) && value.length === 0) continue;
    scope[name] = typeof value === "string" ? value : isTexts(value) ? [...value].sort() : true;
  }
  return scope;
}

/** `runs.mutant_scope` as read: NULL is "unknown" (an older run, or one `runSession` did not make). */
export function parseMutantScope(value: string | null, runId: number): MutantScope | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.values(parsed).every((v) => v === true || typeof v === "string" || isTexts(v))
  )
    throw new Error(
      `store.ts: run ${runId} has a corrupt "mutant_scope" column value ${JSON.stringify(value)}`,
    );
  return parsed as MutantScope;
}
