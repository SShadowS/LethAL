import { Database } from "bun:sqlite";
/**
 * PR-653 (R1289; spec 2026-12-04-r1289-bcdev-replay-reuse.md, revision 2 + amendment 1): reuse of the reach prune's
 * replay evidence across runs, as pure functions plus one small SQLite store.
 *
 * `LETHAL_BC_REACH_PRUNE_REUSE=1` (with the prune on `shadow` or `plan`, and `bcdev.replayEvidenceStore` set) lends a
 * sequence's stored evidence to a later run when every key part is equal and an audit before the walk agrees.
 * Nothing here is read with the knob off. Nothing here decides a verdict.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import { hashAlTree } from "./baseline-snapshot";
import {
  type FileQualification,
  type QualificationLineage,
  type StoredQualification,
  lineageOf,
} from "./bc-prune-qualification";
import {
  type LineEvidence,
  type PlanSettings,
  type PlannedMethod,
  REPLAY_EVIDENCE_FORMAT,
  type ReplayRound,
  parseRound,
} from "./bc-warm-evidence";
import { type BuildInputs, buildInputsKey } from "./build-inputs";
import {
  APPLICATION_APP_ID,
  type AppDependency,
  type AppInputs,
  DependencyUnreadableError,
  type PackageReader,
  appInputsOfAppJson,
  appInputsOfPackage,
} from "./digest-inputs";
import { CONTROL_APP_ID } from "./harness";
import { STORE_BUSY_TIMEOUT_MS } from "./store";

/** The sequence key's own format (M1; 2 since R1527). `REPLAY_EVIDENCE_FORMAT` stays at 3. */
export const SEQ_EVIDENCE_FORMAT = 2;
/** Spec §2.4: an entry is not lent past this age since its last audit, nor after this many lending runs. */
export const REUSE_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const REUSE_MAX_LENDS = 3;

/** Every key part that does not depend on the sequence (spec §2.1, parts 1 and 3 to 8). */
export interface BatchKeyParts {
  /** Part 3: `hashAlTree` of the instrumented batch. */
  readonly batchHash: string;
  /** Part 3: sha256 of the batch's `app.json` with its version removed (`appJsonHashOf`). */
  readonly appJsonHash: string;
  /** Part 4: the PROVEN test app hash and its dependency fingerprint (R495, R496). */
  readonly testAppHash: string;
  readonly testAppDeps: string;
  /** Part 5: the session backend kind (client or fenced, PR-479), the coverage mode (R354), BC build, control version. */
  readonly backendKind: string;
  readonly coverageMode: string;
  readonly bcBuild: string;
  readonly controlVersion: string;
  /** Part 6: the server's NAME, its `server_generation` (R680) and its `databaseId`. */
  readonly server: string;
  readonly serverGeneration: string;
  readonly databaseId: string;
  /** Part 7: `installedAppFingerprint`. */
  readonly installedApps: string;
  /** Part 8. */
  readonly workDate: string;
  /** R1527: `buildInputsKey`: LethAL, the compiler and its symbols, the client driver, the company, the assemblies, and the app's files
   *  that are neither AL nor app.json. */
  readonly buildInputs: string;
}

export interface SeqKeyParts extends BatchKeyParts {
  /** Part 2: the sequence's ordered test keys. */
  readonly tests: readonly string[];
}

/**
 * The sequence key: sha256 over format, identity scheme and the parts of spec §2.1 in its order. An empty part throws
 * (never a plausible default). The artifact id is NOT a part (it is random per publish).
 */
export function seqKey(p: SeqKeyParts): string {
  const { tests, ...rest } = p;
  for (const [k, v] of Object.entries(rest))
    if (typeof v !== "string" || v === "") throw new Error(`seqKey: empty ${k}`);
  if (tests.length === 0) throw new Error("seqKey: an empty sequence");
  return createHash("sha256")
    .update(
      JSON.stringify([
        SEQ_EVIDENCE_FORMAT,
        IDENTITY_SCHEME,
        tests,
        p.batchHash,
        p.appJsonHash,
        p.testAppHash,
        p.testAppDeps,
        p.backendKind,
        p.coverageMode,
        p.bcBuild,
        p.controlVersion,
        p.server,
        p.serverGeneration,
        p.databaseId,
        p.installedApps,
        p.workDate,
        p.buildInputs,
      ]),
      "utf8",
    )
    .digest("hex");
}

function stable(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(stable);
  if (typeof x === "object" && x !== null)
    return Object.fromEntries(
      Object.entries(x as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    );
  return x;
}

/** Spec §2.1 part 3 (M2): sha256 of `app.json` text with the version field removed, keys sorted. */
export function appJsonHashOf(text: string): string {
  const j: unknown = JSON.parse(text);
  if (typeof j !== "object" || j === null || Array.isArray(j))
    throw new Error("appJsonHashOf: app.json is not an object");
  const { version: _version, ...rest } = j as Record<string, unknown>;
  return createHash("sha256")
    .update(JSON.stringify(stable(rest)), "utf8")
    .digest("hex");
}

/** One closure app and its INSTALLED versions, read by id (R433). */
export interface InstalledReading {
  readonly appId: string;
  readonly versions: readonly string[];
}

/** Spec §7: sha256 of the sorted (app id, sorted installed versions) pairs. No readings is an error, not a fingerprint. */
export function installedAppFingerprint(readings: readonly InstalledReading[]): string {
  if (readings.length === 0) throw new Error("installedAppFingerprint: no closure app was read");
  const lines = readings
    .map((r) => `${r.appId.toLowerCase()} ${[...r.versions].sort().join(",")}`)
    .sort();
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
}

/**
 * Spec §7: the closure is the dependencies of the target and the test app, walked through their packages'
 * NavxManifest.xml (transitive), plus the control app. The walk follows `dependencyFingerprint`'s own rule: every
 * dependency is read through `read` (Microsoft's too), and an `application` property queues the Application meta
 * app. The `System` platform package is not an extension (no installed row), so it is not in the closure. The
 * target's and the test app's own ids are left out and not read (`batchHash` and the proven hash cover them); the
 * control app is added and not read. A package that cannot be read throws `DependencyUnreadableError`, never skipped.
 */
export async function closureAppIds(
  roots: readonly AppInputs[],
  read: PackageReader,
  exclude: readonly string[],
): Promise<string[]> {
  const skip = new Set([...exclude.map((e) => e.toLowerCase()), CONTROL_APP_ID]);
  const ids = new Set<string>([CONTROL_APP_ID]);
  const seen = new Set<string>();
  const queue: AppDependency[] = [];
  const enqueue = (i: AppInputs): void => {
    if (i.application !== undefined)
      queue.push({
        id: APPLICATION_APP_ID,
        name: "Application",
        publisher: "Microsoft",
        version: i.application,
      });
    queue.push(...i.dependencies);
  };
  for (const r of roots) enqueue(r);
  for (let dep = queue.shift(); dep !== undefined; dep = queue.shift()) {
    if (seen.has(dep.id)) continue;
    seen.add(dep.id);
    if (skip.has(dep.id)) continue;
    const packages = await read(dep);
    if ("unread" in packages || packages.length === 0)
      throw new DependencyUnreadableError(
        `the package of closure app "${dep.name}" (${dep.publisher}, ${dep.id}) could not be read${"unread" in packages ? ` (${packages.unread})` : ""}`,
      );
    ids.add(dep.id);
    for (const bytes of packages) enqueue(appInputsOfPackage(bytes));
  }
  return [...ids].sort();
}

/**
 * The batch-level key parts, or why the store is neither read nor written for this batch (a missing proof, lease,
 * build, work date, or an unreadable closure app). The installed apps are read BY ID (R433), once per run (`memo`).
 */
export async function reuseBatchParts(a: {
  readonly batchDir: string;
  readonly testDir: string;
  readonly proven: { readonly hash: string; readonly deps: string } | undefined;
  readonly serverGeneration: string | undefined;
  readonly databaseId: string | undefined;
  readonly bcBuild: string | undefined;
  readonly controlVersion: string | undefined;
  readonly server: string | undefined;
  readonly backendKind: string;
  readonly coverageMode: string;
  readonly workDate: string | undefined;
  readonly buildInputs: BuildInputs | undefined;
  /** The effective preprocessor symbols: the config's and app.json's. */
  readonly buildSymbols: readonly string[] | undefined;
  readonly installedVersions: ((appId: string) => Promise<readonly string[]>) | undefined;
  /** The package read the closure walk uses (`publishedPackageReader` over the backend), as `dependencyFingerprint`'s. */
  readonly readPackage: PackageReader | undefined;
  readonly memo: Map<string, Promise<string>>;
}): Promise<{ readonly parts: BatchKeyParts } | { readonly off: string }> {
  const missing = (what: string) => ({ off: `${what} is not known` });
  if (a.proven === undefined) return { off: "the test app is not proven (R495)" };
  if (a.serverGeneration === undefined) return missing("the server generation (no lease)");
  if (a.databaseId === undefined) return missing("the database id");
  if (a.bcBuild === undefined) return missing("the BC build");
  if (a.controlVersion === undefined) return missing("the control version");
  if (a.server === undefined || a.server === "unknown") return missing("the server name");
  if (a.workDate === undefined) return missing("the start WorkDate");
  const buildInputs = buildInputsKey(a.buildInputs, a.buildSymbols);
  if (buildInputs === undefined)
    return missing(
      "one of LethAL's own files, the compiler, the client driver, the company, the preprocessor symbols, the assemblies or the app's files",
    );
  if (a.installedVersions === undefined) return missing("the backend's installed-app read");
  if (a.readPackage === undefined) return missing("the backend's package read");
  try {
    const targetText = await readFile(join(a.batchDir, "app.json"), "utf8");
    const testJson: unknown = JSON.parse(await readFile(join(a.testDir, "app.json"), "utf8"));
    const targetJson: unknown = JSON.parse(targetText);
    const idOf = (j: unknown): string =>
      String((j as { id?: unknown } | null)?.id ?? "").toLowerCase();
    const roots = [appInputsOfAppJson(targetJson), appInputsOfAppJson(testJson)];
    const exclude = [idOf(targetJson), idOf(testJson)];
    const memoKey = JSON.stringify([
      roots.map((r) => [r.application, r.dependencies.map((d) => d.id).sort()]),
      exclude,
    ]);
    let installed = a.memo.get(memoKey);
    if (installed === undefined) {
      const read = a.installedVersions;
      const reader = a.readPackage;
      installed = (async () => {
        const ids = await closureAppIds(roots, reader, exclude);
        return installedAppFingerprint(
          await Promise.all(ids.map(async (appId) => ({ appId, versions: await read(appId) }))),
        );
      })();
      a.memo.set(memoKey, installed);
    }
    return {
      parts: {
        batchHash: await hashAlTree(a.batchDir),
        appJsonHash: appJsonHashOf(targetText),
        testAppHash: a.proven.hash,
        testAppDeps: a.proven.deps,
        backendKind: a.backendKind,
        coverageMode: a.coverageMode,
        bcBuild: a.bcBuild,
        controlVersion: a.controlVersion,
        server: a.server,
        serverGeneration: a.serverGeneration,
        databaseId: a.databaseId,
        installedApps: await installed,
        workDate: a.workDate,
        buildInputs,
      },
    };
  } catch (e) {
    return { off: `a key part could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** What an entry holds besides the key (spec §2.3). */
export interface EvidencePayload {
  readonly calls: readonly (readonly number[])[];
  readonly od: readonly string[];
  /** `serializeRound` of the first replay's final round (verdict, answers). */
  readonly round: string;
  /** The reach lines (`<objectKey>:<line>`) the two replays were compared on. */
  readonly checkedLines: readonly string[];
}

export interface EvidenceEntry {
  readonly seqKey: string;
  readonly parts: SeqKeyParts;
  readonly recordedRun: number;
  readonly recordedAt: string;
  readonly lastAuditAt: string;
  readonly lastAuditRun: number;
  readonly lendsSinceAudit: number;
  readonly payload: EvidencePayload;
}

interface Row {
  seq_key: string;
  tests: string;
  batch_hash: string;
  app_json_hash: string;
  test_app_hash: string;
  test_app_deps: string;
  backend_kind: string;
  coverage_mode: string;
  bc_build: string;
  control_version: string;
  server: string;
  server_generation: string;
  database_id: string;
  installed_apps: string;
  work_date: string;
  recorded_run: number;
  recorded_at: string;
  last_audit_at: string;
  last_audit_run: number;
  lends_since_audit: number;
  stale: number;
  payload: string;
  build_inputs: string;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS bc_replay_evidence (
  seq_key TEXT PRIMARY KEY,
  tests TEXT NOT NULL,
  batch_hash TEXT NOT NULL,
  app_json_hash TEXT NOT NULL,
  test_app_hash TEXT NOT NULL,
  test_app_deps TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  coverage_mode TEXT NOT NULL,
  bc_build TEXT NOT NULL,
  control_version TEXT NOT NULL,
  server TEXT NOT NULL,
  server_generation TEXT NOT NULL,
  database_id TEXT NOT NULL,
  installed_apps TEXT NOT NULL,
  work_date TEXT NOT NULL,
  recorded_run INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  last_audit_at TEXT NOT NULL,
  last_audit_run INTEGER NOT NULL,
  lends_since_audit INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  build_inputs TEXT NOT NULL DEFAULT ''
)`;

/** R1527: a file from before the column gets it. Its rows can never be found again: their key has another format. */
function addBuildInputs(db: Database): void {
  const has = () =>
    db
      .query<{ name: string }, []>("PRAGMA table_info(bc_replay_evidence)")
      .all()
      .some((c) => c.name === "build_inputs");
  if (has()) return;
  // Asked again under the write lock: another run may be adding it.
  db.transaction(() => {
    if (!has())
      db.exec("ALTER TABLE bc_replay_evidence ADD COLUMN build_inputs TEXT NOT NULL DEFAULT ''");
  }).immediate();
}

/**
 * Spec §2.3: one SQLite file per project and server (config `bcdev.replayEvidenceStore`), apart from a run's `--db`.
 * It never reaches a verdict path. Each call opens and closes the file, so no handle outlives a call.
 */
export class ReplayEvidenceStore {
  constructor(readonly path: string) {
    if (path === "") throw new Error("ReplayEvidenceStore: an empty path");
  }

  private with<T>(f: (db: Database) => T): T {
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    const db = new Database(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`); // S3: wait for another run's write, as store.ts does
      db.exec(SCHEMA);
      addBuildInputs(db);
      return f(db);
    } finally {
      db.close();
    }
  }

  /** The entry for `key`, or undefined. A stale entry is never returned. */
  find(key: string): EvidenceEntry | undefined {
    const r = this.with(
      (db) =>
        db
          .query("SELECT * FROM bc_replay_evidence WHERE seq_key = ? AND stale = 0")
          .get(key) as Row | null,
    );
    return r === null ? undefined : entryOf(r);
  }

  /**
   * Writes an entry. A live entry (not stale, not age-capped) wins over this write; a stale or age-capped one is
   * replaced (S1: otherwise reuse could never recover on that key). Returns whether this call wrote it.
   */
  record(e: {
    readonly parts: SeqKeyParts;
    readonly runId: number;
    readonly at: string;
    readonly payload: EvidencePayload;
  }): boolean {
    const key = seqKey(e.parts);
    const p = e.parts;
    return this.with(
      (db) =>
        db
          .query(
            `INSERT INTO bc_replay_evidence (seq_key, tests, batch_hash, app_json_hash, test_app_hash,
               test_app_deps, backend_kind, coverage_mode, bc_build, control_version, server, server_generation,
               database_id, installed_apps, work_date, recorded_run, recorded_at, last_audit_at, last_audit_run,
               lends_since_audit, stale, payload, build_inputs)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?)
             ON CONFLICT(seq_key) DO UPDATE SET recorded_run = excluded.recorded_run,
               recorded_at = excluded.recorded_at, last_audit_at = excluded.last_audit_at,
               last_audit_run = excluded.last_audit_run, lends_since_audit = 0, stale = 0,
               payload = excluded.payload
             WHERE stale = 1 OR lends_since_audit >= ? OR julianday(last_audit_at) < julianday(?)`,
          )
          .run(
            key,
            JSON.stringify(p.tests),
            p.batchHash,
            p.appJsonHash,
            p.testAppHash,
            p.testAppDeps,
            p.backendKind,
            p.coverageMode,
            p.bcBuild,
            p.controlVersion,
            p.server,
            p.serverGeneration,
            p.databaseId,
            p.installedApps,
            p.workDate,
            e.runId,
            e.at,
            e.at,
            e.runId,
            JSON.stringify(e.payload),
            p.buildInputs,
            REUSE_MAX_LENDS,
            new Date(Date.parse(e.at) - REUSE_MAX_AGE_MS).toISOString(),
          ).changes === 1,
    );
  }

  /** A matching audit: new audit time and run, and the lending count starts again. */
  markAudited(key: string, runId: number, at: string): void {
    this.with((db) =>
      db
        .query(
          "UPDATE bc_replay_evidence SET last_audit_at = ?, last_audit_run = ?, lends_since_audit = 0 WHERE seq_key = ?",
        )
        .run(at, runId, key),
    );
  }

  /** One more run lent this entry without auditing it. */
  bumpLends(key: string): void {
    this.with((db) =>
      db
        .query(
          "UPDATE bc_replay_evidence SET lends_since_audit = lends_since_audit + 1 WHERE seq_key = ?",
        )
        .run(key),
    );
  }

  /** Spec §2.4 step 6: every entry of this (server, generation, database) is never lent again. Returns the count. */
  staleLineage(server: string, serverGeneration: string, databaseId: string): number {
    return this.with(
      (db) =>
        db
          .query(
            "UPDATE bc_replay_evidence SET stale = 1 WHERE server = ? AND server_generation = ? AND database_id = ? AND stale = 0",
          )
          .run(server, serverGeneration, databaseId).changes,
    );
  }
}

/** S2: a stored entry whose payload or tests do not have the shape this build writes. Never read as a miss. */
export class ReplayEvidenceCorruptError extends Error {
  constructor(seqKeyText: string, why: string) {
    super(`replay evidence entry ${seqKeyText} is corrupt: ${why}`);
    this.name = "ReplayEvidenceCorruptError";
  }
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** S2: the shape check of a stored payload; `n` is the sequence's test count. Throws by name; returns the typed payload. */
function payloadOf(key: string, text: string, n: number): EvidencePayload {
  const bad = (why: string): never => {
    throw new ReplayEvidenceCorruptError(key, why);
  };
  let p: unknown;
  try {
    p = JSON.parse(text);
  } catch {
    return bad("the payload is not JSON");
  }
  if (typeof p !== "object" || p === null || Array.isArray(p))
    return bad("the payload is not an object");
  const { calls, od, round, checkedLines } = p as Record<string, unknown>;
  if (
    !Array.isArray(calls) ||
    calls.some((c) => !Array.isArray(c) || c.length === 0 || c.some((v) => !Number.isInteger(v)))
  )
    return bad("calls is not an array of non-empty integer arrays");
  // Ascending within and across calls, and covering exactly 0..n-1: the flat list is 0, 1, 2, ...
  const flat = (calls as number[][]).flat();
  if (flat.length !== n || flat.some((v, i) => v !== i))
    return bad(`calls do not cover 0..${n - 1} in ascending order`);
  if (!isStrings(od)) return bad("od is not a string array");
  if (typeof round !== "string") return bad("round is not a string");
  if (!isStrings(checkedLines) || checkedLines.length === 0)
    return bad("checkedLines is not a non-empty string array");
  return { calls: calls as number[][], od, round, checkedLines };
}

function entryOf(r: Row): EvidenceEntry {
  let tests: unknown;
  try {
    tests = JSON.parse(r.tests);
  } catch {
    throw new ReplayEvidenceCorruptError(r.seq_key, "tests is not JSON");
  }
  if (!isStrings(tests))
    throw new ReplayEvidenceCorruptError(r.seq_key, "tests is not a JSON array of strings");
  return {
    seqKey: r.seq_key,
    parts: {
      tests,
      batchHash: r.batch_hash,
      appJsonHash: r.app_json_hash,
      testAppHash: r.test_app_hash,
      testAppDeps: r.test_app_deps,
      backendKind: r.backend_kind,
      coverageMode: r.coverage_mode,
      bcBuild: r.bc_build,
      controlVersion: r.control_version,
      server: r.server,
      serverGeneration: r.server_generation,
      databaseId: r.database_id,
      installedApps: r.installed_apps,
      workDate: r.work_date,
      buildInputs: r.build_inputs,
    },
    recordedRun: r.recorded_run,
    recordedAt: r.recorded_at,
    lastAuditAt: r.last_audit_at,
    lastAuditRun: r.last_audit_run,
    lendsSinceAudit: r.lends_since_audit,
    payload: payloadOf(r.seq_key, r.payload, tests.length),
  };
}

/** Spec §2.4 step 2: not lent when its last audit is over 7 days old, or 3 runs lent it since. */
export function ageCapped(entry: EvidenceEntry, nowIso: string): boolean {
  const age = Date.parse(nowIso) - Date.parse(entry.lastAuditAt);
  if (Number.isNaN(age)) throw new Error(`ageCapped: bad time ${nowIso} / ${entry.lastAuditAt}`);
  return age > REUSE_MAX_AGE_MS || entry.lendsSinceAudit >= REUSE_MAX_LENDS;
}

/**
 * Spec §2.2: may this entry's stored layout serve a mutant whose sequence is `methods`, in a batch whose `od` is
 * `batchOd`? In order: the stored `od` must hold every test of (batchOd intersect the sequence); then every method of
 * every stored call must start under THIS run's budgets (a method that only fits alone is a miss, M5).
 */
export function hitUsable(
  entry: EvidenceEntry,
  methods: readonly PlannedMethod[],
  s: PlanSettings,
  batchOd: ReadonlySet<string>,
): { readonly usable: true } | { readonly usable: false; readonly why: string } {
  const { calls, od } = entry.payload;
  const seen = calls.flat(); // in stored order: a wrong order is as bad as a wrong set (M4)
  if (seen.length !== methods.length || seen.some((v, i) => v !== i))
    throw new Error(`hitUsable: entry ${entry.seqKey} holds calls that do not cover its sequence`);
  const stored = new Set(od);
  for (const m of methods)
    if (batchOd.has(m.key) && !stored.has(m.key))
      return { usable: false, why: `${m.key} is in the batch's od but not in the stored od` };
  for (const call of calls) {
    let elapsed = 0;
    for (const i of call) {
      const m = methods[i];
      if (m === undefined) throw new Error(`hitUsable: no method ${i}`);
      if (elapsed + m.budgetMs + s.stopGraceMs > s.requestCeilingMs)
        return { usable: false, why: `${m.key} would not start in its stored call (ceiling)` };
      elapsed += m.baselineMs * s.overheadFactor + s.perMethodOverheadMs;
    }
  }
  return { usable: true };
}

/**
 * Spec §2.4 step 3: the order to audit hits in, and how many audits must count: ceil(h / 4), at least 1 when h > 0.
 * Oldest `lastAuditAt` first; ties by the lowest sha256(runId || seqKey).
 */
export function pickAudits(
  hits: readonly { readonly seqKey: string; readonly lastAuditAt: string }[],
  runId: number,
): { readonly order: readonly string[]; readonly target: number } {
  const tie = (k: string) => createHash("sha256").update(`${runId}${k}`, "utf8").digest("hex");
  const order = [...hits]
    .sort(
      (a, b) =>
        Date.parse(a.lastAuditAt) - Date.parse(b.lastAuditAt) ||
        (tie(a.seqKey) < tie(b.seqKey) ? -1 : tie(a.seqKey) > tie(b.seqKey) ? 1 : 0),
    )
    .map((h) => h.seqKey);
  return { order, target: hits.length === 0 ? 0 : Math.max(1, Math.ceil(hits.length / 4)) };
}

export type AuditResult =
  | { readonly kind: "match" }
  | { readonly kind: "none"; readonly why: string }
  | {
      readonly kind: "mismatch";
      readonly test: string;
      readonly stored: string;
      readonly live: string;
    };

/**
 * Spec §2.4 steps 4 and 5: per test, the outcome and the hits at `checkedLines` only (session ids and timings are
 * left out). A live round with no sound evidence (a call that is not a verdict set, a cap, a readback, a session
 * that was not fresh, a missing coverage block, a stored test that did not run) is `none`: never a match.
 */
export function auditMatches(
  stored: ReplayRound,
  live: ReplayRound,
  checkedLines: readonly string[],
): AuditResult {
  const tests = (r: ReplayRound) => r.answers.flatMap((a) => a.tests ?? []);
  // M2: no evidence on either side is "not audited", never an empty-vs-empty match.
  if (tests(stored).length === 0) return { kind: "none", why: "the stored round has no tests" };
  const liveTests = new Map(tests(live).map((t) => [t.key, t]));
  for (const a of live.answers) {
    if (a.kind !== "verdicts" || a.endedBy === "cap")
      return {
        kind: "none",
        why: `a live call is not a complete verdict set (${a.why ?? a.endedBy})`,
      };
    if (a.testRunsBefore !== 0) return { kind: "none", why: "a live call did not start fresh" };
    if (a.tests?.some((t) => t.replyRecovered === true) === true)
      return { kind: "none", why: "a live answer was recovered by readback" };
  }
  for (const s of tests(stored)) {
    const l = liveTests.get(s.key);
    if (l === undefined) return { kind: "none", why: `${s.key} did not run live` };
    if (l.outcome !== s.outcome)
      return { kind: "mismatch", test: s.key, stored: s.outcome, live: l.outcome };
    if (s.lineEvidence === undefined || l.lineEvidence === undefined)
      return { kind: "none", why: `${s.key} has no coverage block` };
    for (const at of checkedLines) {
      const cut = at.lastIndexOf(":");
      const obj = at.slice(0, cut);
      const line = Number(at.slice(cut + 1));
      const hit = (e: LineEvidence) => ((e[obj]?.includes(line) ?? false) ? "hit" : "no hit");
      if (hit(s.lineEvidence) !== hit(l.lineEvidence))
        return {
          kind: "mismatch",
          test: s.key,
          stored: `${hit(s.lineEvidence)} at ${at}`,
          live: `${hit(l.lineEvidence)} at ${at}`,
        };
    }
  }
  // M2: a live round the replay itself ruled out (its verdict is "none") is never a match. It is checked LAST: a test
  // that does not pass makes the live verdict "none" too, and that case is an outcome mismatch found above.
  if ("none" in live.verdict)
    return { kind: "none", why: `the live round gave no evidence (${live.verdict.none})` };
  return { kind: "match" };
}

/** The `replay.reuse` state a row records (spec §2.6). */
export type ReuseState = "hit" | "miss" | "audit-ok" | "audit-none" | "audit-mismatch";

/** One sequence of the batch, as the walk would replay it. */
export interface ReuseSequence {
  readonly refs: readonly TestMethodRef[];
  readonly methods: readonly PlannedMethod[];
}

export interface ReuseLend {
  readonly entry: EvidenceEntry;
  readonly round: ReplayRound;
  readonly state: "hit" | "audit-ok";
}

/** One batch's reuse state (`reuseBatchStart`). */
export interface ReuseBatch {
  readonly store: ReplayEvidenceStore;
  readonly parts: BatchKeyParts;
  readonly settings: PlanSettings;
  readonly runId: number;
  readonly now: () => string;
  /** False after an audit mismatch: every sequence replays live. */
  on: boolean;
  /** Usable entries by key (age-capped and audit-none ones are left out). */
  readonly lendable: Map<string, ReuseLend>;
  /** What the start decided per key, for the row of a miss. */
  readonly states: Map<string, ReuseState>;
  /** Keys this run already counted as lent (the lending count moves once per run per key). */
  readonly lent: Set<string>;
  /** The wall time (ms) of each key's audit, for the scorer's net column. */
  readonly auditMs: Map<string, number>;
  /** Entries a clean batch end writes (`flushReuse`). */
  readonly pending: Map<string, { parts: SeqKeyParts; payload: EvidencePayload }>;
}

export function reuseKeyOf(b: { readonly parts: BatchKeyParts }, tests: readonly string[]): string {
  return seqKey({ ...b.parts, tests });
}

/**
 * Spec §2.4: before the first mutant, look up every distinct sequence, drop the age-capped, audit ceil(h/4) of the hits
 * (oldest audit first) as single live replays in the stored layout, and turn reuse off for the run, with every entry of
 * this lineage stale, on any mismatch. `audit` runs one live replay of the stored calls and returns its round; it
 * throws only for a session that must stop.
 */
export async function reuseBatchStart(a: {
  readonly store: ReplayEvidenceStore;
  readonly parts: BatchKeyParts;
  readonly sequences: readonly ReuseSequence[];
  readonly batchOd: ReadonlySet<string>;
  readonly settings: PlanSettings;
  readonly runId: number;
  readonly now: () => string;
  readonly audit: (seq: ReuseSequence, entry: EvidenceEntry) => Promise<ReplayRound>;
  readonly warn: (code: string, message: string) => void;
  /** M1: an earlier batch of this run found a mismatch. Nothing is looked up or audited; the batch may still seed. */
  readonly runOff?: boolean;
}): Promise<ReuseBatch> {
  const b: ReuseBatch = {
    store: a.store,
    parts: a.parts,
    settings: a.settings,
    runId: a.runId,
    now: a.now,
    on: true,
    lendable: new Map(),
    states: new Map(),
    lent: new Set(),
    auditMs: new Map(),
    pending: new Map(),
  };
  if (a.runOff === true) {
    b.on = false;
    return b;
  }
  const bySeq = new Map<string, ReuseSequence>();
  for (const s of a.sequences) {
    const key = reuseKeyOf(
      b,
      s.methods.map((m) => m.key),
    );
    if (!bySeq.has(key)) bySeq.set(key, s);
  }
  const hits: { seqKey: string; lastAuditAt: string; entry: EvidenceEntry }[] = [];
  for (const [key, seq] of bySeq) {
    b.states.set(key, "miss");
    const entry = a.store.find(key);
    if (entry === undefined || ageCapped(entry, a.now())) continue;
    if (!hitUsable(entry, seq.methods, a.settings, a.batchOd).usable) continue;
    hits.push({ seqKey: key, lastAuditAt: entry.lastAuditAt, entry });
  }
  const { order, target } = pickAudits(hits, a.runId);
  const byKey = new Map(hits.map((h) => [h.seqKey, h.entry]));
  const audited = new Map<string, ReuseState>();
  let counted = 0;
  for (const key of order) {
    if (counted >= target) break;
    const entry = byKey.get(key);
    const seq = bySeq.get(key);
    if (entry === undefined || seq === undefined) continue;
    const stored = parseRound(entry.payload.round, key);
    const t0 = performance.now();
    const live = await a.audit(seq, entry);
    b.auditMs.set(key, Math.round(performance.now() - t0));
    const r = auditMatches(stored, live, entry.payload.checkedLines);
    if (r.kind === "none") {
      audited.set(key, "audit-none");
      byKey.delete(key);
      continue;
    }
    counted += 1;
    if (r.kind === "match") {
      a.store.markAudited(key, a.runId, a.now());
      audited.set(key, "audit-ok");
      continue;
    }
    const p = a.parts;
    const od = new Set([...entry.payload.od, ...a.batchOd]);
    a.store.staleLineage(p.server, p.serverGeneration, p.databaseId);
    b.on = false;
    audited.set(key, "audit-mismatch");
    a.warn(
      "replay-reuse-mismatch",
      `[lethal] replay-reuse-mismatch: the audit of key ${key} found ${r.test} answering "${r.stored}" in the stored evidence and "${r.live}" live${od.has(r.test) ? "" : `; ${r.test} is not in od: the R1332 signature`}. Every stored entry of server ${p.server}, generation ${p.serverGeneration}, database ${p.databaseId} is stale, and this run replays every sequence live (PR-653).`,
    );
    break;
  }
  for (const [key, st] of audited) b.states.set(key, st);
  if (b.on)
    for (const [key, entry] of byKey) {
      const st = audited.get(key);
      b.lendable.set(key, {
        entry,
        round: parseRound(entry.payload.round, key),
        state: st === "audit-ok" ? "audit-ok" : "hit",
      });
    }
  return b;
}

/**
 * Spec §2.2: the stored layout for this sequence, or why it is a miss. A usable hit merges the stored `od` into
 * `batchOd` (so later sequences plan those tests alone too) and counts one lending run for an unaudited entry.
 * `judgeOd` (R1289 item 3): the set the hit is judged against, when not `batchOd`; a walk that plans as a `plan` run
 * passes the `od` a `plan` run has, so it lends exactly when a `plan` run would.
 */
export function reuseLend(
  b: ReuseBatch,
  key: string,
  methods: readonly PlannedMethod[],
  batchOd: Set<string>,
  judgeOd: ReadonlySet<string> = batchOd,
): ReuseLend | undefined {
  if (!b.on) return undefined;
  const lend = b.lendable.get(key);
  if (lend === undefined) return undefined;
  if (!hitUsable(lend.entry, methods, b.settings, judgeOd).usable) return undefined;
  for (const t of lend.entry.payload.od) batchOd.add(t);
  if (lend.state === "hit" && !b.lent.has(key)) {
    b.lent.add(key);
    b.store.bumpLends(key);
  }
  return lend;
}

/**
 * R1289 item 3: the entry a `plan` run would lend for this sequence, judged as `reuseLend` judges, against the `od` a
 * `plan` run has. Reads only: no merge, no lend counted (the caller merges into its plan-run `od`).
 */
export function planRunLend(
  b: ReuseBatch,
  key: string,
  methods: readonly PlannedMethod[],
  planOd: ReadonlySet<string>,
): ReuseLend | undefined {
  if (!b.on) return undefined;
  const lend = b.lendable.get(key);
  if (lend === undefined) return undefined;
  return hitUsable(lend.entry, methods, b.settings, planOd).usable ? lend : undefined;
}

/** What the row says for a sequence that was not lent. */
export function reuseStateOf(b: ReuseBatch, key: string): ReuseState {
  return b.states.get(key) ?? "miss";
}

/**
 * PR-671 §2 rule 3: a key's state before the batch's first mutant, lent or not. An unaudited lent key is "hit" (its
 * state lives in `lendable`, never in `states`, so `reuseStateOf` alone would call it a miss).
 */
export function reuseKeyState(b: ReuseBatch, key: string): ReuseState {
  return b.lendable.get(key)?.state ?? reuseStateOf(b, key);
}

/** The `replay.reuse` object of a row: the state, the recording run of a lent entry, and the key's audit time. */
export function reuseRowOf(b: ReuseBatch, key: string, lend?: ReuseLend) {
  const auditMs = b.auditMs.get(key);
  return {
    state: lend?.state ?? reuseStateOf(b, key),
    // PR-671 §2: the stable reuse key (no artifact id), which the qualification record charges per run.
    key,
    ...(lend !== undefined ? { lendingRun: lend.entry.recordedRun } : {}),
    ...(auditMs !== undefined ? { auditMs } : {}),
  };
}

/**
 * Spec §2.3: an agreed double replay (both gave evidence and agree) is queued for the batch's clean end. The caller
 * has checked both; this only refuses what an entry cannot hold.
 */
export function reuseNote(
  b: ReuseBatch,
  a: {
    readonly tests: readonly string[];
    readonly calls: readonly (readonly number[])[];
    readonly od: readonly string[];
    readonly round: string;
    readonly checkedLines: readonly string[];
  },
): void {
  const parts = { ...b.parts, tests: a.tests };
  const key = seqKey(parts);
  if (b.pending.has(key)) return;
  b.pending.set(key, {
    parts,
    payload: { calls: a.calls, od: [...a.od].sort(), round: a.round, checkedLines: a.checkedLines },
  });
}

/**
 * Writes the queued entries when the batch ended clean (not degraded, lost, suspect or unattested, and past the
 * slowdown check, PR-847; its limits: R1450), mismatch or not: a run that found a mismatch still seeds from its own double replays (spec §3).
 * Returns how many were new.
 */
export function reuseFlush(b: ReuseBatch, clean: boolean): number {
  let n = 0;
  if (clean)
    for (const e of b.pending.values())
      if (b.store.record({ parts: e.parts, runId: b.runId, at: b.now(), payload: e.payload }))
        n += 1;
  b.pending.clear();
  return n;
}

/** PR-847: the format of a side-file line. The payload's own formats are not in the key parts, so they are written too. */
export const WITHHELD_FORMAT = 1;

/**
 * PR-847 (R1400): writes the queued entries of a batch whose tier state is unknown to a side file. Nothing opens that
 * file, so it can never lend. Never throws: it runs before the batch's attestation gate, which must still run. The caller
 * clears the queue (`reuseFlush(b, false)`). Returns what the warning says about it.
 */
export function reuseWithhold(
  b: ReuseBatch,
  path: string,
  note: { readonly batch: number } & Readonly<Record<string, unknown>>,
): string {
  if (b.pending.size === 0) return "this batch had no new evidence";
  if (b.store.path === ":memory:") return "NOT kept: the evidence store is in memory";
  try {
    const lines = [...b.pending].map(([seqKey, e]) =>
      JSON.stringify({
        format: WITHHELD_FORMAT,
        seqFormat: SEQ_EVIDENCE_FORMAT,
        replayFormat: REPLAY_EVIDENCE_FORMAT,
        runId: b.runId,
        at: b.now(),
        ...note,
        seqKey,
        parts: e.parts,
        payload: e.payload,
      }),
    );
    // The leading newline keeps a line torn by a crash away from the next batch's first line.
    appendFileSync(path, `\n${lines.join("\n")}\n`);
    return `kept in ${path}, ${lines.length} entries`;
  } catch (e) {
    return `NOT kept: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * PR-671: the `keys` column's format. Rows written before it held per-artifact warm-replay keys, which no later run can
 * match; such a row reads back with `stale` set and is never acted on (never a silent no-match). A re-seed replaces it.
 */
const QUALIFICATION_KEYS_FORMAT = "reuse-key";

function keysOf(text: string): { keys: Record<string, number>; stale?: string } {
  const v = JSON.parse(text) as { format?: unknown; keys?: unknown };
  if (v.format === QUALIFICATION_KEYS_FORMAT && typeof v.keys === "object" && v.keys !== null)
    return { keys: v.keys as Record<string, number> };
  return {
    keys: {},
    stale:
      "a record written before PR-671's reuse keys (its keys are per-artifact): re-seed the file",
  };
}

const QUALIFICATION_SCHEMA = `CREATE TABLE IF NOT EXISTS bc_prune_qualification (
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

/**
 * PR-671 §2: the per-file qualification table, in the evidence store's file. It lives HERE, beside the store, so the
 * pure decision module (`bc-prune-qualification.ts`) never opens the store (spec §4 test 9). It holds aggregate costs
 * per file only, never a per-mutant verdict. Each call opens and closes the file.
 */
export class QualificationStore {
  constructor(readonly path: string) {
    if (path === "") throw new Error("QualificationStore: an empty path");
  }

  private with<T>(f: (db: Database) => T): T {
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    const db = new Database(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`);
      db.exec(QUALIFICATION_SCHEMA);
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
          JSON.stringify({ format: QUALIFICATION_KEYS_FORMAT, keys: q.keys }),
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
      ...keysOf(r.keys),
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
             recorded_run, recorded_at, disqualified) VALUES (?,?,?,0,0,0,0,?,?,?,?)
           ON CONFLICT(file, lineage) DO UPDATE SET source_sha256 = excluded.source_sha256,
             disqualified = excluded.disqualified`,
        )
        .run(
          file,
          lineageOf(lineage),
          sourceSha256,
          JSON.stringify({ format: QUALIFICATION_KEYS_FORMAT, keys: {} }),
          runId,
          at,
          why,
        ),
    );
  }
}
