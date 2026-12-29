import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/** PR-653 (R1289): reuse of the reach prune's replay evidence across runs (spec 2026-12-04-r1289, rev 2 + amendment 1). */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestMethodRef } from "../src/backend";
import { type ShadowMutant, bcReachPruneFromEnv, decideShadow } from "../src/bc-reach-prune";
import {
  type BatchKeyParts,
  type EvidencePayload,
  REUSE_MAX_AGE_MS,
  ReplayEvidenceCorruptError,
  ReplayEvidenceStore,
  type ReuseBatch,
  type ReuseSequence,
  SEQ_EVIDENCE_FORMAT,
  ageCapped,
  appJsonHashOf,
  auditMatches,
  closureAppIds,
  hitUsable,
  installedAppFingerprint,
  pickAudits,
  reuseBatchParts,
  reuseBatchStart,
  reuseFlush,
  reuseKeyOf,
  reuseKeyState,
  reuseLend,
  reuseNote,
  reuseRowOf,
  reuseWithhold,
  seqKey,
} from "../src/bc-replay-reuse";
import {
  type PlanSettings,
  type ReplayCallAnswer,
  type ReplayRound,
  replayEvidence,
  serializeRound,
} from "../src/bc-warm-evidence";
import { type BuildInputs, buildInputsKey } from "../src/build-inputs";
import {
  DependencyUnreadableError,
  type PackageReader,
  appInputsOfAppJson,
} from "../src/digest-inputs";
import { CONTROL_APP_ID } from "../src/harness";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** A store file in a temp dir; never under /coord. */
const tmpStore = () => {
  const d = mkdtempSync(join(tmpdir(), "pr653-"));
  dirs.push(d);
  return new ReplayEvidenceStore(join(d, "evidence.sqlite"));
};

const S: PlanSettings = {
  plannedCapMs: 30_000,
  overheadFactor: 1,
  perMethodOverheadMs: 30,
  requestCeilingMs: 420_000,
  stopGraceMs: 30_000,
};
const PARTS: BatchKeyParts = {
  batchHash: "bh",
  appJsonHash: "aj",
  testAppHash: "package:c2:t",
  testAppDeps: "deps",
  backendKind: "bcdev",
  coverageMode: "fenced",
  bcBuild: "29.0.1",
  controlVersion: "1.0.0.34",
  server: "bc6",
  serverGeneration: "gen1",
  databaseId: "db1",
  installedApps: "inst",
  workDate: "2026-11-01",
  buildInputs: "bi",
};
const TESTS = ["1.A", "1.B", "1.C"];
const NOW = "2026-12-04T10:00:00.000Z";

function method(key: string, baselineMs = 10, budgetMs = 1_000) {
  return { key, baselineMs, budgetMs };
}
const methodsOf = (tests: readonly string[]) => tests.map((t) => method(t));
function refsOf(tests: readonly string[]): TestMethodRef[] {
  return tests.map((t) => ({ codeunitId: 1, codeunitName: "T", method: t.split(".")[1] ?? t }));
}
function answer(tests: readonly string[], hits: Record<string, number[]> = {}, outcome = "pass") {
  return {
    kind: "verdicts",
    endedBy: "complete",
    testRunsBefore: 0,
    tests: tests.map((key) => ({
      key,
      outcome,
      sessionId: 7,
      lineEvidence: { "codeunit:5": hits[key] ?? [] },
    })),
  } satisfies ReplayCallAnswer;
}
function roundOf(tests: readonly string[], hits: Record<string, number[]> = {}): ReplayRound {
  const answers = [answer(tests, hits)];
  return { verdict: replayEvidence(tests, [tests.map((_, i) => i)], answers), answers };
}
const PAYLOAD = (over: Partial<EvidencePayload> = {}): EvidencePayload => ({
  calls: [[0, 1, 2]],
  od: [],
  round: serializeRound(roundOf(TESTS, { "1.A": [3] })),
  checkedLines: ["codeunit:5:3"],
  ...over,
});
function seed(
  store: ReplayEvidenceStore,
  over: {
    parts?: Partial<BatchKeyParts>;
    at?: string;
    runId?: number;
    payload?: EvidencePayload;
  } = {},
) {
  store.record({
    parts: { ...PARTS, ...over.parts, tests: TESTS },
    runId: over.runId ?? 1,
    at: over.at ?? NOW,
    payload: over.payload ?? PAYLOAD(),
  });
}
const KEY = (parts: Partial<BatchKeyParts> = {}, tests = TESTS) =>
  seqKey({ ...PARTS, ...parts, tests });

describe("spec §4 test 2: the sequence key", () => {
  test("format 2; the same parts give the same key", () => {
    expect(SEQ_EVIDENCE_FORMAT).toBe(2);
    expect(KEY()).toBe(KEY());
    expect(KEY()).toMatch(/^[0-9a-f]{64}$/);
  });
  const changed: Record<keyof BatchKeyParts, string> = {
    batchHash: "bh2",
    appJsonHash: "aj2",
    testAppHash: "package:c2:t2",
    testAppDeps: "deps2",
    backendKind: "bcdev-client",
    coverageMode: "client-fenced",
    bcBuild: "29.0.2",
    controlVersion: "1.0.0.35",
    server: "bc7",
    serverGeneration: "gen2",
    databaseId: "db2",
    installedApps: "inst2",
    workDate: "2026-11-02",
    buildInputs: "bi2",
  };
  for (const [part, value] of Object.entries(changed))
    test(`changing ${part} changes the key`, () => {
      expect(KEY({ [part]: value })).not.toBe(KEY());
    });
  // Red: leave a part of the record out of `buildInputsKey`, or take a part that is not known for "none".
  test("R1527: a layout, the compiler, an assembly or LethAL itself is another key; a part not known switches reuse off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "r1527-"));
    dirs.push(dir);
    writeFileSync(join(dir, "app.json"), JSON.stringify({ id: "t", version: "1.0.0.0" }));
    const now: BuildInputs = {
      lethal: "L1",
      alc: "18.1",
      company: "One",
      assemblies: "A1",
      appFiles: { "layout.rdlc": "f1" },
      mutantTimeoutMs: 60_000,
    };
    const keyOf = async (
      buildInputs: BuildInputs | undefined,
      buildSymbols: readonly string[] | undefined = ["A", "B"],
    ) => {
      const r = await reuseBatchParts({
        ...PARTS,
        batchDir: dir,
        testDir: dir,
        proven: { hash: "h", deps: "d" },
        buildInputs,
        buildSymbols,
        installedVersions: async () => ["1.0.0.0"],
        readPackage: async () => [],
        memo: new Map(),
      });
      return "off" in r ? r.off : seqKey({ ...r.parts, tests: TESTS });
    };
    const key = await keyOf(now);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyOf({ ...now, mutantTimeoutMs: "auto" })).toBe(key); // no mutant is active in a replay
    expect(await keyOf(now, ["B", "A", "B"])).toBe(key); // the same set
    for (const symbols of [[], ["A"], ["A", "b"], ["A,B"]]) {
      const other = await keyOf(now, symbols);
      expect(other).toMatch(/^[0-9a-f]{64}$/);
      expect(other).not.toBe(key);
    }
    const others = [
      { ...now, lethal: "L2" },
      { ...now, alc: "18.2" },
      { ...now, company: "Two" },
      { ...now, assemblies: "A2" },
      { ...now, appFiles: { "layout.rdlc": "f2" } },
      { ...now, appFiles: { "layout.rdlc": "f1", "new.xlf": "f1" } },
    ];
    const keys = await Promise.all(others.map((o) => keyOf(o)));
    for (const k of keys) expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([key, ...keys]).size).toBe(others.length + 1);
    for (const unknown of [
      undefined,
      { ...now, lethal: null },
      { ...now, alc: null },
      { ...now, company: null },
      { ...now, assemblies: null },
      { ...now, appFiles: null },
    ])
      expect(await keyOf(unknown)).toContain("is not known");
    expect(buildInputsKey(now, undefined)).toBeUndefined();
  });
  test("R1527: an evidence file from before the new part still opens, and its rows are never found", () => {
    const store = tmpStore();
    seed(store);
    const db = new Database(store.path);
    db.exec("ALTER TABLE bc_replay_evidence DROP COLUMN build_inputs");
    db.query("UPDATE bc_replay_evidence SET seq_key = 'old'").run();
    db.close();
    expect(store.find(KEY())).toBeUndefined();
    seed(store);
    expect(store.find(KEY())?.parts).toEqual({ ...PARTS, tests: TESTS });
  });
  test("the ordered tests change the key, and so does their order", () => {
    expect(KEY({}, ["1.A", "1.B"])).not.toBe(KEY());
    expect(KEY({}, ["1.C", "1.B", "1.A"])).not.toBe(KEY());
  });
  test("a forced lease reset (a new server generation) misses every stored key; a new databaseId does too", async () => {
    const store = tmpStore();
    seed(store);
    expect(store.find(KEY())).toBeDefined();
    for (const parts of [{ serverGeneration: "gen-after-reset" }, { databaseId: "db-new" }]) {
      let audits = 0;
      const b = await reuseBatchStart({
        store,
        parts: { ...PARTS, ...parts },
        sequences: [{ refs: refsOf(TESTS), methods: methodsOf(TESTS) }],
        batchOd: new Set(),
        settings: S,
        runId: 2,
        now: () => NOW,
        warn: () => {},
        audit: async () => {
          audits += 1;
          return roundOf(TESTS);
        },
      });
      expect(b.lendable.size).toBe(0);
      expect(audits).toBe(0);
      expect(reuseLend(b, reuseKeyOf(b, TESTS), methodsOf(TESTS), new Set())).toBeUndefined();
    }
  });
  test("an empty part throws, whichever it is; so does an empty sequence", () => {
    for (const part of Object.keys(changed)) expect(() => KEY({ [part]: "" })).toThrow("empty");
    expect(() => KEY({}, [])).toThrow("empty sequence");
  });
  test("source scan: the artifact id is not a part of the key", () => {
    const text = readFileSync(join(import.meta.dir, "../src/bc-replay-reuse.ts"), "utf8");
    expect(/artifactId/i.test(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""))).toBe(
      false,
    );
  });
  test("app.json without its version: a version bump keeps the hash, any other field moves it", () => {
    const a = appJsonHashOf('{"id":"x","version":"1.0.0.1","preprocessorSymbols":["A"]}');
    expect(appJsonHashOf('{"version":"9.9.9.9","preprocessorSymbols":["A"],"id":"x"}')).toBe(a);
    expect(appJsonHashOf('{"id":"x","version":"1.0.0.1","preprocessorSymbols":["B"]}')).not.toBe(a);
  });
});

describe("spec §7: the installed-app fingerprint", () => {
  test("sorted, by id; a version or an app that moves changes it; no reading throws", () => {
    const a = installedAppFingerprint([
      { appId: "B", versions: ["2", "1"] },
      { appId: "a", versions: ["1"] },
    ]);
    expect(
      installedAppFingerprint([
        { appId: "a", versions: ["1"] },
        { appId: "b", versions: ["1", "2"] },
      ]),
    ).toBe(a);
    expect(
      installedAppFingerprint([
        { appId: "a", versions: ["1"] },
        { appId: "b", versions: ["1", "3"] },
      ]),
    ).not.toBe(a);
    expect(() => installedAppFingerprint([])).toThrow("no closure app");
  });
  describe("the closure walks packages, transitively (spec §7)", () => {
    const pkg = (deps: string[]) =>
      new Uint8Array(
        buildFakeAppWithEntries({
          "NavxManifest.xml": `<Package><App Id="x" Name="n" Publisher="p" Version="1.0.0.0" /><Dependencies>${deps.map((d) => `<Dependency Id="${d}" Name="${d}" Publisher="p" MinVersion="1.0.0.0" />`).join("")}</Dependencies></Package>`,
        }),
      );
    const inputs = (deps: string[]) =>
      appInputsOfAppJson({ dependencies: deps.map((id) => ({ id })) });
    const A = "aaaaaaaa-0000-0000-0000-000000000001";
    const B = "bbbbbbbb-0000-0000-0000-000000000002";
    const C = "cccccccc-0000-0000-0000-000000000003";
    const reader =
      (m: Record<string, string[]>): PackageReader =>
      async (dep) => {
        const deps = m[dep.id];
        return deps === undefined ? { unread: "not served" } : [pkg(deps)];
      };
    test("A depends on B, B on C: C is in the closure and so in the fingerprint", async () => {
      const read = reader({ [A]: [B], [B]: [C], [C]: [] });
      const ids = await closureAppIds([inputs([A])], read, ["t", "u"]);
      expect(ids).toEqual([A, B, C, CONTROL_APP_ID].sort());
      const fp = (list: string[]) =>
        installedAppFingerprint(list.map((appId) => ({ appId, versions: ["1"] })));
      expect(fp(ids)).not.toBe(fp([A, B, CONTROL_APP_ID]));
    });
    test("the target and the test app are excluded and not read; the control app is added and not read", async () => {
      const seen: string[] = [];
      const read: PackageReader = async (dep) => {
        seen.push(dep.id);
        return [pkg(dep.id === A ? ["t", CONTROL_APP_ID] : [])];
      };
      const ids = await closureAppIds([inputs([A, "u"])], read, ["t", "u"]);
      expect(ids).toEqual([A, CONTROL_APP_ID].sort());
      expect(seen).toEqual([A]);
    });
    test("a missing or unreadable package, at any depth, throws by name", async () => {
      await expect(closureAppIds([inputs([A])], reader({ [A]: [B] }), [])).rejects.toThrow(
        DependencyUnreadableError,
      );
      await expect(closureAppIds([inputs([A])], reader({ [A]: [B] }), [])).rejects.toThrow(B);
      await expect(closureAppIds([inputs([A])], async () => [], [])).rejects.toThrow(
        "could not be read",
      );
    });
  });
  test("source scan: installed apps are read by id; no unfiltered extensions listing", () => {
    const text = readFileSync(join(import.meta.dir, "../src/bc-replay-reuse.ts"), "utf8");
    expect(text).not.toMatch(/fetchInstalledApps|listExtensions|\/extensions\b|extensions\?\$/);
    expect(text).toContain("installedVersions: ((appId: string)");
    const orch = readFileSync(join(import.meta.dir, "../src/orchestrator.ts"), "utf8");
    expect(orch).toContain("installedVersions: backend.installedVersions?.bind(backend)");
  });
});

describe("spec §2.3: the evidence store", () => {
  test("find never returns a stale entry; the first record of a key wins", () => {
    const store = tmpStore();
    seed(store, { runId: 1 });
    seed(store, { runId: 2, payload: PAYLOAD({ od: ["1.B"] }) });
    expect(store.find(KEY())?.recordedRun).toBe(1);
    expect(store.find(KEY())?.payload.od).toEqual([]);
    expect(store.staleLineage("bc6", "gen1", "db1")).toBe(1);
    expect(store.find(KEY())).toBeUndefined();
  });
  test("staleLineage reaches only its own (server, generation, databaseId)", () => {
    const store = tmpStore();
    seed(store);
    seed(store, { parts: { serverGeneration: "gen2" } });
    seed(store, { parts: { databaseId: "db2" } });
    seed(store, { parts: { server: "bc7" } });
    expect(store.staleLineage("bc6", "gen1", "db1")).toBe(1);
    expect(store.find(KEY({ serverGeneration: "gen2" }))).toBeDefined();
    expect(store.find(KEY({ databaseId: "db2" }))).toBeDefined();
    expect(store.find(KEY({ server: "bc7" }))).toBeDefined();
  });
  test("audit fields: markAudited resets the lending count; bumpLends counts", () => {
    const store = tmpStore();
    seed(store);
    store.bumpLends(KEY());
    store.bumpLends(KEY());
    expect(store.find(KEY())?.lendsSinceAudit).toBe(2);
    store.markAudited(KEY(), 9, "2026-12-05T00:00:00.000Z");
    const e = store.find(KEY());
    expect([e?.lendsSinceAudit, e?.lastAuditRun, e?.lastAuditAt]).toEqual([
      0,
      9,
      "2026-12-05T00:00:00.000Z",
    ]);
  });
  describe("S1: a stale or age-capped entry is replaced; a live one is not", () => {
    const fresh = PAYLOAD({ od: ["1.B"] });
    test("a stale entry is replaced: the new record is found, with its lending and audit fields reset", () => {
      const store = tmpStore();
      seed(store, { runId: 1 });
      store.bumpLends(KEY());
      store.staleLineage("bc6", "gen1", "db1");
      expect(store.find(KEY())).toBeUndefined();
      const later = "2026-12-05T10:00:00.000Z";
      expect(
        store.record({ parts: { ...PARTS, tests: TESTS }, runId: 2, at: later, payload: fresh }),
      ).toBe(true);
      const e = store.find(KEY());
      expect([
        e?.recordedRun,
        e?.recordedAt,
        e?.lastAuditRun,
        e?.lastAuditAt,
        e?.lendsSinceAudit,
      ]).toEqual([2, later, 2, later, 0]);
      expect(e?.payload.od).toEqual(["1.B"]);
    });
    test("an entry capped by 3 lending runs is replaced; one with 2 is not", () => {
      const store = tmpStore();
      seed(store, { runId: 1 });
      store.bumpLends(KEY());
      store.bumpLends(KEY());
      seed(store, { runId: 2, payload: fresh });
      expect(store.find(KEY())?.recordedRun).toBe(1);
      store.bumpLends(KEY());
      seed(store, { runId: 3, payload: fresh });
      const e = store.find(KEY());
      expect([e?.recordedRun, e?.lendsSinceAudit, e?.payload.od]).toEqual([3, 0, ["1.B"]]);
    });
    test("an entry whose last audit is over 7 days old is replaced; at exactly 7 days it is not", () => {
      const store = tmpStore();
      const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
      seed(store, { runId: 1 });
      store.record({
        parts: { ...PARTS, tests: TESTS },
        runId: 2,
        at: at(REUSE_MAX_AGE_MS),
        payload: fresh,
      });
      expect(store.find(KEY())?.recordedRun).toBe(1);
      expect(
        store.record({
          parts: { ...PARTS, tests: TESTS },
          runId: 3,
          at: at(REUSE_MAX_AGE_MS + 1000),
          payload: fresh,
        }),
      ).toBe(true);
      expect(store.find(KEY())?.recordedRun).toBe(3);
    });
    test("a replaced entry is lendable again: it is neither stale nor age-capped", async () => {
      const store = tmpStore();
      seed(store, { runId: 1 });
      store.staleLineage("bc6", "gen1", "db1");
      seed(store, { runId: 2 });
      const { batch } = await start(store, [TESTS], {
        audit: () => roundOf(TESTS, { "1.A": [3] }),
      });
      expect(batch.lendable.get(KEY())?.entry.recordedRun).toBe(2);
    });
  });
  describe("S3: the store waits for another writer", () => {
    test("each connection sets the busy timeout store.ts uses", () => {
      const src = readFileSync(join(import.meta.dir, "../src/bc-replay-reuse.ts"), "utf8");
      expect(src).toContain("PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS}");
      expect(src).toContain('import { STORE_BUSY_TIMEOUT_MS } from "./store"');
    });
  });
  describe("S2: a stored entry that does not have this build's shape throws by name", () => {
    /** Writes `payload` (or `tests`) straight into the file, as a corrupt or foreign build would. */
    const corrupt = (store: ReplayEvidenceStore, col: "payload" | "tests", text: string) => {
      const db = new Database(store.path);
      try {
        db.query(`UPDATE bc_replay_evidence SET ${col} = ? WHERE seq_key = ?`).run(text, KEY());
      } finally {
        db.close();
      }
    };
    const good = () => ({ ...PAYLOAD() });
    const bad: [string, Record<string, unknown> | string][] = [
      ["calls is not an array", { ...good(), calls: "0,1,2" }],
      ["a call is not an array", { ...good(), calls: [0, 1, 2] }],
      ["a call is empty", { ...good(), calls: [[0, 1, 2], []] }],
      ["a call holds a non-integer", { ...good(), calls: [[0, 1.5, 2]] }],
      ["a call holds a string", { ...good(), calls: [["0", 1, 2]] }],
      ["calls miss a test", { ...good(), calls: [[0, 1]] }],
      ["calls hold a test twice", { ...good(), calls: [[0, 1, 1]] }],
      ["calls leave a gap", { ...good(), calls: [[0, 1, 3]] }],
      ["calls are not ascending within a call", { ...good(), calls: [[0, 2, 1]] }],
      ["calls are not ascending across calls", { ...good(), calls: [[2], [0, 1]] }],
      ["od is not an array", { ...good(), od: "1.B" }],
      ["od holds a number", { ...good(), od: [1] }],
      ["round is not a string", { ...good(), round: { verdict: 1 } }],
      ["checkedLines is empty", { ...good(), checkedLines: [] }],
      ["checkedLines holds a number", { ...good(), checkedLines: [5] }],
      [
        "checkedLines is missing",
        (() => {
          const { checkedLines: _c, ...rest } = good();
          return rest;
        })(),
      ],
      ["the payload is not JSON", "{not json"],
      ["the payload is an array", "[]"],
    ];
    for (const [name, payload] of bad)
      test(`${name}`, () => {
        const store = tmpStore();
        seed(store);
        corrupt(store, "payload", typeof payload === "string" ? payload : JSON.stringify(payload));
        expect(() => store.find(KEY())).toThrow(ReplayEvidenceCorruptError);
        expect(() => store.find(KEY())).toThrow("is corrupt");
      });
    for (const text of ["{}", "not json", '["1.A", 2]', "5"])
      test(`tests that read ${text} throw`, () => {
        const store = tmpStore();
        seed(store);
        corrupt(store, "tests", text);
        expect(() => store.find(KEY())).toThrow(ReplayEvidenceCorruptError);
      });
    test("a sound payload reads back, and calls in ascending order across calls are fine", () => {
      const store = tmpStore();
      seed(store, { payload: PAYLOAD({ calls: [[0], [1, 2]] }) });
      expect(store.find(KEY())?.payload.calls).toEqual([[0], [1, 2]]);
    });
    test("hitUsable also refuses calls in a wrong order (M4)", () => {
      const store = tmpStore();
      seed(store);
      const e = store.find(KEY());
      if (e === undefined) throw new Error("no entry");
      expect(() =>
        hitUsable(
          { ...e, payload: { ...e.payload, calls: [[2, 1, 0]] } },
          methodsOf(TESTS),
          S,
          new Set(),
        ),
      ).toThrow("do not cover");
    });
  });
});

describe("spec §2.2 and §2.4: age cap, od superset, ceiling", () => {
  const entry = () => {
    const store = tmpStore();
    seed(store);
    const e = store.find(KEY());
    if (e === undefined) throw new Error("no entry");
    return { store, e };
  };
  test("age cap: 7 days since the last audit, or 3 lending runs, is not lent", () => {
    const { e } = entry();
    expect(ageCapped(e, NOW)).toBe(false);
    expect(ageCapped(e, new Date(Date.parse(NOW) + REUSE_MAX_AGE_MS).toISOString())).toBe(false);
    expect(ageCapped(e, new Date(Date.parse(NOW) + REUSE_MAX_AGE_MS + 1).toISOString())).toBe(true);
    expect(ageCapped({ ...e, lendsSinceAudit: 2 }, NOW)).toBe(false);
    expect(ageCapped({ ...e, lendsSinceAudit: 3 }, NOW)).toBe(true);
  });
  test("od superset: a test in the batch's od and the sequence, absent from the stored od, is a miss", () => {
    const { e } = entry();
    const ms = methodsOf(TESTS);
    expect(hitUsable(e, ms, S, new Set()).usable).toBe(true);
    expect(hitUsable(e, ms, S, new Set(["9.Z"])).usable).toBe(true); // not in the sequence
    expect(hitUsable(e, ms, S, new Set(["1.B"])).usable).toBe(false);
    const withB = { ...e, payload: { ...e.payload, od: ["1.B", "5.X"] } };
    expect(hitUsable(withB, ms, S, new Set(["1.B"])).usable).toBe(true);
  });
  test("the ceiling: a stored layout whose method no longer starts under this run's budget is a miss", () => {
    const { e } = entry();
    // 3 methods at 100 s planned each: the third starts at 200 s and needs its budget + grace under 420 s.
    const slow = TESTS.map((t) => method(t, 100_000, 100_000));
    expect(hitUsable(e, slow, S, new Set()).usable).toBe(true); // 200 + 100 + 30 = 330 s
    const slower = [
      method("1.A", 100_000),
      method("1.B", 100_000),
      method("1.C", 100_000, 200_000),
    ];
    const r = hitUsable(e, slower, S, new Set());
    expect(r.usable).toBe(false); // 200 + 200 + 30 = 430 s > 420 s
    // M5: a method that only fits ALONE (its own budget + grace fits, after others it does not) is a miss.
    const big = [method("1.A", 300_000, 1_000), method("1.B", 10, 100_000), method("1.C", 10)];
    expect(hitUsable(e, big, S, new Set()).usable).toBe(false); // B starts at 300.03 s
  });
  test("corrupt calls throw, never read as a hit", () => {
    const { e } = entry();
    expect(() =>
      hitUsable(
        { ...e, payload: { ...e.payload, calls: [[0, 1]] } },
        methodsOf(TESTS),
        S,
        new Set(),
      ),
    ).toThrow("do not cover");
  });
});

describe("spec §2.4: which hits are audited", () => {
  const hit = (k: string, at: string) => ({ seqKey: k, lastAuditAt: at });
  test("ceil(h/4), at least 1, 0 for no hit", () => {
    const h = (n: number) =>
      pickAudits(
        Array.from({ length: n }, (_, i) => hit(`k${i}`, NOW)),
        1,
      ).target;
    expect([h(0), h(1), h(4), h(5), h(9)]).toEqual([0, 1, 1, 2, 3]);
  });
  test("the oldest last audit goes first", () => {
    const { order } = pickAudits(
      [
        hit("new", "2026-12-04T00:00:00Z"),
        hit("old", "2026-11-30T00:00:00Z"),
        hit("mid", "2026-12-01T00:00:00Z"),
      ],
      1,
    );
    expect(order).toEqual(["old", "mid", "new"]);
  });
  test("ties go to the lowest sha256(runId || seqKey), and the run id moves the tie", () => {
    const tie = (run: number, k: string) =>
      new Bun.CryptoHasher("sha256").update(`${run}${k}`).digest("hex");
    for (const run of [1, 2, 3, 4]) {
      const { order } = pickAudits([hit("a", NOW), hit("b", NOW), hit("c", NOW)], run);
      expect(order).toEqual(["a", "b", "c"].sort((x, y) => (tie(run, x) < tie(run, y) ? -1 : 1)));
    }
    const first = [1, 2, 3, 4, 5, 6].map(
      (run) => pickAudits([hit("a", NOW), hit("b", NOW), hit("c", NOW)], run).order[0],
    );
    expect(new Set(first).size).toBeGreaterThan(1);
  });
});

describe("spec §2.4 steps 4 and 5: the comparison", () => {
  const stored = roundOf(TESTS, { "1.A": [3], "1.B": [] });
  test("equal outcome and equal hits at the checked lines match; session ids and other lines are ignored", () => {
    const live = roundOf(TESTS, { "1.A": [3, 99], "1.B": [] });
    const sess = {
      ...live,
      answers: [
        {
          ...answer(TESTS, { "1.A": [3] }),
          tests: answer(TESTS, { "1.A": [3] }).tests.map((t) => ({ ...t, sessionId: 4242 })),
        },
      ],
    };
    expect(auditMatches(stored, live, ["codeunit:5:3"]).kind).toBe("match");
    expect(auditMatches(stored, sess, ["codeunit:5:3"]).kind).toBe("match");
  });
  test("a hit that moved at a checked line is a mismatch naming the test and both answers", () => {
    const r = auditMatches(stored, roundOf(TESTS, { "1.A": [], "1.B": [] }), ["codeunit:5:3"]);
    expect(r).toEqual({
      kind: "mismatch",
      test: "1.A",
      stored: "hit at codeunit:5:3",
      live: "no hit at codeunit:5:3",
    });
  });
  test("a test that does not pass live is a mismatch on outcome", () => {
    const base = answer(TESTS, { "1.A": [3] }, "pass");
    const failing: ReplayCallAnswer = {
      ...base,
      endedBy: "failure",
      tests: base.tests.map((t, i) => (i === 1 ? { ...t, outcome: "fail" } : t)),
    };
    const live: ReplayRound = { verdict: { none: "x" }, answers: [failing] };
    expect(auditMatches(stored, live, ["codeunit:5:3"])).toEqual({
      kind: "mismatch",
      test: "1.B",
      stored: "pass",
      live: "fail",
    });
  });
  test("no evidence (a call, a cap, a readback, a stale session, no answers) is 'none', never a match", () => {
    const bad: ReplayCallAnswer[] = [
      { kind: "call", why: "boom" },
      { ...answer(TESTS), endedBy: "cap" },
      { ...answer(TESTS), testRunsBefore: 2 },
      { ...answer(TESTS), tests: answer(TESTS).tests.map((t) => ({ ...t, replyRecovered: true })) },
    ];
    // The live verdict is sound here, so each answer's own check is what answers "none" (not the verdict check).
    const sound = roundOf(TESTS, { "1.A": [3] }).verdict;
    for (const a of bad)
      expect(auditMatches(stored, { verdict: sound, answers: [a] }, ["codeunit:5:3"]).kind).toBe(
        "none",
      );
    expect(auditMatches(stored, { verdict: sound, answers: [] }, ["codeunit:5:3"]).kind).toBe(
      "none",
    );
  });
  test("M2: a stored round with no tests is 'none', never an empty-versus-empty match", () => {
    const empty: ReplayRound = { verdict: roundOf(TESTS).verdict, answers: [] };
    const r = auditMatches(empty, roundOf(TESTS, { "1.A": [3] }), ["codeunit:5:3"]);
    expect(r.kind).toBe("none");
    // Both sides empty is not a match either.
    expect(auditMatches(empty, empty, ["codeunit:5:3"]).kind).toBe("none");
  });
  test("M2: a live round whose verdict is 'none' is 'none', even when its answers look equal", () => {
    const live: ReplayRound = {
      verdict: { none: "a cap ended the round" },
      answers: roundOf(TESTS, { "1.A": [3] }).answers,
    };
    const r = auditMatches(stored, live, ["codeunit:5:3"]);
    expect(r.kind).toBe("none");
    if (r.kind === "none") expect(r.why).toContain("a cap ended the round");
  });
});

/** The batch start with stateful fakes: `log` lists every audit, in order (a counter, never a clock). */
async function start(
  store: ReplayEvidenceStore,
  seqs: readonly (readonly string[])[],
  o: {
    runId?: number;
    audit?: (tests: readonly string[], n: number) => ReplayRound;
    batchOd?: Set<string>;
    now?: string;
    runOff?: boolean;
  } = {},
) {
  const log: string[] = [];
  const warnings: { code: string; message: string }[] = [];
  const batch = await reuseBatchStart({
    store,
    parts: PARTS,
    sequences: seqs.map((s): ReuseSequence => ({ refs: refsOf(s), methods: methodsOf(s) })),
    batchOd: o.batchOd ?? new Set(),
    settings: S,
    runId: o.runId ?? 2,
    now: () => o.now ?? NOW,
    ...(o.runOff === true ? { runOff: true } : {}),
    warn: (code, message) => warnings.push({ code, message }),
    audit: async (seq, entry) => {
      log.push(entry.seqKey);
      return (o.audit ?? ((t) => roundOf(t, { "1.A": [3] })))(
        seq.methods.map((m) => m.key),
        log.length,
      );
    },
  });
  return { batch, log, warnings };
}
const seedSeq = (store: ReplayEvidenceStore, tests: readonly string[], at: string, hits = {}) =>
  store.record({
    parts: { ...PARTS, tests },
    runId: 1,
    at,
    payload: {
      calls: [tests.map((_, i) => i)],
      od: [],
      round: serializeRound(roundOf(tests, hits)),
      checkedLines: ["codeunit:5:3"],
    },
  });

describe("spec §2.4: the audit, before the walk", () => {
  const SEQS = [
    ["1.A", "1.B"],
    ["2.A", "2.B"],
    ["3.A", "3.B"],
    ["4.A", "4.B"],
    ["5.A", "5.B"],
  ];
  const key = (t: readonly string[]) => KEY({}, [...t]);
  const stale = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString();
  test("5 hits audit ceil(5/4) = 2, the oldest first; the audit ran before any lend", async () => {
    const store = tmpStore();
    const ages = [1, 5, 3, 2, 4];
    SEQS.forEach((s, i) => seedSeq(store, s, stale(ages[i] ?? 0), { [s[0] ?? ""]: [3] }));
    const { batch, log } = await start(store, SEQS, {
      audit: (t) => roundOf(t, { [t[0] ?? ""]: [3] }),
    });
    expect(log).toEqual([key(SEQS[1] ?? []), key(SEQS[4] ?? [])]); // 5 and 4 days old
    expect(batch.lendable.size).toBe(5);
    expect(
      reuseRowOf(batch, key(SEQS[1] ?? []), batch.lendable.get(key(SEQS[1] ?? []))),
    ).toMatchObject({
      state: "audit-ok",
      lendingRun: 1,
    });
    expect(
      reuseRowOf(batch, key(SEQS[0] ?? []), batch.lendable.get(key(SEQS[0] ?? []))).state,
    ).toBe("hit");
    // PR-671 §2 rule 3: before any lend, an unaudited lent key is a hit (free), an audited one audit-ok, any other a miss.
    expect(reuseKeyState(batch, key(SEQS[0] ?? []))).toBe("hit");
    expect(reuseKeyState(batch, key(SEQS[1] ?? []))).toBe("audit-ok");
    expect(reuseKeyState(batch, "no-such-key")).toBe("miss");
    // The two audits updated their audit fields; the rest did not.
    expect(store.find(key(SEQS[1] ?? []))?.lastAuditRun).toBe(2);
    expect(store.find(key(SEQS[0] ?? []))?.lastAuditRun).toBe(1);
  });
  test("every audit is awaited before reuseBatchStart returns, so no lend can precede one", async () => {
    const store = tmpStore();
    seedSeq(store, SEQS[0] ?? [], NOW, { "1.A": [3] });
    let finished = false;
    const batch = await reuseBatchStart({
      store,
      parts: PARTS,
      sequences: [{ refs: refsOf(SEQS[0] ?? []), methods: methodsOf(SEQS[0] ?? []) }],
      batchOd: new Set(),
      settings: S,
      runId: 2,
      now: () => NOW,
      warn: () => {},
      audit: async (seq) => {
        await Promise.resolve();
        finished = true;
        return roundOf(
          seq.methods.map((m) => m.key),
          { "1.A": [3] },
        );
      },
    });
    expect(finished).toBe(true);
    expect(batch.lendable.size).toBe(1);
  });
  test("an age-capped entry is a miss and is not audited", async () => {
    const store = tmpStore();
    seedSeq(store, SEQS[0] ?? [], stale(8));
    const { batch, log } = await start(store, [SEQS[0] ?? []]);
    expect(log).toEqual([]);
    expect(batch.lendable.size).toBe(0);
    expect(reuseRowOf(batch, key(SEQS[0] ?? [])).state).toBe("miss");
  });
  test("an audit with no evidence is not counted: the next-oldest is audited, and that key is a miss", async () => {
    const store = tmpStore();
    seedSeq(store, SEQS[0] ?? [], stale(3), { "1.A": [3] });
    seedSeq(store, SEQS[1] ?? [], stale(2), { "2.A": [3] });
    const { batch, log } = await start(store, [SEQS[0] ?? [], SEQS[1] ?? []], {
      audit: (t, n) =>
        n === 1
          ? { verdict: { none: "cap" }, answers: [{ kind: "call", why: "cap" }] }
          : roundOf(t, { [t[0] ?? ""]: [3] }),
    });
    expect(log).toEqual([key(SEQS[0] ?? []), key(SEQS[1] ?? [])]);
    expect(reuseRowOf(batch, key(SEQS[0] ?? [])).state).toBe("audit-none");
    expect(batch.lendable.has(key(SEQS[0] ?? []))).toBe(false);
    expect(batch.lendable.get(key(SEQS[1] ?? []))?.state).toBe("audit-ok");
    expect(store.find(key(SEQS[0] ?? []))?.lastAuditRun).toBe(1); // not marked audited
  });
  test("a mismatch stales the lineage, turns reuse off, stops auditing, and warns with the key, test and both answers", async () => {
    const store = tmpStore();
    seedSeq(store, SEQS[0] ?? [], stale(3), { "1.A": [3] });
    seedSeq(store, SEQS[1] ?? [], stale(2), { "2.A": [3] });
    const other = { ...PARTS, serverGeneration: "gen-other" };
    store.record({
      parts: { ...other, tests: ["9.A"] },
      runId: 1,
      at: NOW,
      payload: PAYLOAD({ calls: [[0]] }),
    });
    const { batch, log, warnings } = await start(store, [SEQS[0] ?? [], SEQS[1] ?? []], {
      audit: (t) => roundOf(t, { [t[0] ?? ""]: [] }),
    });
    expect(log).toHaveLength(1);
    expect(batch.on).toBe(false);
    expect(batch.lendable.size).toBe(0);
    expect(store.find(key(SEQS[0] ?? []))).toBeUndefined();
    expect(store.find(key(SEQS[1] ?? []))).toBeUndefined(); // the whole lineage, not one key
    expect(store.find(seqKey({ ...other, tests: ["9.A"] }))).toBeDefined(); // another generation is untouched
    expect(reuseRowOf(batch, key(SEQS[0] ?? [])).state).toBe("audit-mismatch");
    expect(warnings).toHaveLength(1);
    const w = warnings[0];
    expect(w?.code).toBe("replay-reuse-mismatch");
    expect(w?.message).toContain(key(SEQS[0] ?? []));
    expect(w?.message).toContain("1.A");
    expect(w?.message).toContain("hit at codeunit:5:3");
    expect(w?.message).toContain("no hit at codeunit:5:3");
    expect(w?.message).toContain("R1332 signature"); // 1.A is not in od
    expect(
      reuseLend(batch, key(SEQS[1] ?? []), methodsOf(SEQS[1] ?? []), new Set()),
    ).toBeUndefined();
  });
  test("a mismatched test that is in od is not the R1332 signature", async () => {
    const store = tmpStore();
    store.record({
      parts: { ...PARTS, tests: SEQS[0] ?? [] },
      runId: 1,
      at: NOW,
      payload: {
        calls: [[0, 1]],
        od: ["1.A"],
        round: serializeRound(roundOf(SEQS[0] ?? [], { "1.A": [3] })),
        checkedLines: ["codeunit:5:3"],
      },
    });
    const { warnings } = await start(store, [SEQS[0] ?? []], {
      batchOd: new Set(["1.A"]),
      audit: (t) => roundOf(t, { [t[0] ?? ""]: [] }),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).not.toContain("R1332");
  });
  test("a stored od that lacks a batch od test of the sequence is a miss: nothing is audited", async () => {
    const store = tmpStore();
    seedSeq(store, SEQS[0] ?? [], NOW, { "1.A": [3] });
    const { batch, log } = await start(store, [SEQS[0] ?? []], { batchOd: new Set(["1.A"]) });
    expect(log).toEqual([]);
    expect(batch.lendable.size).toBe(0);
  });
  test("a usable hit merges the stored od into the batch od, and a later od growth turns it into a miss", async () => {
    const store = tmpStore();
    store.record({
      parts: { ...PARTS, tests: TESTS },
      runId: 1,
      at: NOW,
      payload: PAYLOAD({ od: ["1.B", "7.Q"] }),
    });
    const { batch } = await start(store, [TESTS], { audit: (t) => roundOf(t, { "1.A": [3] }) });
    const od = new Set<string>();
    const lend = reuseLend(batch, reuseKeyOf(batch, TESTS), methodsOf(TESTS), od);
    expect(lend).toBeDefined();
    expect([...od].sort()).toEqual(["1.B", "7.Q"]);
    // another sequence's live replay later adds 1.C to the batch's od: the stored od no longer covers it
    const grown = new Set(["1.C"]);
    expect(reuseLend(batch, reuseKeyOf(batch, TESTS), methodsOf(TESTS), grown)).toBeUndefined();
    expect(grown.has("7.Q")).toBe(false);
  });
  test("S4 (b): a sequence the walk orders differently from the batch-start list is another key: a miss", async () => {
    const store = tmpStore();
    seedSeq(store, ["1.A", "1.B"], NOW, { "1.A": [3] });
    const { batch } = await start(store, [["1.A", "1.B"]]);
    const listed = reuseKeyOf(batch, ["1.A", "1.B"]);
    const walked = reuseKeyOf(batch, ["1.B", "1.A"]); // the kill ledger moved a test to the front mid-batch
    expect(walked).not.toBe(listed);
    expect(reuseLend(batch, walked, methodsOf(["1.B", "1.A"]), new Set())).toBeUndefined();
    expect(reuseRowOf(batch, walked).state).toBe("miss");
    expect(reuseLend(batch, listed, methodsOf(["1.A", "1.B"]), new Set())).toBeDefined();
  });
  test("M1: a batch started with runOff looks nothing up and audits nothing, but still seeds", async () => {
    const store = tmpStore();
    seedSeq(store, TESTS, NOW, { "1.A": [3] });
    const { batch, log, warnings } = await start(store, [TESTS], { runOff: true });
    expect(log).toEqual([]);
    expect(warnings).toEqual([]);
    expect(batch.on).toBe(false);
    expect(batch.lendable.size).toBe(0);
    expect(reuseLend(batch, reuseKeyOf(batch, TESTS), methodsOf(TESTS), new Set())).toBeUndefined();
    reuseNote(batch, {
      tests: ["9.A"],
      calls: [[0]],
      od: [],
      round: serializeRound(roundOf(["9.A"], { "9.A": [3] })),
      checkedLines: ["codeunit:5:3"],
    });
    expect(reuseFlush(batch, true)).toBe(1);
  });
  test("an unaudited lend counts one lending run per key per run; an audited one does not", async () => {
    const store = tmpStore();
    SEQS.slice(0, 5).forEach((s, i) => seedSeq(store, s, stale(5 - i), { [s[0] ?? ""]: [3] }));
    const { batch } = await start(store, SEQS, { audit: (t) => roundOf(t, { [t[0] ?? ""]: [3] }) });
    for (const s of SEQS) {
      reuseLend(batch, key(s), methodsOf(s), new Set());
      reuseLend(batch, key(s), methodsOf(s), new Set()); // a second mutant, same run
    }
    const lends = SEQS.map((s) => store.find(key(s))?.lendsSinceAudit);
    expect(lends).toEqual([0, 0, 1, 1, 1].map((n) => n)); // the 2 oldest audited
  });
});

/** A batch od that counts every write, so a test can say "the merge ran N times" without a clock. */
class CountingOd extends Set<string> {
  adds = 0;
  override add(v: string): this {
    this.adds += 1;
    return super.add(v);
  }
}
const withOd = (od: readonly string[]): EvidencePayload => ({
  calls: [[0, 1]],
  od,
  round: serializeRound(roundOf(["1.A", "1.B"], { "1.A": [3] })),
  checkedLines: ["codeunit:5:3"],
});
const SEQ2 = ["1.A", "1.B"];
const seedOd = (store: ReplayEvidenceStore, od: readonly string[]) =>
  store.record({ parts: { ...PARTS, tests: SEQ2 }, runId: 1, at: NOW, payload: withOd(od) });

describe("pin: the merge of a stored od can never remove a test from the batch's od", () => {
  test("a stored od missing one of the batch's od tests is a miss and leaves the batch od exactly as it was", async () => {
    const store = tmpStore();
    seedOd(store, ["7.Q"]);
    const od = new CountingOd(["1.B", "9.Z"]);
    const { batch, log } = await start(store, [SEQ2], { batchOd: od });
    expect(batch.lendable.size).toBe(0);
    expect(log).toEqual([]);
    expect(reuseLend(batch, reuseKeyOf(batch, SEQ2), methodsOf(SEQ2), od)).toBeUndefined();
    expect([...od].sort()).toEqual(["1.B", "9.Z"]);
    expect(od.adds).toBe(0); // the merge never ran (the constructor's own adds precede the counter)
  });
  test("a stored od that is a superset adds only its extra tests and removes none (also none outside the sequence)", async () => {
    const store = tmpStore();
    seedOd(store, ["1.B", "7.Q"]);
    const od = new CountingOd(["1.B", "9.Z"]); // 9.Z is not in the sequence and not in the stored od
    const { batch } = await start(store, [SEQ2], { batchOd: od });
    const before = od.adds;
    const lend = reuseLend(batch, reuseKeyOf(batch, SEQ2), methodsOf(SEQ2), od);
    expect(lend).toBeDefined();
    expect([...od].sort()).toEqual(["1.B", "7.Q", "9.Z"]);
    expect(od.adds - before).toBe(2); // the stored od's two tests are added; nothing is deleted or cleared
  });
});

describe("pin: a stale lineage, or one that failed its audit, never reaches the merge", () => {
  test("an entry marked stale is not lent and its od is not merged", async () => {
    const store = tmpStore();
    seedOd(store, ["1.B", "7.Q"]);
    expect(store.staleLineage(PARTS.server, PARTS.serverGeneration, PARTS.databaseId)).toBe(1);
    const od = new CountingOd(["1.B"]);
    const adds = od.adds;
    const { batch, log } = await start(store, [SEQ2], { batchOd: od });
    expect(log).toEqual([]);
    expect(batch.lendable.size).toBe(0);
    expect(reuseLend(batch, reuseKeyOf(batch, SEQ2), methodsOf(SEQ2), od)).toBeUndefined();
    expect(od.adds).toBe(adds);
    expect([...od]).toEqual(["1.B"]);
  });
  test("after an audit mismatch no entry of the lineage is merged, the unaudited ones included", async () => {
    const store = tmpStore();
    const old = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString();
    // The oldest is audited and mismatches; the other has od extras and is never audited.
    store.record({
      parts: { ...PARTS, tests: ["5.A"] },
      runId: 1,
      at: old(3),
      payload: {
        ...withOd([]),
        calls: [[0]],
        round: serializeRound(roundOf(["5.A"], { "5.A": [3] })),
      },
    });
    seedOd(store, ["1.B", "7.Q"]);
    const od = new CountingOd(["1.B"]);
    const adds = od.adds;
    const { batch, log, warnings } = await start(store, [["5.A"], SEQ2], {
      batchOd: od,
      audit: (t) => roundOf(t, { [t[0] ?? ""]: [] }),
    });
    expect(log).toHaveLength(1); // only the oldest was audited
    expect(warnings.map((w) => w.code)).toEqual(["replay-reuse-mismatch"]);
    for (const s of [["5.A"], SEQ2])
      expect(reuseLend(batch, reuseKeyOf(batch, s), methodsOf(s), od)).toBeUndefined();
    expect(od.adds).toBe(adds);
    expect([...od]).toEqual(["1.B"]);
  });
});

describe("spec §2.3: seeding", () => {
  const note = (b: ReuseBatch, tests = TESTS) =>
    reuseNote(b, {
      tests,
      calls: [tests.map((_, i) => i)],
      od: ["1.B"],
      round: serializeRound(roundOf(tests, { "1.A": [3] })),
      checkedLines: ["codeunit:5:3"],
    });
  test("a queued entry is written at a clean batch end, with checkedLines and the od of its layout", async () => {
    const store = tmpStore();
    const { batch } = await start(store, [TESTS]);
    note(batch);
    note(batch); // idempotent per key
    expect(store.find(KEY())).toBeUndefined(); // nothing is written before the batch ends
    expect(reuseFlush(batch, true)).toBe(1);
    const e = store.find(KEY());
    expect(e?.payload.checkedLines).toEqual(["codeunit:5:3"]);
    expect(e?.payload.od).toEqual(["1.B"]);
    expect(e?.recordedRun).toBe(2);
    expect(e?.lastAuditRun).toBe(2);
  });
  test("a degraded, lost, suspect or slowed batch (clean = false) stores nothing", async () => {
    const store = tmpStore();
    const { batch } = await start(store, [TESTS]);
    note(batch);
    expect(reuseFlush(batch, false)).toBe(0);
    expect(store.find(KEY())).toBeUndefined();
    expect(batch.pending.size).toBe(0);
  });
  test("PR-847: withheld entries go to the side file, one line each, and never into the store", async () => {
    const store = tmpStore();
    const { batch } = await start(store, [TESTS]);
    note(batch);
    note(batch, ["9.A"]);
    const side = `${store.path}.withheld.ndjson`;
    expect(reuseWithhold(batch, side, { batch: 1, reason: "suspend log" })).toBe(
      `kept in ${side}, 2 entries`,
    );
    note(batch, ["9.B"]);
    const lines = readFileSync(side, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.seqKey)).toEqual([KEY(), KEY({}, ["9.A"])]);
    expect(lines[0]).toMatchObject({
      format: 1,
      seqFormat: 2,
      replayFormat: 3,
      runId: 2,
      batch: 1,
      reason: "suspend log",
      parts: { ...PARTS, tests: TESTS },
      payload: { od: ["1.B"], checkedLines: ["codeunit:5:3"] },
    });
    expect(store.find(KEY())).toBeUndefined();
    expect(batch.pending.size).toBe(3); // the caller clears the queue
  });
  test("PR-847: a side file that cannot be written says NOT kept and never throws; nothing queued writes nothing", async () => {
    const store = tmpStore();
    const { batch } = await start(store, [TESTS]);
    const side = `${store.path}.withheld.ndjson`;
    expect(reuseWithhold(batch, side, { batch: 1 })).toBe("this batch had no new evidence");
    expect(existsSync(side)).toBe(false);
    note(batch);
    expect(reuseWithhold(batch, join(store.path, "no-such-dir", "x"), { batch: 1 })).toStartWith(
      "NOT kept: ",
    );
  });
  test("a run that found a mismatch still seeds from its own double replays", async () => {
    const store = tmpStore();
    seedSeq(store, ["8.A"], NOW, { "8.A": [3] });
    const { batch } = await start(store, [["8.A"]], {
      audit: (t) => roundOf(t, { [t[0] ?? ""]: [] }),
    });
    expect(batch.on).toBe(false);
    note(batch);
    expect(reuseFlush(batch, true)).toBe(1);
  });
});

describe("spec §2.3 (S6): checkedLines", () => {
  const mutant = (bcReachLine: number): ShadowMutant => ({
    objectType: "Codeunit",
    objectId: 5,
    reachGrain: "statement",
    reachLine: 10,
    bcReachLine,
    attribution: "exact",
    stranded: false,
  });
  const decide = (line: number, checked?: ReadonlySet<string>) =>
    decideShadow({
      mutant: mutant(line),
      tests: ["1.A"],
      warm: { evidence: new Map([["1.A", { "codeunit:5": [3] }]]) },
      cold: () => ({ "codeunit:5": [] }),
      deviated: undefined,
      od: new Set(),
      ...(checked !== undefined ? { checkedLines: checked } : {}),
    });
  test("a pair at a line outside the stored set is undecided; inside it is decided; absent is today's rule", () => {
    const checked = new Set(["codeunit:5:3"]);
    expect(decide(3, checked).pairs[0]?.state.kind).toBe("reached");
    expect(decide(4, checked).pairs[0]?.state).toEqual({
      kind: "undecided",
      why: "outside the stored evidence's checked lines",
    });
    expect(decide(4).pairs[0]?.state.kind).toBe("not-reached");
  });
});

describe("spec §2.6: the knob", () => {
  const env = (o: Record<string, string>) => o;
  test("off: nothing changes, and the settings carry no reuse", () => {
    expect(
      bcReachPruneFromEnv(env({ LETHAL_BC_REACH_PRUNE: "shadow" }), "/x/store.sqlite"),
    ).toEqual({
      mode: "shadow",
      doubleReplay: false,
    });
  });
  test("on with shadow or plan and a store: settings carry the path", () => {
    for (const mode of ["shadow", "plan"])
      expect(
        bcReachPruneFromEnv(
          env({ LETHAL_BC_REACH_PRUNE: mode, LETHAL_BC_REACH_PRUNE_REUSE: "1" }),
          "/x/store.sqlite",
        )?.reuse,
      ).toEqual({ storePath: "/x/store.sqlite" });
  });
  test("refused by name: no prune, prune off, no store, a bad value", () => {
    const refuse = (e: Record<string, string>, store: string | undefined, name: string) => {
      try {
        bcReachPruneFromEnv(e, store);
      } catch (err) {
        expect(String(err)).toContain(name);
        return;
      }
      throw new Error(`not refused: ${JSON.stringify(e)}`);
    };
    refuse({ LETHAL_BC_REACH_PRUNE_REUSE: "1" }, "/s", "bc-reach-prune-reuse-needs-prune");
    refuse(
      { LETHAL_BC_REACH_PRUNE: "off", LETHAL_BC_REACH_PRUNE_REUSE: "1" },
      "/s",
      "bc-reach-prune-reuse-needs-prune",
    );
    refuse(
      { LETHAL_BC_REACH_PRUNE: "shadow", LETHAL_BC_REACH_PRUNE_REUSE: "1" },
      undefined,
      "bc-reach-prune-reuse-no-store",
    );
    refuse(
      { LETHAL_BC_REACH_PRUNE: "shadow", LETHAL_BC_REACH_PRUNE_REUSE: "1" },
      "",
      "bc-reach-prune-reuse-no-store",
    );
    refuse(
      { LETHAL_BC_REACH_PRUNE: "shadow", LETHAL_BC_REACH_PRUNE_REUSE: "yes" },
      "/s",
      "bc-reach-prune-bad-value",
    );
  });
});

describe("spec §4 test 9: no verdict path reads the evidence store", () => {
  test("only the orchestrator's reuse glue and the new module name the store; no verdict source does", () => {
    const src = join(import.meta.dir, "../src");
    const users = readdirSync(src)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /ReplayEvidenceStore|bc-replay-reuse/.test(readFileSync(join(src, f), "utf8")))
      .sort();
    expect(users).toEqual(["bc-replay-reuse.ts", "orchestrator.ts"]);
  });
});
