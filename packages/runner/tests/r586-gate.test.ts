// R586 T19 (the itest half): leg T's `held` rule (r4 I-3) and the update-gate outcome (r3 F6).
import { afterAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import { type MutantManifestEntry, writeInstrumentedProject } from "@lethal/schemata";
import {
  CDO_ALPACKAGES,
  CDO_COMMIT,
  CDO_FINGERPRINT,
  CDO_SLICE_SHA256,
  V3LegEnvironment,
  V3LegFailure,
  V3LegHeld,
  V3_GATE_LEGS,
  cdoCheckoutRefusal,
  classifyLegC,
  classifyLegT,
  classifyXb,
  dirtyFromStatus,
  failsClosedRefusal,
  formatLegTRow,
  gateOutcome,
  judgeLegT,
  knownDifferenceKeys,
  knownDifferencesRefusal,
  legOutcomeOfError,
  xbHeldFirst,
  xdBaselineLine,
  xdFailure,
} from "../itest/al-runner-v3-gate";
import {
  R14_MOVED_KEY,
  TABLES_KNOWN_DIFFERENCES,
  bridgeR14MovedKey,
} from "../itest/al-runner-v3-tables-known";
import { type NormalizedMutant, compareMutants } from "../itest/mutant-equality";
import { AlRunnerCoverageFrameError } from "../src/al-runner-coverage";
import {
  AlRunnerV3CoverageJoinError,
  buildSleepIndex,
  sleepCallLines,
} from "../src/al-runner-v3-sleep";
import {
  BASELINE_TIMEOUT_DEFAULT,
  MIN_MUTANT_BUDGET_MS,
  generateMutationSet,
  identityOrdinalsOf,
  operatorTiers,
} from "../src/orchestrator";
import { removeScratchDir } from "./helpers/scratch";

describe("the D legs' CDO checkout guard (lane ruling 2026-10-21)", () => {
  const ok = {
    head: `${CDO_COMMIT}0123456789abcdef0123456789abcdef`,
    porcelain: "",
    fingerprint: `${CDO_FINGERPRINT}acb96562a01478cced5cf3295919f0a60c1d6dd18a702004`,
    sliceSha256: CDO_SLICE_SHA256,
    alpackages: CDO_ALPACKAGES.map(([name, sha256]) => ({ name, sha256 })),
  };
  test("M14: another slice file (by hash) is refused by name", () => {
    expect(cdoCheckoutRefusal({ ...ok, sliceSha256: "0".repeat(64) })).toMatch(
      /al-runner-v3-cdo-checkout-refused: the slice's mutated file/,
    );
  });
  test("M14: a Test/.alpackages file changed, missing, added, or the folder empty, is refused", () => {
    const [first, ...rest] = ok.alpackages;
    expect(first).toBeDefined();
    const changed = [{ name: first?.name ?? "", sha256: "1".repeat(64) }, ...rest];
    expect(cdoCheckoutRefusal({ ...ok, alpackages: changed })).toMatch(/Test\/\.alpackages/);
    expect(cdoCheckoutRefusal({ ...ok, alpackages: rest })).toMatch(/Test\/\.alpackages/);
    expect(
      cdoCheckoutRefusal({
        ...ok,
        alpackages: [...ok.alpackages, { name: "X.app", sha256: "2".repeat(64) }],
      }),
    ).toMatch(/Test\/\.alpackages/);
    expect(cdoCheckoutRefusal({ ...ok, alpackages: [] })).toMatch(/Test\/\.alpackages/);
  });
  test("M14: the pinned dependency list is the measured 17 apps", () => {
    expect(CDO_ALPACKAGES.length).toBe(17);
  });
  test("the measurement checkout (5f2a71d, clean, aa47c61c1fcbb7e3) is accepted", () => {
    expect(cdoCheckoutRefusal(ok)).toBeUndefined();
  });
  test("another commit is refused by name", () => {
    expect(cdoCheckoutRefusal({ ...ok, head: "c895a7d0000" })).toMatch(
      /al-runner-v3-cdo-checkout-refused: HEAD c895a7d0000, pre-committed 5f2a71d/,
    );
  });
  test("a dirty checkout is refused by name", () => {
    expect(cdoCheckoutRefusal({ ...ok, porcelain: " M Cloud/app.json\n" })).toMatch(
      /al-runner-v3-cdo-checkout-refused: not clean/,
    );
  });
  test("another corpus fingerprint is refused by name", () => {
    expect(cdoCheckoutRefusal({ ...ok, fingerprint: "0000000000000000ffff" })).toMatch(
      /al-runner-v3-cdo-checkout-refused: corpus fingerprint 0000000000000000, pre-committed aa47c61c1fcbb7e3/,
    );
  });
});

const row = (
  key: string,
  verdict: string,
  killingTest: string | null = null,
): NormalizedMutant => ({
  key,
  verdict,
  killingTest,
  coverageFiltered: verdict === "no-coverage",
  errorClass: null,
});

// BC: K1 killed by DoubleInsert; v3 (own): K1 survived (#5603, a known row). K2 equal everywhere.
const bc = [row("K1", "killed", "DoubleInsert"), row("K2", "killed", "T2"), row("K3", "survived")];
const own = [row("K1", "survived"), row("K2", "killed", "T2"), row("K3", "survived")];

describe("leg T: held only for a known row moving to its BC verdict", () => {
  test("the known differences are the BC-vs-own rows", () => {
    expect([...knownDifferenceKeys(bc, own)]).toEqual(["K1"]);
  });
  test("no difference is a pass", () => {
    expect(classifyLegT(own, own, bc).outcome).toBe("pass");
  });
  test("a #5603 fix turning the known survivor into BC's kill is held, never gate-fail", () => {
    const now = [
      row("K1", "killed", "DoubleInsert"),
      row("K2", "killed", "T2"),
      row("K3", "survived"),
    ];
    expect(classifyLegT(own, now, bc).outcome).toBe("held");
  });
  test("a known row moving to a NON-BC verdict, or another killing test, is gate-fail", () => {
    expect(
      classifyLegT(
        own,
        [row("K1", "no-coverage"), own[1] as NormalizedMutant, own[2] as NormalizedMutant],
        bc,
      ).outcome,
    ).toBe("gate-fail");
    expect(
      classifyLegT(
        own,
        [row("K1", "killed", "Other"), own[1] as NormalizedMutant, own[2] as NormalizedMutant],
        bc,
      ).outcome,
    ).toBe("gate-fail");
  });
  test("an UNLISTED row's difference is gate-fail, even beside a held one", () => {
    const now = [row("K1", "killed", "DoubleInsert"), row("K2", "survived"), row("K3", "survived")];
    expect(classifyLegT(own, now, bc).outcome).toBe("gate-fail");
  });
  test("a missing or an extra row is gate-fail", () => {
    expect(classifyLegT(own, own.slice(0, 2), bc).outcome).toBe("gate-fail");
    expect(classifyLegT(own, [...own, row("K9", "killed", "X")], bc).outcome).toBe("gate-fail");
  });
});

describe("R639 r9 §7: leg T's narrow held for a named refusal", () => {
  const err = (key: string, errorClass: string, killingTest: string | null = null) => ({
    ...row(key, "error", killingTest),
    errorClass,
  });
  const k2 = own[1] as NormalizedMutant;
  const k3 = own[2] as NormalizedMutant;
  test("T1: a known row going survived -> error/runner-refused is held, as a structured row and its one line", () => {
    const t = classifyLegT(own, [err("K1", "runner-refused"), k2, k3], bc);
    expect(t.outcome).toBe("held");
    expect(t.rows).toEqual([
      {
        key: "K1",
        kind: "held-refusal",
        known: true,
        own: own[0],
        now: err("K1", "runner-refused"),
      },
    ]);
    expect(t.rows.map((r) => formatLegTRow(r, "M0157"))).toEqual([
      "T: held: M0157 K1: survived/-/- -> error/runner-refused/- (a named refusal: v3 notRun or LethAL §6; not BC's verdict; re-pre-commit)",
    ]);
  });
  test("T2: an UNKNOWN row going to error/runner-refused is gate-fail", () => {
    expect(
      classifyLegT(own, [own[0] as NormalizedMutant, err("K2", "runner-refused"), k3], bc).outcome,
    ).toBe("gate-fail");
  });
  test("T3: a known row going to an error of another class, or a refusal with a killing test, is gate-fail", () => {
    expect(classifyLegT(own, [err("K1", "other"), k2, k3], bc).outcome).toBe("gate-fail");
    expect(classifyLegT(own, [err("K1", "runner-refused", "T"), k2, k3], bc).outcome).toBe(
      "gate-fail",
    );
  });
  test("T4 (I2): a known row whose ONLY difference from BC is its killing test, moving to error/runner-refused, is gate-fail", () => {
    const bc4 = [row("K4", "killed", "A")];
    const own4 = [row("K4", "killed", "B")];
    expect(classifyLegT(own4, [err("K4", "runner-refused")], bc4).outcome).toBe("gate-fail");
  });
  test("T5: a known row moving to error/runner-test-error (K1(a)'s class) is gate-fail", () => {
    expect(classifyLegT(own, [err("K1", "runner-test-error"), k2, k3], bc).outcome).toBe(
      "gate-fail",
    );
  });
});

describe("R647 r10 (a): judgeLegT classifies, compares and prints first, then judges in order", () => {
  const err = (key: string, errorClass: string, killingTest: string | null = null) => ({
    ...row(key, "error", killingTest),
    errorClass,
  });
  const k2 = own[1] as NormalizedMutant;
  const k3 = own[2] as NormalizedMutant;
  const heldNow = [err("K1", "runner-refused"), k2, k3];
  const codes = new Map([
    ["K1", "M0157"],
    ["K2", "M0002"],
    ["K3", "M0003"],
  ]);
  const judge = (
    now: readonly NormalizedMutant[],
    o: Partial<Parameters<typeof judgeLegT>[0]> = {},
    before: readonly NormalizedMutant[] = own,
  ) =>
    judgeLegT({
      classification: classifyLegT(before, now, bc),
      compare: compareMutants(before, now, { sameScheme: true }),
      own: before,
      now,
      counts: { killed: 318, survived: 64, noCoverage: 68 },
      total: 450,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes,
      ...o,
    });
  const heldLine =
    "T: held: M0157 K1: survived/-/- -> error/runner-refused/- (a named refusal: v3 notRun or LethAL §6; not BC's verdict; re-pre-commit)";
  // PR-209: the own baseline's counts are 318 / 64 / 68 over 450 (`LEG_T_OWN_COUNTS`; R975's 298 / 54 / 66 over 418 before).
  test("T-a1: held rows, the compare on that key only, counts 318 / 63 / 68: held (no count check)", () => {
    const j = judge(heldNow, { counts: { killed: 318, survived: 63, noCoverage: 68 } });
    expect(j.outcome).toBe("held");
    expect(j.lines).toEqual([heldLine]);
  });
  test("T-a2: pass rows, empty compare, counts 318 / 63 / 68: gate-fail", () => {
    const j = judge(own, { counts: { killed: 318, survived: 63, noCoverage: 68 } });
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/318 \/ 63 \/ 68.*pre-committed 318 \/ 64 \/ 68 over 450/);
  });
  test("T-a3: pass rows, empty compare, counts 318 / 64 / 68 over 450: pass", () => {
    expect(judge(own).outcome).toBe("pass");
    expect(judge(own, { total: 449 }).outcome).toBe("gate-fail");
  });
  test("T-a5: held rows with Sleep index 1 + 0 are gate-fail; with 0 + 0 held", () => {
    expect(judge(heldNow, { sleepIndex: { target: 1, test: 0 } }).outcome).toBe("gate-fail");
    expect(judge(heldNow, { sleepIndex: undefined }).outcome).toBe("gate-fail");
    expect(judge(heldNow, { sleepIndex: { target: 0, test: 0 } }).outcome).toBe("held");
  });
  test("T-a6: held rows with unsupportedTests 2 are gate-fail; with 3 held", () => {
    expect(judge(heldNow, { unsupportedTests: 2 }).outcome).toBe("gate-fail");
    expect(judge(heldNow, { unsupportedTests: 3 }).outcome).toBe("held");
  });
  test("T-a7: one held row and one gate-fail row: gate-fail", () => {
    const j = judge([err("K1", "runner-refused"), row("K2", "survived"), k3]);
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/1 gate-fail row/);
  });
  test("I1: a gate-fail classification with an EMPTY compare (a twin group) is gate-fail by the judge's own branch", () => {
    const twins = [row("K", "survived"), row("K", "survived")];
    expect(compareMutants(twins, twins, { sameScheme: true }).differences).toEqual([]);
    const j = judge(twins, {}, twins);
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/gate-fail row/);
  });
  test("T-a8 (M1): held rows with a knownDifferencesRefusal are gate-fail; with undefined held", () => {
    const j = judge(heldNow, { knownRefusal: "not the pinned 52" });
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/not the pinned 52/);
    expect(judge(heldNow, { knownRefusal: undefined }).outcome).toBe("held");
  });
  const sha = (m: NormalizedMutant, h: string): NormalizedMutant => ({
    ...m,
    mutatedTextSha256: h,
  });
  const ownSha = [sha(own[0] as NormalizedMutant, "a"), sha(k2, "b"), sha(k3, "c")];
  test("T-a9 (I1): pass rows but one text-only compare difference: gate-fail", () => {
    const now = [sha(own[0] as NormalizedMutant, "a"), sha(k2, "B"), sha(k3, "c")];
    const j = judge(now, {}, ownSha);
    expect(classifyLegT(ownSha, now, bc).outcome).toBe("pass");
    expect(j.outcome).toBe("gate-fail");
  });
  test("T-a10 (I1): held on K1, but the compare differs on K1 and K2: gate-fail", () => {
    const now = [sha(err("K1", "runner-refused"), "a"), sha(k2, "B"), sha(k3, "c")];
    expect(classifyLegT(ownSha, now, bc).outcome).toBe("held");
    const j = judge(now, {}, ownSha);
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/K2/);
  });
  test("T-a12 (R650): held rows, own baseline has hashes, one run row bare: gate-fail naming R556's refusal", () => {
    const now = [sha(err("K1", "runner-refused"), "a"), k2, sha(k3, "c")];
    expect(classifyLegT(ownSha, now, bc).outcome).toBe("held");
    // The compare alone counts the bare row unverified, not a difference.
    expect(compareMutants(ownSha, now, { sameScheme: true }).differences.length).toBe(1);
    const j = judge(now, {}, ownSha);
    expect(j.outcome).toBe("gate-fail");
    expect(j.failure).toMatch(/1 mutant\(s\) of this run have no mutated-text hash.*first K2/);
    expect(j.failure).toMatch(/text check would switch itself off/);
  });
  test("T-a13 (R650): the same held rows with every hash present: held", () => {
    const now = [sha(err("K1", "runner-refused"), "a"), sha(k2, "b"), sha(k3, "c")];
    expect(judge(now, {}, ownSha).outcome).toBe("held");
  });
  test("T-a14 (R650, R556's own rule): no hashes in the own baseline nor the run: held", () => {
    expect(judge(heldNow).outcome).toBe("held");
  });
  test("T-a11 (I3): a failing step 2 (unsupportedTests 0) still returns every row line of step 0", () => {
    const j = judge(heldNow, { unsupportedTests: 0 });
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines).toEqual([heldLine]);
  });
});

describe("R647 r10 (b): leg T's row lines, one format", () => {
  const err = (key: string, errorClass: string) => ({ ...row(key, "error"), errorClass });
  const k2 = own[1] as NormalizedMutant;
  const k3 = own[2] as NormalizedMutant;
  const lines = (now: readonly NormalizedMutant[], before: readonly NormalizedMutant[] = own) =>
    judgeLegT({
      classification: classifyLegT(before, now, bc),
      compare: compareMutants(before, now, { sameScheme: true }),
      own: before,
      now,
      counts: { killed: 298, survived: 54, noCoverage: 66 },
      total: 418,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes: new Map([
        ["K1", "M0157"],
        ["K2", "M0002"],
      ]),
    }).lines;
  test("T-b1: held-bc, held-refusal and a known-key gate-fail each give the exact line", () => {
    expect(lines([row("K1", "killed", "DoubleInsert"), k2, k3])).toEqual([
      "T: held: M0157 K1: survived/-/- -> killed/-/DoubleInsert (the BC verdict, a known difference)",
    ]);
    expect(lines([err("K1", "runner-refused"), k2, k3])).toEqual([
      "T: held: M0157 K1: survived/-/- -> error/runner-refused/- (a named refusal: v3 notRun or LethAL §6; not BC's verdict; re-pre-commit)",
    ]);
    expect(lines([err("K1", "other"), k2, k3])).toEqual([
      "T: gate-fail: M0157 K1: survived/-/- -> error/other/- (a known row, but not to its BC verdict)",
    ]);
    expect(lines([own[0] as NormalizedMutant, row("K2", "survived"), k3])).toEqual([
      "T: gate-fail: M0002 K2: killed/-/T2 -> survived/-/-",
    ]);
  });
  test("T-b2: a missing row prints absent (code -), and a text-only compare difference its own line", () => {
    expect(lines(own.slice(0, 2))).toEqual(["T: gate-fail: - K3: survived/-/- -> absent"]);
    const before = own.map((m) => ({ ...m, mutatedTextSha256: m.key }));
    const now = before.map((m) => (m.key === "K2" ? { ...m, mutatedTextSha256: "other" } : m));
    expect(lines(now, before)).toEqual([
      "T: gate-fail: M0002 K2: mutant K2: mutated text differs under an unchanged key",
    ]);
  });
  test("T-b3: pass prints no row line", () => {
    expect(lines(own)).toEqual([]);
  });
  test("T-b4: 60 differing rows are 60 receipt lines, none cut", () => {
    const keys = Array.from({ length: 60 }, (_, i) => `R${i}`);
    const o = keys.map((k) => row(k, "survived"));
    const n = keys.map((k) => row(k, "killed", "SomeTest"));
    const j = judgeLegT({
      classification: classifyLegT(o, n, o),
      compare: compareMutants(o, n, { sameScheme: true }),
      own: o,
      now: n,
      counts: { killed: 298, survived: 54, noCoverage: 66 },
      total: 418,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes: new Map(),
    });
    expect(j.lines.length).toBe(60);
    for (const [i, l] of j.lines.entries())
      expect(l).toBe(`T: gate-fail: - R${i}: survived/-/- -> killed/-/SomeTest`);
  });
});

describe("R647 r10 (c): X (d)'s baseline reason line and X (b)'s early receipt line", () => {
  const what = "X (d): M0001 lethal.empty-block no-coverage";
  test("X-c1: present and not pass: the not-green text is added", () => {
    expect(
      xdFailure(what, { outcome: "timeout", failureMessage: "Test exceeded 120s timeout." }),
    ).toBe(
      `${what}; X (d): SleeperDoubles is not green at baseline (timeout: Test exceeded 120s timeout.): the Sleep rule was not exercised; gate-fail`,
    );
  });
  test("X-c1: SleeperDoubles pass (baselineGreen false from another test): no text", () => {
    expect(xdFailure(what, { outcome: "pass" })).toBe(what);
  });
  test("X-c1: the verdict absent: no text, and the source line prints absent", () => {
    expect(xdFailure(what, undefined)).toBe(what);
    expect(xdBaselineLine(undefined)).toBe("X (d): SleeperDoubles baseline-batch-finished: absent");
    expect(xdBaselineLine({ outcome: "timeout", failureMessage: "m" })).toBe(
      "X (d): SleeperDoubles baseline-batch-finished: timeout: m",
    );
  });
  test("X-b1 (M5): the X (b) held line is in the receipt even when (d) then gate-fails", async () => {
    const got: string[] = [];
    const run = xbHeldFirst(
      ["X (b): exit 3: v3 now refuses"],
      (l) => got.push(l),
      async () => {
        throw new V3LegFailure("X (d): M0001 no-coverage");
      },
    );
    await expect(run).rejects.toBeInstanceOf(V3LegFailure);
    expect(got).toEqual(["X: X (b): exit 3: v3 now refuses"]);
  });
  test("X-b1: with nothing else failing, a held X (b) still makes the leg held", async () => {
    const got: string[] = [];
    await expect(
      xbHeldFirst(
        ["X (b): held"],
        (l) => got.push(l),
        async () => {},
      ),
    ).rejects.toBeInstanceOf(V3LegHeld);
    await expect(
      xbHeldFirst(
        [],
        (l) => got.push(l),
        async () => {},
      ),
    ).resolves.toBeUndefined();
  });
});

describe("R649 r11 (e): X (d)'s Sleeper sleeps 5 s and moves no line", () => {
  const PROBE = join(import.meta.dir, "../../../scripts/r586-probe");
  const SLEEPER = join(PROBE, "extras", "ProbeSleeper.Codeunit.al");
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) removeScratchDir(d);
  });

  test("X-r11a: one Sleep, on line 12, of 5000 ms, under both budgets", async () => {
    await initParser();
    const src = await readFile(SLEEPER, "utf8");
    expect(sleepCallLines(src)).toEqual([12]);
    const ms = Number(/^\s*Sleep\((\d+)\);$/.exec(src.split("\n")[11]?.trimEnd() ?? "")?.[1]);
    // The budgets first, so a revert to 600000 reaches them too.
    expect(ms).toBeLessThan(BASELINE_TIMEOUT_DEFAULT);
    expect(ms).toBeLessThan(MIN_MUTANT_BUDGET_MS);
    expect(ms).toBe(5000);
  });

  test("X-r11c: legXSleep's scratch dirs instrument to one Sleep on line 18 and an index of 1 + 5", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "lethal-r649-xd-"));
    dirs.push(scratch);
    // The same scratch dirs `legXSleep` (al-runner-v3.itest.ts) builds.
    const app = join(scratch, "probe-app");
    const tests = join(scratch, "probe-tests");
    await cp(join(PROBE, "probe-app"), app, { recursive: true });
    await cp(join(PROBE, "probe-tests"), tests, { recursive: true });
    await cp(SLEEPER, join(app, "src", "ProbeSleeper.Codeunit.al"));
    await cp(
      join(PROBE, "extras", "ProbeSleep.Codeunit.al"),
      join(tests, "src", "ProbeSleep.Codeunit.al"),
    );
    await rm(join(app, "src", "ProbePair.Codeunit.al"));
    await rm(join(tests, "src", "ProbeCoverage.Codeunit.al"));
    await rm(join(tests, "src", "ProbePermissions.Codeunit.al"));
    const out = join(scratch, "active");
    const set = await generateMutationSet(app, { only: ["src/ProbeSleeper.Codeunit.al"] });
    await writeInstrumentedProject({
      targetDir: out,
      files: set.files,
      identityOrdinals: identityOrdinalsOf(set),
      selectorIds: { selectorId: 50649, controlId: 50648, tableId: 50647 },
      artifactId: "0123456789abcdef0123456789abcdef",
      targetAppId: "00000000-0000-0000-0000-000000000000",
      operatorTiers,
    });
    const manifest = JSON.parse(await readFile(join(out, "mutant-manifest.json"), "utf8")) as
      | MutantManifestEntry[]
      | { mutants: MutantManifestEntry[] };
    const entries = Array.isArray(manifest) ? manifest : manifest.mutants;
    // r5's operator-to-code map.
    expect(entries.map((e) => [e.mutantId, e.operatorName])).toEqual([
      ["M0001", "lethal.empty-block"],
      ["M0002", "lethal.void-method-call"],
      ["M0003", "lethal.remove-assignment"],
      ["M0004", "lethal.shift-integer"],
      ["M0005", "lethal.return-value"],
    ]);
    const files = (await readdir(out, { recursive: true })).filter((f) =>
      f.endsWith("ProbeSleeper.Codeunit.al"),
    );
    expect(files).toHaveLength(1);
    const inst = (await readFile(join(out, files[0] ?? ""), "utf8")).split("\n");
    const sleeps = sleepCallLines(inst.join("\n"));
    // R827: the body's empty-block is one guard and each statement is its own chain, so the one
    // Sleep sits in the original (`else`) arm of M0002's chain. It used to be copied into each of
    // four body-chain arms (lines 25, 31, 37, 43; arms M0003, M0005, M0004, else).
    expect(sleeps).toEqual([18]);
    // The Sleep's chain opens three lines above it: `... Active('M0002') then begin`, the marker
    // line, `end else begin`, `Sleep`.
    // (`inst` is 0-based, a line number 1-based.)
    expect(inst[(sleeps[0] ?? 0) - 4]).toContain("Active('M0002')");
    expect(inst[(sleeps[0] ?? 0) - 2]?.trim()).toBe("end else begin");
    // The leg's check through `sleepIndexSize()`. Its target side, `active/`, also holds probe-app's
    // uninstrumented files; none has a Sleep, so `out` alone gives the same count.
    for (const f of await readdir(join(app, "src")))
      if (f !== "ProbeSleeper.Codeunit.al")
        expect(sleepCallLines(await readFile(join(app, "src", f), "utf8")), f).toEqual([]);
    expect((await buildSleepIndex(out, tests)).sizes).toEqual({ target: 1, test: 5 });
  }, 60_000);
});

describe("the update-gate outcome", () => {
  const all = (v: "pass" | "held" | "gate-fail" | "infra-fail") =>
    Object.fromEntries(V3_GATE_LEGS.map((l) => [l, v])) as Record<string, typeof v>;
  test("pass needs EVERY leg of the exact set", () => {
    expect(gateOutcome(all("pass"))).toBe("pass");
    const { D1c: _dropped, ...missing } = all("pass");
    expect(gateOutcome(missing)).toBe("infra-fail");
  });
  test("gate-fail wins; held only when nothing failed", () => {
    expect(gateOutcome({ ...all("pass"), T: "held" })).toBe("held");
    expect(gateOutcome({ ...all("pass"), T: "held", S1: "gate-fail" })).toBe("gate-fail");
    expect(gateOutcome({ ...all("pass"), C: "infra-fail" })).toBe("infra-fail");
  });
  test("RC-2: C held plus T held is held", () => {
    expect(gateOutcome({ ...all("pass"), C: "held", T: "held" })).toBe("held");
  });
});

describe("RC-2 (I-2): leg C, a fixed defect is held, never a blacklisting", () => {
  const DEFECTS = ["dup", "sleep"];
  const f = (fact: string, verdict: string) => ({
    fact,
    kind: DEFECTS.includes(fact) ? ("defect" as const) : ("contract" as const),
    verdict,
  });
  const asMeasured = [
    f("version", "matches"),
    f("dup", "defect-present"),
    f("sleep", "defect-present"),
  ];
  test("everything as pre-committed is a pass", () => {
    expect(classifyLegC(asMeasured, DEFECTS, 3).outcome).toBe("pass");
  });
  test("R612 (r3 §2): a warn fact diverged is a pass plus the moved line; R1000: unkept is gate-fail, unmeasurable infra-fail", () => {
    const r = classifyLegC(
      [...asMeasured, { fact: "w", verdict: "diverged", measured: "commit: MOVED x" }],
      DEFECTS,
      4,
      ["w"],
    );
    expect(r.outcome).toBe("pass");
    expect(r.lines).toEqual([
      "al-runner-v3-serve-keep-reason-moved: w: diverged (measured commit: MOVED x)",
    ]);
    const u = classifyLegC(
      [...asMeasured, { fact: "w", verdict: "unkept", measured: "commit: UNKEPT x" }],
      DEFECTS,
      4,
      ["w"],
    );
    expect(u.outcome).toBe("gate-fail");
    expect(u.lines.join("\n")).toMatch(/^gate-fail: w: unkept .*R1000.*UNKEPT x/);
    const m = classifyLegC(
      [...asMeasured, { fact: "w", verdict: "unmeasurable", measured: "no row" }],
      DEFECTS,
      4,
      ["w"],
    );
    expect(m.outcome).toBe("infra-fail");
    expect(m.lines).toEqual(["infra-fail: w: unmeasurable (measured no row)"]);
    expect(
      classifyLegC([...asMeasured, { fact: "w", verdict: "matches" }], DEFECTS, 4, ["w"]),
    ).toEqual({ outcome: "pass", lines: [] });
  });
  test("one defect fact moving defect-present -> gone is held", () => {
    const r = classifyLegC(
      [asMeasured[0], f("dup", "gone"), asMeasured[2]].flatMap((x) => (x === undefined ? [] : [x])),
      DEFECTS,
      3,
    );
    expect(r.outcome).toBe("held");
    expect(r.lines.join("\n")).toMatch(/held: dup: defect-present -> gone/);
  });
  test("a contract fact diverged is gate-fail, even beside a gone defect", () => {
    expect(
      classifyLegC(
        [f("version", "diverged"), f("dup", "gone"), f("sleep", "defect-present")],
        DEFECTS,
        3,
      ).outcome,
    ).toBe("gate-fail");
  });
  test("a defect fact diverged is gate-fail", () => {
    expect(
      classifyLegC(
        [f("version", "matches"), f("dup", "diverged"), f("sleep", "defect-present")],
        DEFECTS,
        3,
      ).outcome,
    ).toBe("gate-fail");
  });
  test("an unmeasurable fact is infra-fail; another fact count is gate-fail", () => {
    expect(
      classifyLegC(
        [f("version", "unmeasurable"), f("dup", "defect-present"), f("sleep", "defect-present")],
        DEFECTS,
        3,
      ).outcome,
    ).toBe("infra-fail");
    expect(classifyLegC(asMeasured.slice(0, 2), DEFECTS, 3).outcome).toBe("gate-fail");
  });
  test("R633 I1: every non-passing line carries what v3 returned (measured), so the receipt shows it", () => {
    const m = (fact: string, verdict: string, measured: string) => ({
      ...f(fact, verdict),
      measured,
    });
    const r = classifyLegC(
      [
        m("version", "diverged", "exit 7 HttpGet failed"),
        m("dup", "gone", "row pass"),
        m("sleep", "unmeasurable", "no document"),
      ],
      DEFECTS,
      3,
    );
    const text = r.lines.join("\n");
    expect(text).toMatch(/gate-fail: version: diverged.*measured exit 7 HttpGet failed/);
    expect(text).toMatch(/held: dup: .*measured row pass/);
    expect(text).toMatch(/infra-fail: sleep: unmeasurable.*measured no document/);
  });
});

describe("RC-2 (I-2): X (b) moving with #5602's fix is held", () => {
  const xb = (o: Partial<Parameters<typeof classifyXb>[0]>) =>
    classifyXb({ exitCode: 7, passed: 1, notRun: 1, parsed: true, compileError: false, ...o });
  test("as measured (exit 7, 1 pass, 1 not run) is a pass", () => {
    expect(xb({})).toBe("pass");
  });
  test("F3: v3 refusing the broken target with its parsed compile diagnostic (AL0118) is held", () => {
    expect(xb({ exitCode: 1, passed: 0, notRun: 0, compileError: true })).toBe("held");
  });
  test("F3: a crash is never held: a panic, a signal, unparseable output, or no compile diagnostic", () => {
    expect(xb({ exitCode: 101, passed: 0, notRun: 0, compileError: false })).toBe("gate-fail");
    expect(xb({ exitCode: -1, passed: 0, notRun: 0, compileError: true })).toBe("gate-fail");
    expect(xb({ exitCode: 1, passed: 0, notRun: 0, parsed: false, compileError: true })).toBe(
      "gate-fail",
    );
    expect(xb({ exitCode: 1, passed: 0, notRun: 0, compileError: false })).toBe("gate-fail");
  });
  test("anything else is gate-fail (a pass that should not be, or exit 0)", () => {
    expect(xb({ exitCode: 0, passed: 2, notRun: 0 })).toBe("gate-fail");
    expect(xb({ exitCode: 7, passed: 2, notRun: 0 })).toBe("gate-fail");
    expect(xb({ exitCode: 0, passed: 0, notRun: 0, compileError: true })).toBe("gate-fail");
  });
});

describe("RC-4 (M5): leg T's known set is pinned by key and transition", () => {
  const pinned = [["K1", "killed", "survived", "DoubleInsert", null]] as const;
  test("the measured set equal to the pinned one: no refusal", () => {
    expect(knownDifferencesRefusal(bc, own, pinned)).toBeUndefined();
  });
  test("the same COUNT with another key is refused", () => {
    const bc2 = [
      row("K1", "killed", "DoubleInsert"),
      row("K2", "killed", "T2"),
      row("K3", "killed", "T3"),
    ];
    const own2 = [
      row("K1", "killed", "DoubleInsert"),
      row("K2", "killed", "T2"),
      row("K3", "survived"),
    ];
    expect(knownDifferencesRefusal(bc2, own2, pinned)).toMatch(/K3/);
  });
  test("the same key with another transition is refused", () => {
    const own3 = [row("K1", "no-coverage"), row("K2", "killed", "T2"), row("K3", "survived")];
    expect(knownDifferencesRefusal(bc, own3, pinned)).toMatch(/K1/);
  });
  test("the committed table holds exactly 58 distinct keys (52 + R975's 6)", () => {
    expect(new Set(TABLES_KNOWN_DIFFERENCES.map((d) => d[0])).size).toBe(58);
  });
});

describe("R14: leg T reads BC's tables baseline through exactly one named key move", () => {
  const { from, to } = R14_MOVED_KEY;
  const entries = async (name: string): Promise<NormalizedMutant[]> =>
    JSON.parse(await readFile(join(import.meta.dir, "..", "itest", name), "utf8")).entries;
  const rename = (rows: readonly NormalizedMutant[], a: string, b: string) =>
    rows.map((r) => (r.key === a ? { ...r, key: b } : r));
  /** BC's committed rows, and v3's as a run under the new parser gives them. */
  const load = async () => ({
    bcRows: await entries("tables.baseline.json"),
    v3: rename(await entries("al-runner-v3.tables.baseline.json"), from, to),
  });
  const refusal = (bcRows: readonly NormalizedMutant[], v3: readonly NormalizedMutant[]) =>
    knownDifferencesRefusal(bridgeR14MovedKey(bcRows, v3), v3, TABLES_KNOWN_DIFFERENCES);

  test("the one move: the differences are the pinned 58, and only the key changes", async () => {
    const { bcRows, v3 } = await load();
    expect(knownDifferencesRefusal(bcRows, v3, TABLES_KNOWN_DIFFERENCES)).toContain(to);
    expect(refusal(bcRows, v3)).toBeUndefined();
    expect(rename(bridgeR14MovedKey(bcRows, v3), to, from)).toEqual(bcRows);
  });
  test("another verdict or another killing test on that row still fails", async () => {
    const { bcRows, v3 } = await load();
    for (const change of [{ verdict: "survived", killingTest: null }, { killingTest: "Other" }]) {
      const now = v3.map((r) => (r.key === to ? ({ ...r, ...change } as NormalizedMutant) : r));
      expect(refusal(bcRows, now)).toContain(to);
    }
  });
  test("a second moved key still fails", async () => {
    const { bcRows, v3 } = await load();
    const other = v3.find((r) => r.verdict === "killed" && r.key !== to)?.key ?? "";
    expect(other).not.toBe("");
    expect(refusal(bcRows, rename(v3, other, `0${other}`))).toContain(other);
  });
  test("a stale move, and a run without the new key, are refused by name", async () => {
    const { bcRows, v3 } = await load();
    expect(() => refusal(rename(bcRows, from, to), v3)).toThrow(/stale.*0 old, 1 new/);
    expect(() => refusal([], v3)).toThrow(/stale.*0 old, 0 new/);
    expect(() => refusal(bcRows, rename(v3, to, from))).toThrow(/does not fit.*1 old, 0 new/);
    expect(() => refusal(bcRows, [])).toThrow(/does not fit.*0 old, 0 new/);
  });
  test("a stale BC file is infra-fail, a v3 run without the row is gate-fail", async () => {
    const { bcRows, v3 } = await load();
    const outcome = (a: readonly NormalizedMutant[], b: readonly NormalizedMutant[]) => {
      try {
        bridgeR14MovedKey(a, b);
      } catch (err) {
        return legOutcomeOfError(err, "T");
      }
      return "no error";
    };
    expect(outcome([], v3)).toBe("infra-fail");
    expect(outcome(bcRows, [])).toBe("gate-fail");
  });
});

describe("RC-5 (M6): X (e)/(f) fail closed only on the five mutants", () => {
  const five = ["M0001", "M0002", "M0003", "M0004", "M0005"].map((mutantCode) => ({
    mutantCode,
    verdict: mutantCode === "M0001" || mutantCode === "M0005" ? "killed" : "error",
  }));
  test("the five, none survived, M0002 error: closed", () => {
    expect(failsClosedRefusal(five)).toBeUndefined();
  });
  test("ZERO mutants (or a short list) is a failure, not a vacuous pass", () => {
    expect(failsClosedRefusal([])).toMatch(/0 mutants, r5 5/);
    expect(failsClosedRefusal(five.slice(0, 4))).toMatch(/4 mutants/);
  });
  test("G6: a survivor is a failure", () => {
    const survived = five.map((m) =>
      m.mutantCode === "M0003" ? { ...m, verdict: "survived" } : m,
    );
    expect(failsClosedRefusal(survived)).toMatch(/a survivor \(M0003\)/);
  });
  test("G6: the control M0002 not reading error (no survivor anywhere) is a failure", () => {
    const control = five.map((m) => (m.mutantCode === "M0002" ? { ...m, verdict: "killed" } : m));
    expect(failsClosedRefusal(control)).toMatch(/the control M0002 does not read error/);
  });
});

describe("G5: the gate worktree's dirty rule", () => {
  test("a clean status is clean; an untracked file outside fixtures/ and packages/ (a gate output) is clean", () => {
    expect(dirtyFromStatus("")).toBe(false);
    expect(dirtyFromStatus("?? coverage.cobertura.xml\n?? scratch/out.log\n")).toBe(false);
  });
  test("any tracked change is dirty", () => {
    expect(dirtyFromStatus(" M bun.lock\n")).toBe(true);
    expect(dirtyFromStatus("D  scripts/x.ts\n")).toBe(true);
  });
  test("an UNTRACKED file under fixtures/ or packages/ is dirty (it would compile into a leg)", () => {
    expect(dirtyFromStatus("?? fixtures/sandbox-app/src/Extra.Codeunit.al\n")).toBe(true);
    expect(dirtyFromStatus("?? packages/runner/src/extra.ts\n")).toBe(true);
  });
});

describe("M2: environment refusals are infra-fail, verdict failures gate-fail", () => {
  test("each class maps by type, never by message text", () => {
    expect(legOutcomeOfError(new V3LegEnvironment("x differs"))).toBe("infra-fail");
    expect(legOutcomeOfError(new V3LegFailure("x"))).toBe("gate-fail");
    expect(legOutcomeOfError(new V3LegHeld(["a"]))).toBe("held");
    expect(legOutcomeOfError(new Error("a difference that differs, BLOCK"))).toBe("infra-fail");
  });
  test("F4: inside the gate a coverage join refusal is gate-fail (v3's path form moved)", () => {
    expect(legOutcomeOfError(new AlRunnerV3CoverageJoinError("x"))).toBe("gate-fail");
  });
  test("R602, R918: a coverage frame error is gate-fail in MO, WR, MOE and WRE only", () => {
    const frame = new AlRunnerCoverageFrameError("x");
    for (const leg of ["MO", "WR", "MOE", "WRE"])
      expect(legOutcomeOfError(frame, leg), leg).toBe("gate-fail");
    expect(legOutcomeOfError(frame, "S1E")).toBe("infra-fail");
    expect(legOutcomeOfError(frame)).toBe("infra-fail");
  });
  test("the three classes extend Error directly", () => {
    for (const C of [V3LegEnvironment, V3LegFailure, V3LegHeld])
      expect(Object.getPrototypeOf(C.prototype)).toBe(Error.prototype);
  });
});
