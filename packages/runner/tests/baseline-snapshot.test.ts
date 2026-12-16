import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import {
  hashAlTree,
  hashPackage,
  hashSourceSnapshot,
  hashTargetSource,
  hashTestDir,
  snapshotApplies,
  testAppHashFor,
  testAppReadFor,
} from "../src/baseline-snapshot";
import type { BaselineSnapshot } from "../src/baseline-snapshot";
import { ResultsStore } from "../src/store";
import { ProjectSymlinkRefusedError } from "../src/walk";
import { navxPackage } from "./helpers/navx-package";
import { scratchDirs } from "./helpers/scratch";
import { HTTP_500 } from "./helpers/unread";

const scratch = scratchDirs();

/**
 * R192, second half. The two hashes are the whole safety argument for reusing a baseline, so each
 * property here is one the orchestrator relies on without re-checking.
 */

function tree(files: Record<string, string>): string {
  const dir = scratch("lethal-snapshot-");
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }
  return dir;
}

const BATCH = {
  "A.Codeunit.al": "codeunit 1 A { }",
  "sub/B.Table.al": "table 2 B { }",
  "app.json": '{"version":"1.0.20692.1"}',
};

describe("hashTestDir (R691)", () => {
  test("a control-named file in the user's test dir is hashed, at the root and in a subfolder", async () => {
    const a = await hashTestDir(tree(BATCH));
    const root = await hashTestDir(tree({ ...BATCH, "MutationSelector.Codeunit.al": "user" }));
    const sub = await hashTestDir(tree({ ...BATCH, "sub/MutationUpgrade.Codeunit.al": "user" }));
    expect(root).not.toBe(a);
    expect(sub).not.toBe(a);
  });
});

describe("hashAlTree (R192)", () => {
  test("the same instrumented tree at two paths hashes the same", async () => {
    expect(await hashAlTree(tree(BATCH))).toBe(await hashAlTree(tree(BATCH)));
  });

  test("a one-byte change to an instrumented line changes it", async () => {
    const a = await hashAlTree(tree(BATCH));
    const b = await hashAlTree(tree({ ...BATCH, "A.Codeunit.al": "codeunit 1 A { } " }));
    expect(b).not.toBe(a);
  });

  test("the three control files are invisible: the selector embeds a random artifact id", async () => {
    const a = await hashAlTree(tree(BATCH));
    const b = await hashAlTree(
      tree({
        ...BATCH,
        "MutationSelector.Codeunit.al": "artifact 3f2a...",
        "MutationRegister.Codeunit.al": "x",
        "MutationUpgrade.Codeunit.al": "y",
      }),
    );
    expect(b).toBe(a);
  });

  // R691: only LethAL's own ROOT control files are left out. A user file with the same name
  // elsewhere is AL that alc and v3 compile, so it must move the hash.
  test("R691: a control-named user file in a subfolder of the batch tree is hashed", async () => {
    const a = await hashAlTree(tree(BATCH));
    const b = await hashAlTree(tree({ ...BATCH, "sub/MutationSelector.Codeunit.al": "user" }));
    const c = await hashAlTree(tree({ ...BATCH, "sub/MutationSelector.Codeunit.al": "user2" }));
    expect(b).not.toBe(a);
    expect(c).not.toBe(b);
  });

  test("R691: LethAL's own root control file changing does not move the batch hash", async () => {
    const a = await hashAlTree(tree({ ...BATCH, "MutationSelector.Codeunit.al": "artifact 1" }));
    const b = await hashAlTree(tree({ ...BATCH, "MutationSelector.Codeunit.al": "artifact 2" }));
    expect(b).toBe(a);
  });

  test("a non-.al file is invisible, since app.json's minted version differs per artifact", async () => {
    const a = await hashAlTree(tree(BATCH));
    const b = await hashAlTree(tree({ ...BATCH, "app.json": '{"version":"1.0.20692.9"}' }));
    expect(b).toBe(a);
  });

  // R655: the snapshot key (orchestrator `batchHash`) and v3's proof hash LethAL-built trees, which
  // hold no link; a skipped link would leave AL out of the key, so one refuses by name.
  test("R655: a linked folder holding an .al refuses by name (never a quiet skip)", async () => {
    const dir = tree(BATCH);
    const outside = tree({ "H.Codeunit.al": "codeunit 9 H { }" });
    symlinkSync(outside, join(dir, "helpers"), "junction");
    const err = await hashAlTree(dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectSymlinkRefusedError);
    expect((err as ProjectSymlinkRefusedError).linkPath).toBe(join(dir, "helpers"));
  });

  test("R655: a linked .al file refuses by name", async () => {
    const dir = tree(BATCH);
    const outside = tree({ "H.Codeunit.al": "codeunit 9 H { }" });
    symlinkSync(join(outside, "H.Codeunit.al"), join(dir, "H.Codeunit.al"));
    const err = await hashAlTree(dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectSymlinkRefusedError);
    expect((err as ProjectSymlinkRefusedError).linkPath).toBe(join(dir, "H.Codeunit.al"));
  });
});
/**
 * C02-06 decision 8 (controller ruling): the target's source hash covers exactly what the target
 * build compiles, which is every `.al` `prepareBatchProject` copies, `app.json`, and the
 * preprocessor symbols. `lethal verify` refuses a run whose source hashes differently now.
 */
describe("hashTargetSource (C02-06)", () => {
  const PROJECT = {
    "app.json": '{"id":"x","version":"1.0.0.0"}',
    "src/Logic.Codeunit.al": "codeunit 1 Logic { }",
    "src/Helper.Codeunit.al": "codeunit 2 Helper { }",
    "test/Tests.Codeunit.al": "codeunit 3 Tests { }",
  };

  test("hashTargetSource changes when a helper .al file changes", async () => {
    const a = await hashTargetSource(tree(PROJECT), []);
    const b = await hashTargetSource(
      tree({ ...PROJECT, "src/Helper.Codeunit.al": "codeunit 2 Helper { } " }),
      [],
    );
    expect(b).not.toBe(a);
  });

  test("hashTargetSource includes app.json and a nested test project's .al, because the target build copies them", async () => {
    const a = await hashTargetSource(tree(PROJECT), []);
    const appJson = await hashTargetSource(
      tree({ ...PROJECT, "app.json": '{"id":"y","version":"1.0.0.0"}' }),
      [],
    );
    expect(appJson).not.toBe(a);
    const nestedTest = await hashTargetSource(
      tree({ ...PROJECT, "test/Tests.Codeunit.al": "codeunit 3 Tests { } " }),
      [],
    );
    expect(nestedTest).not.toBe(a);
    // The stated ceiling: a resource is not hashed.
    const xlf = await hashTargetSource(tree({ ...PROJECT, "Translations/x.xlf": "<xliff/>" }), []);
    expect(xlf).toBe(a);
  });

  describe("PR-177: app.json is hashed without its version, canonicalised", () => {
    const h = (appJson: string | Buffer, al = "codeunit 1 A { }") =>
      hashSourceSnapshot(
        new Map([
          ["A.Codeunit.al", Buffer.from(al)],
          ["app.json", Buffer.from(appJson)],
        ]),
        [],
      );
    const BASE = '{"id":"x","version":"1.0.0.0","dependencies":[{"id":"d1"},{"id":"d2"}]}';

    test("an .al change moves the hash", () => {
      expect(h(BASE, "codeunit 1 A { } ")).not.toBe(h(BASE));
    });

    test("a version-only change, whitespace, key order and a BOM do not", () => {
      const want = h(BASE);
      expect(h(BASE.replace("1.0.0.0", "9.9.9.9"))).toBe(want);
      expect(
        h(
          '{\n  "dependencies": [ {"id":"d1"}, {"id":"d2"} ],\n  "id": "x",\n  "version": "2.0"\n}',
        ),
      ).toBe(want);
      expect(h(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(BASE)]))).toBe(want);
    });

    test("an id or dependencies change, or a reordered array, moves it", () => {
      const want = h(BASE);
      expect(h(BASE.replace('"x"', '"y"'))).not.toBe(want);
      expect(h(BASE.replace('"d2"', '"d3"'))).not.toBe(want);
      expect(h(BASE.replace('{"id":"d1"},{"id":"d2"}', '{"id":"d2"},{"id":"d1"}'))).not.toBe(want);
    });

    test("PR-177 review: only the TOP-level version is dropped; a dependency's version still moves it", () => {
      const dep = (v: string) =>
        `{"id":"x","version":"1.0.0.0","dependencies":[{"id":"d1","version":"${v}"}]}`;
      expect(h(dep("2.0.0.0"))).not.toBe(h(dep("1.0.0.0")));
    });

    test("an unparsable app.json hashes raw, so a whitespace edit still differs", () => {
      expect(h("{not json")).not.toBe(h("{not json "));
    });
  });

  test("PR-177: baseline-snapshot reuse is keyed by the instrumented .al tree, so a version-only app.json change reuses and an .al change does not", async () => {
    const base = { "A.Codeunit.al": "codeunit 1 A { }", "app.json": '{"version":"1.0.0.1"}' };
    const key = (files: Record<string, string>) => hashAlTree(tree(files));
    expect(await key({ ...base, "app.json": '{"version":"2.0.0.0"}' })).toBe(await key(base));
    expect(await key({ ...base, "A.Codeunit.al": "codeunit 1 A { } " })).not.toBe(await key(base));
  });

  test("hashTargetSource changes when preprocessorSymbols change, not when their order does", async () => {
    const dir = tree(PROJECT);
    const none = await hashTargetSource(dir, []);
    const ab = await hashTargetSource(dir, ["A", "B"]);
    expect(ab).not.toBe(none);
    expect(await hashTargetSource(dir, ["B", "A"])).toBe(ab);
    expect(await hashTargetSource(dir, ["A"])).not.toBe(ab);
  });

  test("hashTargetSource does not depend on directory listing order", async () => {
    // Uppercase and a nested directory, so a directory listing's order differs from a sorted one.
    const files: Record<string, string> = {
      "app.json": "{}",
      "zeta/Z.Codeunit.al": "z",
      "B.Codeunit.al": "b",
      "a.Codeunit.al": "a",
    };
    const forward = tree(files);
    const backward = tree(Object.fromEntries(Object.entries(files).reverse()));
    const got = await hashTargetSource(forward, ["S"]);
    expect(await hashTargetSource(backward, ["S"])).toBe(got);
    // The rule, computed here independently: sorted forward-slash paths, `<path> NUL <bytes> NUL`.
    const h = createHash("sha256");
    for (const rel of Object.keys(files).sort()) h.update(`${rel}\0${files[rel]}\0`);
    h.update(`preprocessorSymbols\0${JSON.stringify(["S"])}\n`);
    expect(got).toBe(h.digest("hex"));
  });
});

/** R-920: a NAVX-shaped package: 40-byte header (id at 12..27, content length at 28..35) + payload. */
function navx(id: number, payload: string, patch?: (b: Buffer) => void): Uint8Array {
  const body = Buffer.from(`PK\x03\x04${payload}`.padEnd(64, "."), "latin1");
  const b = Buffer.alloc(40 + body.length);
  b.write("NAVX", 0, "latin1");
  b.writeUInt32LE(40, 4);
  b.writeUInt32LE(2, 8);
  b.fill(id, 12, 28);
  b.writeBigUInt64LE(BigInt(body.length), 28);
  b.write("NAVX", 36, "latin1");
  body.copy(b, 40);
  patch?.(b);
  return new Uint8Array(b);
}

describe("hashPackage and the NAVX package id (R-920)", () => {
  test("two downloads that differ only in the package id hash equal", () => {
    expect(hashPackage(navx(1, "same"))).toBe(hashPackage(navx(2, "same")));
  });
  test("a changed payload byte hashes differently (a real republish)", () => {
    expect(hashPackage(navx(1, "same"))).not.toBe(hashPackage(navx(1, "samf")));
  });
  test("a changed header byte outside the id hashes differently", () => {
    const base = hashPackage(navx(1, "same"));
    expect(hashPackage(navx(1, "same", (b) => b.writeUInt32LE(3, 8)))).not.toBe(base);
    expect(hashPackage(navx(1, "same", (b) => b.writeUInt32LE(41, 4)))).not.toBe(base);
  });
  test("a content length that is not the bytes after the header is not the known shape: it hashes raw", () => {
    const odd = navx(1, "same", (b) => b.writeBigUInt64LE(40n, 28));
    expect(hashPackage(odd)).toBe(createHash("sha256").update(odd).digest("hex"));
  });
  test("bytes without the NAVX header hash raw, and the caller's buffer is untouched", () => {
    const plain = new TextEncoder().encode("PK not a navx package");
    expect(hashPackage(plain)).toBe(createHash("sha256").update(plain).digest("hex"));
    const p = navx(7, "x");
    const copy = Uint8Array.from(p);
    hashPackage(p);
    expect(p).toEqual(copy);
  });
  test("the drift guard's identity: a fresh id per read is stable, a changed payload is not", async () => {
    // PR-476: a NAVX-shaped package is walked as a zip now, so the payload is a real zip entry.
    const pkg = (id: number, payload: string) =>
      new Uint8Array(navxPackage({ id, entries: [["src/a.al", payload]] }));
    let n = 0;
    const fresh = () => testAppReadFor(async () => pkg(++n, "same"), "/nonexistent");
    expect(await fresh()).toEqual(await fresh());
    const a = await testAppReadFor(async () => pkg(1, "v1"), "/nonexistent");
    const b = await testAppReadFor(async () => pkg(1, "v2"), "/nonexistent");
    expect(a).not.toEqual(b);
    const identity = (a as { identity: string }).identity;
    expect(identity).toMatch(/^package:c2:[0-9a-f]{64}$/);
    expect(await testAppHashFor(async () => pkg(1, "v1"), "/nonexistent")).toBe(identity);
  });
});

describe("testAppHashFor (R192)", () => {
  test("prefers the published package when the backend can read it", async () => {
    const dir = tree({ "T.Codeunit.al": "codeunit 9 T { }" });
    const bytes = new TextEncoder().encode("PK...app bytes");
    const h = await testAppHashFor(async () => bytes, dir);
    expect(h).toBe(`package:${hashPackage(bytes)}`);
  });

  test("a failed package read means NO hash, never a fall-back to the source, and keeps its cause", async () => {
    // A read that failed says nothing about the server's app; hashing the source instead would let
    // a resume reuse a baseline measured against a package this run cannot see. R630 (review I1):
    // the failed read comes back as itself, so a refusal can name why.
    const dir = tree({ "T.Codeunit.al": "codeunit 9 T { }" });
    expect(await testAppHashFor(async () => HTTP_500, dir)).toEqual(HTTP_500);
  });

  test("a backend with no package concept (undefined) falls back to the test source tree", async () => {
    const dir = tree({ "T.Codeunit.al": "codeunit 9 T { }" });
    const viaUndefined = await testAppHashFor(async () => undefined, dir);
    const viaNoReader = await testAppHashFor(undefined, dir);
    expect(viaUndefined).toBe(viaNoReader);
    expect(viaNoReader).toBe(`source:${await hashAlTree(dir)}`);
  });

  test("an unreadable test directory means no hash", async () => {
    expect(await testAppHashFor(undefined, join(tmpdir(), "lethal-no-such-dir"))).toBeUndefined();
  });
});

describe("snapshotApplies (R192)", () => {
  const snap: BaselineSnapshot = {
    runId: 3,
    batchIndex: 1,
    batchHash: "b",
    testAppHash: "package:t",
    baseline: [],
  };
  test("both hashes must match", () => {
    expect(snapshotApplies(snap, "b", "package:t")).toBe(true);
    expect(snapshotApplies(snap, "b2", "package:t")).toBe(false);
    expect(snapshotApplies(snap, "b", "package:t2")).toBe(false);
  });
  test("no snapshot, or no test-app hash, never applies", () => {
    expect(snapshotApplies(null, "b", "package:t")).toBe(false);
    expect(snapshotApplies(snap, "b", undefined)).toBe(false);
  });
});

describe("ResultsStore baseline snapshots (R192)", () => {
  test("round-trips a completed baseline under its two hashes, latest first", () => {
    const store = new ResultsStore(":memory:");
    const id = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "/p",
      backend: "bcdev",
      appVersion: "1",
      testAppHash: "package:t",
      testAppProven: true,
      testAppDeps: "D",
    });
    const ref = { codeunitId: 79100, codeunitName: "Tests", method: "A" };
    store.recordBaselineSnapshot({
      runId: id,
      batchIndex: 0,
      batchHash: "b",
      testAppHash: "package:t",
      baseline: [{ ref, verdict: { ref, outcome: "pass", durationMs: 12 } }],
    });
    store.recordBaselineSnapshot({
      runId: id,
      batchIndex: 0,
      batchHash: "b",
      testAppHash: "package:t",
      baseline: [{ ref, verdict: { ref, outcome: "pass", durationMs: 34 } }],
    });
    const found = store.findBaselineSnapshot("b", "package:t", "D", "procedure");
    expect(found?.runId).toBe(id);
    expect(found?.baseline[0]?.verdict.durationMs).toBe(34);
    expect(store.findBaselineSnapshot("b", "package:other", "D", "procedure")).toBeNull();
    expect(store.findBaselineSnapshot("other", "package:t", "D", "procedure")).toBeNull();
  });

  // R318 (final review I1): R318 leaves the emitted AL byte-identical, so a run of the previous
  // identity scheme records a snapshot under the same two hashes, but its coverage was named by the
  // old attribution. Reuse is bound to the current scheme, so that snapshot is never found.
  function snapshotAtScheme(
    scheme: number,
    runTestAppHash = "package:t",
  ): { store: ResultsStore; id: number } {
    const store = new ResultsStore(":memory:");
    const id = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: scheme,
      buildSymbols: [],
      projectPath: "/p",
      backend: "bcdev",
      appVersion: "1",
      testAppHash: runTestAppHash,
      testAppProven: true,
      testAppDeps: "D",
    });
    const ref = { codeunitId: 79100, codeunitName: "Tests", method: "A" };
    store.recordBaselineSnapshot({
      runId: id,
      batchIndex: 0,
      batchHash: "b",
      testAppHash: "package:t",
      baseline: [{ ref, verdict: { ref, outcome: "pass", durationMs: 12 } }],
    });
    return { store, id };
  }

  test("R318: a snapshot recorded at the current identity scheme is reused", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")?.runId).toBe(id);
  });

  test("R318: a snapshot recorded at the previous identity scheme is NOT reused", () => {
    const { store } = snapshotAtScheme(IDENTITY_SCHEME - 1);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
  });

  // R354 run 002: a snapshot is reused only by a session of the run's own coverage mode, and a run
  // from before R354 (NULL) matches no mode.
  test("R354: a snapshot is found only under its run's coverage mode; NULL matches none", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")?.runId).toBe(id);
    for (const other of ["none", "line", "fenced", "al-runner"] as const) {
      expect(store.findBaselineSnapshot("b", "package:t", "D", other)).toBeNull();
    }
    store.db.run("UPDATE runs SET coverage_mode = NULL WHERE id = ?", [id]);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
  });

  // R492: a snapshot is trusted only when its own run recorded the same test app. An env-tool run
  // served P2 while P1 was installed keyed its snapshot under P2 but now records NULL (unproven).
  test("R492: a snapshot whose run recorded another or no test app is not reused", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME, "package:other");
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
    store.db.run("UPDATE runs SET test_app_hash = NULL WHERE id = ?", [id]);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
  });

  // R495 (replaces R492's digests marker): every session reuses only a snapshot whose run PROVED its
  // test app. A row recorded before the flag (NULL) or unproven holds a served hash that may name
  // another app than the one it measured; digests no longer stand in for the proof.
  test("R495: a snapshot whose run did not prove its test app is not reused, digests or not", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")?.runId).toBe(id);
    store.db.run("UPDATE runs SET test_app_proven = NULL WHERE id = ?", [id]);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
    store.setRunTestDigests(id, { "Tests.A": "d" }, null);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
    store.setRunTestAppHash(id, "package:t", true, "D");
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")?.runId).toBe(id);
  });

  // R496 T3s (F3, F4): the same proven test app against another dependency closure is another test
  // app, so its snapshot is not reused; a run that recorded no fingerprint (an R495-era row) lends
  // none either.
  test("R496: a snapshot whose run recorded other or NULL dependencies is not reused", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")?.runId).toBe(id);
    expect(store.findBaselineSnapshot("b", "package:t", "other", "procedure")).toBeNull();
    store.db.run("UPDATE runs SET test_app_deps = NULL WHERE id = ?", [id]);
    expect(store.findBaselineSnapshot("b", "package:t", "D", "procedure")).toBeNull();
  });

  // Red: take the condition out of the query; or let a missing list match.
  test("R1435: with a list of test files, a snapshot is reused only from a run that recorded the same list", () => {
    const { store, id } = snapshotAtScheme(IDENTITY_SCHEME);
    const find = (files?: Record<string, string> | null) =>
      store.findBaselineSnapshot(
        "b",
        "package:t",
        "D",
        "procedure",
        undefined,
        undefined,
        undefined,
        files,
      )?.runId;
    const files = { "app.json": "a", 'Rés/"x" y.txt': "r" };
    expect(find(files)).toBeUndefined(); // no list recorded
    store.db.run("UPDATE runs SET resume_inputs = ? WHERE id = ?", [
      JSON.stringify({ dotnetSidecar: "none", downloadDemoData: false, testFiles: files }),
      id,
    ]);
    expect(find(files)).toBe(id);
    expect(find({ ...files, "app.json": "b" })).toBeUndefined();
    expect(find({ "app.json": "a" })).toBeUndefined();
    expect(find(null)).toBeUndefined(); // a list that is not known
    expect(find()).toBe(id); // a backend without a list
  });

  describe("PR-21 (L5): the backend's baseline state", () => {
    const record = (store: ResultsStore, id: number, hash: string, extra: object) =>
      store.recordBaselineSnapshot({
        runId: id,
        batchIndex: 0,
        batchHash: hash,
        testAppHash: "package:t",
        baseline: [],
        ...extra,
      });
    const newStore = () => {
      const store = new ResultsStore(":memory:");
      const id = store.createRun({
        testScope: [],
        coverageMode: "procedure",
        identityScheme: IDENTITY_SCHEME,
        buildSymbols: [],
        projectPath: "/p",
        backend: "al-runner-v3",
        appVersion: "1",
        testAppHash: "package:t",
        testAppProven: true,
        testAppDeps: "D",
      });
      return { store, id };
    };

    test("PR-21: a snapshot comes back with its state; one without has none", () => {
      const { store, id } = newStore();
      record(store, id, "with", { backendState: { x: 1 } });
      record(store, id, "without", {});
      expect(
        store.findBaselineSnapshot("with", "package:t", "D", "procedure")?.backendState,
      ).toEqual({
        x: 1,
      });
      const bare = store.findBaselineSnapshot("without", "package:t", "D", "procedure");
      expect(bare).not.toBeNull();
      expect(bare !== null && "backendState" in bare).toBe(false);
    });

    test("PR-21: an older store without the column gains it, and keeps its snapshots", () => {
      const { store, id } = newStore();
      record(store, id, "old", {});
      store.db.exec("ALTER TABLE baseline_snapshots DROP COLUMN backend_state");
      (store as unknown as { migrate: () => void }).migrate();
      const cols = store.db.query("PRAGMA table_info(baseline_snapshots)").all() as {
        name: string;
      }[];
      expect(cols.some((c) => c.name === "backend_state")).toBe(true);
      expect(store.findBaselineSnapshot("old", "package:t", "D", "procedure")?.runId).toBe(id);
      record(store, id, "new", { backendState: { y: 2 } });
      expect(
        store.findBaselineSnapshot("new", "package:t", "D", "procedure")?.backendState,
      ).toEqual({
        y: 2,
      });
    });
  });
});
