import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME, type MutantManifestEntry } from "@lethal/schemata";
import type { RunEvent, RunEventInput } from "../src/events";
import { HANG_CAPABLE_EXPLANATIONS } from "../src/hang-capable";
import type { PermissionCanaryResult } from "../src/permission-canary";
import { buildReport, renderConsole } from "../src/report";
import type { Caveat, SessionReport } from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import { identityKeyOf, serializeKey } from "../src/selection";
import { legacyBuildReport } from "./helpers/legacy-report";

// ————————————————————————————————————————————————————————————————————————
// R654 removed the .NET al-runner's canary and its R7/R8 end-of-report reiteration. What is left
// pins that a local-runner report prints no canary lines at all.
// ————————————————————————————————————————————————————————————————————————
describe("renderConsole — no al-runner canary lines (R654)", () => {
  const baseReport: SessionReport = {
    schemaVersion: 2,
    validity: {
      reliability: "full" as const,
      caveats: [],
      scoreDescribes: "test fixture",
      baselineTests: { total: 0, failing: 0 },
      scoredMutants: { scored: 0, recorded: 0 },
      // R60/R69 Phase 2: one entry per execution path actually used; always non-empty.
      executionContexts: [
        {
          runner: "fenced",
          guiAllowed: false,
          clientType: "ODataV4",
          basis: "test fixture",
          verdictCount: 0,
        },
      ],
    },
    survivorsByProcedure: [],
    testFiles: {},
    backend: "al-runner-v3",
    authoritative: false,
    baselineGreen: true,
    batches: 1,
    counts: {
      killed: 1,
      survived: 1,
      noCoverage: 0,
      timeoutKilled: 0,
      knownSurvivors: 0,
      unstable: 0,
      errors: 0,
      deadlineExceeded: 0,
    },
    mutationScore: 0.5,
    mutants: [],
    unsupportedTests: [],
    notInstrumented: { totalFiles: 0, fileCount: 0, siteCount: 0, files: [] },
    declarativeSites: { siteCount: 0, fileCount: 0, files: [] },
    timings: {
      totalMs: 0,
      generateMutationSetMs: 0,
      deployMs: 0,
      baselineMs: 0,
      mutantsMs: 0,
      perMutant: { count: 0, meanMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0 },
    },
    preprocessorSymbols: [],
    unplaceableCount: 0,
    unplaceableMutants: [],
    untargetedTriggerCount: 0,
  };

  test("an al-runner-v3 report prints no canary line", () => {
    const out = renderConsole(baseReport);
    expect(out).not.toContain("R7");
    expect(out).not.toContain("R8");
    expect(out).not.toContain("canary");
  });
});

// ————————————————————————————————————————————————————————————————————————
// R26: `renderConsole` repeats the PERMISSION canary's measured verdict after the score, for the
// same reason the al-runner canary is repeated — it is announced once, right after the lease is
// acquired and before the first mutant, which on a real session is many minutes and a whole mutant
// table before the number it qualifies. Reverting the addition (i.e. `renderConsole` ignoring
// `r.permissionCanary`) reddens every test below.
// ————————————————————————————————————————————————————————————————————————
describe("renderConsole — permission canary reiteration (R26)", () => {
  // A bcdev/authoritative base report: unlike the al-runner canary, this one belongs on an
  // AUTHORITATIVE report — the permission mock is a property of the fenced (bcdev) path.
  const bcdevReport: SessionReport = {
    schemaVersion: 2,
    validity: {
      reliability: "full" as const,
      caveats: [],
      scoreDescribes: "test fixture",
      baselineTests: { total: 0, failing: 0 },
      scoredMutants: { scored: 0, recorded: 0 },
      // R60/R69 Phase 2: one entry per execution path actually used; always non-empty.
      executionContexts: [
        {
          runner: "fenced",
          guiAllowed: false,
          clientType: "ODataV4",
          basis: "test fixture",
          verdictCount: 0,
        },
      ],
    },
    survivorsByProcedure: [],
    testFiles: {},
    backend: "bcdev",
    authoritative: true,
    baselineGreen: true,
    batches: 1,
    counts: {
      killed: 3,
      survived: 10,
      noCoverage: 3,
      timeoutKilled: 0,
      knownSurvivors: 0,
      unstable: 0,
      errors: 0,
      deadlineExceeded: 0,
    },
    mutationScore: 3 / 13,
    mutants: [],
    unsupportedTests: [],
    notInstrumented: { totalFiles: 0, fileCount: 0, siteCount: 0, files: [] },
    declarativeSites: { siteCount: 0, fileCount: 0, files: [] },
    timings: {
      totalMs: 0,
      generateMutationSetMs: 0,
      deployMs: 0,
      baselineMs: 0,
      mutantsMs: 0,
      perMutant: { count: 0, meanMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0 },
    },
    preprocessorSymbols: [],
    unplaceableCount: 0,
    unplaceableMutants: [],
    untargetedTriggerCount: 0,
  };

  test("appends the mocked warning AFTER the score on an authoritative report", () => {
    const canary: PermissionCanaryResult = {
      verdict: "mocked",
      readPermission: false,
      writePermission: false,
      insertSucceeded: false,
      detail: "Sorry, the current permissions prevented the action.",
    };
    const out = renderConsole({ ...bcdevReport, permissionCanary: canary });
    const lines = out.split("\n");
    const scoreLineIdx = lines.findIndex((l) => l.startsWith("score:"));
    const canaryLineIdx = lines.findIndex((l) => l.includes("R26"));
    expect(scoreLineIdx).toBeGreaterThanOrEqual(0);
    expect(canaryLineIdx).toBeGreaterThan(scoreLineIdx);
    // R26 after the R1 correction: a `mocked` verdict now reports a VIOLATED PRECONDITION (the
    // platform stripping even a codeunit that declares `TestPermissions = Disabled`), not the
    // disproved fenced-path-vs-mock story. The consequence line is unchanged — such mutants are
    // still silently unscored.
    expect(out).toContain("PRECONDITION VIOLATED");
    expect(out).toContain("TestPermissions = Disabled");
    expect(out).toContain("UNSCORED");
  });

  test("not-mocked is reported too — silence would be indistinguishable from 'nobody looked'", () => {
    const canary: PermissionCanaryResult = {
      verdict: "not-mocked",
      readPermission: true,
      writePermission: true,
      insertSucceeded: true,
    };
    const out = renderConsole({ ...bcdevReport, permissionCanary: canary });
    expect(out).toContain("R26");
    expect(out).toContain("CAN write its own app's tables");
    // The weaker, honest claim: a clean canary confirms the SERVER's precondition and says nothing
    // about any particular target suite, whose own `TestPermissions` decides that.
    expect(out).toContain("says nothing about any particular target suite");
  });

  test("inconclusive prints its reason AND explicitly disclaims being 'not mocked'", () => {
    const canary: PermissionCanaryResult = {
      verdict: "inconclusive",
      detail: "HTTP 404 — the published LethAL Control app has no PermissionCanary action",
    };
    const out = renderConsole({ ...bcdevReport, permissionCanary: canary });
    expect(out).toContain("could not determine");
    expect(out).toContain("HTTP 404");
    expect(out).toContain('NOT the same as "not mocked"');
  });

  test("omits the reiteration entirely when no permission canary ran", () => {
    const out = renderConsole(bcdevReport);
    expect(out).not.toContain("R26");
    expect(out).not.toContain("permission canary");
  });
});

// ————————————————————————————————————————————————————————————————————————
// `Caveat` union (prerequisite refactor for `lethal explain`): `caveats` used to be a free
// `readonly string[]` — a typo at a `caveats.push(...)` call site would silently never match a
// consumer's check. This is a COMPILE-TIME check, not a runtime one: `all` below must list every
// member of `Caveat` or `tsc` refuses to build (excess/missing keys against `Record<Caveat, true>`).
// The `toBe(15)` assertion is a weak backstop by comparison — it would not catch two members
// silently swapped for each other — but it does pin the count against silent growth/shrinkage of
// the union without a matching update here.
// ————————————————————————————————————————————————————————————————————————
describe("Caveat union", () => {
  test("every caveat the report can push is a member of the union", () => {
    // Compile-time: this object must be exhaustive over `Caveat` or tsc fails.
    const all: Record<Caveat, true> = {
      "baseline-red": true,
      narrowed: true,
      "operator-narrowed": true,
      "line-narrowed": true,
      "tests-narrowed": true,
      "uninstrumentable-files": true,
      "files-refused": true,
      "stale-test-app": true,
      "tests-permission-refused": true,
      "tests-testpage-unsupported": true,
      "tests-testpage-refused": true,
      "tests-stale-part-refused": true,
      "tests-restrictive-default-at-risk": true,
      "session-kind-mismatch": true,
      "runner-disagreement": true,
      "stop-hung-sessions": true,
      "stop-answer-400": true,
      resumed: true,
      "resume-baseline-drift": true,
      "untargeted-triggers": true,
      "attribution-unplaceable": true,
      "platform-artifact-kills": true,
      "kills-without-assertion": true,
      "declarative-sites-dropped": true,
      "all-errors": true,
      "some-errors": true,
      "session-warm": true,
      "preproc-files-refused": true,
      "tests-compiled-out": true,
      "test-symbols-unverified": true,
      "project-symlink-skipped": true,
      "run-timings-void": true,
      "run-froze": true,
      "baseline-test-stopped": true,
      "al-runner-v3-serve-default-fallback": true,
      "al-runner-v3-serve-default-fallback-warmup": true,
      "al-runner-v3-coverage-off": true,
      "al-runner-v3-measure-mode": true,
      "time-budget-reached": true,
      "nondebuggable-no-coverage": true,
      "withheld-kills": true,
      "isolated-recheck-kills": true,
      "recheck-budget-exhausted": true,
      "shaped-recheck-kills": true,
      "alone-recheck-verdicts": true,
      "workdate-changed": true,
      "survivors-beside-unrun-tests": true,
      "resumed-across-restart": true,
      "kill-ledger-off": true,
      "kill-ledger-on": true,
      "client-no-coverage": true,
      "client-mode-risks": true,
      "client-suite-restore-failed": true,
      "prune-audit-mismatch": true,
      "bc-reach-prune-sampled": true,
      "runtime-untested": true,
      "unjudged-mismatch": true,
      "recheck-unfinished": true,
      "nearest-dotnet-version": true,
    };
    expect(Object.keys(all).length).toBe(59); // R1590: + nearest-dotnet-version; R1587: + recheck-unfinished; R1583: + unjudged-mismatch; R584: + runtime-untested; R1486: + tests-stale-part-refused; R1412: + kill-ledger-on; PR-537: + shaped-recheck-kills; PR-538: + alone-recheck-verdicts; PR-584: + run-timings-void; PR-595: + resume-baseline-drift; PR-596: + recheck-budget-exhausted; PR-658: + run-froze; PR-671: + prune-audit-mismatch, + bc-reach-prune-sampled; PR-739: + al-runner-v3-measure-mode
  });
});

// ------------------------------------------------------------------------
// R196: `hangCapable` is a SITE property, exactly like `platformKillMechanism` (R72): it comes off
// `MutantManifestEntry` and never off the outcome, so it is present on the mutant whatever its
// verdict. These tests pin the same shape: a manifest entry carrying the tag has it on the built
// report row, and one without it omits the KEY entirely (not `undefined` under it, the schema
// distinguishes "absent" from "present but empty").
// ------------------------------------------------------------------------
describe("buildReport: hangCapable travels the site property path (R196)", () => {
  const STATICS: FoldStatics = {
    caps: {
      kind: "bcdev",
      authoritative: true,
      coverage: "none",
      deploy: "publish",
      isolation: "session",
    },
    buildSymbols: [],
  };

  function seq(events: readonly RunEventInput[]): RunEvent[] {
    return events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
  }

  function mutant(id: string, over: Partial<MutantManifestEntry> = {}): MutantManifestEntry {
    return {
      mutantId: id,
      file: "Al/Codeunit/Codeunit 50100 Sales Helper.al",
      startIndex: 100,
      endIndex: 140,
      startLine: 10,
      operatorName: "lethal.remove-assignment",
      operatorVersion: "1.0.0",
      astHash: `hash-${id}`,
      objectType: "codeunit",
      codeunitId: 50100,
      codeunitName: "Sales Helper",
      procedureName: "ComputeTotal",
      procedureScope: "public",
      originalText: "Counter := Counter + 1;",
      mutatedText: "",
      ...over,
    };
  }

  test("an outcome built from a manifest entry carrying hangCapable has it on the report row", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001", { hangCapable: "loop-condition-target" }),
        verdict: "timeout-killed",
        batchIndex: 0,
        durationMs: 180_000,
        coveringTests: [],
      },
      { type: "session-finished", elapsedMs: 180_000 },
    ]);
    const report = buildReport(STATICS, events);
    expect(report.mutants).toHaveLength(1);
    const [row] = report.mutants;
    if (row === undefined) throw new Error("buildReport dropped the only mutant");
    expect(row.hangCapable).toBe("loop-condition-target");
  });

  test("R631: a project-symlink-skipped warning raises the caveat; any other warning does not", () => {
    const base: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 0,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 1 },
    ];
    const warn = (code: string): RunEventInput => ({ type: "warning", code, message: "m" });
    expect(
      buildReport(STATICS, seq([warn("project-symlink-skipped"), ...base])).validity.caveats,
    ).toContain("project-symlink-skipped");
    expect(
      buildReport(STATICS, seq([warn("something-else"), ...base])).validity.caveats,
    ).not.toContain("project-symlink-skipped");
    // R1412: an older run's events carry `kill-ledger-off`, which no run writes any more; its rebuilt report keeps the caveat.
    for (const code of ["kill-ledger-off", "kill-ledger-on"])
      expect(
        buildReport(STATICS, seq([warn(code), ...base])).validity.caveats.filter((c) =>
          c.startsWith("kill-ledger"),
        ) as string[],
      ).toEqual([code]);
    // PR-584: the same rule for the host suspend log: only `run-timings-void` raises its caveat.
    expect(
      buildReport(STATICS, seq([warn("run-timings-void"), ...base])).validity.caveats,
    ).toContain("run-timings-void");
    expect(
      buildReport(STATICS, seq([warn("run-suspend-log"), ...base])).validity.caveats,
    ).not.toContain("run-timings-void");
    // PR-658: only `run-froze` raises its caveat; a blind watch never does (it is not a freeze).
    expect(buildReport(STATICS, seq([warn("run-froze"), ...base])).validity.caveats).toContain(
      "run-froze",
    );
    expect(
      buildReport(STATICS, seq([warn("run-freeze-watch-blind"), ...base])).validity.caveats,
    ).not.toContain("run-froze");
    // PR-596: only the recheck's own budget warning raises its caveat; the recheck's failure warning does not.
    expect(
      buildReport(STATICS, seq([warn("recheck-budget-exhausted"), ...base])).validity.caveats,
    ).toContain("recheck-budget-exhausted");
    expect(
      buildReport(STATICS, seq([warn("withheld-recheck-failed"), ...base])).validity.caveats,
    ).not.toContain("recheck-budget-exhausted");
  });

  test("PR-595: resume-baseline-drift events fold into resumeBaselineDrift; only a flip raises the caveat", () => {
    const base: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 0,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 1 },
    ];
    const drift = (o: {
      batchIndex: number;
      tests?: {
        test: string;
        now: "green" | "not-green";
        earlier: { runId: number; grade: "green" | "not-green" }[];
      }[];
      mutants?: string[];
      coverageUnknown?: string[];
      unknownRuns?: number[];
      chainCut?: boolean;
    }): RunEventInput => ({
      type: "resume-baseline-drift",
      batchIndex: o.batchIndex,
      tests: o.tests ?? [],
      mutants: o.mutants ?? [],
      coverageUnknown: o.coverageUnknown ?? [],
      unknownRuns: o.unknownRuns ?? [],
      chainCut: o.chainCut ?? false,
    });
    // Two batches merge: tests keep their batch, mutants and runs are unioned and sorted.
    const r = buildReport(
      STATICS,
      seq([
        drift({
          batchIndex: 0,
          tests: [{ test: "T.Pond", now: "not-green", earlier: [{ runId: 2, grade: "green" }] }],
          mutants: ["M0003", "M0001"],
          unknownRuns: [1],
        }),
        drift({
          batchIndex: 1,
          mutants: ["M0002", "M0001"],
          coverageUnknown: ["T.Wiz"],
          unknownRuns: [1],
          chainCut: true,
        }),
        ...base,
      ]),
    );
    expect(r.resumeBaselineDrift).toEqual({
      tests: [
        {
          batchIndex: 0,
          test: "T.Pond",
          now: "not-green",
          earlier: [{ runId: 2, grade: "green" }],
        },
      ],
      mutants: ["M0001", "M0002", "M0003"],
      coverageUnknown: ["T.Wiz"],
      unknownRuns: [1],
      chainCut: true,
    });
    expect(r.validity.caveats).toContain("resume-baseline-drift");
    const out = renderConsole(r);
    expect(out).toContain(
      "resume baseline drift: 1 test(s) graded differently from an earlier carried run (3 mutant(s) depend on a test that turned red; 1 red test(s) with no stored green coverage, their mutants not listed); run(s) 1 stored no baseline to compare (unknown, not unchanged); the resume chain reaches a run stored before PR-595 (earlier runs not compared). See resumeBaselineDrift (R1298).",
    );
    // R1298: a flip that touches no mutant is in the field, with no caveat.
    const untouched = buildReport(
      STATICS,
      seq([
        drift({
          batchIndex: 0,
          tests: [{ test: "T.Pond", now: "green", earlier: [{ runId: 2, grade: "not-green" }] }],
        }),
        ...base,
      ]),
    );
    expect(untouched.resumeBaselineDrift?.tests).toHaveLength(1);
    expect(untouched.validity.caveats).not.toContain("resume-baseline-drift");
    // Unknown only: the field and the line, no caveat. No event: neither.
    const unknown = buildReport(
      STATICS,
      seq([drift({ batchIndex: 0, unknownRuns: [4] }), ...base]),
    );
    expect(unknown.resumeBaselineDrift?.unknownRuns).toEqual([4]);
    expect(unknown.validity.caveats).not.toContain("resume-baseline-drift");
    const none = buildReport(STATICS, seq(base));
    expect(none.resumeBaselineDrift).toBeUndefined();
    expect(renderConsole(none)).not.toContain("resume baseline drift");
  });

  test("R939: serve-daemon-closed events become v3DaemonCloses and a TIMING sub-line; none, neither", () => {
    const base: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 0,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 1 },
    ];
    const closed = (reason: string, family?: string): RunEventInput => ({
      type: "serve-daemon-closed",
      reason,
      ...(family !== undefined ? { family } : {}),
    });
    const closes: RunEventInput[] = [
      closed("refusal", "WithEvents subscriber …"),
      closed("timeout"),
      closed("refusal", "DateTime before N"),
      // A warning, even one named like a close, is never counted as one.
      { type: "warning", code: "al-runner-v3-daemon-closed-refusal", message: "m" },
    ];
    const r = buildReport(STATICS, seq([...closes, ...base]));
    expect(r.v3DaemonCloses).toEqual({ refusal: 2, timeout: 1 });
    expect(renderConsole(r)).toContain(
      "serve daemons closed early (each restarts with a warm-up): refusal 2, timeout 1",
    );
    const none = buildReport(STATICS, seq(base));
    expect("v3DaemonCloses" in none).toBe(false);
    expect(renderConsole(none)).not.toContain("serve daemons closed early");
  });

  test("R786: the serve warm-up fallback warning raises its caveat; no warning, or R761's other fallback warning, does not", () => {
    const base: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 0,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 1 },
    ];
    const code = "al-runner-v3-serve-default-fallback-warmup";
    const warn = (c: string): RunEventInput => ({ type: "warning", code: c, message: "m" });
    expect(buildReport(STATICS, seq([warn(code), ...base])).validity.caveats).toContain(code);
    // A normal default session and an explicit one-shot session emit no such warning.
    expect(buildReport(STATICS, seq(base)).validity.caveats).not.toContain(code);
    expect(
      buildReport(STATICS, seq([warn("al-runner-v3-serve-default-fallback"), ...base])).validity
        .caveats,
    ).not.toContain(code);
    // R922 (4): the pre-flight fallback is a caveat of its own, not only a stderr line.
    const pre = "al-runner-v3-serve-default-fallback";
    expect(buildReport(STATICS, seq([warn(pre), ...base])).validity.caveats).toContain(pre);
    expect(buildReport(STATICS, seq(base)).validity.caveats).not.toContain(pre);
    expect(buildReport(STATICS, seq([warn(code), ...base])).validity.caveats).not.toContain(pre);
  });

  describe("R907: coverage LethAL turned off reaches the report and the console", () => {
    const base = seq([
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 0,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 1 },
    ]);
    const code = "al-runner-v3-coverage-off";
    const withFiles = (files: readonly string[]): FoldStatics => ({
      ...STATICS,
      caps: { ...STATICS.caps, kind: "al-runner-v3", coverageOffFiles: files },
    });

    test("files named: the caveat, the field, and a console line naming them", () => {
      const r = buildReport(withFiles(["src/A.Codeunit.al", "src/B.Codeunit.al"]), base);
      expect(r.validity.caveats).toContain(code);
      expect(r.coverageOffFiles).toEqual(["src/A.Codeunit.al", "src/B.Codeunit.al"]);
      const out = renderConsole(r);
      expect(out).toContain("COVERAGE OFF:");
      expect(out).toContain("src/A.Codeunit.al, src/B.Codeunit.al");
      expect(out).toContain('"survived" includes mutants no test reached');
    });

    test("a long list shows five files and counts the rest; the report keeps them all", () => {
      const files = ["a", "b", "c", "d", "e", "f", "g"].map((f) => `src/${f}.al`);
      const r = buildReport(withFiles(files), base);
      expect(r.coverageOffFiles).toEqual(files);
      const out = renderConsole(r);
      expect(out).toContain("src/e.al and 2 more");
      expect(out).not.toContain("src/f.al");
    });

    test("coverage none with no such files (configured off): no caveat, no field, no line", () => {
      const r = buildReport(STATICS, base);
      expect(r.coverageMode).toBe("none");
      expect(r.validity.caveats).not.toContain(code);
      expect("coverageOffFiles" in r).toBe(false);
      expect(renderConsole(r)).not.toContain("COVERAGE OFF");
    });

    // PR-739: a measure-mode run carries the field, the caveat and the banner; a normal run none of them.
    test("PR-739: --al-runner-measure marks the report, its caveats and the console", () => {
      const measured = buildReport(
        { ...STATICS, caps: { ...STATICS.caps, kind: "al-runner-v3", alRunnerMeasure: "pin:x" } },
        base,
      );
      expect(measured.alRunnerMeasure).toBe("pin:x");
      expect(measured.validity.caveats).toContain("al-runner-v3-measure-mode");
      expect(renderConsole(measured)).toContain("[MEASURE MODE (--al-runner-measure pin:x)");
      const normal = buildReport(
        { ...STATICS, caps: { ...STATICS.caps, kind: "al-runner-v3" } },
        base,
      );
      expect("alRunnerMeasure" in normal).toBe(false);
      expect(normal.validity.caveats).not.toContain("al-runner-v3-measure-mode");
      expect(renderConsole(normal)).not.toContain("MEASURE MODE");
    });
  });

  test("an outcome built from a manifest entry without hangCapable omits the key entirely", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0002"),
        verdict: "killed",
        batchIndex: 0,
        durationMs: 500,
        coveringTests: [],
        killingTest: "Sales Helper Tests.T1",
      },
      { type: "session-finished", elapsedMs: 500 },
    ]);
    const report = buildReport(STATICS, events);
    expect(report.mutants).toHaveLength(1);
    const [row] = report.mutants;
    if (row === undefined) throw new Error("buildReport dropped the only mutant");
    expect("hangCapable" in row).toBe(false);
  });

  test("the enclosing member's line span rides the same site path, and is absent when the entry lacks it (C02-01)", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001", { procedureStartLine: 3, procedureEndLine: 8 }),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 500,
        coveringTests: [],
      },
      {
        type: "mutant-scored",
        mutant: mutant("M0002"),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 500,
        coveringTests: [],
      },
      { type: "session-finished", elapsedMs: 1_000 },
    ]);
    const report = buildReport(STATICS, events);
    const byId = new Map(report.mutants.map((m) => [m.mutantCode, m]));
    const spanned = byId.get("M0001");
    const bare = byId.get("M0002");
    if (spanned === undefined || bare === undefined)
      throw new Error("buildReport dropped a mutant");
    expect({ start: spanned.procedureStartLine, end: spanned.procedureEndLine }).toEqual({
      start: 3,
      end: 8,
    });
    expect("procedureStartLine" in bare).toBe(false);
    expect("procedureEndLine" in bare).toBe(false);
  });

  test("the gap fields ride the same site path, and are absent when the entry lacks them (C02-09)", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001", {
          gapId: "G0123456789ab",
          blockStartLine: 7,
          blockEndLine: 9,
        }),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 500,
        coveringTests: [],
      },
      {
        type: "mutant-scored",
        mutant: mutant("M0002"),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 500,
        coveringTests: [],
      },
      { type: "session-finished", elapsedMs: 1_000 },
    ]);
    const report = buildReport(STATICS, events);
    const byId = new Map(report.mutants.map((m) => [m.mutantCode, m]));
    const gapped = byId.get("M0001");
    const bare = byId.get("M0002");
    if (gapped === undefined || bare === undefined) throw new Error("buildReport dropped a mutant");
    expect({
      gapId: gapped.gapId,
      blockStartLine: gapped.blockStartLine,
      blockEndLine: gapped.blockEndLine,
    }).toEqual({ gapId: "G0123456789ab", blockStartLine: 7, blockEndLine: 9 });
    expect("gapId" in bare).toBe(false);
    expect("blockStartLine" in bare).toBe(false);
    expect("blockEndLine" in bare).toBe(false);
  });

  // ----------------------------------------------------------------------
  // C02-01 Task 2: `equivalenceRisk` and `readerMark` are decided per ROW. Mutant ids restart per
  // batch, so two batches can both hold an `M0001`, and the run-level lists keyed by bare
  // `mutantCode` cannot say which batch they mean (R231). The risk is the SITE's, from the manifest.
  // ----------------------------------------------------------------------
  describe("per-row equivalenceRisk and readerMark (C02-01)", () => {
    // R1543: a mark applies only where the member's hash is equal.
    const MEMBER = "a".repeat(64);
    const B0 = mutant("M0001", { astHash: "hash-b0", equivalenceRisk: "sort-key" });
    const B1 = mutant("M0001", {
      astHash: "hash-b1",
      operatorName: "lethal.negate-conditional",
      memberHash: MEMBER,
    });
    // A trigger row: its `procedureName` is "" and its member is named by `triggerName`.
    const TRIGGER = mutant("M0002", {
      astHash: "hash-trg",
      procedureName: "",
      triggerName: "OnInsert",
      memberHash: MEMBER,
      equivalenceRisk: "sort-key",
    });
    const KILLED = mutant("M0003", { astHash: "hash-killed", memberHash: MEMBER });
    const KEY_B1 = serializeKey(identityKeyOf(B1));
    const KEY_KILLED = serializeKey(identityKeyOf(KILLED));
    // R229: the trigger row is keyed by `identityKeyOf`, whose member is its `triggerName`.
    const TRIGGER_KEY = serializeKey(identityKeyOf(TRIGGER));
    const STALE_KEY = serializeKey(identityKeyOf(mutant("M0009", { astHash: "hash-gone" })));
    // R443: every mark below carries the run's numbering digest, so it matches by key (rule 1).
    const DIGEST = "d".repeat(64);
    const PROOF = { numberingDigest: DIGEST, memberHash: MEMBER } as const;
    const MARKS = [
      { key: KEY_B1, reason: "R-b1", identityScheme: IDENTITY_SCHEME, ...PROOF },
      { key: TRIGGER_KEY, reason: "R-trg", identityScheme: IDENTITY_SCHEME, ...PROOF },
      { key: KEY_KILLED, reason: "R-killed", identityScheme: IDENTITY_SCHEME, ...PROOF },
      { key: STALE_KEY, reason: "R-stale", identityScheme: IDENTITY_SCHEME, ...PROOF },
    ];

    function scored(
      m: MutantManifestEntry,
      batchIndex: number,
      verdict: "survived" | "killed" | "known-survivor",
    ): RunEventInput {
      return {
        type: "mutant-scored",
        mutant: m,
        verdict,
        batchIndex,
        durationMs: 500,
        coveringTests: [],
        ...(verdict === "killed" ? { killingTest: "Sales Helper Tests.T1" } : {}),
      };
    }

    function setGenerated(n: number): RunEventInput {
      return {
        type: "mutation-set-generated",
        siteCount: n,
        deployedCount: n,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
        numberingDigest: DIGEST,
        twinSites: [],
        carryHidden: { tuples: [], files: [] },
      };
    }

    // Two batches, both holding an `M0001`, each batch with its own baseline.
    const TWO_BATCH_EVENTS = seq([
      setGenerated(4),
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      scored(B0, 0, "survived"),
      scored(KILLED, 0, "killed"),
      { type: "baseline-batch-finished", batchIndex: 1, verdicts: [] },
      scored(B1, 1, "survived"),
      scored(TRIGGER, 1, "survived"),
      { type: "session-finished", elapsedMs: 2_000 },
    ]);

    test("two batches reusing M0001 keep their own risk and mark (C02-01)", () => {
      const report = buildReport(
        {
          ...STATICS,
          equivalenceMarks: [
            { key: KEY_B1, reason: "R-b1", identityScheme: IDENTITY_SCHEME, ...PROOF },
          ],
        },
        TWO_BATCH_EVENTS,
      );
      const row = (b: number) =>
        report.mutants.find((m) => m.batchIndex === b && m.mutantCode === "M0001");
      expect(row(0)).toBeDefined();
      expect(row(1)).toBeDefined();
      expect(row(0)?.equivalenceRisk).toBe("sort-key");
      expect("readerMark" in (row(0) ?? {})).toBe(false);
      expect("equivalenceRisk" in (row(1) ?? {})).toBe(false);
      expect(row(1)?.readerMark).toEqual({ key: KEY_B1, reason: "R-b1" });
    });

    test("R983: only a site's own risk counts, never its operator's, on the row and in the list", () => {
      // Two toggle-blank-string survivors: one whose manifest entry carries the site risk
      // `compared-value`, one without, which gets none. A killed site-tagged row gets none.
      const CMP = mutant("M0001", {
        astHash: "hash-cmp",
        operatorName: "lethal.toggle-blank-string",
        equivalenceRisk: "compared-value",
      });
      const ASSIGN = mutant("M0002", {
        astHash: "hash-asg",
        operatorName: "lethal.toggle-blank-string",
      });
      const CMP_KILLED = mutant("M0003", {
        astHash: "hash-cmpk",
        operatorName: "lethal.toggle-blank-string",
        equivalenceRisk: "compared-value",
      });
      const report = buildReport(
        STATICS,
        seq([
          setGenerated(3),
          { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
          scored(CMP, 0, "survived"),
          scored(ASSIGN, 0, "survived"),
          scored(CMP_KILLED, 0, "killed"),
          { type: "session-finished", elapsedMs: 1_000 },
        ]),
      );
      const row = (c: string) => report.mutants.find((m) => m.mutantCode === c);
      expect(row("M0001")?.equivalenceRisk).toBe("compared-value");
      expect(row("M0002")?.verdict).toBe("survived");
      expect("equivalenceRisk" in (row("M0002") ?? {})).toBe(false);
      expect("equivalenceRisk" in (row("M0003") ?? {})).toBe(false);
      expect(
        report.likelyEquivalentSurvivors?.byRisk.map((g) => [
          g.risk,
          g.mutants,
          g.meaning.length > 0,
        ]),
      ).toEqual([["compared-value", ["0/M0001"], true]]);
      expect(report.likelyEquivalentSurvivors?.byRisk[0]?.meaning).toContain("COMPARISON");
    });

    test("a killed row whose identity is marked carries no readerMark, and a killed risk row no risk (C02-01)", () => {
      const survivor = mutant("M0002", {
        astHash: "hash-ks",
        memberHash: MEMBER,
        equivalenceRisk: "sort-key",
      });
      const KILLED_RISK = mutant("M0001", {
        astHash: "hash-killed",
        memberHash: MEMBER,
        equivalenceRisk: "sort-key",
      });
      const KEY_KS = serializeKey(identityKeyOf(survivor));
      const report = buildReport(
        {
          ...STATICS,
          equivalenceMarks: [
            { key: KEY_KILLED, reason: "R-killed", identityScheme: IDENTITY_SCHEME, ...PROOF },
            { key: KEY_KS, reason: "R-ks", identityScheme: IDENTITY_SCHEME, ...PROOF },
          ],
        },
        seq([
          setGenerated(2),
          { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
          scored(KILLED_RISK, 0, "killed"),
          scored(survivor, 0, "known-survivor"),
          { type: "session-finished", elapsedMs: 1_000 },
        ]),
      );
      const byId = new Map(report.mutants.map((m) => [m.mutantCode, m]));
      const killed = byId.get("M0001");
      const known = byId.get("M0002");
      if (killed === undefined || known === undefined)
        throw new Error("buildReport dropped a mutant");
      // Risk is `survived`-only, like the run-level list: the known-survivor row is checked first
      // so dropping that filter fails on it, not only on the killed row.
      expect("equivalenceRisk" in known).toBe(false);
      expect("equivalenceRisk" in killed).toBe(false);
      expect("readerMark" in killed).toBe(false);
      expect(known.readerMark).toEqual({ key: KEY_KS, reason: "R-ks" });
      expect(report.readerMarkedEquivalent?.contradicted.map((c) => c.mutantCode)).toEqual([
        "M0001",
      ]);
      expect(report.readerMarkedEquivalent?.matched.map((c) => c.mutantCode)).toEqual(["M0002"]);
    });

    test("run-level lists are unchanged by C02-01", () => {
      // Both objects are LITERALS captured from `buildReport` at fd72825, before C02-01 Task 2
      // touched report.ts. Never derive them from the new rows: that would compare the change
      // with itself. R231 (v3) changed exactly the list shape: each code became its
      // `<batchIndex>/<mutantCode>` id and each mark entry gained `batchIndex`.
      const report = buildReport({ ...STATICS, equivalenceMarks: MARKS }, TWO_BATCH_EVENTS);
      expect(report.likelyEquivalentSurvivors).toEqual({
        count: 2,
        byRisk: [
          {
            risk: "sort-key",
            mutants: ["0/M0001", "1/M0002"],
            meaning:
              "This mutant deletes a `SetCurrentKey` call. It matters mainly where the order of the rows decides something: `FindFirst`, `FindLast`, a loop that depends on the order, a list that is shown. An ordinary test rarely shows this unless it inserts rows whose order differs between the two keys. Check whether the code after the call depends on the order.",
          },
        ],
      });
      expect(report.readerMarkedEquivalent).toEqual({
        matched: [
          {
            batchIndex: 1,
            mutantCode: "M0001",
            key: "hash-b1|Sales Helper|ComputeTotal|lethal.negate-conditional|1",
            reason: "R-b1",
          },
          {
            batchIndex: 1,
            mutantCode: "M0002",
            // R229 changed this one literal: before it the trigger's member was blank.
            key: "hash-trg|Sales Helper|OnInsert|lethal.remove-assignment|1",
            reason: "R-trg",
          },
        ],
        stale: ["hash-gone|Sales Helper|ComputeTotal|lethal.remove-assignment|1"],
        contradicted: [
          {
            batchIndex: 0,
            mutantCode: "M0003",
            key: "hash-killed|Sales Helper|ComputeTotal|lethal.remove-assignment|1",
            reason: "R-killed",
            verdict: "killed",
          },
        ],
        // R1617: the fields the run-level list gained; no mark here is on an `error` row, or refused (R443).
        notJudged: [],
        refused: [],
        // R1568: these marks do not say on which version of the app they were made.
        judgedOn: { entries: 4, otherVersion: 0, notKnown: 4 },
      });
    });

    // R1617. Red: let the `error` row contradict the mark.
    test("a mark whose mutant ended as an error is listed as not judged, with the reason", () => {
      const KILLED = mutant("M0001", { astHash: "hash-killed", memberHash: MEMBER });
      const report = buildReport(
        {
          ...STATICS,
          equivalenceMarks: [
            { key: KEY_KILLED, reason: "R-killed", identityScheme: IDENTITY_SCHEME, ...PROOF },
          ],
        },
        seq([
          setGenerated(1),
          { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
          scored(KILLED, 0, "killed"),
          { type: "batch-invalidated", batchIndex: 0, reason: "lease lost" },
          { type: "session-finished", elapsedMs: 1_000 },
        ]),
      );
      const marked = report.readerMarkedEquivalent;
      expect([marked?.matched, marked?.contradicted, marked?.stale]).toEqual([[], [], []]);
      expect(marked?.notJudged).toEqual([
        {
          batchIndex: 0,
          mutantCode: "M0001",
          key: KEY_KILLED,
          reason: "R-killed",
          why: "lease lost",
        },
      ]);
      const text = renderConsole(report);
      expect(text).toContain("EQUIVALENCE MARKS NOT JUDGED IN THIS RUN: 1 marked mutant(s)");
      expect(text).toContain('  0/M0001: lease lost — marked "R-killed"');
      expect(text).not.toContain("CONTRADICTED");
    });

    test("row marks and the run-level matched list agree (C02-01)", () => {
      const report = buildReport({ ...STATICS, equivalenceMarks: MARKS }, TWO_BATCH_EVENTS);
      const rowMarked = report.mutants
        .filter((m) => m.readerMark !== undefined)
        .map((m) => ({
          batchIndex: m.batchIndex,
          mutantCode: m.mutantCode,
          key: m.readerMark?.key,
          reason: m.readerMark?.reason,
        }))
        .sort((a, b) => a.batchIndex - b.batchIndex || a.mutantCode.localeCompare(b.mutantCode));
      const matched = report.readerMarkedEquivalent?.matched ?? [];
      // Non-empty on both sides, so an empty-vs-empty "agreement" cannot pass.
      expect(matched.length).toBe(2);
      expect(rowMarked).toEqual(matched.map((m) => ({ ...m })));
    });

    // Review finding 2 (C02-01 round 1): two rows share ONE R166 identity (the same site in two
    // batches), one survived and one killed. The run-level matcher keeps the LAST row per identity,
    // so the order decides `matched` or `contradicted`. A row's `readerMark` must follow that
    // classification, never a second per-row lookup, or the row and the list disagree.
    describe("two rows sharing one identity, one survived and one killed (C02-01)", () => {
      const SITE = { astHash: "hash-shared", memberHash: MEMBER };
      const KEY_SHARED = serializeKey(identityKeyOf(mutant("M0001", SITE)));
      const marks = [
        { key: KEY_SHARED, reason: "R-shared", identityScheme: IDENTITY_SCHEME, ...PROOF },
      ];
      const run = (first: "survived" | "killed", second: "survived" | "killed") =>
        buildReport(
          { ...STATICS, equivalenceMarks: marks },
          seq([
            setGenerated(2),
            { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
            scored(mutant("M0001", SITE), 0, first),
            { type: "baseline-batch-finished", batchIndex: 1, verdicts: [] },
            scored(mutant("M0001", SITE), 1, second),
            { type: "session-finished", elapsedMs: 2_000 },
          ]),
        );
      const survivorOf = (r: SessionReport) => {
        const s = r.mutants.find((m) => m.verdict === "survived");
        if (s === undefined) throw new Error("buildReport dropped the survivor");
        return s;
      };

      test("killed last: the list says contradicted, so no row carries the mark", () => {
        const report = run("survived", "killed");
        expect(report.readerMarkedEquivalent?.contradicted.map((c) => c.key)).toEqual([KEY_SHARED]);
        expect(report.readerMarkedEquivalent?.matched).toEqual([]);
        expect("readerMark" in survivorOf(report)).toBe(false);
        expect(report.mutants.filter((m) => m.readerMark !== undefined)).toEqual([]);
      });

      test("survived last: the list says matched, so the survivor carries the mark", () => {
        const report = run("killed", "survived");
        expect(report.readerMarkedEquivalent?.matched.map((c) => c.key)).toEqual([KEY_SHARED]);
        expect(report.readerMarkedEquivalent?.contradicted).toEqual([]);
        expect(survivorOf(report).readerMark).toEqual({ key: KEY_SHARED, reason: "R-shared" });
        expect(report.mutants.filter((m) => m.readerMark !== undefined)).toHaveLength(1);
      });
    });

    // R231: two batches both hold an M0001 and an M0002. Only batch 1's pair belongs on the
    // run-level lists, and every list entry must name exactly one row, and it must be batch 1's.
    test("every run-level list entry resolves to exactly one row, the batch-1 row (R231)", () => {
      const SURV_1 = mutant("M0001", {
        astHash: "hash-s1",
        memberHash: MEMBER,
        equivalenceRisk: "sort-key",
      });
      const KILL_1 = mutant("M0002", {
        astHash: "hash-k1",
        memberHash: MEMBER,
        platformKillMechanism: "write-txn-codeunit-run",
      });
      const KEY_S1 = serializeKey(identityKeyOf(SURV_1));
      const KEY_K1 = serializeKey(identityKeyOf(KILL_1));
      const report = buildReport(
        {
          ...STATICS,
          equivalenceMarks: [
            { key: KEY_S1, reason: "R-s1", identityScheme: IDENTITY_SCHEME, ...PROOF },
            { key: KEY_K1, reason: "R-k1", identityScheme: IDENTITY_SCHEME, ...PROOF },
          ],
        },
        seq([
          setGenerated(4),
          { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
          scored(
            mutant("M0001", { astHash: "hash-s0", operatorName: "lethal.negate-conditional" }),
            0,
            "survived",
          ),
          {
            ...scored(mutant("M0002", { astHash: "hash-k0" }), 0, "killed"),
            killingTestFailure: "Assert.AreEqual failed. Expected:<1> Actual:<0>",
          } as RunEventInput,
          { type: "baseline-batch-finished", batchIndex: 1, verdicts: [] },
          scored(SURV_1, 1, "survived"),
          {
            ...scored(KILL_1, 1, "killed"),
            killingTestFailure: "The transaction was aborted.",
          } as RunEventInput,
          { type: "session-finished", elapsedMs: 2_000 },
        ]),
      );
      const rowsFor = (ref: string) => {
        const [b, code] = ref.split("/");
        return report.mutants.filter((m) => `${m.batchIndex}` === b && m.mutantCode === code);
      };
      const lists: Record<string, readonly string[]> = {
        platformArtifactKills: (report.platformArtifactKills?.byMechanism ?? []).flatMap((g) => [
          ...g.mutants,
        ]),
        likelyEquivalentSurvivors: (report.likelyEquivalentSurvivors?.byRisk ?? []).flatMap((g) => [
          ...g.mutants,
        ]),
        flaggedMutants: report.assertionScreen?.flaggedMutants ?? [],
        matched: (report.readerMarkedEquivalent?.matched ?? []).map(
          (m) => `${m.batchIndex}/${m.mutantCode}`,
        ),
        contradicted: (report.readerMarkedEquivalent?.contradicted ?? []).map(
          (m) => `${m.batchIndex}/${m.mutantCode}`,
        ),
      };
      expect(lists).toEqual({
        platformArtifactKills: ["1/M0002"],
        likelyEquivalentSurvivors: ["1/M0001"],
        flaggedMutants: ["1/M0002"],
        matched: ["1/M0001"],
        contradicted: ["1/M0002"],
      });
      for (const ref of Object.values(lists).flat()) {
        const rows = rowsFor(ref);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.batchIndex).toBe(1);
      }
      // The banner names the same qualified ids, so a reader can act on a printed line.
      const banner = renderConsole(report);
      expect(banner).toContain("  1/M0002 is killed");
      expect(banner).toContain("  1/M0001: R-s1");
      // The per-mutant table names each row the way `lethal verify --survivors` takes it, since
      // this run has two batches and a bare M0001 would name two rows.
      expect(banner).toMatch(/^0\/M0001 /m);
      expect(banner).toMatch(/^1\/M0001 /m);
      expect(banner).not.toMatch(/^M0001 /m);
    });

    test("a single-batch run's table keeps the bare code (R231)", () => {
      const banner = renderConsole(
        buildReport(
          STATICS,
          seq([
            setGenerated(1),
            { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
            scored(mutant("M0001"), 0, "survived"),
            { type: "session-finished", elapsedMs: 1_000 },
          ]),
        ),
      );
      expect(banner).toMatch(/^M0001 /m);
      expect(banner).not.toMatch(/^0\/M0001/m);
    });
  });

  test("explains every hang-capable reason it can carry", () => {
    // Iterate the TABLE itself, not a hand-copied list of its keys: `Record<HangCapableReason,
    // string>` already forces a new union member to gain an entry at compile time, but a separate
    // literal array of reasons does not grow with the union, so a second reason could arrive with
    // this test still green and asserting nothing about it (design §3.2 plans three more).
    const entries = Object.entries(HANG_CAPABLE_EXPLANATIONS);
    // Iterating an empty object passes trivially, so non-emptiness is asserted separately: without
    // this, deleting every entry from the table would leave this test green, the empty-vs-empty
    // shape CLAUDE.md names as this project's signature bug.
    expect(entries.length).toBeGreaterThan(0);
    for (const [, explanation] of entries) {
      expect(explanation).toBeTruthy();
    }
  });
});

// R577: the kill-reproduction fields ride both fold sites, and the banner names the new cause.
describe("R577: killReproduced, reproducedFailure and kill-not-reproduced on the report", () => {
  const STATICS: FoldStatics = {
    caps: {
      kind: "al-runner-v3",
      authoritative: false,
      coverage: "none",
      deploy: "publish",
      isolation: "session",
    },
    buildSymbols: [],
  };
  const mutant = (id: string): MutantManifestEntry => ({
    mutantId: id,
    file: "Al/Probe.Codeunit.al",
    startIndex: 0,
    endIndex: 1,
    startLine: 1,
    operatorName: "lethal.remove-assignment",
    operatorVersion: "1.0.0",
    astHash: `hash-${id}`,
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Probe",
    procedureName: "P",
    originalText: "",
    mutatedText: "",
  });
  const report = () =>
    buildReport(
      STATICS,
      [
        {
          type: "mutation-set-generated",
          siteCount: 3,
          deployedCount: 3,
          hangCapableCount: 0,
          totalFiles: 1,
          instrumentableFiles: 1,
          notInstrumentedFiles: [],
          declarativeSiteFiles: [],
          preprocExcludedFiles: [],
          excludedByOnly: 0,
          excludedByExclude: 0,
          excludedByOperator: 0,
        },
        { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
        {
          type: "mutant-scored",
          mutant: mutant("M0001"),
          verdict: "killed",
          batchIndex: 0,
          durationMs: 5,
          coveringTests: ["Probe Tests.T1"],
          killingTest: "T1",
          killingTestFailure: "first text",
          killReproduced: true,
          reproducedFailure: "second text",
        },
        {
          type: "mutant-carried",
          mutant: mutant("M0002"),
          verdict: "killed",
          fromRunId: 1,
          batchIndex: 0,
          priorDurationMs: 5,
          coveringTests: ["Probe Tests.T1"],
          killingTest: "T1",
          killReproduced: true,
        },
        {
          type: "mutant-scored",
          mutant: mutant("M0003"),
          verdict: "error",
          batchIndex: 0,
          durationMs: 5,
          coveringTests: ["Probe Tests.T1"],
          cause: "kill-not-reproduced",
          failureNote: "kill-not-reproduced T1: ...",
        },
        { type: "session-finished", elapsedMs: 15 },
      ].map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent),
    );

  test("a scored and a carried reproduced kill keep the marker (and the text where there is one)", () => {
    const rows = new Map(report().mutants.map((m) => [m.mutantCode, m]));
    expect(rows.get("M0001")).toMatchObject({
      killReproduced: true,
      reproducedFailure: "second text",
    });
    expect(rows.get("M0002")?.killReproduced).toBe(true);
    expect("reproducedFailure" in (rows.get("M0002") ?? {})).toBe(false);
    expect("killReproduced" in (rows.get("M0003") ?? {})).toBe(false);
  });

  test("the banner's error breakdown names kill-not-reproduced, and counts.unstable does not", () => {
    const r = report();
    expect(renderConsole(r)).toContain(", kill-not-reproduced 1");
    expect(r.counts.unstable).toBe(0);
  });

  test("the legacy-report shim carries both fields on a scored and on a carried outcome (M2: it copies field by field, as R86 lost killingTestFailure)", () => {
    const base = { batchIndex: 0, coveringTests: ["Probe Tests.T1"], killingTest: "T1" } as const;
    const r = legacyBuildReport({
      caps: STATICS.caps,
      baselineGreen: true,
      batches: 1,
      outcomes: [
        {
          ...base,
          mutant: mutant("M0001"),
          verdict: "killed",
          killReproduced: true,
          reproducedFailure: "again",
        },
        {
          ...base,
          mutant: mutant("M0002"),
          verdict: "killed",
          carried: true,
          killReproduced: true,
        },
      ],
      unsupportedTests: [],
      notInstrumented: { totalFiles: 1, files: [] },
      timings: { totalMs: 0, generateMutationSetMs: 0, deployMs: 0, baselineMs: 0 },
      untargetedTriggerCount: 0,
      baselineTests: [],
    });
    const rows = new Map(r.mutants.map((m) => [m.mutantCode, m]));
    expect(rows.get("M0001")).toMatchObject({ killReproduced: true, reproducedFailure: "again" });
    expect(rows.get("M0002")?.killReproduced).toBe(true);
  });
});

// R1049: BC records no coverage line inside a [NonDebuggable] member, so a no-coverage mutant there
// is not shown to be untested. The flag is a manifest (site) property; no report field carries it.
describe("buildReport: nondebuggable-no-coverage (R1049)", () => {
  const caveatsOf = (
    coverage: "none" | "procedure" | "al-runner",
    verdict: "no-coverage" | "survived",
    nonDebuggable: boolean,
    kind: "bcdev" | "al-runner-v3" = "bcdev",
  ): readonly Caveat[] => {
    const statics: FoldStatics = {
      caps: {
        kind,
        authoritative: true,
        coverage,
        deploy: "publish",
        isolation: "session",
      },
      buildSymbols: [],
    };
    const events = (
      [
        {
          type: "mutation-set-generated",
          siteCount: 1,
          deployedCount: 1,
          hangCapableCount: 0,
          totalFiles: 1,
          instrumentableFiles: 1,
          notInstrumentedFiles: [],
          declarativeSiteFiles: [],
          preprocExcludedFiles: [],
          excludedByOnly: 0,
          excludedByExclude: 0,
          excludedByOperator: 0,
        },
        { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
        {
          type: "mutant-scored",
          mutant: {
            mutantId: "M0001",
            file: "Secrets.Codeunit.al",
            startIndex: 100,
            endIndex: 140,
            startLine: 10,
            operatorName: "lethal.remove-assignment",
            operatorVersion: "1.0.0",
            astHash: "hash-M0001",
            objectType: "codeunit",
            codeunitId: 50100,
            codeunitName: "Secrets",
            procedureName: "Store",
            procedureScope: "public",
            originalText: "X := 1;",
            mutatedText: "",
            ...(nonDebuggable ? { nonDebuggable: true as const } : {}),
          },
          verdict,
          batchIndex: 0,
          durationMs: 1,
          coveringTests: [],
        },
        { type: "session-finished", elapsedMs: 1 },
      ] satisfies RunEventInput[]
    ).map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
    return buildReport(statics, events).validity.caveats;
  };

  test("raised for a no-coverage mutant in a [NonDebuggable] member under procedure coverage", () => {
    expect(caveatsOf("procedure", "no-coverage", true)).toContain("nondebuggable-no-coverage");
  });

  test("not raised under coverageMode none", () => {
    expect(caveatsOf("none", "no-coverage", true)).not.toContain("nondebuggable-no-coverage");
  });

  test("not raised for a no-coverage mutant outside such a member", () => {
    expect(caveatsOf("procedure", "no-coverage", false)).not.toContain("nondebuggable-no-coverage");
  });

  test("not raised on al-runner v3, which covers [NonDebuggable] code", () => {
    expect(caveatsOf("al-runner", "no-coverage", true, "al-runner-v3")).not.toContain(
      "nondebuggable-no-coverage",
    );
  });

  test("not raised for a [NonDebuggable] mutant that has another verdict", () => {
    expect(caveatsOf("procedure", "survived", true)).not.toContain("nondebuggable-no-coverage");
  });
});
