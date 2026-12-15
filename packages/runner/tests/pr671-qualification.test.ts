/** PR-671 §2: the per-file qualification record and decision. Pure functions plus an in-memory-file store. */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FileQualification,
  type QualificationLineage,
  type SeedingRun,
  type StoredQualification,
  decideQualification,
  qualificationsOf,
  seedBatch,
} from "../src/bc-prune-qualification";
import { QualificationStore, REUSE_MAX_AGE_MS } from "../src/bc-replay-reuse";

const row = (file: string, line: number, payload: unknown) => ({
  siteKey: `${file}|${line}|op|0|1`,
  payload,
});
const shadow = (
  decisionC: string,
  droppedC: string[],
  ownMs: Record<string, number>,
  key: string,
  ms: number,
) => ({
  eligible: true,
  decisionC,
  droppedC,
  steps: Object.entries(ownMs).map(([test, o]) => ({ test, ownMs: o })),
  // The per-artifact warm-replay key differs from the stable reuse key; only the latter may reach the record.
  replay: { key: `artifact-${key}`, ms, reuse: { state: "miss", key } },
});
const sha = (f: string) => `sha-${f}`;

describe("qualificationsOf", () => {
  test("per file: eligible, E0, SUFFIX-C, skipped time of the dropped tests, keys at their largest time", () => {
    const q = qualificationsOf(
      [
        row("a.al", 1, shadow("E0", ["1.A", "1.B"], { "1.A": 100, "1.B": 50 }, "k1", 400)),
        row("a.al", 2, shadow("SUFFIX", ["1.B"], { "1.A": 100, "1.B": 50 }, "k1", 0)),
        row("a.al", 3, shadow("none", [], { "1.A": 100 }, "k2", 300)),
        row("b.al", 1, { eligible: false }),
      ],
      sha,
    );
    expect(q).toEqual([
      {
        file: "a.al",
        sourceSha256: "sha-a.al",
        eligible: 3,
        e0: 1,
        suffixC: 1,
        skippedMs: 200,
        keys: { k1: 400, k2: 300 },
      },
      {
        file: "b.al",
        sourceSha256: "sha-b.al",
        eligible: 0,
        e0: 0,
        suffixC: 0,
        skippedMs: 0,
        keys: {},
      },
    ]);
  });
  test("a row without decisionC and a file without a source hash are refused by name", () => {
    expect(() => qualificationsOf([row("a.al", 1, { eligible: true })], sha)).toThrow(
      /has no decisionC/,
    );
    expect(() => qualificationsOf([row("a.al", 1, { eligible: false })], () => undefined)).toThrow(
      /no source sha256 for a\.al/,
    );
  });
});

describe("decideQualification (spec §2 rules 1-5)", () => {
  const now = "2026-12-05T12:00:00.000Z";
  const rec = (o: Partial<StoredQualification> = {}): StoredQualification => ({
    file: "a.al",
    sourceSha256: "s1",
    eligible: 10,
    e0: 2,
    suffixC: 1,
    skippedMs: 10_000,
    keys: { k1: 1_000, k2: 600 },
    recordedRun: 7,
    recordedAt: "2026-12-04T12:00:00.000Z",
    disqualified: undefined,
    ...o,
  });
  const base = {
    sourceSha256: "s1",
    nowIso: now,
    maxAgeMs: REUSE_MAX_AGE_MS,
    auditShareN: 10,
    keyCost: (_k: string, ms: number) => ms / 2,
  };
  test("rule 1: no record, or a record for another source, is not acted on", () => {
    expect(decideQualification({ ...base, record: undefined })).toEqual({
      act: false,
      why: "no qualifying shadow run",
    });
    expect(decideQualification({ ...base, record: rec({ sourceSha256: "s0" }) }).act).toBe(false);
  });
  test("rule 2: 0 E0 and 0 SUFFIX-C rows is never acted on, whatever the time", () => {
    const d = decideQualification({ ...base, record: rec({ e0: 0, suffixC: 0, skippedMs: 1e9 }) });
    expect(d).toEqual({ act: false, why: "no E0 or SUFFIX-C row: never acted on" });
  });
  test("rule 3: net = skipped x (1 - 1/N) - sum cost(key); acted on only above 0", () => {
    expect(decideQualification({ ...base, record: rec() })).toEqual({
      act: true,
      netMs: 10_000 * 0.9 - 800,
    });
    const d = decideQualification({ ...base, record: rec({ skippedMs: 800 }) });
    expect(d.act).toBe(false);
    expect(d.netMs).toBeCloseTo(800 * 0.9 - 800);
    expect(
      decideQualification({ ...base, keyCost: () => 0, record: rec({ skippedMs: 800 }) }).act,
    ).toBe(true);
  });
  test("rule 4: a record older than 7 days is not acted on", () => {
    const d = decideQualification({
      ...base,
      record: rec({ recordedAt: "2026-11-27T11:59:59.000Z" }),
    });
    expect(d).toEqual({ act: false, why: "the qualifying shadow run is older than the age cap" });
  });
  test("rule 5: a disqualified file is not acted on", () => {
    expect(
      decideQualification({ ...base, record: rec({ disqualified: "prune-audit mismatch" }) }),
    ).toEqual({
      act: false,
      why: "disqualified: prune-audit mismatch",
    });
  });
  test("a bad audit share is refused", () => {
    expect(() => decideQualification({ ...base, auditShareN: 0, record: rec() })).toThrow(
      /audit share N/,
    );
  });
});

describe("QualificationStore", () => {
  const lineage: QualificationLineage = {
    server: "bc3",
    serverGeneration: "g1",
    databaseId: "d1",
    testAppHash: "t",
    testAppDeps: "td",
    installedApps: "ia",
    bcBuild: "28.4",
    controlVersion: "1.0.0.34",
    backendKind: "client",
    coverageMode: "fenced",
    workDate: "2026-10-01",
  };
  const q = (o: Partial<FileQualification> = {}): FileQualification => ({
    file: "a.al",
    sourceSha256: "s1",
    eligible: 3,
    e0: 1,
    suffixC: 1,
    skippedMs: 200,
    keys: { k1: 400 },
    ...o,
  });
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const pathOf = () => {
    const d = mkdtempSync(join(tmpdir(), "pr671-q-"));
    dirs.push(d);
    return join(d, "ev.sqlite");
  };
  const store = () => new QualificationStore(pathOf());
  test("an old-format row (per-artifact keys, before reuse keys) reads back stale, is not acted on, and a re-seed replaces it", () => {
    const path = pathOf();
    const s = new QualificationStore(path);
    s.record(lineage, q(), 1, "2026-12-05T00:00:00.000Z");
    const db = new Database(path);
    try {
      db.exec(`UPDATE bc_prune_qualification SET keys = '{"k1":400}'`);
    } finally {
      db.close();
    }
    const old = s.find(lineage, "a.al");
    expect(old?.stale).toMatch(/before PR-671's reuse keys/);
    expect(old?.keys).toEqual({});
    const d = decideQualification({
      record: old,
      sourceSha256: "s1",
      nowIso: "2026-12-05T01:00:00.000Z",
      maxAgeMs: REUSE_MAX_AGE_MS,
      auditShareN: 10,
      keyCost: () => 0,
    });
    expect(d.act).toBe(false);
    expect(d.act === false ? d.why : "").toMatch(/before PR-671's reuse keys/);
    s.record(lineage, q(), 2, "2026-12-05T02:00:00.000Z");
    expect(s.find(lineage, "a.al")?.stale).toBeUndefined();
    expect(s.find(lineage, "a.al")?.keys).toEqual({ k1: 400 });
  });
  test("record, find, and a seeding run replaces the record", () => {
    const s = store();
    s.record(lineage, q(), 1, "2026-12-05T00:00:00.000Z");
    s.record(lineage, q({ e0: 2 }), 2, "2026-12-05T01:00:00.000Z");
    expect(s.find(lineage, "a.al")).toEqual({
      ...q({ e0: 2 }),
      recordedRun: 2,
      recordedAt: "2026-12-05T01:00:00.000Z",
      disqualified: undefined,
    });
    expect(s.find({ ...lineage, serverGeneration: "g2" }, "a.al")).toBeUndefined();
  });
  test("a disqualification holds against a re-seed with the same source, and lifts only with a new source", () => {
    const s = store();
    s.record(lineage, q(), 1, "2026-12-05T00:00:00.000Z");
    s.disqualify(lineage, "a.al", "s1", "prune-audit mismatch", 2, "2026-12-05T01:00:00.000Z");
    s.record(lineage, q(), 3, "2026-12-05T02:00:00.000Z");
    expect(s.find(lineage, "a.al")?.disqualified).toBe("prune-audit mismatch");
    s.record(lineage, q({ sourceSha256: "s2" }), 4, "2026-12-05T03:00:00.000Z");
    expect(s.find(lineage, "a.al")?.disqualified).toBeUndefined();
  });
  test("a file disqualified with no record gets one, so a same-source seed cannot qualify it", () => {
    const s = store();
    s.disqualify(lineage, "b.al", "s1", "bucket row", 2, "2026-12-05T01:00:00.000Z");
    s.record(lineage, q({ file: "b.al" }), 3, "2026-12-05T02:00:00.000Z");
    expect(s.find(lineage, "b.al")?.disqualified).toBe("bucket row");
  });
  test("an empty lineage part is refused", () => {
    expect(() =>
      store().record({ ...lineage, databaseId: "" }, q(), 1, "2026-12-05T00:00:00.000Z"),
    ).toThrow(/empty lineage part/);
  });

  test("seedBatch: the first batch sets the lineage; a moved lineage or an unclean batch makes the run unclean", () => {
    const s: SeedingRun = { lineage: undefined, clean: true, leftOut: new Set() };
    seedBatch(s, lineage, true);
    seedBatch(s, { ...lineage }, true);
    expect(s).toEqual({ lineage, clean: true, leftOut: new Set() });
    seedBatch(s, { ...lineage, serverGeneration: "g2" }, true);
    expect(s.clean).toBe(false);
    const u: SeedingRun = { lineage: undefined, clean: true, leftOut: new Set() };
    seedBatch(u, lineage, false);
    expect(u.clean).toBe(false);
  });
});
