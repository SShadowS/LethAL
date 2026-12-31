/**
 * PR-556 (R1279): the hybrid gate's pure functions, each rule in BOTH directions (spec
 * docs/superpowers/specs/2026-12-01-hybrid-v3-bc.md, r2 amendment 1 and amendment 2).
 */
import { describe, expect, test } from "bun:test";
import type { ScopeFacts } from "../src/confirm";
import {
  ConfirmFlagsMismatchError,
  ConfirmLethalMismatchError,
  ConfirmSourceMismatchError,
} from "../src/confirm";
import {
  HYBRID_SAFE_NOTE_TAGS,
  HybridBackendNotBcdevError,
  HybridCoverageModeError,
  HybridDuplicateKeyError,
  HybridFactNotRecordedError,
  HybridInputNotV3Error,
  HybridInputPartialError,
  HybridNumberingMismatchError,
  HybridPublishedTestSourceMismatchError,
  HybridReachPruneError,
  type HybridRunFacts,
  HybridSessionKindError,
  HybridTestSetMismatchError,
  HybridTestSourceMismatchError,
  HybridUnprovenConfigurationError,
  auditRates,
  checkBatchTests,
  checkHybridRun,
  configurationKey,
  gateMutant,
  isAudited,
  provenConfiguration,
  resolveKiller,
  v3RedTests,
} from "../src/hybrid-gate";
import SHIPPED from "../src/hybrid-proven-configs.json";
import { testAppBytesThatRun } from "../src/orchestrator";
import { alSourceSetSha256, publishedAlSourceSetSha256 } from "../src/published-test-app";
import type { MutantOutcome } from "../src/report";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const A = "Logic Tests.TestPost";
const B = "Logic Tests.TestVoid";
const UI = "UI Tests.TestPost";

function row(over: Partial<MutantOutcome>): MutantOutcome {
  return {
    mutantCode: "M0001",
    file: "src/A.al",
    line: 1,
    operatorName: "lethal.flip",
    verdict: "survived",
    coveringTests: [A, B],
    ...over,
  } as MutantOutcome;
}
const kill = (over: Partial<MutantOutcome> = {}): MutantOutcome =>
  row({
    verdict: "killed",
    killingTest: "TestPost",
    killingTestFailure: "Assert.AreEqual failed. Expected 2",
    ...over,
  });
const none = new Set<string>();

describe("resolveKiller (amendment 1 item 1: bare name through v3's own qualified covering tests)", () => {
  test("one qualified match resolves", () => {
    expect(resolveKiller({ killingTest: "TestPost", coveringTests: [A, B] })).toBe(A);
  });
  test("two codeunits sharing the method name: unresolved, never 'ends with'", () => {
    expect(resolveKiller({ killingTest: "TestPost", coveringTests: [A, UI] })).toBeUndefined();
  });
  test("no match, or no killer: unresolved", () => {
    expect(resolveKiller({ killingTest: "Other", coveringTests: [A] })).toBeUndefined();
    expect(resolveKiller({ coveringTests: [A] })).toBeUndefined();
  });
  test("a method-name suffix of another method is not a match", () => {
    expect(resolveKiller({ killingTest: "Post", coveringTests: [A] })).toBeUndefined();
  });
});

describe("gateMutant", () => {
  test("a plain survivor and a plain kill are trusted", () => {
    expect(gateMutant(row({}), [A, B], none)).toEqual({ source: "v3-gated", reason: "trusted" });
    expect(gateMutant(kill(), [A, B], none)).toEqual({ source: "v3-gated", reason: "trusted" });
  });

  test("G1: every verdict but killed/survived goes to BC", () => {
    for (const v of ["error", "timeout-killed", "no-coverage", "known-survivor"] as const) {
      expect(gateMutant(row({ verdict: v }), [A], none)).toEqual({
        source: "bc",
        reason: "v3-verdict",
      });
    }
  });

  test("G2: any note outside the (empty) allow-list, and every recheck or carried mark, goes to BC", () => {
    expect(HYBRID_SAFE_NOTE_TAGS).toEqual([]);
    for (const note of [
      "[v3-codeunit-state-possible] x",
      "[singleinstance-carry-unobservable]",
      "[v3-refused-test-nearby]",
      "anything",
    ]) {
      expect(gateMutant(row({ failureNote: note }), [A], none).reason).toBe("v3-path");
    }
    expect(gateMutant(row({ failureNote: "   " }), [A], none).reason).toBe("trusted");
    const marks: Partial<MutantOutcome>[] = [
      { aloneRecheck: {} as never },
      { shapedRecheck: {} as never },
      { withheldKill: { failure: "x" } },
      { carried: true },
    ];
    for (const m of marks) expect(gateMutant(row(m), [A], none).reason).toBe("v3-path");
  });

  test("G3: no BC covering test is BC's own no-coverage, whatever v3 said", () => {
    expect(gateMutant(row({}), [], none)).toEqual({
      source: "bc-baseline",
      reason: "bc-no-coverage",
    });
    expect(gateMutant(row({ verdict: "error" }), [], none)).toEqual({
      source: "bc-baseline",
      reason: "v3-verdict",
    });
  });

  test("G4: a BC covering test red at v3's baseline sends it to BC; a red test BC does not cover does not", () => {
    expect(gateMutant(row({}), [A, B], new Set([B])).reason).toBe("v3-red-test");
    expect(gateMutant(row({}), [A], new Set([B])).reason).toBe("trusted");
  });

  test("G5: a survivor needs every BC covering test among v3's", () => {
    expect(gateMutant(row({ coveringTests: [A] }), [A, B], none).reason).toBe("v3-did-not-run");
    expect(gateMutant(row({ coveringTests: [A, B, UI] }), [A, B], none).reason).toBe("trusted");
  });

  test("G6: a kill whose killer BC does not cover is unconfirmable and flagged", () => {
    const d = gateMutant(kill({ coveringTests: [UI, B], killingTest: "TestPost" }), [B], none);
    expect(d).toEqual({
      source: "bc",
      reason: "unconfirmable-kill",
      v3OnlyKill: { test: UI, resolved: true },
    });
  });

  test("G6: an ambiguous killer is unconfirmable, flagged with the bare name", () => {
    const d = gateMutant(kill({ coveringTests: [A, UI] }), [A, UI], none);
    expect(d).toEqual({
      source: "bc",
      reason: "unconfirmable-kill",
      v3OnlyKill: { test: "TestPost", resolved: false },
    });
  });

  test("amendment 1 item 7: the v3-only flag is set whatever the reason (here G3 and G4)", () => {
    const k = kill({ coveringTests: [UI] });
    expect(gateMutant(k, [], none).v3OnlyKill).toEqual({ test: UI, resolved: true });
    expect(gateMutant(kill({ coveringTests: [UI, B] }), [B], new Set([B])).v3OnlyKill).toEqual({
      test: UI,
      resolved: true,
    });
    expect(gateMutant(kill(), [A, B], none).v3OnlyKill).toBeUndefined();
  });

  test("G7: a runner refusal or no failure text sends a kill to BC; an assertion text does not", () => {
    expect(
      gateMutant(kill({ killingTestFailure: "out-of-scope: Page.RunModal of a page" }), [A], none)
        .reason,
    ).toBe("kill-mechanism");
    expect(gateMutant(kill({ killingTestFailure: "" }), [A], none).reason).toBe("kill-mechanism");
    const noText = kill();
    const { killingTestFailure: _drop, ...rest } = noText;
    expect(gateMutant(rest as MutantOutcome, [A], none).reason).toBe("kill-mechanism");
    expect(
      gateMutant(kill({ killingTestFailure: "Assert failed: out of scope was 3" }), [A], none)
        .reason,
    ).toBe("trusted");
  });
});

describe("flagged passes (amendment 2 item 1)", () => {
  test("a flagged covering test does not block trust, and a trusted row counts it", () => {
    expect(gateMutant(row({}), [A, B], none, new Set([B]))).toEqual({
      source: "v3-gated",
      reason: "trusted",
      flaggedCovering: 1,
    });
  });
  test("an untrusted row carries no count", () => {
    expect(
      gateMutant(row({ coveringTests: [A] }), [A, B], none, new Set([A])).flaggedCovering,
    ).toBeUndefined();
  });
});

describe("PR-558: alSourceSetSha256 and publishedAlSourceSetSha256 (N9)", () => {
  const b = (s: string) => Buffer.from(s, "latin1");
  test("a BOM and CR LF do not move it; file order and paths do not either", () => {
    const plain = alSourceSetSha256([b("codeunit 1 A\n{\n}\n"), b("codeunit 2 B\n{\n}\n")]);
    expect(
      alSourceSetSha256([b("codeunit 2 B\r\n{\r\n}\r\n"), b("\xef\xbb\xbfcodeunit 1 A\n{\n}\n")]),
    ).toBe(plain);
    const pkg = buildFakeAppWithEntries({
      "NavxManifest.xml": '<Package><App Version="1.0.0.0" /></Package>',
      "src/src/B.al": "codeunit 2 B\n{\n}\n",
      "other/A.al": "codeunit 1 A\n{\n}\n",
    });
    expect(publishedAlSourceSetSha256(pkg)).toBe(plain);
  });
  test("one changed byte, even one no UTF-8 decoding can read (review N2), moves it; a missing file moves it", () => {
    const a = alSourceSetSha256([b("x := '\xe6';")]);
    expect(alSourceSetSha256([b("x := '\xf8';")])).not.toBe(a);
    expect(alSourceSetSha256([b("x := '\xe6';"), b("y")])).not.toBe(a);
  });
  test("a package with no .al entry has no set (R932): undefined, never a hash of nothing", () => {
    expect(
      publishedAlSourceSetSha256(
        buildFakeAppWithEntries({
          "NavxManifest.xml": '<Package><App Version="1.0.0.0" /></Package>',
        }),
      ),
    ).toBeUndefined();
  });
});

describe("PR-558 review S1: testAppBytesThatRun (which served test app N9 hashes)", () => {
  const pre = new Uint8Array([1]);
  const hookFile = new Uint8Array([2]);
  test("a hook session hashes the hook's test-app file, never the pre-lease (possibly outgoing) read", () => {
    expect(
      testAppBytesThatRun({ testApp: { bytes: hookFile } }, { kind: "bytes", bytes: pre }),
    ).toBe(hookFile);
  });
  test("a hook without a test-app file leaves it unset (the gate refuses), even with a pre-lease read", () => {
    expect(testAppBytesThatRun({}, { kind: "bytes", bytes: pre })).toBeUndefined();
  });
  test("no hook: the pre-lease read, or nothing when it is not bytes", () => {
    expect(testAppBytesThatRun(undefined, { kind: "bytes", bytes: pre })).toBe(pre);
    expect(testAppBytesThatRun(undefined, { kind: "failed" })).toBeUndefined();
  });
});

describe("v3RedTests (amendment 1 item 6)", () => {
  test("in scope minus passed: a test never seen passing is red, a passer is not", () => {
    expect([...v3RedTests([A, B, UI], [A])].sort()).toEqual([B, UI].sort());
    expect([...v3RedTests([A], [A])]).toEqual([]);
  });
});

describe("the audit draw (amendment 2)", () => {
  test("rates split n over the two strata, capped at 1, 0 for an empty stratum", () => {
    expect(auditRates(10, 100, 5)).toEqual({ killed: 0.05, survived: 1 });
    expect(auditRates(10, 0, 50)).toEqual({ killed: 0, survived: 0.1 });
    expect(auditRates(0, 10, 10)).toEqual({ killed: 0, survived: 0 });
    expect(() => auditRates(-1, 1, 1)).toThrow();
  });
  test("the draw is a function of seed and key only (resume draws the same), and follows the rate", () => {
    const rates = auditRates(200, 1000, 1000);
    const keys = Array.from({ length: 1000 }, (_, i) => `k${i}`);
    const a = keys.filter((k) => isAudited(k, "killed", "s", rates));
    const b = keys.filter((k) => isAudited(k, "killed", "s", rates));
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(60);
    expect(a.length).toBeLessThan(140);
    expect(keys.filter((k) => isAudited(k, "killed", "other", rates))).not.toEqual(a);
    expect(isAudited("k", "survived", "s", { killed: 1, survived: 0 })).toBe(false);
    expect(isAudited("k", "killed", "s", { killed: 1, survived: 0 })).toBe(true);
  });
});

const scope: ScopeFacts = {
  only: [],
  exclude: [],
  operators: [],
  lines: [],
  preprocessorSymbols: [],
  testsOnly: [],
  excludeTests: [],
  sourceSha256: "src",
  testSourceSha256: "tests",
  otherFiles: { app: { "a.rdlc": "1" }, tests: {} },
  lethal: { version: "1.0.0", commit: "abc", sourceSha256: "one" },
  dependencySourceSha256: undefined,
  identityScheme: 2,
};
function facts(): HybridRunFacts {
  return {
    v3: {
      backend: "al-runner-v3",
      partialReason: undefined,
      duplicateKeys: [],
      scope,
      testSourceSha256: "tests",
      coverageMode: "al-runner",
      guiAllowed: false,
      binarySha256: "bin",
      v3Settings: { noClient: true },
      dependencySourceSha256: "dep",
      testsInScope: [A],
      baselinePassed: [A],
      numberingDigest: "num",
      testAlSetSha256: "alset",
    },
    bc: {
      backend: "bcdev",
      scope,
      testSourceSha256: "tests",
      coverageMode: "fenced",
      guiAllowed: false,
      numberingDigest: "num",
      publishedTestAlSetSha256: "alset",
    },
  };
}
const provenKey = configurationKey({
  binarySha256: "bin",
  v3Settings: { noClient: true },
  v3DependencySourceSha256: "dep",
  bcPlatformBuild: "28.4",
});
/** `facts()` with one field of one side replaced. */
function alt(side: "v3" | "bc", k: string, v: unknown): HybridRunFacts {
  const f = structuredClone(facts()) as unknown as Record<"v3" | "bc", Record<string, unknown>>;
  f[side][k] = v;
  return f as unknown as HybridRunFacts;
}
/** The run-level checks then R3, as runSession calls them. */
const run =
  (f: HybridRunFacts, build: readonly string[] | undefined = ["28.4"]) =>
  () => {
    checkHybridRun(f);
    return provenConfiguration(f, build, [provenKey]).key;
  };

describe("checkHybridRun (R1, R2, R4-R6) and provenConfiguration (R3)", () => {
  test("a fully recorded, proven configuration passes and returns its key", () => {
    expect(run(facts())()).toBe(provenKey);
  });
  // Red: add any key to hybrid-proven-configs.json.
  test("the shipped list stays empty until a configuration is proven", () => {
    expect(SHIPPED, "a configuration enters this list only with its proof (R1279)").toEqual([]);
  });
  test("R1528: an edited layout, translation or resource refuses, and so does a report that does not record them", () => {
    const other = (otherFiles: ScopeFacts["otherFiles"]) =>
      run(alt("bc", "scope", { ...scope, otherFiles }));
    expect(other({ app: { "a.rdlc": "2" }, tests: {} })).toThrow(ConfirmSourceMismatchError);
    expect(other(undefined)).toThrow(ConfirmSourceMismatchError);
  });
  test("R1574: another LethAL, one that changed during its run, and a report that names none refuse", () => {
    const other = (lethal: ScopeFacts["lethal"]) => run(alt("bc", "scope", { ...scope, lethal }));
    for (const l of [
      { version: "1.0.0", commit: "abc", sourceSha256: "two" },
      { version: "1.0.0", commit: "abc", sourceSha256: null },
      undefined,
    ])
      expect(other(l)).toThrow(ConfirmLethalMismatchError);
    // The version and the commit are only named: a later commit that changed only docs is the same LethAL.
    expect(other({ version: "1.0.1", sourceSha256: "one" })()).toBe(provenKey);
  });
  test("an empty proven list refuses every input", () => {
    expect(() => provenConfiguration(facts(), ["28.4"], [])).toThrow(
      HybridUnprovenConfigurationError,
    );
  });
  test("BC's build: another build is another configuration; none or two refuse by name", () => {
    expect(run(facts(), ["29.0"])).toThrow(HybridUnprovenConfigurationError);
    expect(() => provenConfiguration(facts(), undefined, [provenKey])).toThrow(
      HybridFactNotRecordedError,
    );
    expect(run(facts(), [])).toThrow(HybridFactNotRecordedError);
    expect(run(facts(), ["28.4", "28.5"])).toThrow(HybridFactNotRecordedError);
  });
  test("a different binary, setting or dependency set is another configuration", () => {
    for (const f of [
      alt("v3", "binarySha256", "other"),
      alt("v3", "v3Settings", { noClient: true, v3CarryWalkOff: true }),
      alt("v3", "dependencySourceSha256", "dep2"),
    ]) {
      expect(run(f)).toThrow(HybridUnprovenConfigurationError);
    }
  });
  test("configurationKey ignores setting order", () => {
    const a = {
      binarySha256: "b",
      v3Settings: { x: true, y: "1" },
      v3DependencySourceSha256: "d",
      bcPlatformBuild: "p",
    };
    expect(configurationKey(a)).toBe(configurationKey({ ...a, v3Settings: { y: "1", x: true } }));
  });
  test("backends", () => {
    expect(run(alt("bc", "backend", "al-runner-v3"))).toThrow(HybridBackendNotBcdevError);
    expect(run(alt("v3", "backend", "bcdev"))).toThrow(HybridInputNotV3Error);
  });
  test("R1: partial input and duplicate keys", () => {
    expect(run(alt("v3", "partialReason", "time budget"))).toThrow(HybridInputPartialError);
    expect(run(alt("v3", "duplicateKeys", ["k"]))).toThrow(HybridDuplicateKeyError);
  });
  test("R2: scope (confirm's check) and the test source", () => {
    expect(run(alt("bc", "scope", { ...scope, operators: ["lethal.flip"] }))).toThrow(
      ConfirmFlagsMismatchError,
    );
    expect(run(alt("bc", "testSourceSha256", "t2"))).toThrow(HybridTestSourceMismatchError);
    expect(run(alt("v3", "testSourceSha256", undefined))).toThrow(HybridFactNotRecordedError);
    expect(run(alt("bc", "testSourceSha256", undefined))).toThrow(HybridFactNotRecordedError);
  });
  test("R2 (PR-558, N9): the published test app's source set must be recorded and equal to v3's", () => {
    expect(run(alt("bc", "publishedTestAlSetSha256", "other"))).toThrow(
      HybridPublishedTestSourceMismatchError,
    );
    expect(run(alt("bc", "publishedTestAlSetSha256", undefined))).toThrow(
      HybridFactNotRecordedError,
    );
    expect(run(alt("v3", "testAlSetSha256", undefined))).toThrow(HybridFactNotRecordedError);
  });
  test("R2 (build review S6): the numbering digest must be recorded on both sides and equal", () => {
    expect(run(alt("bc", "numberingDigest", "other"))).toThrow(HybridNumberingMismatchError);
    expect(run(alt("v3", "numberingDigest", undefined))).toThrow(HybridFactNotRecordedError);
    expect(run(alt("bc", "numberingDigest", undefined))).toThrow(HybridFactNotRecordedError);
  });
  test("R4: coverage modes on both sides", () => {
    expect(run(alt("v3", "coverageMode", "none"))).toThrow(HybridCoverageModeError);
    expect(run(alt("v3", "coverageMode", undefined))).toThrow(HybridFactNotRecordedError);
    for (const m of ["none", "line", "client-fenced"]) {
      expect(run(alt("bc", "coverageMode", m))).toThrow(HybridCoverageModeError);
    }
    expect(run(alt("bc", "coverageMode", "procedure"))()).toBe(provenKey);
  });
  test("R5: GuiAllowed must match", () => {
    expect(run(alt("v3", "guiAllowed", true))).toThrow(HybridSessionKindError);
    expect(run(alt("v3", "guiAllowed", undefined))).toThrow(HybridFactNotRecordedError);
    // R1411: the advised setting can be unusable; the message says when, and what still works.
    expect(run(alt("v3", "guiAllowed", true))).toThrow(
      /Set alRunnerV3\.noClient .*cannot be used where al-runner refuses .*#10683.*--confirm-from/,
    );
  });
  test("R6: reach pruning refuses; unrecorded settings, test list or passed list refuse", () => {
    expect(run(alt("v3", "v3Settings", { v3ReachPrune: true }))).toThrow(HybridReachPruneError);
    for (const k of [
      "v3Settings",
      "testsInScope",
      "baselinePassed",
      "binarySha256",
      "dependencySourceSha256",
    ]) {
      expect(run(alt("v3", k, undefined))).toThrow(HybridFactNotRecordedError);
    }
  });
});

describe("checkBatchTests (R7)", () => {
  test("equal sets pass in any order; a test on one side only refuses", () => {
    checkBatchTests([A, B], [B, A]);
    expect(() => checkBatchTests([A, B], [A])).toThrow(HybridTestSetMismatchError);
    expect(() => checkBatchTests([A], [A, UI])).toThrow(HybridTestSetMismatchError);
  });
});
