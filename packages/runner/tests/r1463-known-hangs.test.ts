import { Database } from "bun:sqlite";
// R1463 (PR-913): `LETHAL_V3_KNOWN_HANGS` reads the hangs of an earlier run's store, read-only, for the last
// window's order. Each refusal is by name, never "no hangs"; the store's file is never changed.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { UNIT_ORDER_ENV } from "../src/al-runner-v3-backend";
import { KNOWN_HANGS_ENV, knownHangKey, readKnownHangs } from "../src/known-hangs";
import { ResultsStore } from "../src/store";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "lethal-r1463-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  const { rmSync } = await import("node:fs");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ID = {
  codeunitName: "Sandbox Logic",
  operatorName: "lethal.return-value",
  operatorMajor: 1,
  ordinal: 0,
};
const FILE = "src/SandboxLogic.Codeunit.al";
const ref = { codeunitId: 79100, codeunitName: "Par Tests", method: "T1" };

/** A store with runs as given: each its mutants (hash, procedure, ms, timeout row?) and whether it finished. */
function storeWith(
  path: string,
  runs: readonly {
    finished: boolean;
    scheme?: number;
    mutants: readonly {
      hash: string;
      proc: string;
      ms: number;
      timeout: boolean;
      ordinal?: number;
    }[];
  }[],
): number[] {
  const store = new ResultsStore(path);
  const ids: number[] = [];
  for (const r of runs) {
    const runId = store.createRun({
      testScope: [],
      projectPath: "/p",
      backend: "al-runner-v3",
      appVersion: "1.0.0.0",
      identityScheme: r.scheme ?? IDENTITY_SCHEME,
      buildSymbols: [],
      coverageMode: "procedure",
    });
    ids.push(runId);
    r.mutants.forEach((m, i) => {
      const row = store.recordMutant(runId, {
        mutantCode: `M${i}`,
        astHash: m.hash,
        codeunitName: ID.codeunitName,
        procedureName: m.proc,
        operatorName: ID.operatorName,
        operatorMajor: ID.operatorMajor,
        identityOrdinal: m.ordinal ?? 0,
        file: FILE,
        line: 10 + i,
        verdict: m.timeout ? "timeout-killed" : "survived",
        durationMs: m.ms,
        batchIndex: 0,
      });
      store.recordTestResult(
        runId,
        row,
        `M${i}`,
        ref,
        m.timeout ? "timeout" : "pass",
        m.timeout ? 60_000 : 5,
      );
    });
    if (r.finished) store.finishRun(runId, { batchCount: 1, baselineGreen: true });
  }
  store.close();
  return ids;
}
const keyOf = (hash: string, proc: string, ordinal = 0) =>
  knownHangKey({ ...ID, astHash: hash, procedureName: proc, ordinal }, FILE);
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe("R1463: readKnownHangs", () => {
  test("the last finished run's mutants with a timeout row, at their stored time; a later unfinished run is not read", () => {
    const path = join(scratch(), "earlier.sqlite");
    const [first, second] = storeWith(path, [
      { finished: true, mutants: [{ hash: "a", proc: "P1", ms: 999, timeout: true }] },
      {
        finished: true,
        mutants: [
          { hash: "h", proc: "P3", ms: 180_000, timeout: true },
          { hash: "h", proc: "P3", ms: 170_000, timeout: true, ordinal: 1 },
          { hash: "s", proc: "P4", ms: 7, timeout: false },
        ],
      },
      { finished: false, mutants: [{ hash: "u", proc: "P2", ms: 999, timeout: true }] },
    ]);
    const k = readKnownHangs(path);
    expect(first).toBeLessThan(second ?? 0);
    expect(k.runId).toBe(second ?? -1);
    expect(k.finishedAt).toMatch(/^\d{4}-\d\d-\d\d/);
    expect(k.path).toBe(path);
    expect([...k.byKey]).toEqual([
      [keyOf("h", "P3"), 180_000],
      [keyOf("h", "P3", 1), 170_000],
    ]);
  });

  test("the store's file is never written: the same bytes after the read, and no journal or lock file beside it", () => {
    const path = join(scratch(), "earlier.sqlite");
    storeWith(path, [
      { finished: true, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    expect(existsSync(`${path}-wal`)).toBe(false); // the premise: the store merged on close
    // Another connection holds an exclusive lock: an ordinary open cannot read, an immutable read takes no lock.
    // (A read-only folder does not stop SQLite on Windows, so the lock is the portable premise.)
    const lock = new Database(path);
    lock.exec("PRAGMA journal_mode = DELETE;");
    const before = sha(path);
    lock.exec("BEGIN EXCLUSIVE;");
    try {
      const other = new Database(path);
      try {
        expect(() => other.query("SELECT 1 FROM runs").all()).toThrow(); // the premise
      } finally {
        other.close();
      }
      expect(readKnownHangs(path).byKey.size).toBe(1);
      expect(readKnownHangs(path).byKey.size).toBe(1);
    } finally {
      lock.exec("ROLLBACK;");
      lock.close();
    }
    expect(sha(path)).toBe(before);
    for (const s of ["-wal", "-shm", "-journal"]) expect(existsSync(`${path}${s}`)).toBe(false);
  });

  test("an empty write-ahead file beside the store (a reader leaves one) is read; a non-empty one is refused", () => {
    const path = join(scratch(), "earlier.sqlite");
    storeWith(path, [
      { finished: true, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    writeFileSync(`${path}-wal`, "");
    expect(readKnownHangs(path).byKey.size).toBe(1);
    writeFileSync(`${path}-wal`, "x");
    expect(() => readKnownHangs(path)).toThrow(/a non-empty write-ahead file lies beside it/);
  });

  test("refusals by name, never 'no hangs'", () => {
    const d = scratch();
    expect(() => readKnownHangs(join(d, "none.sqlite"))).toThrow(
      /lethal-v3-known-hangs-refused: .*: no such file/,
    );

    const open = join(d, "open.sqlite");
    storeWith(open, [
      { finished: false, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    expect(() => readKnownHangs(open)).toThrow(/it holds no finished run/);

    const old = join(d, "old.sqlite");
    storeWith(old, [
      { finished: true, scheme: 48, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    expect(() => readKnownHangs(old)).toThrow(
      new RegExp(
        `keyed under identity scheme 48, this LethAL's is ${IDENTITY_SCHEME}, so no mutant could match`,
      ),
    );

    const junk = join(d, "junk.sqlite");
    writeFileSync(junk, "not a database at all, but long enough to look like one".repeat(200));
    expect(() => readKnownHangs(junk)).toThrow(
      /lethal-v3-known-hangs-refused: .*(not a LethAL store|cannot open)/,
    );
  });

  test("a store whose schema does not fit names the missing columns and its identity scheme", () => {
    const d = scratch();
    const other = join(d, "other.sqlite");
    storeWith(other, [
      { finished: true, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    const db = new Database(other);
    db.exec(
      "ALTER TABLE mutants DROP COLUMN duration_ms; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;",
    );
    db.close();
    expect(() => readKnownHangs(other)).toThrow(
      new RegExp(
        `its schema does not fit this LethAL \\(missing mutants\\.duration_ms\\); its identity scheme is ${IDENTITY_SCHEME}, this LethAL's is ${IDENTITY_SCHEME}`,
      ),
    );

    const empty = join(d, "empty.sqlite");
    const e = new Database(empty);
    e.exec("CREATE TABLE something (x INTEGER); INSERT INTO something VALUES (1);");
    e.close();
    expect(() => readKnownHangs(empty)).toThrow(
      /its schema does not fit this LethAL \(missing runs\.id, .*test_results\.outcome\); its identity scheme is unknown \(no finished run read\)/,
    );
  });

  test("a read that fails after the columns fit is refused by name, never a raw database error", () => {
    const path = join(scratch(), "overflow.sqlite");
    storeWith(path, [
      { finished: true, mutants: [{ hash: "h", proc: "P3", ms: 1, timeout: true }] },
    ]);
    const db = new Database(path);
    // `test_results` becomes a view whose rows overflow when read: its columns still read, its rows do not.
    db.exec(
      "ALTER TABLE test_results RENAME TO kept; CREATE VIEW test_results AS SELECT run_id, mutant_row_id, outcome FROM kept WHERE abs(-9223372036854775807 - 1) > 0; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;",
    );
    db.close();
    expect(() => readKnownHangs(path)).toThrow(
      /lethal-v3-known-hangs-refused: .*: reading it failed \(.*overflow.*\); a store that a run is still writing to cannot be read/,
    );
  });
});

describe("R1463: the setting, at the backend's construction", () => {
  const envs = [UNIT_ORDER_ENV, KNOWN_HANGS_ENV] as const;
  async function withEnv<T>(
    vals: Partial<Record<(typeof envs)[number], string>>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const was = envs.map((k) => process.env[k]);
    for (const k of envs) {
      const v = vals[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      return await fn();
    } finally {
      envs.forEach((k, i) => {
        const v = was[i];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
      await cleanRigs();
    }
  }

  test("unset: nothing is read and nothing is said", async () => {
    const warn = spyOn(console, "warn");
    try {
      const rig = await withEnv({ [UNIT_ORDER_ENV]: "costliest-last-window" }, () =>
        lanesRig({ lanes: 0 }),
      );
      expect(rig.b.knownHangs()).toBeUndefined();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes(KNOWN_HANGS_ENV))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test("set without costliest-last-window: a warning, nothing read (even a store that would be refused)", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rig = await withEnv(
        { [UNIT_ORDER_ENV]: "costliest", [KNOWN_HANGS_ENV]: "/no/such/store.sqlite" },
        () => lanesRig({ lanes: 0 }),
      );
      expect(rig.b.knownHangs()).toBeUndefined();
      expect(
        warn.mock.calls.map((c) => String(c[0])).filter((t) => t.includes(KNOWN_HANGS_ENV)),
      ).toEqual([
        `[lethal] ${KNOWN_HANGS_ENV} is set, but ${UNIT_ORDER_ENV} is not costliest-last-window: the known hangs are not read and change nothing (R1463)`,
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("set with costliest-last-window: read at construction; a store that does not fit refuses there, before any run", async () => {
    const path = join(scratch(), "earlier.sqlite");
    storeWith(path, [
      { finished: true, mutants: [{ hash: "h", proc: "P3", ms: 5, timeout: true }] },
    ]);
    const rig = await withEnv(
      { [UNIT_ORDER_ENV]: "costliest-last-window", [KNOWN_HANGS_ENV]: path },
      () => lanesRig({ lanes: 0 }),
    );
    expect([...(rig.b.knownHangs()?.byKey.keys() ?? [])]).toEqual([keyOf("h", "P3")]);
    await withEnv(
      { [UNIT_ORDER_ENV]: "costliest-last-window", [KNOWN_HANGS_ENV]: `${path}.missing` },
      async () => {
        await expect(lanesRig({ lanes: 0 })).rejects.toThrow(
          /lethal-v3-known-hangs-refused: .*no such file/,
        );
      },
    );
  });
});
