/**
 * PR-556 (R1279): the hybrid run's glue between `runSession` and the pure gate (`hybrid-gate.ts`).
 *
 * `planHybrid` reads the v3 report once, before the run is announced (every refusal that needs only the flags and
 * the file). `gateBatch` runs after each batch's coverage split: it gates every mutant of the batch, keeps the ones
 * BC must run (untrusted, or drawn by the audit) and returns one decision per mutant for the `hybrid-batch-gated`
 * event. A trusted, undrawn mutant is never recorded: no verdict, no store row (spec r2, amendment 1 item 11).
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TakeOver } from "./build-inputs";
import { asSessionReport, partialReason, scopeOfReport } from "./confirm";
import {
  type AuditRates,
  type HybridGateDecision,
  type HybridGateReason,
  HybridInputMeasureModeError,
  type HybridRunFacts,
  type HybridSource,
  auditRates,
  gateMutant,
  isAudited,
  v3RedTests,
} from "./hybrid-gate";
import { keyOf } from "./mutant-key";
import type { MutantOutcome, SessionReport } from "./report";
import { identityKeyOf, serializeKey } from "./selection";

/** What `--hybrid-from` was given, as `run-configured.hybrid` and `SessionReport.hybrid` carry it. */
export interface HybridGiven {
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly audit: number;
  readonly seed: string;
}

export interface HybridPlan {
  readonly given: HybridGiven;
  readonly report: SessionReport;
  /** v3's rows by `keyOf`. A duplicated key is listed in `duplicateKeys` and refused by `checkHybridRun`. */
  readonly rows: ReadonlyMap<string, MutantOutcome>;
  readonly duplicateKeys: readonly string[];
  /** v3's tests in scope (`testMethods`), sorted: the index table every decision's `cBc` refers to. */
  readonly tests: readonly string[];
  readonly red: ReadonlySet<string>;
  readonly flagged: ReadonlySet<string>;
  readonly rates: AuditRates;
}

export class HybridRefusedBesideError extends Error {
  constructor(flag: string, why: string) {
    super(`hybrid-refused-beside: --hybrid-from cannot be used with ${flag}: ${why}.`);
    this.name = "HybridRefusedBesideError";
  }
}
export class HybridKeyMissingError extends Error {
  constructor(keys: readonly string[]) {
    super(
      `hybrid-key-missing: ${keys.length} mutant(s) of this run have no row in the v3 report (same source and scope were checked, so the reports disagree): ${keys.slice(0, 5).join(", ")}`,
    );
    this.name = "HybridKeyMissingError";
  }
}

/** Every refusal that needs only the flags and the file. */
export function planHybrid(
  h: {
    readonly inputPath: string;
    readonly input: unknown;
    readonly inputSha256: string;
    readonly audit: number;
    readonly seed: string;
  },
  flags: {
    readonly confirm: boolean;
    readonly skipKnownSurvivors: boolean;
    readonly exactSites: boolean;
  },
): HybridPlan {
  if (flags.confirm)
    throw new HybridRefusedBesideError(
      "--confirm-from",
      "the two select the BC rows in different ways",
    );
  if (flags.skipKnownSurvivors) {
    throw new HybridRefusedBesideError(
      "--skip-known-survivors",
      "a known-survivor row is not a measurement made in this run",
    );
  }
  if (flags.exactSites) {
    throw new HybridRefusedBesideError(
      "exactSites (the withheld-kill recheck)",
      "it filters before identity ordinals are numbered",
    );
  }
  const report = asSessionReport(h.input);
  // PR-739: --hybrid-from and hybrid-merge (which plans again) both refuse a measure-mode report here.
  if (report.alRunnerMeasure !== undefined)
    throw new HybridInputMeasureModeError(report.alRunnerMeasure);
  const rows = new Map<string, MutantOutcome>();
  const dup = new Set<string>();
  for (const m of report.mutants) {
    const k = keyOf(m);
    if (rows.has(k)) dup.add(k);
    rows.set(k, m);
  }
  const methods = report.testMethods ?? [];
  const tests = methods.map((t) => t.name).sort();
  return {
    given: { inputPath: h.inputPath, inputSha256: h.inputSha256, audit: h.audit, seed: h.seed },
    report,
    rows,
    duplicateKeys: [...dup].sort(),
    tests,
    red: v3RedTests(tests, report.baselinePassed ?? []),
    flagged: new Set(methods.filter((t) => t.baselineFlagged === true).map((t) => t.name)),
    rates: auditRates(
      h.audit,
      report.mutants.filter((m) => m.verdict === "killed").length,
      report.mutants.filter((m) => m.verdict === "survived").length,
    ),
  };
}

/** One value when every directly measured context agrees on it, else undefined (unknown refuses). */
function oneOf<T>(values: readonly (T | undefined)[]): T | undefined {
  const set = new Set(values);
  if (set.size !== 1) return undefined;
  const [v] = [...set];
  return v;
}

/** The v3 side of `HybridRunFacts`, from the report alone. A fact the report does not record is `undefined`. */
export function v3FactsOf(plan: HybridPlan): HybridRunFacts["v3"] {
  const r = plan.report;
  const measured = r.validity.executionContexts.filter((c) => c.runnerBuild !== undefined);
  return {
    backend: r.backend,
    partialReason: partialReason(r),
    duplicateKeys: plan.duplicateKeys,
    scope: scopeOfReport(r),
    testSourceSha256: r.testSourceSha256,
    coverageMode: r.coverageMode,
    guiAllowed: oneOf(measured.map((c) => c.guiAllowed)),
    binarySha256: oneOf(measured.map((c) => c.binarySha256)),
    v3Settings: r.v3Settings,
    dependencySourceSha256: r.dependencySourceSha256,
    testsInScope: r.testMethods === undefined ? undefined : plan.tests,
    baselinePassed: r.baselinePassed,
    numberingDigest: r.numberingDigest,
    testAlSetSha256: r.testAlSetSha256,
  };
}

/** One mutant's gate record. `cBc` holds indices into `HybridPlan.tests` (the recorded table), sorted. */
export interface HybridDecisionRecord {
  readonly key: string;
  readonly mutantId: string;
  readonly source: HybridSource;
  readonly reason: HybridGateReason;
  readonly cBc: readonly number[];
  readonly audited?: true;
  readonly v3OnlyKill?: { readonly test: string; readonly resolved: boolean };
  readonly flaggedCovering?: number;
}

/** A decision as the report keeps it: with its batch (mutant codes restart per batch). */
export interface HybridBatchDecision {
  readonly batchIndex: number;
  readonly key: string;
  readonly mutantId: string;
  readonly source: HybridSource;
  readonly reason: HybridGateReason;
  readonly cBc: readonly number[];
  readonly audited?: true;
  readonly v3OnlyKill?: { readonly test: string; readonly resolved: boolean };
  readonly flaggedCovering?: number;
}

/**
 * `SessionReport.hybrid`: what `--hybrid-from` was given, the proven configuration, the test table and every gate
 * decision, so `lethal hybrid-merge` can recompute each one. Flattened, not `extends` (scripts/generate-schemas.ts
 * reads members, not heritage).
 */
export interface HybridRecord {
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly audit: number;
  readonly seed: string;
  /** Absent when the run stopped before its first gated batch. */
  readonly configuration?: { readonly key: string; readonly bcPlatformBuild: string };
  readonly tests: readonly string[];
  readonly decisions: readonly HybridBatchDecision[];
}

/**
 * Gate one batch. `covering(mutantId)` is this batch's coverage split for the mutant (qualified names), undefined
 * when it has none. Returns the mutants BC must still run (from `toExecute`, in its order) and a decision for every
 * mutant of the batch.
 */
export function gateBatch(
  plan: HybridPlan,
  batchMutants: readonly MutantManifestEntry[],
  toExecute: readonly MutantManifestEntry[],
  covering: (mutantId: string) => readonly string[] | undefined,
  /** R1523: BC runs every mutant that v3's verdict would have stood for, once this refuses. */
  takeOver?: TakeOver,
): { readonly toExecute: MutantManifestEntry[]; readonly decisions: HybridDecisionRecord[] } {
  const index = new Map(plan.tests.map((t, i) => [t, i]));
  const missing: string[] = [];
  const decisions: HybridDecisionRecord[] = [];
  const skip = new Set<string>();
  for (const m of batchMutants) {
    const key = serializeKey(identityKeyOf(m));
    const row = plan.rows.get(key);
    if (row === undefined) {
      missing.push(key);
      continue;
    }
    const cBc = covering(m.mutantId) ?? [];
    const gated = gateMutant(row, cBc, plan.red, plan.flagged);
    const d: HybridGateDecision =
      gated.source === "v3-gated" && takeOver?.refused("hybrid") !== undefined
        ? { source: "bc", reason: "changed-during-run" }
        : gated;
    const audited =
      d.source === "v3-gated" &&
      (row.verdict === "killed" || row.verdict === "survived") &&
      isAudited(key, row.verdict, plan.given.seed, plan.rates);
    if (d.source === "v3-gated" && !audited) skip.add(m.mutantId);
    const idx = cBc.map((t) => {
      const i = index.get(t);
      // R7 checked BC's tests equal v3's; a covering test outside the table is a broken caller contract.
      if (i === undefined)
        throw new Error(`gateBatch: BC covering test ${t} is not in the v3 test table`);
      return i;
    });
    decisions.push({
      key,
      mutantId: m.mutantId,
      source: d.source,
      reason: d.reason,
      cBc: idx.sort((a, b) => a - b),
      ...(audited ? { audited: true as const } : {}),
      ...(d.v3OnlyKill !== undefined ? { v3OnlyKill: d.v3OnlyKill } : {}),
      ...(d.flaggedCovering !== undefined ? { flaggedCovering: d.flaggedCovering } : {}),
    });
  }
  if (missing.length > 0) throw new HybridKeyMissingError(missing.sort());
  return { toExecute: toExecute.filter((m) => !skip.has(m.mutantId)), decisions };
}
