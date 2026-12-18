import { constants, Database } from "bun:sqlite";
/**
 * R1463 (PR-913): hangs known from an earlier run, for the last window's order (`costliest-last-window`, R1447).
 *
 * That order prices a block only by this run's green baseline times, so a mutant that hangs (each covering test
 * runs into al-runner's limit) looks cheap and goes last, while the other lanes wait. `LETHAL_V3_KNOWN_HANGS` names
 * an EARLIER run's store. Its mutants with a stored timeout row count at their stored time, so their block goes
 * first. The order moves whole blocks only, never a block's inside (PR-281), so no verdict can move.
 *
 * The store is opened read-only and immutable: it is never written, and no lock or journal file is made beside it.
 * A store that `LETHAL_V3_KNOWN_HANGS` names and that does not fit is refused by name; it is never read as "no hangs".
 *
 * R1468: with the variable unset, the session's own results store (`--db`) is read, softly: with no store yet, or one
 * that does not fit, one line says so and nothing is refused. `off` reads none. A missing or unfitting earlier run can
 * move no verdict, as the order moves whole blocks only.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { IDENTITY_SCHEME, type MutantManifestEntry } from "@lethal/schemata";
import { type IdentityKey, identityKeyOf, serializeKey } from "./selection";

export const KNOWN_HANGS_ENV = "LETHAL_V3_KNOWN_HANGS";

/** R1468: `LETHAL_V3_KNOWN_HANGS=off` reads no hangs, not even the session's own store. */
export const KNOWN_HANGS_OFF = "off";

export class KnownHangsRefusedError extends Error {
  /** R1468: the reason alone, for the own store's one line. */
  readonly why: string;
  constructor(path: string, why: string) {
    super(`lethal-v3-known-hangs-refused: ${KNOWN_HANGS_ENV} names ${path}: ${why}`);
    this.name = "KnownHangsRefusedError";
    this.why = why;
  }
}

/**
 * R1468: the default source, the session's own store at `path`, read before this run opens it, so its last finished
 * run is an earlier one. Never throws for the store: no store yet, or one that does not fit, gives no hangs and a line.
 */
export function readOwnStoreHangs(path: string): {
  readonly hangs: KnownHangs | undefined;
  readonly line: string | undefined;
} {
  const abs = resolve(path);
  const why = (s: string): string =>
    `[lethal] al-runner-v3 known hangs: none read from the session's own results store ${abs}: ${s}; the last window's order uses this run's baseline times only, and no verdict depends on it (R1468; ${KNOWN_HANGS_ENV}=off reads none, a path reads that store)`;
  if (!existsSync(abs))
    return { hangs: undefined, line: why("it does not exist yet (a first run)") };
  try {
    return { hangs: readKnownHangs(abs), line: undefined };
  } catch (err) {
    if (err instanceof KnownHangsRefusedError) return { hangs: undefined, line: why(err.why) };
    throw err;
  }
}

export interface KnownHangs {
  readonly path: string;
  /** The store's run that was read: its last finished one. */
  readonly runId: number;
  readonly finishedAt: string;
  /** `knownHangKeyOf` -> the mutant's stored time in ms (the largest, if twins share a key). */
  readonly byKey: ReadonlyMap<string, number>;
}

/** The match key: `--resume`'s identity (R193's ordinal included) and the file, as `--resume` matches. */
export function knownHangKeyOf(m: MutantManifestEntry): string {
  return knownHangKey(identityKeyOf(m), m.file);
}

/** The same key from its parts, as a stored row gives them. */
export function knownHangKey(k: IdentityKey, file: string): string {
  return `${serializeKey(k)}\n${file}`;
}

const NEEDED: Readonly<Record<string, readonly string[]>> = {
  runs: ["id", "finished_at", "identity_scheme"],
  mutants: [
    "id",
    "run_id",
    "ast_hash",
    "codeunit_name",
    "procedure_name",
    "operator_name",
    "operator_major",
    "identity_ordinal",
    "file",
    "duration_ms",
  ],
  test_results: ["run_id", "mutant_row_id", "outcome"],
};

/** Reads the hangs of the store's last finished run. Throws `KnownHangsRefusedError` on anything that does not fit. */
export function readKnownHangs(raw: string): KnownHangs {
  const path = resolve(raw);
  if (!existsSync(path)) throw new KnownHangsRefusedError(path, "no such file");
  // `immutable` skips the WAL: a non-empty one may hold rows the read would miss. An empty one (a reader leaves it) holds none.
  if (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0)
    throw new KnownHangsRefusedError(
      path,
      "a non-empty write-ahead file lies beside it, so its last rows may not be in the file; open it once with LethAL or sqlite3 (it merges on close) and try again",
    );
  let db: Database;
  try {
    db = new Database(
      `file:${encodeURI(path).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`,
      constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
    );
  } catch (err) {
    throw new KnownHangsRefusedError(path, `cannot open it read-only (${(err as Error).message})`);
  }
  try {
    let columns: Map<string, Set<string>>;
    try {
      columns = new Map(
        Object.keys(NEEDED).map((t) => [
          t,
          new Set(
            (db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name),
          ),
        ]),
      );
    } catch (err) {
      throw new KnownHangsRefusedError(path, `not a LethAL store (${(err as Error).message})`);
    }
    const missing = Object.entries(NEEDED).flatMap(([t, cols]) =>
      cols.filter((c) => columns.get(t)?.has(c) !== true).map((c) => `${t}.${c}`),
    );
    const runCols = columns.get("runs") ?? new Set<string>();
    const run =
      runCols.has("id") && runCols.has("finished_at")
        ? (db
            .query(
              `SELECT id, finished_at${runCols.has("identity_scheme") ? ", COALESCE(identity_scheme, 1) AS scheme" : ""} FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
            )
            .get() as { id: number; finished_at: string; scheme?: number } | null)
        : null;
    const scheme =
      run === null
        ? "unknown (no finished run read)"
        : run.scheme === undefined
          ? "unknown (no identity_scheme column)"
          : String(run.scheme);
    if (missing.length > 0)
      throw new KnownHangsRefusedError(
        path,
        `its schema does not fit this LethAL (missing ${missing.join(", ")}); its identity scheme is ${scheme}, this LethAL's is ${IDENTITY_SCHEME}`,
      );
    if (run === null) throw new KnownHangsRefusedError(path, "it holds no finished run");
    if (run.scheme !== IDENTITY_SCHEME)
      throw new KnownHangsRefusedError(
        path,
        `its last finished run ${run.id} is keyed under identity scheme ${scheme}, this LethAL's is ${IDENTITY_SCHEME}, so no mutant could match`,
      );
    const rows = db
      .query(
        `SELECT ast_hash, codeunit_name, procedure_name, operator_name, operator_major, identity_ordinal, file, duration_ms
         FROM mutants WHERE run_id = ?1
           AND id IN (SELECT mutant_row_id FROM test_results WHERE run_id = ?1 AND outcome = 'timeout' AND mutant_row_id IS NOT NULL)`,
      )
      .all(run.id) as {
      ast_hash: string;
      codeunit_name: string;
      procedure_name: string | null;
      operator_name: string;
      operator_major: number;
      identity_ordinal: number | null;
      file: string;
      duration_ms: number;
    }[];
    const byKey = new Map<string, number>();
    for (const r of rows) {
      // As `--resume`: a row without a procedure name (before R166) matches nothing, never everything.
      if (r.procedure_name === null) continue;
      const key = knownHangKey(
        {
          astHash: r.ast_hash,
          codeunitName: r.codeunit_name,
          procedureName: r.procedure_name,
          operatorName: r.operator_name,
          operatorMajor: r.operator_major,
          ordinal: r.identity_ordinal ?? 0,
        },
        r.file,
      );
      byKey.set(key, Math.max(byKey.get(key) ?? 0, r.duration_ms));
    }
    return { path, runId: run.id, finishedAt: run.finished_at, byKey };
  } catch (err) {
    if (err instanceof KnownHangsRefusedError) throw err;
    // `immutable` takes no lock: a run still writing to the store can make the read fail.
    throw new KnownHangsRefusedError(
      path,
      `reading it failed (${(err as Error).message}); a store that a run is still writing to cannot be read`,
    );
  } finally {
    db.close();
  }
}
