/**
 * PR-671 §2 (spec 2026-12-05-pr671-bcdev-prune-acting.md): which target files the acting prune acts on. A COST gate,
 * never a safety gate. A seeding shadow run (double replay, not quarantined) writes one row per file whose batch passed
 * the slowdown check (PR-847; its limits: R1450), to `bc_prune_qualification` in the PR-653 evidence store; the decision
 * before a batch reads it. Nothing here decides a verdict. Pure: this module never opens the evidence store (spec §4 test 9's guard). The store's table code is
 * `QualificationStore`, beside the PR-653 store itself, and the orchestrator's reuse glue feeds the record in.
 */

/** The lineage: every PR-653 §2.1 key part that is not per sequence and not per batch. */
export interface QualificationLineage {
  readonly server: string;
  readonly serverGeneration: string;
  readonly databaseId: string;
  readonly testAppHash: string;
  readonly testAppDeps: string;
  readonly installedApps: string;
  readonly bcBuild: string;
  readonly controlVersion: string;
  readonly backendKind: string;
  readonly coverageMode: string;
  readonly workDate: string;
}

export interface FileQualification {
  readonly file: string;
  readonly sourceSha256: string;
  readonly eligible: number;
  readonly e0: number;
  readonly suffixC: number;
  /** Own test time of every test SUFFIX-C or E0 would drop, summed over the file's eligible rows. */
  readonly skippedMs: number;
  /** Each sequence key the file's eligible mutants used -> that key's double-replay time (ms). */
  readonly keys: Readonly<Record<string, number>>;
}

/** The fields of a `bc_prune_shadow` payload this reads (written by `pruneRowOf`). */
interface ShadowPayload {
  readonly eligible?: boolean;
  readonly decisionC?: string;
  readonly droppedC?: readonly string[];
  readonly steps?: readonly { readonly test: string; readonly ownMs?: number | null }[];
  readonly replay?: {
    readonly ms?: number;
    /** The stable reuse key; `replay.key` is per artifact (it holds the batch's random id), so it is not used. */
    readonly reuse?: { readonly key?: string };
  } | null;
}

/** The file of a prune row's site key (`file|line|operator|start|end`). */
export function fileOfSiteKey(siteKey: string): string {
  const i = siteKey.indexOf("|");
  if (i <= 0) throw new Error(`qualification: site key without a file: ${JSON.stringify(siteKey)}`);
  return siteKey.slice(0, i);
}

/**
 * Spec §2 "the record": one entry per file of the run's shadow rows. A file whose source hash is unknown is refused by
 * name (never a plausible empty hash). A dropped test without its own time counts 0 ms, as `callrule.ts` did.
 */
export function qualificationsOf(
  rows: readonly { readonly siteKey: string; readonly payload: unknown }[],
  sourceSha256: (file: string) => string | undefined,
): FileQualification[] {
  const by = new Map<
    string,
    { eligible: number; e0: number; suffixC: number; skippedMs: number; keys: Map<string, number> }
  >();
  for (const r of rows) {
    const file = fileOfSiteKey(r.siteKey);
    const acc = by.get(file) ?? {
      eligible: 0,
      e0: 0,
      suffixC: 0,
      skippedMs: 0,
      keys: new Map<string, number>(),
    };
    by.set(file, acc);
    const p = r.payload as ShadowPayload;
    if (p.eligible !== true) continue;
    acc.eligible++;
    if (p.decisionC === undefined)
      throw new Error(`qualification: ${r.siteKey}'s row has no decisionC (written before PR-671)`);
    if (p.decisionC === "E0") acc.e0++;
    if (p.decisionC === "SUFFIX") acc.suffixC++;
    const own = new Map((p.steps ?? []).map((s) => [s.test, s.ownMs ?? 0]));
    for (const t of p.droppedC ?? []) acc.skippedMs += own.get(t) ?? 0;
    // A seeding run has reuse on, so every replayed row has its reuse key; a row with a replay but none is refused.
    if (p.replay !== undefined && p.replay !== null) {
      const key = p.replay.reuse?.key;
      if (key === undefined || key === "")
        throw new Error(`qualification: ${r.siteKey}'s replay has no reuse key`);
      acc.keys.set(key, Math.max(acc.keys.get(key) ?? 0, p.replay.ms ?? 0));
    }
  }
  return [...by.entries()].map(([file, a]) => {
    const sha = sourceSha256(file);
    if (sha === undefined || sha === "")
      throw new Error(`qualification: no source sha256 for ${file}`);
    return {
      file,
      sourceSha256: sha,
      eligible: a.eligible,
      e0: a.e0,
      suffixC: a.suffixC,
      skippedMs: a.skippedMs,
      keys: Object.fromEntries(a.keys),
    };
  });
}

/** A target file's source hash, as rule 1 compares it (from the run's source snapshot). */
export function sourceSha256Of(text: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Spec §2: a seeding run's state. Every batch ANDs its clean flag in; a lineage that moves mid-run makes it unclean. */
export interface SeedingRun {
  lineage: QualificationLineage | undefined;
  clean: boolean;
  /** PR-847 (R1400): files (`/` spelling) of batches whose tier state was not known to be good; they get no qualification. */
  readonly leftOut: Set<string>;
}

export function seedBatch(s: SeedingRun, lineage: QualificationLineage, batchClean: boolean): void {
  if (s.lineage === undefined) s.lineage = lineage;
  else if (lineageOf(s.lineage) !== lineageOf(lineage)) s.clean = false;
  if (!batchClean) s.clean = false;
}

export interface StoredQualification extends FileQualification {
  readonly recordedRun: number;
  readonly recordedAt: string;
  readonly disqualified: string | undefined;
  /** Set when the row's keys are in an older format that no run can match (named, never a silent no-match). */
  readonly stale?: string;
}

export type QualificationDecision =
  | { readonly act: true; readonly netMs: number }
  | { readonly act: false; readonly why: string; readonly netMs?: number };

/**
 * Spec §2 "the decision", per file before the batch's first mutant. `keyCost` is cost(key) of rule 3: half the
 * double-replay time for a miss, or for a hit this run audits; 0 for an unaudited hit.
 */
export function decideQualification(a: {
  readonly record: StoredQualification | undefined;
  readonly sourceSha256: string;
  readonly nowIso: string;
  /** Rule 4's age cap: the glue passes PR-653's `REUSE_MAX_AGE_MS` (7 days). */
  readonly maxAgeMs: number;
  readonly auditShareN: number;
  readonly keyCost: (key: string, doubleReplayMs: number) => number;
}): QualificationDecision {
  const r = a.record;
  if (r === undefined || r.sourceSha256 !== a.sourceSha256)
    return { act: false, why: "no qualifying shadow run" };
  if (r.disqualified !== undefined) return { act: false, why: `disqualified: ${r.disqualified}` };
  if (r.stale !== undefined) return { act: false, why: r.stale };
  if (Date.parse(r.recordedAt) < Date.parse(a.nowIso) - a.maxAgeMs)
    return { act: false, why: "the qualifying shadow run is older than the age cap" };
  if (r.e0 + r.suffixC === 0) return { act: false, why: "no E0 or SUFFIX-C row: never acted on" };
  if (!Number.isInteger(a.auditShareN) || a.auditShareN < 1)
    throw new Error(`qualification: audit share N must be an integer >= 1, got ${a.auditShareN}`);
  let cost = 0;
  for (const [key, ms] of Object.entries(r.keys)) cost += a.keyCost(key, ms);
  const netMs = r.skippedMs * (1 - 1 / a.auditShareN) - cost;
  return netMs > 0
    ? { act: true, netMs }
    : { act: false, why: `expected net ${Math.round(netMs)} ms <= 0`, netMs };
}

/** The lineage as one text, every part required (an empty part throws: never a plausible default). */
export function lineageOf(l: QualificationLineage): string {
  const parts = [
    l.server,
    l.serverGeneration,
    l.databaseId,
    l.testAppHash,
    l.testAppDeps,
    l.installedApps,
    l.bcBuild,
    l.controlVersion,
    l.backendKind,
    l.coverageMode,
    l.workDate,
  ];
  if (parts.some((p) => p === ""))
    throw new Error(`qualification: an empty lineage part in ${JSON.stringify(l)}`);
  return JSON.stringify(parts);
}
