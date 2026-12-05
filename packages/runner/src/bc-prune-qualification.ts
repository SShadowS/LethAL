/**
 * PR-671 §2 (spec 2026-12-05-pr671-bcdev-prune-acting.md): which target files the acting prune acts on. A COST gate,
 * never a safety gate. A seeding shadow run (double replay, not triggered, not quarantined) writes one row per file to
 * `bc_prune_qualification` in the PR-653 evidence store; the decision before a batch reads it. Nothing here decides a
 * verdict.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { REUSE_MAX_AGE_MS } from "./bc-replay-reuse";
import { STORE_BUSY_TIMEOUT_MS } from "./store";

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
  readonly replay?: { readonly key?: string | null; readonly ms?: number } | null;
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
    const key = p.replay?.key;
    if (key !== undefined && key !== null)
      acc.keys.set(key, Math.max(acc.keys.get(key) ?? 0, p.replay?.ms ?? 0));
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

export interface StoredQualification extends FileQualification {
  readonly recordedRun: number;
  readonly recordedAt: string;
  readonly disqualified: string | undefined;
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
  readonly auditShareN: number;
  readonly keyCost: (key: string, doubleReplayMs: number) => number;
}): QualificationDecision {
  const r = a.record;
  if (r === undefined || r.sourceSha256 !== a.sourceSha256)
    return { act: false, why: "no qualifying shadow run" };
  if (r.disqualified !== undefined) return { act: false, why: `disqualified: ${r.disqualified}` };
  if (Date.parse(r.recordedAt) < Date.parse(a.nowIso) - REUSE_MAX_AGE_MS)
    return { act: false, why: "the qualifying shadow run is older than 7 days" };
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

const SCHEMA = `CREATE TABLE IF NOT EXISTS bc_prune_qualification (
  file TEXT NOT NULL,
  lineage TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  eligible INTEGER NOT NULL,
  e0 INTEGER NOT NULL,
  suffix_c INTEGER NOT NULL,
  skipped_ms REAL NOT NULL,
  keys TEXT NOT NULL,
  recorded_run INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  disqualified TEXT,
  PRIMARY KEY (file, lineage)
)`;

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

/** The table, in the PR-653 evidence store's file. Each call opens and closes it. */
export class QualificationStore {
  constructor(readonly path: string) {
    if (path === "") throw new Error("QualificationStore: an empty path");
  }

  private with<T>(f: (db: Database) => T): T {
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    const db = new Database(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`);
      db.exec(SCHEMA);
      return f(db);
    } finally {
      db.close();
    }
  }

  /**
   * A seeding run's rows replace the file's record on this lineage, except a disqualified one whose source is
   * unchanged (rule 5: only a source change lifts it).
   */
  record(lineage: QualificationLineage, q: FileQualification, runId: number, at: string): void {
    const lin = lineageOf(lineage);
    this.with((db) =>
      db
        .query(
          `INSERT INTO bc_prune_qualification (file, lineage, source_sha256, eligible, e0, suffix_c, skipped_ms, keys,
             recorded_run, recorded_at, disqualified) VALUES (?,?,?,?,?,?,?,?,?,?,NULL)
           ON CONFLICT(file, lineage) DO UPDATE SET source_sha256 = excluded.source_sha256,
             eligible = excluded.eligible, e0 = excluded.e0, suffix_c = excluded.suffix_c,
             skipped_ms = excluded.skipped_ms, keys = excluded.keys, recorded_run = excluded.recorded_run,
             recorded_at = excluded.recorded_at, disqualified = NULL
           WHERE disqualified IS NULL OR source_sha256 <> excluded.source_sha256`,
        )
        .run(
          q.file,
          lin,
          q.sourceSha256,
          q.eligible,
          q.e0,
          q.suffixC,
          q.skippedMs,
          JSON.stringify(q.keys),
          runId,
          at,
        ),
    );
  }

  find(lineage: QualificationLineage, file: string): StoredQualification | undefined {
    const r = this.with(
      (db) =>
        db
          .query("SELECT * FROM bc_prune_qualification WHERE file = ? AND lineage = ?")
          .get(file, lineageOf(lineage)) as {
          file: string;
          source_sha256: string;
          eligible: number;
          e0: number;
          suffix_c: number;
          skipped_ms: number;
          keys: string;
          recorded_run: number;
          recorded_at: string;
          disqualified: string | null;
        } | null,
    );
    if (r === null) return undefined;
    return {
      file: r.file,
      sourceSha256: r.source_sha256,
      eligible: r.eligible,
      e0: r.e0,
      suffixC: r.suffix_c,
      skippedMs: r.skipped_ms,
      keys: JSON.parse(r.keys) as Record<string, number>,
      recordedRun: r.recorded_run,
      recordedAt: r.recorded_at,
      disqualified: r.disqualified ?? undefined,
    };
  }

  /**
   * Spec §5 step 4: a file is disqualified while its source is unchanged. Written explicitly (never through lineage
   * staling); a file with no row yet gets one, so a later seeding run with the same source cannot qualify it.
   */
  disqualify(
    lineage: QualificationLineage,
    file: string,
    sourceSha256: string,
    why: string,
    runId: number,
    at: string,
  ): void {
    this.with((db) =>
      db
        .query(
          `INSERT INTO bc_prune_qualification (file, lineage, source_sha256, eligible, e0, suffix_c, skipped_ms, keys,
             recorded_run, recorded_at, disqualified) VALUES (?,?,?,0,0,0,0,'{}',?,?,?)
           ON CONFLICT(file, lineage) DO UPDATE SET source_sha256 = excluded.source_sha256,
             disqualified = excluded.disqualified`,
        )
        .run(file, lineageOf(lineage), sourceSha256, runId, at, why),
    );
  }
}
