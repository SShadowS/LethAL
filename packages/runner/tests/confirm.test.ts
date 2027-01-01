import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupeSpecs, identitySiteKey, numberIdentityOrdinals } from "@lethal/schemata";
import {
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_READER_TAG,
  onlyAloneNoteOf,
  refusedNearbyNoteOf,
  refusedNearbyTests,
  refusedReachedNoteOf,
} from "../src/al-runner-v3-backend";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { hashSourceSnapshot } from "../src/baseline-snapshot";
import { ownLethalBuild } from "../src/build-inputs";
import { confirmMergeFromCli, confirmSessionOf, parseCliConfig } from "../src/cli";
import {
  CONFIRMATION_VERSION,
  CONFIRM_UNREACHED_TABLES,
  ConfirmBackendNotBcdevError,
  ConfirmDuplicateKeyError,
  ConfirmEmptySetError,
  ConfirmExactSitesError,
  ConfirmFlagsMismatchError,
  ConfirmInputMeasureModeError,
  ConfirmInputNotReportError,
  ConfirmInputNotV3Error,
  ConfirmInputPartialError,
  ConfirmKeyMatchError,
  ConfirmLethalMismatchError,
  ConfirmMergeBcNotBcdevError,
  ConfirmMergeBcPartialError,
  ConfirmMergeBcRowNotMeasuredError,
  ConfirmMergeInputShaError,
  ConfirmMergeMissingKeyError,
  ConfirmMergeNotConfirmRunError,
  ConfirmMergeNotedChoiceError,
  ConfirmMergeSelectionMismatchError,
  ConfirmMergeUnselectedKeyError,
  ConfirmNotedNoneMarkedError,
  ConfirmResumeError,
  ConfirmSourceMismatchError,
  ConfirmSuiteMismatchError,
  type ScopeFacts,
  V3_NOCOV_REFUSAL_LEAD,
  assertSameScope,
  drawSample,
  isNotedNoCoverage,
  isNotedSurvivor,
  mergeConfirmation,
  narrowToConfirmed,
  planConfirm,
  renderConfirmation,
  scopeOfReport,
  sha256Hex,
} from "../src/confirm";
import type { MutantPrune, RunEvent } from "../src/events";
import type { FilesByName } from "../src/files-in-app";
import { keyOf } from "../src/mutant-key";
import {
  generateMutationSet,
  identityOrdinalsOf,
  operatorTiers,
  runSession,
  unsupportedCoverageNote,
} from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../src/report";
import { REPORT_SCHEMA_VERSION, renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { unreachedTableNote } from "../src/unreached-table";
import { conformsTo } from "./helpers/json-schema-subset";

/**
 * PR-171 (R1122). Each test names the guard it pins; each guard was red-checked by reverting it.
 * Nothing here touches /coord, a server or a real backend.
 */

const ONLY_ALONE_NOTE = onlyAloneNoteOf(["R.x"]);
const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
  name: "Confirm Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});

// `Twice` holds two byte-identical statements in ONE procedure: identity twins (R193).
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOver(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;

    procedure Twice(var N: Integer)
    begin
        N := N + 1;
        N := N + 1;
    end;
}
`;
const FILE = "SandboxLogic.Codeunit.al";
const TEST_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T()
    begin
    end;
}
`;

const CAPS: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "al-runner-v3",
  authoritative: false,
};

class StubBackend implements ExecutionBackend {
  deploys = 0;
  private activations: Array<string | null> = [];
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
  capabilities(): BackendCapabilities {
    return CAPS;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<CompiledArtifact | null> {
    this.deploys++;
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.activations.push(id);
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      ...(active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: ["IsOver", "Twice"].map((procedure) => ({
                objectType: "Codeunit",
                objectId: 79000,
                procedure,
              })),
            },
          }
        : {}),
      ...(opts.coverage === "none"
        ? { attestation: { observedAny: true, identityMismatch: false } }
        : {}),
    };
  }
}

async function withProject<T>(
  body: (projectDir: string, root: string) => Promise<T>,
  target = TARGET_AL,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-confirm-"));
  const projectDir = join(root, "app");
  await Bun.write(join(projectDir, FILE), target);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "SandboxTests.Codeunit.al"), TEST_AL);
  await Bun.write(join(root, "tests", "app.json"), APP_JSON);
  try {
    return await body(projectDir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

let runCounter = 0;
async function session(
  projectDir: string,
  root: string,
  extra: Partial<SessionConfig> = {},
  events: RunEvent[] = [],
): Promise<{ report: SessionReport; backend: StubBackend }> {
  const store = new ResultsStore(":memory:");
  const backend = new StubBackend();
  try {
    const report = await runSession({
      emit: [(e) => events.push(e)],
      backend,
      store,
      projectDir,
      testDir: join(root, "tests"),
      instrumentedDir: join(root, `instr-${runCounter++}`),
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      ...extra,
    });
    return { report, backend };
  } finally {
    store.close();
  }
}

/** A v3 report: one unfiltered stub run, with the rows `edit` names re-marked. */
function marked(
  report: SessionReport,
  edit: (m: MutantOutcome, i: number) => Partial<MutantOutcome>,
): SessionReport {
  return { ...report, mutants: report.mutants.map((m, i) => ({ ...m, ...edit(m, i) })) };
}
const NOTE = refusedNearbyNoteOf(["Other.t"]);

function confirmInput(report: SessionReport): { input: unknown; inputSha256: string } {
  const text = JSON.stringify(report);
  return { input: JSON.parse(text), inputSha256: sha256Hex(text) };
}

/** Run a confirm session and return what it threw (or its report) and how often it deployed. */
async function confirmRun(
  projectDir: string,
  root: string,
  v3: SessionReport,
  extra: Partial<SessionConfig> = {},
  confirm: { sample?: number; seed?: string; noted?: "only-alone" } = { sample: 0 },
  events: RunEvent[] = [],
): Promise<{ error?: unknown; report?: SessionReport; deploys: number }> {
  const store = new ResultsStore(":memory:");
  const backend = new StubBackend();
  try {
    const report = await runSession({
      emit: [(e) => events.push(e)],
      backend,
      store,
      projectDir,
      testDir: join(root, "tests"),
      instrumentedDir: join(root, `instr-${runCounter++}`),
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      confirm: { inputPath: "v3.json", ...confirmInput(v3), ...confirm },
      ...extra,
    });
    return { report, deploys: backend.deploys };
  } catch (error) {
    return { error, deploys: backend.deploys };
  } finally {
    store.close();
  }
}

// --------------------------------------------------------------------------------------------
// The key
// --------------------------------------------------------------------------------------------

describe("keyOf moved to src", () => {
  test("is the itest's keyOf (re-exported), with the ordinal only when non-zero", async () => {
    const itest = await import("../itest/mutant-equality");
    expect(itest.keyOf).toBe(keyOf);
    const m = {
      astHash: "h",
      codeunitName: "C",
      procedureName: "",
      triggerName: "OnX",
      operatorName: "op",
      operatorMajor: 2,
    } as MutantOutcome;
    expect(keyOf(m)).toBe("h|C|OnX|op|2");
    expect(keyOf({ ...m, identityOrdinal: 0 })).toBe("h|C|OnX|op|2");
    expect(keyOf({ ...m, identityOrdinal: 3 })).toBe("h|C|OnX|op|2|3");
  });
});

// --------------------------------------------------------------------------------------------
// Selection
// --------------------------------------------------------------------------------------------

/** A minimal v3 report of `n` rows, for the pure selection tests. */
type Row = Partial<MutantOutcome> & { verdict: MutantOutcome["verdict"] };

function v3Rows(rows: ReadonlyArray<Row>): SessionReport {
  return {
    schemaVersion: 3,
    backend: "al-runner-v3",
    preprocessorSymbols: [],
    identityScheme: 51,
    sourceSha256: "s".repeat(64),
    testSourceSha256: "t".repeat(64),
    otherFiles: { app: {}, tests: {} },
    lethal: { version: "1.0.0", commit: "abc123456", sourceSha256: "1".repeat(64) },
    dependencySourceSha256: "d".repeat(64),
    mutants: rows.map((r, i) => ({
      mutantCode: `M${i}`,
      file: "F.al",
      line: i + 1,
      operatorName: "op",
      batchIndex: 0,
      astHash: `h${i}`,
      codeunitName: "C",
      procedureName: "P",
      operatorMajor: 1,
      ...r,
    })),
  } as unknown as SessionReport;
}

function plan(report: SessionReport, extra: Partial<Parameters<typeof planConfirm>[0]> = {}) {
  const { input, inputSha256 } = confirmInput(report);
  return planConfirm({
    inputPath: "v3.json",
    input,
    inputSha256,
    resume: false,
    exactSites: false,
    ...extra,
  });
}

describe("selection: planConfirm", () => {
  const report = v3Rows([
    { verdict: "survived", failureNote: NOTE }, // h0 noted
    { verdict: "survived" }, // h1 unnoted
    { verdict: "killed", failureNote: NOTE }, // h2 killed, never selected
    {
      verdict: "no-coverage",
      failureNote: `${V3_NOCOV_REFUSAL_LEAD}: mutant covered by test(s) x`,
    }, // h3
    { verdict: "no-coverage", failureNote: "unsupported test type: nothing" }, // h4 not R609
    { verdict: "survived", failureNote: `x ${V3_REFUSED_NEARBY_TAG}` }, // h5 noted, another note first
    { verdict: "survived" }, // h6 unnoted
  ]);

  // R1410. Red: read the refused-test tag with startsWith.
  test("selects the noted survivors, wherever the tag stands, and the R609 no-coverage rows, and no one else", () => {
    const p = plan(report, { sample: 0 });
    expect(p.given.selected).toEqual([
      { key: "h0|C|P|op|1", group: "noted" },
      { key: "h3|C|P|op|1", group: "nocov-noted" },
      { key: "h5|C|P|op|1", group: "noted" },
    ]);
  });

  test("the sample draws unnoted survivors only (never a noted, killed or other row)", () => {
    const p = plan(report, { sample: 99 });
    const sample = p.given.selected.filter((s) => s.group === "sample").map((s) => s.key);
    expect(sample.sort()).toEqual(["h1|C|P|op|1", "h6|C|P|op|1"]);
  });

  // PR-856 (R1406). Red: drop the tag from `isNotedSurvivor`, or its verdict check (the last two).
  test("an only-alone survivor is noted although a carry-walk note stands first; a known survivor or a kill is not", () => {
    const failureNote = `[singleinstance-carry-walk-failed: x] ${NOTE} ${ONLY_ALONE_NOTE}`;
    const p = plan(
      v3Rows([
        { verdict: "survived", failureNote },
        { verdict: "known-survivor", failureNote },
        { verdict: "killed", failureNote },
      ]),
      { sample: 0 },
    );
    expect(p.given.selected).toEqual([{ key: "h0|C|P|op|1", group: "noted" }]);
  });

  describe("PR-858: --confirm-noted only-alone", () => {
    const alone = `${NOTE} ${ONLY_ALONE_NOTE}`;
    const rows = v3Rows([
      { verdict: "survived", failureNote: `[carry: x] ${alone}` }, // h0 marked, another note first
      { verdict: "survived", failureNote: NOTE }, // h1 noted, not marked
      { verdict: "no-coverage", failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x` }, // h2
      { verdict: "survived" }, // h3 unnoted
      // h4 never sent. Guards the verdict check only: a real known-survivor row carries no note.
      { verdict: "known-survivor", failureNote: alone },
    ]);

    test("sends the marked survivors only, and records the choice", () => {
      const p = plan(rows, { sample: 0, noted: "only-alone" });
      expect(p.given.selected).toEqual([{ key: "h0|C|P|op|1", group: "noted" }]);
      expect(p.given.noted).toBe("only-alone");
      expect("noted" in plan(rows, { sample: 0 }).given).toBe(false);
    });

    test("the sample is the one `all` draws: a left-out survivor does not join its pool", () => {
      const drawn = (noted?: "only-alone") =>
        plan(rows, { sample: 99, ...(noted !== undefined ? { noted } : {}) })
          .given.selected.filter((s) => s.group === "sample")
          .map((s) => s.key);
      expect(drawn("only-alone")).toEqual(["h3|C|P|op|1"]);
      expect(drawn("only-alone")).toEqual(drawn());
    });

    test("no marked `survived` row: refused, although a sample could be drawn", () => {
      const none = { ...rows, mutants: rows.mutants.slice(1) } as SessionReport;
      expect(() => plan(none, { sample: 5, noted: "only-alone" })).toThrow(
        ConfirmNotedNoneMarkedError,
      );
      expect(() => plan(none, { sample: 5 })).not.toThrow();
    });
  });

  test("n bounds the sample; 0 turns it off; the default is 30", () => {
    expect(
      plan(report, { sample: 1 }).given.selected.filter((s) => s.group === "sample"),
    ).toHaveLength(1);
    expect(
      plan(report, { sample: 0 }).given.selected.filter((s) => s.group === "sample"),
    ).toHaveLength(0);
    expect(plan(report).given.sample).toBe(30);
  });

  test("the draw is deterministic, seeded by the input's sha256 unless a seed is given", () => {
    const a = plan(report, { sample: 1 });
    const b = plan(report, { sample: 1 });
    expect(a.given.selected).toEqual(b.given.selected);
    expect(a.given.seed).toBe(a.given.inputSha256);
    const keys = Array.from({ length: 40 }, (_, i) => `k${i}`);
    expect(drawSample(keys, 5, "s1")).toEqual(drawSample([...keys].reverse(), 5, "s1"));
    expect(drawSample(keys, 5, "s1")).not.toEqual(drawSample(keys, 5, "s2"));
    expect(new Set(drawSample(keys, 5, "s1")).size).toBe(5);
    expect(plan(report, { sample: 1, seed: "custom" }).given.seed).toBe("custom");
  });

  test("the note tests: isNotedSurvivor and isNotedNoCoverage read failureNote and the verdict", () => {
    const base = { astHash: "h" } as MutantOutcome;
    expect(isNotedSurvivor({ ...base, verdict: "survived", failureNote: NOTE })).toBe(true);
    expect(isNotedSurvivor({ ...base, verdict: "killed", failureNote: NOTE })).toBe(false);
    expect(isNotedSurvivor({ ...base, verdict: "survived" })).toBe(false);
    expect(
      isNotedNoCoverage({
        ...base,
        verdict: "no-coverage",
        failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x`,
      }),
    ).toBe(true);
    expect(
      isNotedNoCoverage({
        ...base,
        verdict: "survived",
        failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x`,
      }),
    ).toBe(false);
  });

  test("R609's writer and this reader agree: unsupportedCoverageNote starts with the lead", () => {
    const note = unsupportedCoverageNote(["A.t"], new Map(), new Map(), new Set(["A.t"]));
    expect(note.startsWith(V3_NOCOV_REFUSAL_LEAD)).toBe(true);
    expect(isNotedNoCoverage({ verdict: "no-coverage", failureNote: note } as MutantOutcome)).toBe(
      true,
    );
    // a permissions refusal is not R609's note
    const other = unsupportedCoverageNote(["A.t"], new Map([["A.t", "no permission"]]));
    expect(isNotedNoCoverage({ verdict: "no-coverage", failureNote: other } as MutantOutcome)).toBe(
      false,
    );
  });

  test("refuses: nothing to confirm", () => {
    const none = v3Rows([{ verdict: "survived" }, { verdict: "killed" }]);
    expect(() => plan(none, { sample: 0 })).toThrow(ConfirmEmptySetError);
    // with a sample the same report has something to select
    expect(plan(none, { sample: 5 }).given.selected).toHaveLength(1);
  });

  test("refuses: the input is not a SessionReport", () => {
    for (const bad of [
      null,
      [],
      "x",
      {},
      { mutants: [] },
      { mutants: [], backend: "al-runner-v3" },
    ]) {
      expect(() => planConfirm({ ...basePlan(), input: bad })).toThrow(ConfirmInputNotReportError);
    }
    // Each field alone: the other three are present, so only that one check can refuse.
    const ok = { mutants: [], backend: "al-runner-v3", schemaVersion: 3 };
    for (const [field, bad] of [
      ["mutants", { ...ok, mutants: "x" }],
      ["backend", { ...ok, backend: 1 }],
      ["schemaVersion", { ...ok, schemaVersion: "3" }],
    ] as const) {
      expect(() => planConfirm({ ...basePlan(), input: bad }), field).toThrow(`no \`${field}\``);
    }
  });

  test("refuses: the input's run was not al-runner-v3", () => {
    expect(() => plan({ ...report, backend: "bcdev" } as SessionReport)).toThrow(
      ConfirmInputNotV3Error,
    );
  });

  // PR-739: --confirm-from never confirms a measurement of an al-runner build (it would lose the mark).
  test("refuses: the input is a measure-mode run", () => {
    expect(() => plan({ ...report, alRunnerMeasure: "none" } as SessionReport)).toThrow(
      ConfirmInputMeasureModeError,
    );
  });

  test("refuses: a partial input (quarantined, time budget, stranded)", () => {
    const partial = [
      { quarantined: { reason: "r" } },
      { timeBudget: { budgetSeconds: 1, unscheduledCount: 1, batchesNotStarted: 0 } },
    ];
    for (const p of partial) {
      expect(() => plan({ ...report, ...p } as unknown as SessionReport)).toThrow(
        ConfirmInputPartialError,
      );
    }
    const stranded = marked(report, (_m, i) =>
      i === 1 ? { verdict: "error", cause: "stranded" } : {},
    );
    expect(() => plan(stranded)).toThrow(ConfirmInputPartialError);
  });

  test("refuses: --resume and the recheck's exactSites", () => {
    expect(() => plan(report, { resume: true })).toThrow(ConfirmResumeError);
    expect(() => plan(report, { exactSites: true })).toThrow(ConfirmExactSitesError);
  });

  test("refuses: a key two rows of the input share", () => {
    const dup = v3Rows([
      { verdict: "survived", failureNote: NOTE },
      { verdict: "survived", failureNote: NOTE, astHash: "h0" },
    ]);
    expect(() => plan(dup)).toThrow(ConfirmDuplicateKeyError);
  });
});

function basePlan(): Parameters<typeof planConfirm>[0] {
  return {
    inputPath: "v3.json",
    input: null,
    inputSha256: "0".repeat(64),
    resume: false,
    exactSites: false,
  };
}

// --------------------------------------------------------------------------------------------
// Scope comparison
// --------------------------------------------------------------------------------------------

describe("assertSameScope", () => {
  const base = scopeOfReport(v3Rows([{ verdict: "survived" }]));

  test("equal scopes pass, and order inside a list does not matter", () => {
    expect(() => assertSameScope(base, { ...base })).not.toThrow();
    expect(() =>
      assertSameScope({ ...base, only: ["a", "b"] }, { ...base, only: ["b", "a"] }),
    ).not.toThrow();
  });

  test("refuses a differing --only, --exclude, --operator, --lines or preprocessor symbol set", () => {
    for (const f of ["only", "exclude", "operators", "lines", "preprocessorSymbols"] as const) {
      expect(() => assertSameScope(base, { ...base, [f]: ["x"] }), f).toThrow(
        ConfirmFlagsMismatchError,
      );
    }
  });

  test("refuses a differing --tests-only or --exclude-test", () => {
    for (const f of ["testsOnly", "excludeTests"] as const) {
      expect(() => assertSameScope(base, { ...base, [f]: ["x"] }), f).toThrow(
        ConfirmSuiteMismatchError,
      );
    }
  });

  test("PR-177: a differing or absent dependency sha does not refuse", () => {
    expect(() => assertSameScope(base, { ...base, dependencySourceSha256: "z" })).not.toThrow();
    expect(() =>
      assertSameScope(base, { ...base, dependencySourceSha256: undefined }),
    ).not.toThrow();
  });

  test("PR-177: the scope check follows hashSourceSnapshot: an .al change refuses, a version-only app.json change passes", () => {
    const snap = (al: string, appJson: string) =>
      new Map([
        ["A.Codeunit.al", Buffer.from(al)],
        ["app.json", Buffer.from(appJson)],
      ]);
    const facts = (m: ReadonlyMap<string, Buffer>) => ({
      ...base,
      sourceSha256: hashSourceSnapshot(m, []),
    });
    const ref = facts(snap("codeunit 1 A { }", '{"id":"x","version":"1.0.0.0"}'));
    expect(() =>
      assertSameScope(ref, facts(snap("codeunit 1 A { } ", '{"id":"x","version":"1.0.0.0"}'))),
    ).toThrow(ConfirmSourceMismatchError);
    expect(() =>
      assertSameScope(ref, facts(snap("codeunit 1 A { }", '{"id":"x","version":"9.9.9.9"}'))),
    ).not.toThrow();
  });

  test("refuses a differing source sha or identity scheme, and an absent one", () => {
    expect(() => assertSameScope(base, { ...base, sourceSha256: "z" })).toThrow(
      ConfirmSourceMismatchError,
    );
    expect(() => assertSameScope(base, { ...base, identityScheme: 1 })).toThrow(
      ConfirmSourceMismatchError,
    );
    const unknown = { ...base, sourceSha256: undefined };
    expect(() => assertSameScope(unknown, unknown)).toThrow(ConfirmSourceMismatchError);
  });

  describe("R1567: the tests' source and the other files", () => {
    const said = (a: ScopeFacts, b: ScopeFacts): string => {
      try {
        assertSameScope(a, b);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfirmSourceMismatchError);
        return (e as Error).message;
      }
      return "passed";
    };
    const files = (app: FilesByName, tests: FilesByName = {}): ScopeFacts => ({
      ...base,
      otherFiles: { app, tests },
    });

    test("another test source refuses, and so does one that neither side knows", () => {
      expect(said(base, { ...base, testSourceSha256: "z" })).toContain("the tests' AL source");
      const unknown = { ...base, testSourceSha256: undefined };
      expect(said(unknown, unknown)).toContain("testSourceSha256 absent vs absent");
    });

    test("a changed, added or removed file refuses and is named, with whose it is", () => {
      expect(said(files({ "a.rdlc": "1" }), files({ "a.rdlc": "1" }))).toBe("passed");
      expect(
        said(files({ "a.rdlc": "1", "b.xlf": "1" }), files({ "a.rdlc": "2", "c.txt": "1" })),
      ).toContain("the app's other files: a.rdlc (changed), b.xlf (removed), c.txt (added)");
      const tests = said(files({}, { "data.xml": "1" }), files({}, { "data.xml": "2" }));
      expect(tests).toContain("the tests' other files: data.xml (changed)");
      expect(tests).not.toContain("the app's");
    });

    test("more than five are counted, not listed", () => {
      const many = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((i) => [`${i}.xlf`, "1"]));
      const text = said(files(many), files({}));
      expect(text).toContain("5.xlf (removed) and 2 more");
      expect(text).not.toContain("6.xlf");
    });

    test("not known and not recorded refuse, also when both sides say the same", () => {
      expect(said(files(null), files(null))).toContain("the app's other files: not known");
      expect(said(files({}, null), files({}))).toContain("the tests' other files: not known");
      const older = { ...base, otherFiles: undefined };
      expect(said(older, older)).toContain("made before R1567");
      expect(said(older, base)).toContain("made before R1567");
    });

    test("the message says what to do, and names line ends as a possible cause", () => {
      const text = said(base, { ...base, testSourceSha256: "z" });
      expect(text).toContain("Make the al-runner report again");
      expect(text).toContain("other line ends (CRLF or LF)");
    });
  });

  describe("R1574: which LethAL made the two runs", () => {
    const said = (alRunner: ScopeFacts["lethal"], bc: ScopeFacts["lethal"]): string => {
      try {
        assertSameScope({ ...base, lethal: alRunner }, { ...base, lethal: bc });
      } catch (e) {
        expect(e).toBeInstanceOf(ConfirmLethalMismatchError);
        return (e as Error).message;
      }
      return "passed";
    };
    const one = { version: "1.0.0", commit: "aaaaaaaaa", sourceSha256: "1".repeat(64) };
    const two = { version: "1.0.0", commit: "bbbbbbbbb", sourceSha256: "2".repeat(64) };
    const goBack = "make the BC run with the LethAL that made the al-runner report, or";
    const again = "make the al-runner report again";

    test("the same files pass, also under another commit or version", () => {
      expect(said(one, { ...one })).toBe("passed");
      expect(said(one, { version: "1.0.1", sourceSha256: one.sourceSha256 })).toBe("passed");
    });

    test("another build refuses, names both sides, and says to go back first", () => {
      const text = said(one, two);
      expect(text).toContain("The al-runner run: LethAL 1.0.0, commit aaaaaaaaa, own files 1111");
      expect(text).toContain("The BC run: LethAL 1.0.0, commit bbbbbbbbb, own files 2222");
      expect(text).toContain(`${goBack} ${again}`);
    });

    test("not known and not recorded refuse, also when both sides say the same", () => {
      const changed = { ...one, sourceSha256: null };
      expect(said(changed, changed)).toContain("its own files changed during the run");
      expect(said(undefined, undefined)).toContain("made before R1574");
      // A report is a file: one edited by hand is refused by name as well.
      const fromFile = (json: string) => JSON.parse(json) as ScopeFacts["lethal"];
      expect(said(fromFile("null"), fromFile("null"))).toContain("made before R1574");
      expect(said(fromFile("{}"), fromFile("{}"))).toContain("could not be read");
      // Nobody can go back to a LethAL that is not known.
      for (const l of [changed, undefined]) {
        expect(said(l, one)).toContain(again);
        expect(said(l, one)).not.toContain(goBack);
        expect(said(one, l)).toContain(goBack);
      }
    });

    test("after another source, that is what it says", () => {
      expect(() =>
        assertSameScope(base, { ...base, sourceSha256: "z", lethal: undefined }),
      ).toThrow(ConfirmSourceMismatchError);
    });
  });
});

// --------------------------------------------------------------------------------------------
// Narrowing (needs a real generated set)
// --------------------------------------------------------------------------------------------

describe("narrowToConfirmed: after numbering, over the full set", () => {
  test("keeps exactly the selected sites; the second twin (ordinal 1) is selected and joins", async () => {
    await withProject(async (projectDir) => {
      const set = await generateMutationSet(projectDir);
      const ordinals = identityOrdinalsOf(set);
      const tierOf = (n: string) => operatorTiers.get(n);
      // Every key of the full set, with its ordinal, from the numbering over the FULL set.
      const all = set.files.flatMap((f) => dedupeSpecs(f.specs, tierOf));
      expect(all.length).toBeGreaterThan(2);
      const twinKey = [...ordinals.values()].some((n) => n > 0);
      expect(twinKey).toBe(true);
      // Build the keys the same way a report row would carry them.
      const { identityEntriesOf } = await import("@lethal/schemata");
      const entries = set.files.flatMap((f) => identityEntriesOf(f, dedupeSpecs(f.specs, tierOf)));
      const keyOfEntry = (e: (typeof entries)[number]) => {
        const o =
          ordinals.get(identitySiteKey(e.file, e.startIndex, e.endIndex, e.operatorName)) ?? 0;
        return o > 0 ? `${e.tuple}|${o}` : e.tuple;
      };
      const second = entries.find(
        (e) =>
          (ordinals.get(identitySiteKey(e.file, e.startIndex, e.endIndex, e.operatorName)) ?? 0) ===
          1,
      );
      if (second === undefined) throw new Error("fixture has no second twin");
      const selected = [{ key: keyOfEntry(second), group: "noted" as const }];
      const r = narrowToConfirmed(set.files, ordinals, tierOf, selected);
      const kept = r.files.flatMap((f) => f.specs);
      expect(kept).toHaveLength(1);
      expect(r.excluded).toBe(all.length - 1);
      expect(kept[0]?.before.startIndex).toBe(second.startIndex);
    });
  });

  test("refuses a selected key that matches no site, naming it", async () => {
    await withProject(async (projectDir) => {
      const set = await generateMutationSet(projectDir);
      const err = (() => {
        try {
          narrowToConfirmed(set.files, identityOrdinalsOf(set), (n) => operatorTiers.get(n), [
            { key: "nope|C|P|op|1", group: "noted" },
          ]);
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(ConfirmKeyMatchError);
      expect((err as ConfirmKeyMatchError).unmatched).toEqual(["nope|C|P|op|1"]);
    });
  });

  test("refuses a selected key two sites share (ordinals that do not separate the twins)", async () => {
    await withProject(async (projectDir) => {
      const set = await generateMutationSet(projectDir);
      const real = identityOrdinalsOf(set);
      // The twins' ordinals flattened to 0, as a numbering over a filtered set could leave them.
      const flat = new Map([...real.keys()].map((k) => [k, 0] as const));
      const { identityEntriesOf } = await import("@lethal/schemata");
      const tierOf = (n: string) => operatorTiers.get(n);
      const entries = set.files.flatMap((f) => identityEntriesOf(f, dedupeSpecs(f.specs, tierOf)));
      const counts = new Map<string, number>();
      for (const e of entries) counts.set(e.tuple, (counts.get(e.tuple) ?? 0) + 1);
      const twin = [...counts].find(([, n]) => n > 1)?.[0];
      if (twin === undefined) throw new Error("fixture has no twins");
      const err = (() => {
        try {
          narrowToConfirmed(set.files, flat, tierOf, [{ key: twin, group: "noted" }]);
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(ConfirmKeyMatchError);
      expect((err as ConfirmKeyMatchError).ambiguous).toEqual([twin]);
    });
  });

  test("numberIdentityOrdinals over the filtered set would number the twin 0: the order matters", async () => {
    await withProject(async (projectDir) => {
      const set = await generateMutationSet(projectDir);
      const full = identityOrdinalsOf(set);
      const tierOf = (n: string) => operatorTiers.get(n);
      const { identityEntriesOf } = await import("@lethal/schemata");
      const entries = set.files.flatMap((f) => identityEntriesOf(f, dedupeSpecs(f.specs, tierOf)));
      const second = entries.find(
        (e) =>
          (full.get(identitySiteKey(e.file, e.startIndex, e.endIndex, e.operatorName)) ?? 0) === 1,
      );
      if (second === undefined) throw new Error("fixture has no second twin");
      const alone = numberIdentityOrdinals([second]);
      expect(
        alone.get(
          identitySiteKey(second.file, second.startIndex, second.endIndex, second.operatorName),
        ),
      ).toBe(0);
    });
  });
});

// --------------------------------------------------------------------------------------------
// The session: --confirm-from reaches the mutant set AND the report, and every refusal comes
// before any deploy
// --------------------------------------------------------------------------------------------

describe("runSession with --confirm-from", () => {
  test("deploys exactly the selected mutants and records the narrowing (events and report)", async () => {
    await withProject(async (projectDir, root) => {
      const { report: full } = await session(projectDir, root);
      expect(full.confirm).toBeUndefined();
      const v3 = marked(full, (_m, i) => (i % 3 === 0 ? { failureNote: NOTE } : {}));
      const noted = v3.mutants.filter((m) => m.failureNote === NOTE);
      expect(noted.length).toBeGreaterThan(1);
      const events: RunEvent[] = [];
      const r = await confirmRun(projectDir, root, v3, {}, { sample: 0 }, events);
      if (r.report === undefined) throw r.error;
      expect(r.report.mutants.map(keyOf).sort()).toEqual(noted.map(keyOf).sort());
      expect(r.report.confirm?.selected).toHaveLength(noted.length);
      expect(r.report.confirm?.excludedSiteCount).toBe(v3.mutants.length - noted.length);
      // the site totals add up
      expect(r.report.mutants.length + (r.report.confirm?.excludedSiteCount ?? 0)).toBe(
        v3.mutants.length,
      );
      expect(r.report.validity.caveats).toContain("narrowed");
      expect(r.report.validity.reliability).toBe("narrowed");
      // both carriages: the given half on run-configured, the learned half on mutation-set-generated
      const configured = events.find((e) => e.type === "run-configured");
      const generated = events.find((e) => e.type === "mutation-set-generated");
      expect(configured?.type === "run-configured" ? configured.confirm?.sample : undefined).toBe(
        0,
      );
      expect(
        generated?.type === "mutation-set-generated" ? generated.excludedByConfirm : undefined,
      ).toBe(v3.mutants.length - noted.length);
    });
  });

  test("PR-858: only-alone deploys the marked mutants, and the report and its banner name the choice", async () => {
    await withProject(async (projectDir, root) => {
      const { report: full } = await session(projectDir, root);
      const alone = `${NOTE} ${ONLY_ALONE_NOTE}`;
      const v3 = marked(full, (_m, i) => ({ failureNote: i === 0 ? alone : NOTE }));
      const r = await confirmRun(projectDir, root, v3, {}, { sample: 0, noted: "only-alone" });
      if (r.report === undefined) throw r.error;
      expect(r.report.mutants.map(keyOf)).toEqual(v3.mutants.slice(0, 1).map(keyOf));
      expect(r.report.confirm?.noted).toBe("only-alone");
      expect(renderConsole(r.report)).toContain(
        "NARROWED (--confirm-from --confirm-noted only-alone): 1 mutant(s)",
      );
      expect(r.report.validity.scoreDescribes).toContain(
        "1 mutant(s) selected by --confirm-from --confirm-noted only-alone (",
      );
    });
  });

  test("twins: a sample that draws only the second twin (ordinal 1) joins and is not refused", async () => {
    await withProject(async (projectDir, root) => {
      const { report: full } = await session(projectDir, root);
      const second = full.mutants.find((m) => (m.identityOrdinal ?? 0) === 1);
      if (second === undefined) throw new Error("fixture has no second twin");
      const v3 = marked(full, (m) => (keyOf(m) === keyOf(second) ? { failureNote: NOTE } : {}));
      const r = await confirmRun(projectDir, root, v3);
      if (r.report === undefined) throw r.error;
      expect(r.report.mutants.map(keyOf)).toEqual([keyOf(second)]);
      expect(r.report.mutants[0]?.identityOrdinal).toBe(1);
    });
  });

  test("a report without --confirm-from has no confirm block and an unchanged mutant set", async () => {
    await withProject(async (projectDir, root) => {
      const a = await session(projectDir, root);
      const b = await session(projectDir, root);
      expect(a.report.confirm).toBeUndefined();
      expect(b.report.mutants.map(keyOf)).toEqual(a.report.mutants.map(keyOf));
      expect(a.report.validity.caveats).not.toContain("narrowed");
    });
  });

  describe("an edit between the al-runner run and the BC run", () => {
    /** One old al-runner kill that nothing sends to BC, then `edit`: what the confirm run and the merge each say. */
    async function editedBetween(
      edit: (projectDir: string, root: string) => Promise<unknown>,
      madeBy: Pick<SessionReport, "lethal"> = {},
    ) {
      return withProject(async (projectDir, root) => {
        await Bun.write(join(projectDir, "layouts", "Invoice.rdlc"), "old");
        const asV3 = (r: SessionReport) =>
          marked(r, (_m, i) =>
            i === 0
              ? { failureNote: NOTE }
              : i === 1
                ? { verdict: "killed", killingTest: "T" }
                : {},
          );
        const old = { ...asV3((await session(projectDir, root)).report), ...madeBy };
        await edit(projectDir, root);
        const confirm = await confirmRun(projectDir, root, old);
        // The merge must see it by itself too: here the BC run was confirmed against a report made after the edit, and
        // is then handed in beside the old one.
        const fresh = asV3((await session(projectDir, root)).report);
        const bc = await confirmRun(projectDir, root, fresh);
        if (bc.report?.confirm === undefined) throw bc.error ?? new Error("no confirm block");
        const { input, inputSha256 } = confirmInput(old);
        const said = (f: () => string): string => {
          try {
            return f();
          } catch (e) {
            return `refused: ${(e as Error).name}`;
          }
        };
        return {
          confirm:
            confirm.error === undefined
              ? `ran, ${confirm.deploys} deploy(s)`
              : `refused: ${(confirm.error as Error).name}, ${confirm.deploys} deploy(s)`,
          merge: said(() => {
            const merged = mergeConfirmation({
              v3: input as SessionReport,
              v3Sha256: inputSha256,
              bc: {
                ...bc.report,
                backend: "bcdev",
                confirm: { ...bc.report?.confirm, inputSha256 },
              } as unknown as SessionReport,
            });
            const kills = merged.mutants.filter(
              (m) => m.finalVerdict === "killed" && m.measuredBy === "al-runner-v3",
            );
            return `merged, ${kills.length} old al-runner kill(s) stand`;
          }),
        };
      });
    }
    const REFUSED = {
      confirm: "refused: ConfirmSourceMismatchError, 0 deploy(s)",
      merge: "refused: ConfirmSourceMismatchError",
    };

    test("control: with no edit the run goes on and the kill stands", async () => {
      expect(await editedBetween(async () => {})).toEqual({
        confirm: "ran, 1 deploy(s)",
        merge: "merged, 1 old al-runner kill(s) stand",
      });
    });

    test("R1574: a report made by another LethAL, or by one that is not known: refused by both", async () => {
      for (const sourceSha256 of ["f".repeat(64), null])
        expect(
          await editedBetween(async () => {}, { lethal: { version: "0.0.1", sourceSha256 } }),
        ).toEqual({
          confirm: "refused: ConfirmLethalMismatchError, 0 deploy(s)",
          merge: "refused: ConfirmLethalMismatchError",
        });
    });

    test("a layout: refused by both", async () => {
      expect(
        await editedBetween((p) => Bun.write(join(p, "layouts", "Invoice.rdlc"), "new")),
      ).toEqual(REFUSED);
    });

    test("a test file: refused by both", async () => {
      expect(
        await editedBetween((_p, root) =>
          Bun.write(
            join(root, "tests", "SandboxTests.Codeunit.al"),
            TEST_AL.replace("    begin\n", "    begin\n        // the assert is gone\n"),
          ),
        ),
      ).toEqual(REFUSED);
    });

    test("a data file of the tests: refused by both", async () => {
      expect(
        await editedBetween((_p, root) => Bun.write(join(root, "tests", "data.xml"), "<new/>")),
      ).toEqual(REFUSED);
    });

    test("a report and a log beside the app and the tests: not refused", async () => {
      const beside = async (dir: string) => {
        await Bun.write(join(dir, "v3.json"), "{}");
        await Bun.write(join(dir, "console.log"), "x");
      };
      const kept = await editedBetween(async (p, root) => {
        await beside(p);
        await beside(join(root, "tests"));
      });
      expect(kept).toEqual({
        confirm: "ran, 1 deploy(s)",
        merge: "merged, 1 old al-runner kill(s) stand",
      });
    });
  });

  describe("R1567: what a compile leaves in the project", () => {
    const leave = async (dir: string) => {
      await Bun.write(join(dir, "LethAL_Confirm Fixture_1.0.0.0.app"), "built");
      await Bun.write(join(dir, ".alpackages", "Microsoft_System.app"), "new symbols");
      await Bun.write(join(dir, ".vscode", "launch.xml"), "new");
      await Bun.write(join(dir, "rad.json"), "{}");
      await Bun.write(join(dir, "Translations", "Confirm Fixture.g.xlf"), "new");
    };
    const withFeature = (dir: string, features: string[]) =>
      Bun.write(join(dir, "app.json"), JSON.stringify({ ...JSON.parse(APP_JSON), features }));

    /** The app and the tests both have `features`; a compile of both between the two runs. */
    const compiledBetween = (features: string[]) =>
      withProject(async (projectDir, root) => {
        for (const d of [projectDir, join(root, "tests")]) await withFeature(d, features);
        const { report } = await session(projectDir, root);
        const old = marked(report, (_m, i) => (i === 0 ? { failureNote: NOTE } : {}));
        for (const d of [projectDir, join(root, "tests")]) await leave(d);
        return (await confirmRun(projectDir, root, old)).error;
      });

    test("the built app, new symbols and alc's own translation file: not refused", async () => {
      expect(await compiledBetween(["TranslationFile"])).toBeUndefined();
    });

    test("without the feature alc writes no such file, so a new one is an edit: refused", async () => {
      const error = await compiledBetween([]);
      expect(error).toBeInstanceOf(ConfirmSourceMismatchError);
      const named = "other files: Translations/Confirm Fixture.g.xlf (added)";
      expect((error as Error).message).toContain(`the app's ${named}; the tests' ${named}.`);
    });

    test("the run's own compile of the tests is no change during the run", async () => {
      await withProject(async (projectDir, root) => {
        const tests = join(root, "tests");
        await withFeature(tests, ["TranslationFile"]);
        await Bun.write(join(tests, "Translations", "Confirm Fixture.g.xlf"), "old");
        const { report } = await session(projectDir, root, {
          emit: [
            (e) => {
              if (e.type === "mutation-set-generated")
                writeFileSync(join(tests, "Translations", "Confirm Fixture.g.xlf"), "new");
            },
          ],
        });
        expect(report.otherFiles?.tests).toEqual({});
      });
    });
  });

  describe("R1567: what the report records", () => {
    test("the files that may be built in, of the app and of the tests, and no report", async () => {
      await withProject(async (projectDir, root) => {
        await Bun.write(join(projectDir, "layouts", "Invoice.rdlc"), "old");
        await Bun.write(join(projectDir, "v3.json"), "{}");
        await Bun.write(join(root, "tests", "data.xml"), "<a/>");
        const { report } = await session(projectDir, root);
        expect(report.otherFiles).toEqual({
          app: { "layouts/Invoice.rdlc": sha256Hex("old") },
          tests: { "data.xml": sha256Hex("<a/>") },
        });
      });
    });

    test("R1574: the LethAL that made it, without its hash when its own files changed during the run", async () => {
      await withProject(async (projectDir, root) => {
        expect((await session(projectDir, root)).report.lethal).toEqual(ownLethalBuild());
        const lethalWatch = { sha256: "a".repeat(64), unchanged: () => false };
        const warned: string[] = [];
        let scored = 0;
        const { report } = await session(projectDir, root, {
          lethalWatch,
          emit: [
            (e) => {
              if (e.type === "mutant-scored") scored++;
              // Said before the first verdict, not at the end of a run of hours.
              if (e.type === "warning" && e.code === "build-inputs-changed-during-run")
                warned.push(`${scored}: ${e.message}`);
            },
          ],
        });
        expect(report.lethal).toEqual({ ...ownLethalBuild(), sourceSha256: null });
        expect(scored).toBeGreaterThan(0);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toStartWith("0: ");
        expect(warned[0]).toContain("LethAL's own files changed during this run");
        expect(warned[0]).toContain(
          "`confirm-merge`, `--hybrid-from` and `hybrid-merge` will refuse it (R1567, R1574): if you need it for one of them, stop it now and start again.",
        );
      });
    });

    test("R1574: LethAL's own files not readable at the start: said before the first verdict", async () => {
      await withProject(async (projectDir, root) => {
        const warnedWith = async (sha256: string | null) => {
          const warned: number[] = [];
          let scored = 0;
          const { report } = await session(projectDir, root, {
            lethalWatch: { sha256, unchanged: () => sha256 !== null },
            emit: [
              (e) => {
                if (e.type === "mutant-scored") scored++;
                if (e.type === "warning" && e.code === "lethal-files-not-known")
                  warned.push(scored);
              },
            ],
          });
          return { warned, known: report.lethal?.sourceSha256 !== null };
        };
        expect(await warnedWith(null)).toEqual({ warned: [0], known: false });
        expect(await warnedWith("a".repeat(64))).toEqual({ warned: [], known: true });
      });
    });

    test("a file changed during the run is not known, on its own side only", async () => {
      const during = (path: (p: string, root: string) => string) =>
        withProject(async (projectDir, root) => {
          await Bun.write(join(projectDir, "layouts", "Invoice.rdlc"), "old");
          await Bun.write(join(root, "tests", "data.xml"), "old");
          let done = false;
          const warned: string[] = [];
          const { report } = await session(projectDir, root, {
            emit: [
              (e) => {
                if (e.type === "warning" && e.code.endsWith("-changed-during-run"))
                  warned.push(`${e.code}: ${e.message}`);
                if (e.type !== "mutation-set-generated") return;
                writeFileSync(path(projectDir, root), "new");
                done = true;
              },
            ],
          });
          expect(done).toBe(true);
          return { files: report.otherFiles, warned };
        });
      const app = await during((p) => join(p, "layouts", "Invoice.rdlc"));
      expect(app.files).toEqual({ app: null, tests: { "data.xml": sha256Hex("old") } });
      expect(app.warned).toHaveLength(1);
      expect(app.warned[0]).toStartWith("build-inputs-changed-during-run");
      const tests = await during((_p, root) => join(root, "tests", "data.xml"));
      expect(tests.files).toEqual({
        app: { "layouts/Invoice.rdlc": sha256Hex("old") },
        tests: null,
      });
      expect(tests.warned).toHaveLength(1);
      expect(tests.warned[0]).toStartWith("test-files-changed-during-run");
      expect(tests.warned[0]).toContain("data.xml (changed)");
    });

    test("a log that grows in the app folder is no change (R1565); a layout that changes with it is", async () => {
      for (const layoutToo of [false, true])
        await withProject(async (projectDir, root) => {
          const [log, layout] = [
            join(projectDir, "run.log"),
            join(projectDir, "layouts", "Invoice.rdlc"),
          ];
          await Bun.write(log, "one");
          await Bun.write(layout, "old");
          const warned: string[] = [];
          const { report } = await session(projectDir, root, {
            emit: [
              (e) => {
                if (e.type === "warning" && e.code === "build-inputs-changed-during-run")
                  warned.push(e.message);
                if (e.type !== "mutation-set-generated") return;
                writeFileSync(log, "one two");
                if (layoutToo) writeFileSync(layout, "new");
              },
            ],
          });
          expect(warned).toHaveLength(layoutToo ? 1 : 0);
          for (const w of warned) {
            expect(w).toContain("layouts/Invoice.rdlc (changed)");
            expect(w).not.toContain("run.log");
            expect(w).toContain("`lethal verify` refuses this run (R1542).");
            expect(w).toContain("`hybrid-merge` will refuse it (R1567, R1574)");
          }
          expect(report.otherFiles?.app).toEqual(
            layoutToo ? null : { "layouts/Invoice.rdlc": sha256Hex("old") },
          );
        });
    });

    test("a resource folder of the tests counts as the folder it is, however app.json spells it", async () => {
      const testFiles = (folder: string) =>
        withProject(async (projectDir, root) => {
          const tests = join(root, "tests");
          const manifest = { ...JSON.parse(APP_JSON), resourceFolders: [folder] };
          await Bun.write(join(tests, "app.json"), JSON.stringify(manifest));
          await Bun.write(join(root, "shared", "in.txt"), "shared");
          await Bun.write(join(tests, "data", "in.txt"), "data");
          await Bun.write(join(tests, ".alpackages", "Microsoft_System.app"), "symbols");
          const { report } = await session(projectDir, root);
          return Object.keys(report.otherFiles?.tests ?? { "not known": "" });
        });
      expect(await testFiles("data/../../shared")).toEqual(["../shared/in.txt"]);
      const whole = await testFiles(".");
      expect(whole).toContain("data/in.txt");
      expect(whole.filter((f) => f.includes(".alpackages"))).toEqual([]);
    });

    test("what al-runner reads of the tests: a resource folder outside the project, and every file in one", async () => {
      await withProject(async (projectDir, root) => {
        const tests = join(root, "tests");
        const manifest = { ...JSON.parse(APP_JSON), resourceFolders: ["data", "../shared"] };
        await Bun.write(join(tests, "app.json"), JSON.stringify(manifest));
        await Bun.write(join(root, "shared", "in.txt"), "shared");
        await Bun.write(join(tests, "data", "packed.app"), "app");
        await Bun.write(join(tests, "data", "lethal.config.json"), "a login");
        await Bun.write(join(tests, "note.txt"), "beside");
        const { report } = await session(projectDir, root);
        expect(report.otherFiles?.tests).toEqual({
          "../shared/in.txt": sha256Hex("shared"),
          "data/packed.app": sha256Hex("app"),
        });
      });
    });

    test("a .json that the AL names counts, a lock file and nohup.out do not", async () => {
      await withProject(async (projectDir, root) => {
        await Bun.write(join(projectDir, "layouts", "Named.json"), "layout");
        await Bun.write(join(projectDir, "Report.Codeunit.al"), "// layouts/Named.json\n");
        await Bun.write(join(projectDir, "layouts", "~$Invoice.docx"), "lock");
        await Bun.write(join(projectDir, "nohup.out"), "log");
        await Bun.write(join(projectDir, "Translations", "App.da-DK.xlf"), "da");
        const { report } = await session(projectDir, root);
        expect(report.otherFiles?.app).toEqual({
          "Translations/App.da-DK.xlf": sha256Hex("da"),
          "layouts/Named.json": sha256Hex("layout"),
        });
      });
    });
  });

  describe("every refusal is made before any deploy", () => {
    async function refused(
      edit: (v3: SessionReport) => SessionReport,
      extra: Partial<SessionConfig> = {},
      confirm: { sample?: number } = { sample: 5 },
    ) {
      return withProject(async (projectDir, root) => {
        const { report: full } = await session(projectDir, root);
        const v3 = edit(marked(full, (_m, i) => (i === 0 ? { failureNote: NOTE } : {})));
        return confirmRun(projectDir, root, v3, extra, confirm);
      });
    }

    test("the input is not a SessionReport", async () => {
      await withProject(async (projectDir, root) => {
        const store = new ResultsStore(":memory:");
        const backend = new StubBackend();
        await expect(
          runSession({
            backend,
            store,
            projectDir,
            testDir: join(root, "tests"),
            instrumentedDir: join(root, "i"),
            selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
            confirm: { inputPath: "x.json", input: { nope: 1 }, inputSha256: "a".repeat(64) },
          }),
        ).rejects.toBeInstanceOf(ConfirmInputNotReportError);
        expect(backend.deploys).toBe(0);
        store.close();
      });
    });

    test("not al-runner-v3", async () => {
      const r = await refused((v3) => ({ ...v3, backend: "bcdev" }) as SessionReport);
      expect(r.error).toBeInstanceOf(ConfirmInputNotV3Error);
      expect(r.deploys).toBe(0);
    });

    test("partial input", async () => {
      const r = await refused((v3) => ({ ...v3, quarantined: { reason: "r" } }) as SessionReport);
      expect(r.error).toBeInstanceOf(ConfirmInputPartialError);
      expect(r.deploys).toBe(0);
    });

    test("nothing to confirm", async () => {
      await withProject(async (projectDir, root) => {
        const { report: full } = await session(projectDir, root);
        const r = await confirmRun(projectDir, root, full, {}, { sample: 0 });
        expect(r.error).toBeInstanceOf(ConfirmEmptySetError);
        expect(r.deploys).toBe(0);
      });
    });

    test("--resume", async () => {
      const r = await refused((v) => v, { resume: "last" });
      expect(r.error).toBeInstanceOf(ConfirmResumeError);
      expect(r.deploys).toBe(0);
    });

    test("exactSites", async () => {
      const r = await refused((v) => v, { exactSites: new Set(["x"]) });
      expect(r.error).toBeInstanceOf(ConfirmExactSitesError);
      expect(r.deploys).toBe(0);
    });

    test("a differing --only", async () => {
      const r = await refused((v) => v, { only: [FILE] });
      expect(r.error).toBeInstanceOf(ConfirmFlagsMismatchError);
      expect(r.deploys).toBe(0);
    });

    test("a differing preprocessor symbol set", async () => {
      const r = await refused((v) => v, { preprocessorSymbols: ["SYM"] });
      expect(r.error).toBeInstanceOf(ConfirmFlagsMismatchError);
      expect(r.deploys).toBe(0);
    });

    test("a differing --tests-only", async () => {
      const r = await refused((v) => v, { testsOnly: ["**"] });
      expect(r.error).toBeInstanceOf(ConfirmSuiteMismatchError);
      expect(r.deploys).toBe(0);
    });

    test("a differing source sha or identity scheme", async () => {
      for (const edit of [{ sourceSha256: "e".repeat(64) }, { identityScheme: 1 }]) {
        const r = await refused((v) => ({ ...v, ...edit }) as SessionReport);
        expect(r.error, JSON.stringify(edit)).toBeInstanceOf(ConfirmSourceMismatchError);
        expect(r.deploys).toBe(0);
      }
    });

    test("PR-177: a differing dependency sha is no refusal: the run goes on and deploys", async () => {
      const r = await refused((v) => ({ ...v, dependencySourceSha256: "e".repeat(64) }));
      expect(r.error).toBeUndefined();
      expect(r.deploys).toBeGreaterThan(0);
    });

    test("a selected key that matches no mutant of this run", async () => {
      const r = await refused((v) => ({
        ...v,
        mutants: v.mutants.map((m, i) => (i === 0 ? { ...m, astHash: "gone" } : m)),
      }));
      expect(r.error).toBeInstanceOf(ConfirmKeyMatchError);
      expect(r.deploys).toBe(0);
    });
  });
});

// --------------------------------------------------------------------------------------------
// The merge
// --------------------------------------------------------------------------------------------

const STUB_TEXT = "Error: RDLC report rendering is not implemented on Linux BC";

/** v3 rows, then a bc report holding the rows `bcRows` names (key index -> bc overrides). */
function pair(opts: {
  v3: ReadonlyArray<Row>;
  /** Overrides by v3 row index; a selected row without one is a BC `survived`. */
  bc?: Record<number, Row>;
  sample?: number;
  noted?: "only-alone";
  bcExtra?: Partial<SessionReport>;
}) {
  const v3 = v3Rows(opts.v3);
  const v3Sha = "a".repeat(64);
  // The selection is the one the merge recomputes: the same planConfirm, with the same n and seed.
  const given = planConfirm({
    inputPath: "v3.json",
    input: JSON.parse(JSON.stringify(v3)),
    inputSha256: v3Sha,
    sample: opts.sample ?? 0,
    seed: "seed",
    ...(opts.noted !== undefined ? { noted: opts.noted } : {}),
    resume: false,
    exactSites: false,
  }).given;
  const indexOf = new Map(v3.mutants.map((m, i) => [keyOf(m), i] as const));
  const rows = given.selected.map((s) => {
    const i = indexOf.get(s.key) as number;
    return { ...(v3.mutants[i] as MutantOutcome), verdict: "survived", ...opts.bc?.[i] };
  });
  // bc.json is a BC run: a bcdev report holding exactly the selected rows.
  const bc = {
    ...v3,
    backend: "bcdev",
    mutants: rows,
    confirm: { ...given, excludedSiteCount: 0 },
    ...opts.bcExtra,
  } as unknown as SessionReport;
  return { v3, bc, v3Sha };
}

function merge(p: ReturnType<typeof pair>) {
  return mergeConfirmation({ v3: p.v3, v3Sha256: p.v3Sha, bc: p.bc });
}

describe("mergeConfirmation: the final-verdict rule", () => {
  const p = pair({
    v3: [
      { verdict: "survived", failureNote: NOTE }, // 0 -> BC kills
      { verdict: "survived", failureNote: NOTE }, // 1 -> BC survives
      { verdict: "survived", failureNote: NOTE }, // 2 -> BC error
      { verdict: "survived" }, // 3 unconfirmed
      { verdict: "killed" }, // 4 v3 kill, not re-checked
      { verdict: "survived", failureNote: NOTE }, // 5 -> BC kills on the RDLC stub
      { verdict: "no-coverage", failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x` }, // 6 -> BC survives
    ],
    bc: {
      0: { verdict: "killed", killingTest: "T.A", killingTestFailure: "Assert failed" },
      1: { verdict: "survived" },
      2: { verdict: "error", failureNote: "TestPage unsupported" },
      5: { verdict: "killed", killingTest: "T.B", killingTestFailure: STUB_TEXT },
      6: { verdict: "survived" },
    },
  });
  const c = merge(p);
  const row = (i: number) => c.mutants[i] as (typeof c.mutants)[number];

  test("every v3 mutant has a row", () => {
    expect(c.kind).toBe("lethal-confirmation");
    expect(c.confirmationVersion).toBe(CONFIRMATION_VERSION);
    expect(c.mutants).toHaveLength(7);
  });

  test("a confirmed mutant takes BC's verdict, measured by bcdev", () => {
    expect(row(0)).toMatchObject({
      v3Verdict: "survived",
      bcVerdict: "killed",
      finalVerdict: "killed",
      measuredBy: "bcdev",
      group: "noted",
      killingTest: "T.A",
      flags: [],
    });
    expect(row(1)).toMatchObject({
      bcVerdict: "survived",
      finalVerdict: "survived",
      measuredBy: "bcdev",
    });
    expect(row(6)).toMatchObject({
      group: "nocov-noted",
      v3Verdict: "no-coverage",
      finalVerdict: "survived",
      measuredBy: "bcdev",
    });
  });

  test("every other mutant keeps v3's verdict, measured by al-runner-v3, group unconfirmed", () => {
    expect(row(3)).toMatchObject({
      group: "unconfirmed",
      finalVerdict: "survived",
      measuredBy: "al-runner-v3",
      flags: [],
    });
    expect(row(3).bcVerdict).toBeUndefined();
    expect(row(4)).toMatchObject({ finalVerdict: "killed", measuredBy: "al-runner-v3" });
  });

  test("a BC error does not override v3: v3's verdict, flag bc-error, BC's note kept", () => {
    expect(row(2)).toMatchObject({
      bcVerdict: "error",
      finalVerdict: "survived",
      measuredBy: "al-runner-v3",
      flags: ["bc-error"],
      note: "TestPage unsupported",
    });
  });

  test("an R1121 stub kill keeps BC's killed, is flagged, counted apart and left out of the kill list", () => {
    expect(row(5)).toMatchObject({
      finalVerdict: "killed",
      measuredBy: "bcdev",
      flags: ["linux-rdlc-stub"],
    });
    expect(c.totals.bcStubKills).toBe(1);
    const lines = renderConfirmation(c);
    expect(lines.some((l) => l.includes("confirmed kill") && l.includes("T.A"))).toBe(true);
    expect(lines.some((l) => l.includes("T.B"))).toBe(false);
    expect(lines.some((l) => l.includes("of which 1 are R1121 platform-stub kills"))).toBe(true);
  });

  test("totals equal the per-mutant rows, with a provenance line beside the score", () => {
    const count = (f: (m: (typeof c.mutants)[number]) => boolean) => c.mutants.filter(f).length;
    expect(c.totals.byFinalVerdict).toEqual({ killed: 3, survived: 4 });
    expect(c.totals.byFinalVerdict.killed).toBe(count((m) => m.finalVerdict === "killed"));
    expect(c.totals.byMeasuredBy).toEqual({ bcdev: 4, "al-runner-v3": 3 });
    expect(c.totals.byMeasuredBy.bcdev).toBe(count((m) => m.measuredBy === "bcdev"));
    expect(c.totals.score).toBeCloseTo(3 / 7);
    // survivors: rows 1, 2, 3, 6 -> 4; measured on BC: 1 and 6
    // PR-381: v3Rows is an al-runner-v3 report with survivors and no `notRunAtBaseline`, so a reader
    // says it was not recorded rather than staying silent.
    expect(c.totals.provenance).toBe(
      "4 survivors, 2 of them measured on BC; BC did not settle 3 of 5 noted mutants, and 1 more on an R1121 stub kill; tests not run at baseline: not recorded in this report",
    );
    expect(renderConfirmation(c).some((l) => l.includes(c.totals.provenance))).toBe(true);
    expect(renderConfirmation(c)).toContain(
      "noted: 5 sent to BC: 1 killed, 1 killed on the R1121 platform stub (settles nothing), 0 survived and settled, 3 not settled (bc-error 1, not-recorded 2); tests v3 did not run at baseline that did not pass on BC either: not recorded",
    );
  });
});

describe("mergeConfirmation: PR-381 (R1197) survivors beside tests v3 did not run at baseline", () => {
  const rows: Row[] = [
    { verdict: "survived", failureNote: NOTE }, // 0 -> BC kills: settled, not counted
    { verdict: "survived", failureNote: NOTE, coveringTests: ["C.T"] }, // 1 -> BC survives and settles it: not counted
    { verdict: "survived", failureNote: NOTE }, // 2 -> BC error: still v3's survivor
    { verdict: "survived" }, // 3 unconfirmed: v3's survivor
    { verdict: "killed" }, // 4
  ];
  const bc = {
    0: { verdict: "killed" as const, killingTest: "T.A", killingTestFailure: "Assert failed" },
    1: { verdict: "survived" as const },
    2: { verdict: "error" as const, failureNote: "TestPage unsupported" },
  };
  const withField = (extra: Partial<SessionReport>) => {
    const p = pair({ v3: rows, bc, bcExtra: { baselinePassed: ["Other.t"] } });
    // A stored whole-run result that the subset must NOT use: the merge recomputes over the survivors
    // BC did not settle.
    return {
      ...p,
      v3: {
        ...p.v3,
        survivorsBesideUnrunTests: { survivors: 99, notRunTests: 9 },
        ...extra,
      } as SessionReport,
    };
  };

  test("only survivors BC did not settle are counted, in the provenance and totals", () => {
    const c = merge(withField({ notRunAtBaseline: ["X. Y Tests.Refused", "Z.T"] }));
    expect(c.totals.survivorsBesideUnrunTests).toEqual({
      survivors: 2,
      notRunTests: 2,
      sharingACodeunit: 1,
    });
    expect(c.totals.provenance).toBe(
      "3 survivors, 1 of them measured on BC; BC did not settle 1 of 3 noted mutants; 2 survivors, all in a run with 2 tests v3 did not run at baseline (refused, timed out or stopped; such a test kills nothing, so a survivor only it would kill is unknown); 1 carry the nearby tag (a hint, not a bound); Which survivors a refused test had reached is not known. A refused test may also reach code beyond the marked survivors, for example after the point of its refusal or in code that runs at login, so another survivor can be false too. The marks see only tests that al-runner refused or stopped, not a test that ran and gave a wrong result. (R1530)",
    );
    expect(c.confirmationVersion).toBe(2);
  });

  // R1583. Red: take al-runner's state for every row, or count the rows BC settled.
  test("R1583: a row says what the backend that settled it says; the totals count the rows BC did not settle", () => {
    const own: MutantOutcome["unjudged"][] = [
      { state: "reached", notRun: ["Z.T"] },
      { state: "nearby", notRun: ["Z.T"] },
      { state: "reached", failed: ["Z.F"] },
      { state: "not-known" },
      undefined,
    ];
    const onBc = { state: "nearby", failed: ["B.F"] } as const;
    const p = pair({
      v3: rows.map((r, i) => ({ ...r, ...(own[i] !== undefined ? { unjudged: own[i] } : {}) })),
      bc: { ...bc, 1: { ...bc[1], unjudged: onBc } },
      bcExtra: { baselinePassed: ["Other.t"], failedAtBaseline: ["B.F"] },
    });
    const c = merge({
      ...p,
      v3: { ...p.v3, notRunAtBaseline: ["Z.T"], failedAtBaseline: ["Z.F"] } as SessionReport,
    });
    expect(c.mutants.map((m) => m.unjudged)).toEqual([undefined, onBc, own[2], own[3], undefined]);
    expect(c.totals.survivorsBesideUnrunTests).toMatchObject({
      survivors: 2,
      unjudged: { reached: 1, nearby: 0, notKnown: 1, notRunTests: 1, failedTests: 1 },
    });
    expect(c.totals.provenance).toContain(
      "because 1 test was not run and 1 test did not pass at this run's baseline.",
    );
  });

  // PR-856 (R1406): the marked row BC settled (0) is not counted, the one BC could not measure (2) is.
  test("onlyAloneTests is recomputed over the survivors still measured by v3", () => {
    const marked = `${NOTE} ${ONLY_ALONE_NOTE}`;
    const p = pair({
      v3: rows.map((r, i) => (i === 0 || i === 2 ? { ...r, failureNote: marked } : r)),
      bc,
    });
    const c = merge({ ...p, v3: { ...p.v3, notRunAtBaseline: ["Z.T"] } as SessionReport });
    expect(c.totals.survivorsBesideUnrunTests?.onlyAloneTests).toBe(1);
  });

  // R1530. Red: keep the v3 run's own counts, or count the rows BC settled.
  test("R1530: marks are recounted over the survivors BC did not settle, with the merged score", () => {
    const marked = `${NOTE} ${refusedReachedNoteOf(["C.T"])}`;
    // 0: BC kills it. 2: BC could not measure it. 3: never sent.
    const p = pair({
      v3: rows.map((r, i) => (i === 0 || i === 2 ? { ...r, failureNote: marked } : r)),
      bc,
    });
    const v3 = { ...p.v3, notRunAtBaseline: ["C.T"] };
    const known = { survivors: 4, notRunTests: 1, refusedTests: 1, refusedTestsWithoutReach: 0 };
    const c = merge({ ...p, v3: { ...v3, survivorsBesideUnrunTests: known } as SessionReport });
    expect(c.totals.survivorsBesideUnrunTests).toMatchObject({
      reachedByRefusedTest: 1,
      markedSurvivors: 1,
      scoreIfMarkedWereKills: 0.6, // 2 kills, 3 survivors, 1 of them marked
    });
    expect(c.totals.score).toBe(0.4);
    expect(c.totals.provenance).toContain("1 survivor(s) are marked as possibly false");
    // The v3 report is of before the alone step: not known, never 0. Red: read it as 0.
    expect(c.totals.survivorsBesideUnrunTests).not.toHaveProperty("refusedTestsNotTriedAlone");
    const left = { ...known, refusedTestsNotTriedAlone: 1 };
    const l = merge({ ...p, v3: { ...v3, survivorsBesideUnrunTests: left } as SessionReport });
    expect(l.totals.survivorsBesideUnrunTests?.refusedTestsNotTriedAlone).toBe(1);
    // An older v3 report did not record it, so the merge does not know it either.
    const old = { survivors: 4, notRunTests: 1 };
    const o = merge({ ...p, v3: { ...v3, survivorsBesideUnrunTests: old } as SessionReport });
    expect(o.totals.survivorsBesideUnrunTests).not.toHaveProperty("reachedByRefusedTest");
    expect(o.totals.provenance).toContain("had reached is not known");
  });

  test("the twin: no not-run test recorded, no text and no counts", () => {
    const c = merge(withField({ notRunAtBaseline: [] }));
    expect(c.totals.survivorsBesideUnrunTests).toBeUndefined();
    expect(c.totals.provenance).toBe(
      "3 survivors, 1 of them measured on BC; BC did not settle 1 of 3 noted mutants",
    );
    // PR-858: nothing unrun on v3, so the noted line ends with the reasons.
    expect(renderConfirmation(c)).toContain(
      "noted: 3 sent to BC: 1 killed, 1 survived and settled (1 only because BC's coverage does not place a refused test on the mutant), 1 not settled (bc-error 1)",
    );
  });

  test("a known-survivor counts as a survivor in the provenance, as the sentence counts it", () => {
    const p = pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, { verdict: "known-survivor" }],
    });
    const c = merge({ ...p, v3: { ...p.v3, notRunAtBaseline: [] } as SessionReport });
    expect(c.totals.provenance).toStartWith("2 survivors, 1 of them measured on BC;");
  });
});

describe("mergeConfirmation: PR-858, does BC's answer settle a noted mutant", () => {
  const READER = `${V3_REFUSED_READER_TAG} X.r ran before covering test T`;
  /** One noted v3 survivor covered by C.A and C.B, whose note names R.x; BC `survived` after running C.A and C.B. */
  function one(
    v3: Partial<MutantOutcome> = {},
    bcRow: Partial<MutantOutcome> = {},
    bcExtra: Partial<SessionReport> = {},
  ) {
    const p = pair({
      v3: [
        {
          verdict: "survived",
          failureNote: refusedNearbyNoteOf(["R.x"]),
          coveringTests: ["C.A", "C.B"],
          ...v3,
        },
      ],
      bc: { 0: { verdict: "survived", ...bcRow } },
      bcExtra: {
        baselinePassed: ["C.A", "C.B", "R.x"],
        notRunAtBaseline: [],
        unsupportedTests: [],
        ...bcExtra,
      },
    });
    const c = merge({ ...p, v3: { ...p.v3, notRunAtBaseline: ["R.x"] } as SessionReport });
    const noted = c.totals.noted;
    if (noted === undefined) throw new Error("no noted totals");
    // The parts add up to the rows sent, whatever the case.
    const { sent, notSettled, notRunOnV3NotPassedOnBc: _n, ...parts } = noted;
    const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    expect(sum(parts) + sum(notSettled)).toBe(sent);
    return { c, noted, reason: c.mutants[0]?.notSettled };
  }

  test("settled, and how: the refused test ran on it; BC's coverage does not place it there; none is named", () => {
    const ran = one({}, { coveringTests: ["C.A", "C.B", "r.X"] });
    expect(ran.reason).toBeUndefined();
    expect(ran.noted.survivedRefusedTestRan).toBe(1);
    expect(one().noted.survivedRefusedTestDoesNotReach).toBe(1);
    expect(one({ failureNote: READER }).noted.survivedNoRefusedTest).toBe(1);
    // A settled survivor leaves the "check first" sentence.
    expect(ran.c.totals.survivorsBesideUnrunTests).toBeUndefined();
  });

  // R1530. Red: read the names of the nearby note only: this row was then settled as if it named no test.
  test("R1530: a row whose only note is the reached one is sent, and settled only when its test ran and passed on BC", () => {
    const failureNote = refusedReachedNoteOf(["R.x"]);
    const p = plan(v3Rows([{ verdict: "survived", failureNote }]), { sample: 0 });
    expect(p.given.selected.map((s) => s.group)).toEqual(["noted"]);
    expect(one({ failureNote }).noted.survivedRefusedTestDoesNotReach).toBe(1);
    const ran = one({ failureNote }, { coveringTests: ["C.A", "C.B", "R.x"] });
    expect(ran.noted.survivedRefusedTestRan).toBe(1);
    const left = one({ failureNote }, {}, { baselinePassed: ["C.A", "C.B"] });
    expect(left.reason).toBe("refused-test-not-run-on-bc");
    expect(left.c.totals.survivorsBesideUnrunTests?.survivors).toBe(1);
  });

  test("a refused test that failed on BC settles nothing, though BC ran it", () => {
    const r = one({}, {}, { baselinePassed: ["C.A", "C.B"], unsupportedTests: ["R.x"] });
    expect(r.reason).toBe("refused-test-failed-on-bc");
    expect(r.noted.notRunOnV3NotPassedOnBc).toBe(1);
    expect(r.c.totals.survivorsBesideUnrunTests?.survivors).toBe(1);
    expect(renderConfirmation(r.c).join("\n")).toContain(
      "1 not settled (refused-test-failed-on-bc 1); tests v3 did not run at baseline that did not pass on BC either: 1,",
    );
    // No verdict and no score moves.
    expect(r.c.mutants[0]).toMatchObject({ finalVerdict: "survived", measuredBy: "bcdev" });
  });

  // R1583. Red: take al-runner's state alone. An old note on a carried row, and every al-runner test passes today.
  test("R1583: BC did not settle the row, al-runner has no doubt, BC has one: BC's doubt stands, and nothing is said about al-runner's tests", () => {
    const p = pair({
      v3: [
        {
          verdict: "survived",
          failureNote: refusedNearbyNoteOf(["R.x"]),
          coveringTests: ["C.A"],
        },
      ],
      bc: { 0: { verdict: "survived", unjudged: { state: "reached", failed: ["R.x"] } } },
      bcExtra: {
        baselinePassed: ["C.A"],
        notRunAtBaseline: [],
        unsupportedTests: ["R.x"],
        failedAtBaseline: ["R.x"],
      },
    });
    const c = merge({
      ...p,
      v3: { ...p.v3, notRunAtBaseline: [], failedAtBaseline: [] } as SessionReport,
    });
    expect(c.mutants[0]).toMatchObject({
      notSettled: "refused-test-failed-on-bc",
      unjudged: { state: "reached", failed: ["R.x"] },
    });
    // Red: count the row in al-runner's totals; the text then speaks of refused tests that al-runner did not have.
    expect(c.totals.survivorsBesideUnrunTests).toBeUndefined();
    expect(c.totals.provenance).toBe(
      "1 survivors, 1 of them measured on BC; BC did not settle 1 of 1 noted mutants; 1 survivor(s) measured on BC are in doubt because of tests that judged nothing in the BC run; each row's `unjudged` says how (R1583)",
    );
  });

  // Red: call every such row not known. al-runner had no covering test, BC did, and a test that failed there reached it.
  test("R1583: a mutant al-runner did not cover takes the doubt BC measured", () => {
    const r = one(
      {
        verdict: "no-coverage",
        failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x`,
        coveringTests: [],
      },
      { unjudged: { state: "reached", failed: ["R.x"] } },
      {
        baselinePassed: ["C.A", "C.B"],
        unsupportedTests: ["R.x"],
        failedAtBaseline: ["R.x"],
      },
    );
    expect(r.reason).toBe("no-v3-covering-test");
    expect(r.c.mutants[0]?.unjudged).toEqual({ state: "reached", failed: ["R.x"] });
  });

  // Red: copy the field of the row. An al-runner report from before it has only the note.
  test("R1583: a row of an older al-runner report gets its state from the note", () => {
    const left = one({}, {}, { baselinePassed: ["C.A", "C.B"] });
    expect(left.c.mutants[0]?.unjudged).toEqual({ state: "nearby", notRun: ["R.x"] });
  });

  test("a refused test BC did not run settles nothing, whatever list it stands in", () => {
    const left = { baselinePassed: ["C.A", "C.B"] };
    expect(one({}, {}, left).reason).toBe("refused-test-not-run-on-bc");
    const both = { ...left, unsupportedTests: ["R.x"], notRunAtBaseline: ["R.x"] };
    expect(one({}, {}, both).reason).toBe("refused-test-not-run-on-bc");
  });

  test("names are compared whole: T.Post is not T.PostTwice", () => {
    const r = one(
      { failureNote: refusedNearbyNoteOf(["T.Post"]) },
      {},
      { baselinePassed: ["C.A", "C.B", "T.PostTwice"] },
    );
    expect(r.reason).toBe("refused-test-not-run-on-bc");
  });

  test("a v3 covering test that did not run on the mutant on BC settles nothing, with either tag", () => {
    for (const note of [refusedNearbyNoteOf(["R.x"]), READER]) {
      const r = one({ failureNote: note }, { coveringTests: ["C.A"] });
      expect(r.reason, note).toBe("covering-test-not-run-on-bc");
    }
  });

  test("R1431: a test v3 added by its start lines need not have run on BC; one that hit the mutant must", () => {
    const bcRow = { coveringTests: ["C.A"] };
    expect(one({ coveredByStart: ["c.b"] }, bcRow).reason).toBeUndefined();
    expect(one({ coveredByStart: ["C.A"] }, bcRow).reason).toBe("covering-test-not-run-on-bc");
    // Only added tests left: nothing on v3 hit it, so nothing is settled (never "every one of none ran").
    expect(one({ coveredByStart: ["C.A", "C.B"] }).reason).toBe("no-v3-covering-test");
  });

  test("a walk the reach prune stopped settles nothing: coveringTests still lists what it skipped", () => {
    // A report writes these tests as `<codeunit id>.<method>`, which matches no qualified name.
    const prune: MutantPrune = { stopped: true, prunedTests: ["79100.B"] };
    expect(one({}, { prune }).reason).toBe("bc-walk-pruned");
    const named = { prune, coveringTests: ["C.A", "C.B", "R.x"] };
    expect(one({}, named).reason).toBe("bc-walk-pruned");
    // A re-walk ran every covering test.
    expect(one({}, { prune: { stopped: false, rewalked: true } }).reason).toBeUndefined();
  });

  test("what is not recorded is not settled", () => {
    const tag = V3_REFUSED_NEARBY_TAG;
    const good = refusedNearbyNoteOf(["R.x"]);
    for (const note of [refusedNearbyNoteOf([]), `${tag} R.x`, `${good} ${good}`]) {
      expect(one({ failureNote: note }).reason, note).toBe("not-recorded");
    }
    const none = { coveringTests: undefined } as unknown as Partial<MutantOutcome>;
    expect(one(none, { coveringTests: ["C.A"] }).reason).toBe("not-recorded");
    const p = pair({
      v3: [{ verdict: "survived", failureNote: good, coveringTests: ["C.A"] }],
    });
    expect(merge(p).mutants[0]?.notSettled).toBe("not-recorded");
  });

  test("BC error and no-coverage are not settled, beside a measured sample", () => {
    const error = one({}, { verdict: "error" });
    expect(error.reason).toBe("bc-error");
    const none = one({}, { verdict: "no-coverage" });
    expect(none.reason).toBe("bc-no-coverage");
    // A BC no-coverage is no survivor in the final verdicts, so the not-run sentence does not count it.
    expect(none.c.totals.byFinalVerdict).toEqual({ "no-coverage": 1 });
    expect(none.c.totals.survivorsBesideUnrunTests).toBeUndefined();
    const p = pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, { verdict: "survived" }],
      bc: { 0: { verdict: "no-coverage" } },
      sample: 1,
    });
    const c = merge(p);
    expect(c.sample.verdict).toBe("agreement");
    expect(c.totals.noted).toMatchObject({ sent: 1, notSettled: { "bc-no-coverage": 1 } });
    // A sampled row has no note to settle.
    expect(c.mutants[1]?.notSettled).toBeUndefined();
  });

  test("a v3 no-coverage mutant BC scores survived has nothing to compare, and is counted as a survivor", () => {
    const r = one(
      {
        verdict: "no-coverage",
        failureNote: `${V3_NOCOV_REFUSAL_LEAD}: x`,
        coveringTests: [],
      },
      { coveringTests: ["C.A"] },
    );
    expect(r.reason).toBe("no-v3-covering-test");
    expect(r.c.totals.survivorsBesideUnrunTests?.survivors).toBe(1);
  });

  test("a BC kill settles; an R1121 stub kill is counted apart", () => {
    const kill = (text: string) =>
      one({}, { verdict: "killed", killingTest: "C.A", killingTestFailure: text }).noted;
    expect(kill("Assert failed")).toMatchObject({ killed: 1, stubKilled: 0, notSettled: {} });
    expect(kill(STUB_TEXT)).toMatchObject({ killed: 0, stubKilled: 1, notSettled: {} });
  });

  test("a row that meets two reasons gets the first", () => {
    const r = one(
      { failureNote: refusedNearbyNoteOf(["R.gone", "R.x"]) },
      { coveringTests: ["C.A"] },
      { baselinePassed: ["C.A"], unsupportedTests: ["R.x"] },
    );
    expect(r.reason).toBe("refused-test-failed-on-bc");
  });

  test("the note's names read back as written", () => {
    const names = ["Cod A.T1", 'Cod "B".T2'];
    expect(refusedNearbyTests(`[other: x] ${refusedNearbyNoteOf(names)} tail`)).toEqual(names);
    expect(refusedNearbyTests("no tag")).toEqual([]);
  });
});

describe("mergeConfirmation: PR-858, a pair made with --confirm-noted only-alone", () => {
  const alone = `${NOTE} ${ONLY_ALONE_NOTE}`;
  const nocov = `${V3_NOCOV_REFUSAL_LEAD}: x`;
  const v3: Row[] = [
    { verdict: "survived", failureNote: alone }, // 0 sent
    { verdict: "survived", failureNote: NOTE }, // 1 left out
    { verdict: "no-coverage", failureNote: nocov }, // 2 left out
    { verdict: "survived" }, // 3 unnoted
  ];
  const narrow = (extra: Partial<Parameters<typeof pair>[0]> = {}) =>
    pair({ v3, noted: "only-alone", ...extra });

  test("merges, and says what was not sent, in the rows, the totals and the console", () => {
    const c = merge(narrow({ sample: 5 }));
    expect(c.mutants.map((m) => m.group)).toEqual([
      "noted",
      "noted-left-out",
      "noted-left-out",
      "sample",
    ]);
    expect(c.mutants[1]).toMatchObject({
      finalVerdict: "survived",
      measuredBy: "al-runner-v3",
      v3Note: NOTE,
    });
    expect(c.mutants[2]).toMatchObject({ finalVerdict: "no-coverage", v3Note: nocov });
    expect(c.totals.notedLeftOut).toEqual({ survivors: 1, noCoverage: 1 });
    expect(c.totals.noted?.sent).toBe(1);
    // A left-out survivor is not "unnoted".
    expect(c.sample.unnotedSurvivors).toBe(1);
    expect(renderConfirmation(c).join("\n")).toContain(
      "1 noted survivors and 1 noted no-coverage mutants were NOT sent to BC (--confirm-noted only-alone); their verdicts are al-runner's alone",
    );
  });

  test("nothing left out is said too; without the choice there is no such field", () => {
    const first = v3.slice(0, 1);
    const c = merge(narrow({ v3: first }));
    expect(c.totals.notedLeftOut).toEqual({ survivors: 0, noCoverage: 0 });
    expect(c.totals.provenance).toContain("0 noted survivors and 0 noted no-coverage");
    expect("notedLeftOut" in merge(pair({ v3: first })).totals).toBe(false);
  });

  const withBlock = (p: ReturnType<typeof pair>, edit: object) => ({
    ...p,
    bc: { ...p.bc, confirm: { ...p.bc.confirm, ...edit } } as unknown as SessionReport,
  });

  test("an unknown recorded choice is refused by name", () => {
    for (const noted of ["all", "", null, "readers", true]) {
      expect(() => merge(withBlock(narrow(), { noted })), JSON.stringify(noted)).toThrow(
        ConfirmMergeNotedChoiceError,
      );
    }
  });

  test("the recorded choice and the recorded selection must agree, both ways", () => {
    const full = pair({ v3 });
    expect(() => merge(withBlock(full, { noted: "only-alone" }))).toThrow(
      ConfirmMergeSelectionMismatchError,
    );
    expect(() => merge(withBlock(narrow(), { noted: undefined }))).toThrow(
      ConfirmMergeSelectionMismatchError,
    );
  });

  test("the BC rows must be the recorded selection", () => {
    const p = narrow({ sample: 5 });
    const short = { ...p.bc, mutants: p.bc.mutants.slice(1) } as SessionReport;
    expect(() => merge({ ...p, bc: short })).toThrow(ConfirmMergeMissingKeyError);
    const full = pair({ v3 });
    const narrowRows = { ...full.bc, mutants: narrow().bc.mutants } as SessionReport;
    expect(() => merge({ ...full, bc: narrowRows })).toThrow(ConfirmMergeMissingKeyError);
  });
});

describe("mergeConfirmation: the sample and its stop rule", () => {
  const unnoted = (n: number): Row[] =>
    Array.from({ length: n }, () => ({ verdict: "survived" as const }));
  /** The same BC row for v3 rows 1..n. */
  const allBc = (n: number, row: Row): Record<number, Row> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, row]));

  test("a sampled unnoted survivor killed on BC prints unnoted-disagreement with its key", () => {
    const p = pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(5)],
      bc: { 2: { verdict: "killed", killingTest: "T.K", killingTestFailure: "Assert" } },
      sample: 5,
    });
    const c = merge(p);
    expect(c.sample.verdict).toBe("disagreement");
    expect(c.sample.killedOnBc).toBe(1);
    expect(c.sample.disagreementKeys).toEqual([keyOf(p.v3.mutants[2] as MutantOutcome)]);
    expect(c.sample.upperBound95).toBeNull();
    expect(renderConfirmation(c).some((l) => l.startsWith("unnoted-disagreement"))).toBe(true);
  });

  test("the same kill on the RDLC stub does NOT fire the stop rule", () => {
    const p = pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(5)],
      bc: { 1: { verdict: "killed", killingTest: "T.K", killingTestFailure: STUB_TEXT } },
      sample: 5,
    });
    const c = merge(p);
    expect(c.sample.verdict).toBe("agreement");
    expect(c.sample.killedOnBc).toBe(0);
    expect(c.sample.stubKilledOnBc).toBe(1);
    expect(c.sample.disagreementKeys).toEqual([]);
    expect(renderConfirmation(c).some((l) => l.startsWith("unnoted-disagreement"))).toBe(false);
  });

  test("the bound (3 / n) is printed only when the number DRAWN is smaller than the unnoted set", () => {
    const small = merge(
      pair({ v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(9)], sample: 3 }),
    );
    expect(small.sample).toMatchObject({
      drawn: 3,
      measured: 3,
      unnotedSurvivors: 9,
      allUnnotedDrawn: false,
      upperBound95: 1,
    });
    const smallLines = renderConfirmation(small);
    // the count the bound rests on is printed beside it
    expect(smallLines.some((l) => l.includes("upper bound") && l.includes("(3 / 3)"))).toBe(true);
    const all = merge(
      pair({ v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(3)], sample: 3 }),
    );
    expect(all.sample).toMatchObject({
      drawn: 3,
      measured: 3,
      unnotedSurvivors: 3,
      allUnnotedDrawn: true,
      upperBound95: null,
    });
    const lines = renderConfirmation(all);
    expect(lines.some((l) => l.includes("all unnoted survivors measured"))).toBe(true);
    expect(lines.some((l) => l.includes("upper bound"))).toBe(false);
  });

  test("the PR-155 shape: 29 unnoted, 29 drawn, one BC error: all measured, and no bound", () => {
    const c = merge(
      pair({
        v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(29)],
        bc: { 5: { verdict: "error" } },
        sample: 30,
      }),
    );
    expect(c.sample).toMatchObject({
      drawn: 29,
      measured: 28,
      unnotedSurvivors: 29,
      allUnnotedDrawn: true,
      upperBound95: null,
    });
    const lines = renderConfirmation(c);
    expect(lines.some((l) => l.includes("all unnoted survivors measured"))).toBe(true);
    expect(lines.some((l) => l.includes("upper bound"))).toBe(false);
  });

  test("only killed and survived count as measured: a BC error or no-coverage does not", () => {
    for (const verdict of ["error", "no-coverage"] as const) {
      const c = merge(
        pair({
          v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(9)],
          bc: allBc(9, { verdict }),
          sample: 3,
        }),
      );
      expect(c.sample, verdict).toMatchObject({ drawn: 3, measured: 0, upperBound95: null });
      expect(c.sample.verdict, verdict).toBe("none");
    }
    // a mix: errors drop out of the count the bound rests on
    const p = pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, ...unnoted(9)],
      bc: { 1: { verdict: "error" }, 2: { verdict: "no-coverage" } },
      sample: 8,
    });
    const mixed = merge(p);
    const index = new Map(p.v3.mutants.map((m, i) => [keyOf(m), i] as const));
    const drawnBad = mixed.mutants.filter(
      (m) => m.group === "sample" && [1, 2].includes(index.get(m.key) ?? -1),
    ).length;
    expect(mixed.sample.drawn).toBe(8);
    expect(mixed.sample.measured).toBe(8 - drawnBad);
    expect(mixed.sample.upperBound95).toBe(3 / (8 - drawnBad));
  });

  test("a sample of 0 says none", () => {
    const none = merge(pair({ v3: [{ verdict: "survived", failureNote: NOTE }] }));
    expect(none.sample.verdict).toBe("none");
  });
});

describe("mergeConfirmation: every join refusal is made by name", () => {
  const ok = () =>
    pair({
      v3: [{ verdict: "survived", failureNote: NOTE }, { verdict: "survived" }],
    });

  test("the happy pair merges", () => {
    expect(() => merge(ok())).not.toThrow();
  });

  test("PR-177: a dependency sha difference merges with the artifact flag and both shas", () => {
    const p = ok();
    const same = merge(p);
    expect(same.flags).toEqual([]);
    const c = merge({
      ...p,
      bc: { ...p.bc, dependencySourceSha256: "e".repeat(64) } as SessionReport,
    });
    expect(c.flags).toEqual(["dependency-symbols-differ"]);
    expect(c.dependencySourceSha256).toEqual({ v3: "d".repeat(64), bc: "e".repeat(64) });
    expect(renderConfirmation(c).join("\n")).toContain("dependency-symbols-differ");
    expect(renderConfirmation(same).join("\n")).not.toContain("dependency-symbols-differ");
  });

  test("R1584: a needed package with another version is named and refuses nothing; without the lists it is not known", () => {
    const p = ok();
    const packagesAt = (version: string) => ({
      appRead: true,
      packages: [
        { id: "l", name: "Lib", publisher: "Maker", versions: [version], usedBy: "app" as const },
      ],
    });
    // confirm-merge ties bc.json to v3.json's bytes, so only the BC side can be given after the fact.
    const unknown = renderConfirmation(merge(p)).join("\n");
    expect(unknown).toContain("dependency packages: not known whether they differ");
    const v3 = { ...p.v3, dependencyPackages: packagesAt("1.0.0.0") } as SessionReport;
    const c = merge({ ...p, v3, bc: { ...p.bc, dependencyPackages: packagesAt("2.0.0.0") } });
    expect(c.dependencyPackages?.differences).toMatchObject([
      { kind: "version", name: "Lib", alRunner: ["1.0.0.0"], bc: ["2.0.0.0"] },
    ]);
    expect(renderConfirmation(c).join("\n")).toContain("al-runner 1.0.0.0, BC 2.0.0.0");
    expect(c.totals).toEqual(merge(p).totals);
  });

  test("PR-177 review: an absent dependency sha on one side or both is flagged, never read as the same", () => {
    const p = ok();
    const { dependencySourceSha256: _v3, ...v3NoDep } = p.v3 as SessionReport & {
      dependencySourceSha256?: string;
    };
    const { dependencySourceSha256: _bc, ...bcNoDep } = p.bc as SessionReport & {
      dependencySourceSha256?: string;
    };
    const oneAbsent = merge({ ...p, bc: bcNoDep as SessionReport });
    expect(oneAbsent.flags).toEqual(["dependency-symbols-differ"]);
    const bothAbsent = merge({ ...p, v3: v3NoDep as SessionReport, bc: bcNoDep as SessionReport });
    expect(bothAbsent.flags).toEqual(["dependency-symbols-differ"]);
    expect(bothAbsent.dependencySourceSha256).toEqual({});
  });

  test("bc.json is not a bcdev report", () => {
    const p = ok();
    for (const backend of ["al-runner-v3", "other"]) {
      expect(() => merge({ ...p, bc: { ...p.bc, backend } as SessionReport }), backend).toThrow(
        ConfirmMergeBcNotBcdevError,
      );
    }
  });

  test("bc.json's recorded selection is not the one v3.json gives: refused by name", () => {
    const p = ok();
    const rec = p.bc.confirm?.selected ?? [];
    const withSelected = (selected: unknown) =>
      ({ ...p.bc, confirm: { ...p.bc.confirm, selected } }) as unknown as SessionReport;
    // a relabelled group
    expect(() =>
      merge({ ...p, bc: withSelected(rec.map((s) => ({ ...s, group: "sample" }))) }),
    ).toThrow(ConfirmMergeSelectionMismatchError);
    // a key dropped
    expect(() => merge({ ...p, bc: withSelected([]) })).toThrow(ConfirmMergeSelectionMismatchError);
    // R1410: a pair made by an older build meets this refusal, so the message says what to do
    expect(() => merge({ ...p, bc: withSelected([]) })).toThrow("run --confirm-from again");
    // a key that is not in v3.json at all
    expect(() =>
      merge({ ...p, bc: withSelected([...rec, { key: "ghost", group: "noted" }]) }),
    ).toThrow(ConfirmMergeSelectionMismatchError);
    // a sample size that selects more than was recorded
    const bigger = { ...p.bc, confirm: { ...p.bc.confirm, sample: 5 } } as unknown as SessionReport;
    expect(() => merge({ ...p, bc: bigger })).toThrow(ConfirmMergeSelectionMismatchError);
  });

  test("bc.json was not made with --confirm-from", () => {
    const p = ok();
    const { confirm: _c, ...rest } = p.bc;
    expect(() => merge({ ...p, bc: rest as SessionReport })).toThrow(
      ConfirmMergeNotConfirmRunError,
    );
  });

  test("bc.json's recorded input sha256 is not v3.json's", () => {
    const p = ok();
    expect(() => merge({ ...p, v3Sha: "b".repeat(64) })).toThrow(ConfirmMergeInputShaError);
  });

  test("bc.json is a partial run", () => {
    const p = ok();
    for (const extra of [{ quarantined: { reason: "r" } }, { timeBudget: { budgetSeconds: 1 } }]) {
      expect(() => merge({ ...p, bc: { ...p.bc, ...extra } as unknown as SessionReport })).toThrow(
        ConfirmMergeBcPartialError,
      );
    }
    const stranded = {
      ...p.bc,
      mutants: p.bc.mutants.map((m) => ({ ...m, cause: "stranded" })),
    } as SessionReport;
    expect(() => merge({ ...p, bc: stranded })).toThrow(ConfirmMergeBcPartialError);
  });

  test("a selected key is missing from bc.json", () => {
    const p = ok();
    expect(() => merge({ ...p, bc: { ...p.bc, mutants: [] } as SessionReport })).toThrow(
      ConfirmMergeMissingKeyError,
    );
  });

  test("bc.json holds a key that was not selected", () => {
    const p = ok();
    const extra = { ...(p.v3.mutants[1] as MutantOutcome), verdict: "survived" };
    expect(() =>
      merge({ ...p, bc: { ...p.bc, mutants: [...p.bc.mutants, extra] } as SessionReport }),
    ).toThrow(ConfirmMergeUnselectedKeyError);
  });

  test("a bc row is a known-survivor, which is not a measurement", () => {
    const p = ok();
    const bc = {
      ...p.bc,
      mutants: p.bc.mutants.map((m) => ({ ...m, verdict: "known-survivor" })),
    } as SessionReport;
    expect(() => merge({ ...p, bc })).toThrow(ConfirmMergeBcRowNotMeasuredError);
  });

  test("a key two rows of v3.json or of bc.json share", () => {
    const p = ok();
    const dupV3 = {
      ...p.v3,
      mutants: [...p.v3.mutants, p.v3.mutants[0] as MutantOutcome],
    } as SessionReport;
    expect(() => merge({ ...p, v3: dupV3 })).toThrow(ConfirmDuplicateKeyError);
    const dupBc = {
      ...p.bc,
      mutants: [...p.bc.mutants, p.bc.mutants[0] as MutantOutcome],
    } as SessionReport;
    expect(() => merge({ ...p, bc: dupBc })).toThrow(ConfirmDuplicateKeyError);
  });

  test("v3.json is not a v3 report, or is partial", () => {
    const p = ok();
    expect(() => merge({ ...p, v3: { ...p.v3, backend: "bcdev" } as SessionReport })).toThrow(
      ConfirmInputNotV3Error,
    );
    expect(() =>
      merge({ ...p, v3: { ...p.v3, quarantined: { reason: "r" } } as unknown as SessionReport }),
    ).toThrow(ConfirmInputPartialError);
    expect(() => merge({ ...p, v3: { nope: 1 } as unknown as SessionReport })).toThrow(
      ConfirmInputNotReportError,
    );
  });

  // PR-739: confirm-merge never merges a measurement of an al-runner build.
  test("v3.json is a measure-mode run", () => {
    const p = ok();
    expect(() =>
      merge({ ...p, v3: { ...p.v3, alRunnerMeasure: "pin:x" } as SessionReport }),
    ).toThrow(ConfirmInputMeasureModeError);
  });

  test("the two runs differ in scope or source (the same checks the confirm run makes)", () => {
    const p = ok();
    const bcWith = (extra: object) => ({ ...p.bc, ...extra }) as unknown as SessionReport;
    expect(() =>
      merge({ ...p, bc: bcWith({ only: { patterns: ["x"], excludedFileCount: 1 } }) }),
    ).toThrow(ConfirmFlagsMismatchError);
    expect(() => merge({ ...p, bc: bcWith({ testsOnly: ["x"] }) })).toThrow(
      ConfirmSuiteMismatchError,
    );
    expect(() => merge({ ...p, bc: bcWith({ sourceSha256: "q" }) })).toThrow(
      ConfirmSourceMismatchError,
    );
  });
});

// --------------------------------------------------------------------------------------------
// The CLI
// --------------------------------------------------------------------------------------------

describe("the CLI", () => {
  const base = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];

  test("--confirm-from, --confirm-sample and --confirm-seed parse; absent they leave no key", () => {
    const cfg = parseCliConfig([
      ...base,
      "--confirm-from",
      "v3.json",
      "--confirm-sample",
      "5",
      "--confirm-seed",
      "s",
    ]);
    expect(cfg).toMatchObject({ confirm: { path: "v3.json", sample: 5, seed: "s" } });
    expect("confirm" in parseCliConfig(base)).toBe(false);
    expect(
      parseCliConfig([...base, "--confirm-from", "v3.json", "--confirm-sample", "0"]),
    ).toMatchObject({ confirm: { sample: 0 } });
  });

  test("the sample and seed need --confirm-from; the sample is a whole number of 0 or more", () => {
    expect(() => parseCliConfig([...base, "--confirm-sample", "5"])).toThrow(
      "--confirm-sample needs --confirm-from",
    );
    expect(() => parseCliConfig([...base, "--confirm-seed", "s"])).toThrow(
      "--confirm-seed needs --confirm-from",
    );
    for (const bad of ["-1", "2.5", "x", "", "0x10", "1e1", " 5", "5 "]) {
      expect(
        () => parseCliConfig([...base, "--confirm-from", "v3.json", `--confirm-sample=${bad}`]),
        JSON.stringify(bad),
      ).toThrow("--confirm-sample must be");
    }
    expect(() => parseCliConfig([...base, "--confirm-from", ""])).toThrow("--confirm-from needs");
  });

  test("PR-858: --confirm-noted parses, `all` leaves no key, anything else is refused", () => {
    const from = [...base, "--confirm-from", "v3.json"];
    expect(parseCliConfig([...from, "--confirm-noted", "only-alone"])).toMatchObject({
      confirm: { noted: "only-alone" },
    });
    const all = parseCliConfig([...from, "--confirm-noted", "all"]);
    expect(all).toEqual(parseCliConfig(from));
    for (const bad of ["", "ALL", "only_alone", "1"]) {
      expect(() => parseCliConfig([...from, `--confirm-noted=${bad}`]), bad).toThrow(
        "--confirm-noted must be",
      );
    }
    expect(() => parseCliConfig([...base, "--confirm-noted", "all"])).toThrow(
      "--confirm-noted needs --confirm-from",
    );
  });

  test("PR-858: every parsed option reaches the session", () => {
    const file = { value: { a: 1 }, sha256: "x" };
    expect(
      confirmSessionOf({ path: "v3.json", sample: 0, seed: "s", noted: "only-alone" }, file),
    ).toEqual({
      inputPath: "v3.json",
      input: file.value,
      inputSha256: "x",
      sample: 0,
      seed: "s",
      noted: "only-alone",
    });
    expect(Object.keys(confirmSessionOf({ path: "p" }, file)).sort()).toEqual([
      "input",
      "inputPath",
      "inputSha256",
    ]);
  });

  test("--confirm-from runs on bcdev only; v3 is refused by name", () => {
    const v3 = ["run", "--project", "p", "--tests", "t", "--backend", "al-runner-v3"];
    expect(() => parseCliConfig([...v3, "--confirm-from", "v3.json"])).toThrow(
      ConfirmBackendNotBcdevError,
    );
    // without the flag the same invocation is not refused for this reason
    expect(() => parseCliConfig([...v3])).not.toThrow(ConfirmBackendNotBcdevError);
  });

  test("--dry-run refuses --confirm-from by name", () => {
    expect(() =>
      parseCliConfig(["run", "--project", "p", "--dry-run", "--confirm-from", "v3.json"]),
    ).toThrow("--confirm-from has no effect with --dry-run");
  });

  test("confirm-merge takes exactly two reports and --out; other flags are refused", () => {
    expect(parseCliConfig(["confirm-merge", "a.json", "b.json", "--out", "c.json"])).toEqual({
      mode: "confirm-merge",
      v3Path: "a.json",
      bcPath: "b.json",
      outPath: "c.json",
    });
    expect(() => parseCliConfig(["confirm-merge", "a.json", "--out", "c.json"])).toThrow(
      "missing required <v3.json> <bc.json>",
    );
    expect(() =>
      parseCliConfig(["confirm-merge", "a.json", "b.json", "x.json", "--out", "c.json"]),
    ).toThrow("exactly two reports");
    expect(() => parseCliConfig(["confirm-merge", "a.json", "b.json"])).toThrow("--out");
    expect(() =>
      parseCliConfig(["confirm-merge", "a.json", "b.json", "--out", "c", "--project", "p"]),
    ).toThrow("only accepted by");
    expect(() => parseCliConfig([...base, "--confirm-from", "v", "--out", "o"])).not.toThrow();
  });

  test("confirmMergeFromCli writes the artifact; a refused join writes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "lethal-confirm-cli-"));
    try {
      const p = pair({
        v3: [{ verdict: "survived", failureNote: NOTE }, { verdict: "survived" }],
        bc: { 0: { verdict: "killed", killingTest: "T.A", killingTestFailure: "Assert" } },
      });
      const v3Text = JSON.stringify(p.v3);
      const bc = { ...p.bc, confirm: { ...p.bc.confirm, inputSha256: sha256Hex(v3Text) } };
      await writeFile(join(root, "v3.json"), v3Text);
      await writeFile(join(root, "bc.json"), JSON.stringify(bc));
      const out = join(root, "new", "c.json"); // R1593: the folder is made
      expect(
        await confirmMergeFromCli({
          mode: "confirm-merge",
          v3Path: join(root, "v3.json"),
          bcPath: join(root, "bc.json"),
          outPath: out,
        }),
      ).toBe(0);
      const written = JSON.parse(await readFile(out, "utf8"));
      expect(written.kind).toBe("lethal-confirmation");
      expect(written.v3Sha256).toBe(sha256Hex(v3Text));
      // the sha no longer matches: refused, and no file
      const bad = join(root, "bad.json");
      await writeFile(join(root, "v3b.json"), `${v3Text} `);
      await expect(
        confirmMergeFromCli({
          mode: "confirm-merge",
          v3Path: join(root, "v3b.json"),
          bcPath: join(root, "bc.json"),
          outPath: bad,
        }),
      ).rejects.toBeInstanceOf(ConfirmMergeInputShaError);
      expect(await Bun.file(bad).exists()).toBe(false);
      // not JSON
      await writeFile(join(root, "junk.json"), "{");
      await expect(
        confirmMergeFromCli({
          mode: "confirm-merge",
          v3Path: join(root, "junk.json"),
          bcPath: join(root, "bc.json"),
          outPath: bad,
        }),
      ).rejects.toBeInstanceOf(ConfirmInputNotReportError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// --------------------------------------------------------------------------------------------
// The published schemas
// --------------------------------------------------------------------------------------------

describe("schemas: the optional confirm block and the confirmation artifact", () => {
  const schemaDir = join(import.meta.dir, "..", "..", "..", "schemas");
  const load = (name: string) => JSON.parse(readFileSync(join(schemaDir, name), "utf8"));

  test("a merge output validates against confirmation-v2, and a damaged one does not", () => {
    const schema = load(`confirmation-v${CONFIRMATION_VERSION}.schema.json`);
    const c = merge(
      pair({
        v3: [{ verdict: "survived", failureNote: NOTE }, { verdict: "survived" }],
        bc: { 0: { verdict: "killed", killingTest: "T.A", killingTestFailure: "Assert" } },
      }),
    );
    const doc = JSON.parse(JSON.stringify(c));
    expect(conformsTo(schema, doc)).toEqual([]);
    expect(conformsTo(schema, { ...doc, kind: "other" })).not.toEqual([]);
    expect(conformsTo(schema, { ...doc, extra: 1 })).not.toEqual([]);
    const { totals: _t, ...noTotals } = doc;
    expect(conformsTo(schema, noTotals)).not.toEqual([]);
  });

  test("a report with no confirm block still validates, and one with it validates too", async () => {
    const schema = load(`report-v${REPORT_SCHEMA_VERSION}.schema.json`);
    await withProject(async (projectDir, root) => {
      const { report: full } = await session(projectDir, root);
      expect(conformsTo(schema, JSON.parse(JSON.stringify(full)))).toEqual([]);
      const v3 = marked(full, (_m, i) => (i === 0 ? { failureNote: NOTE } : {}));
      const r = await confirmRun(projectDir, root, v3);
      if (r.report === undefined) throw r.error;
      const doc = JSON.parse(JSON.stringify(r.report));
      expect(doc.confirm).toBeDefined();
      expect(conformsTo(schema, doc)).toEqual([]);
      expect(conformsTo(schema, { ...doc, confirm: { ...doc.confirm, seed: 5 } })).not.toEqual([]);
    });
  });
});

// --------------------------------------------------------------------------------------------
// R1427: one mutant per table that no test reached on v3
// --------------------------------------------------------------------------------------------
describe("R1427: the unreached-table group", () => {
  const UNREACHED = unreachedTableNote([]);
  const at = (file: string, over: Partial<MutantOutcome> = {}): Row => ({
    verdict: "no-coverage",
    failureNote: UNREACHED,
    file,
    ...over,
  });
  const unreachedOf = (r: ReturnType<typeof plan>) =>
    r.given.selected.filter((s) => s.group === "unreached").map((s) => s.key);
  /** The pair with a v3 report that names its tests as every real one does. `Flagless` passed and is in NO list (R949). */
  const known = (p: ReturnType<typeof pair>) => ({
    ...p,
    v3: {
      ...p.v3,
      baselinePassed: ["Tests A.Green"],
      unsupportedTests: ["Tests A.Red", "Tests A.Refused"],
      notRunAtBaseline: ["Tests A.Refused", "Tests A.Stopped"],
    } as unknown as SessionReport,
  });
  /** BC's coverage placed no test in the table, so every green test ran, and none killed it. */
  const AGREES: Row = {
    verdict: "survived",
    coverageAttribution: "all-green",
    coveringTests: ["Tests A.Green"],
  };

  // Red: group by file alone in unreachedTableOf.
  test("two tables in ONE file are two tables", () => {
    const rows = [at("A.al", { codeunitName: "X" }), at("A.al", { codeunitName: "Y" })];
    expect(unreachedOf(plan(v3Rows(rows), { sample: 0 }))).toHaveLength(2);
  });
  // Red: draw from all such mutants at once, not per table.
  test("takes ONE mutant from every table, wherever the tag stands; no other no-coverage row", () => {
    const report = v3Rows([
      at("A.al"),
      at("A.al"),
      at("A.al"),
      at("B.al", { failureNote: `another note first. ${UNREACHED}` }),
      { verdict: "no-coverage", file: "C.al" },
      { verdict: "error", failureNote: UNREACHED, file: "D.al" },
      { verdict: "survived" },
    ]);
    const keys = unreachedOf(plan(report, { sample: 0 }));
    const files = keys.map((k) => report.mutants.find((m) => keyOf(m) === k)?.file);
    expect(files.sort()).toEqual(["A.al", "B.al"]);
    expect(unreachedOf(plan(report, { sample: 0 }))).toEqual(keys); // the same draw again
  });

  test("at most 12 tables; the merge says how many were left out; only-alone sends none", () => {
    const rows = Array.from({ length: 15 }, (_, i) => at(`T${i}.al`));
    expect(unreachedOf(plan(v3Rows(rows)))).toHaveLength(CONFIRM_UNREACHED_TABLES);
    const c = merge(
      known(pair({ v3: rows, bc: Object.fromEntries(rows.map((_, i) => [i, AGREES])) })),
    );
    expect(c.unreached).toMatchObject({ tables: 15, tablesLeftOut: 3, sent: 12, agreed: 12 });
    expect(renderConfirmation(c).join("\n")).toContain("3 table(s) were left out");
    const marked: Row = { verdict: "survived", failureNote: ONLY_ALONE_NOTE };
    expect(unreachedOf(plan(v3Rows([marked, ...rows]), { noted: "only-alone" }))).toEqual([]);
  });

  // Red: let an `unreached` row take BC's verdict as the others do.
  test("BC's `survived` agrees: the final verdict stays no-coverage and the score does not move", () => {
    const v3: Row[] = [at("A.al"), { verdict: "killed" }, { verdict: "survived" }];
    const c = merge(known(pair({ v3, bc: { 0: AGREES } })));
    expect(c.mutants[0]).toMatchObject({
      group: "unreached",
      bcVerdict: "survived",
      finalVerdict: "no-coverage",
      measuredBy: "al-runner-v3",
    });
    expect(c.unreached).toMatchObject({ agreed: 1, reachedOnBc: [], contradicted: [] });
    expect(c.totals.score).toBe(0.5);
    expect(c.totals.noted).toBeUndefined(); // never in PR-858's settled counts
  });

  const killed = (by: string, over: Partial<MutantOutcome> = {}): Row => ({
    verdict: "killed",
    killingTest: by,
    killingTestFailure: "Assert failed",
    coveringTests: ["Tests A.Green", "Tests A.Refused"],
    ...over,
  });
  const mergedWith = (bc: Row) => {
    const c = merge(known(pair({ v3: [at("A.al"), { verdict: "killed" }], bc: { 0: bc } })));
    const u = c.unreached;
    if (u === undefined) throw new Error("no unreached block");
    const lists = [u.contradicted, u.reachedOnBc, u.killedByOtherTest, u.reachedByOtherTest];
    const listed = lists.reduce((n, l) => n + l.length, 0);
    expect(u.agreed + u.notMeasured + u.stubKilled + listed).toBe(u.sent); // every sent mutant is in exactly one
    return { c, u, lines: renderConfirmation(c) };
  };
  const CONTRADICTED = "UNREACHED-TABLE RULE CONTRADICTED (R1427)";

  // Red: put the contradiction after the totals.
  test("a kill by a test that passed on v3 contradicts the rule: said FIRST, with the rule, the table and the test", () => {
    const { c, u, lines } = mergedWith(killed("Green"));
    expect(c.mutants[0]).toMatchObject({ finalVerdict: "killed", measuredBy: "bcdev" });
    expect(u.contradicted).toEqual([
      { key: c.mutants[0]?.key ?? "", table: "C (A.al)", tests: ["Tests A.Green"] },
    ]);
    expect(lines[0]).toStartWith(CONTRADICTED);
    expect(lines[0]).toContain("BC killed 1 of them: C (A.al) by Tests A.Green");
  });
  // Red: decide from "not in baselinePassed". A daemon's pass has no flag and is in no list (R949).
  test("a passing killer that no list of the v3 report names still contradicts the rule; so does one that cannot be named", () => {
    const flagless = killed("Flagless", { coveringTests: ["Tests A.Flagless"] });
    const twice = killed("Refused", { coveringTests: ["Tests A.Refused", "Tests B.Refused"] });
    for (const bc of [flagless, twice]) {
      const { u, lines } = mergedWith(bc);
      expect([u.contradicted.length, u.killedByOtherTest.length]).toEqual([1, 0]);
      expect(lines[0]).toStartWith(CONTRADICTED);
    }
  });
  // Red: read every killer as green.
  test("a kill by a test the v3 report names as not passed does not: told apart, and the rule is not blamed", () => {
    for (const t of ["Refused", "Red", "Stopped"]) {
      const { u, lines } = mergedWith(killed(t, { coveringTests: [`Tests A.${t}`] }));
      expect(u.contradicted).toEqual([]);
      expect(u.killedByOtherTest.map((k) => k.tests)).toEqual([[`Tests A.${t}`]]);
      expect(lines.join("\n")).not.toContain("CONTRADICTED");
      expect(lines.join("\n")).toContain("This does not contradict the rule");
    }
  });
  // Red: count every BC `survived` as agreed.
  test("a survivor BC's OWN coverage placed is no agreement: a test reaches the table there", () => {
    const placed = (attribution: "object" | "line", ...tests: string[]): Row => ({
      verdict: "survived",
      coverageAttribution: attribution,
      coveringTests: tests,
    });
    for (const a of ["object", "line"] as const) {
      const { c, u, lines } = mergedWith(placed(a, "Tests A.Refused", "Tests A.Green"));
      expect([u.agreed, u.reachedOnBc.length]).toEqual([0, 1]);
      expect(lines[0]).toStartWith(CONTRADICTED);
      // Red: name all covering tests. Refused DID fail on v3, so naming it would make the line untrue.
      expect(lines[0]).toContain(
        "on BC a test reaches 1 of the tables: C (A.al) by Tests A.Green.",
      );
      expect(c.mutants[0]?.finalVerdict).toBe("no-coverage");
    }
    const other = mergedWith(placed("object", "Tests A.Refused"));
    expect([other.u.agreed, other.u.reachedByOtherTest.length]).toEqual([0, 1]);
    expect(other.lines.join("\n")).not.toContain("CONTRADICTED");
  });
  // Red: judge a kill by its killer alone.
  test("a kill by a refused test does not hide a passing test that BC's coverage puts in the table", () => {
    const { u, lines } = mergedWith(killed("Refused", { coverageAttribution: "object" }));
    expect(u.killedByOtherTest).toEqual([]);
    expect(u.reachedOnBc.map((r) => r.tests)).toEqual([["Tests A.Green"]]);
    expect(lines[0]).toStartWith(CONTRADICTED);
    // `all-green`: BC placed nobody, so only the killer counts.
    const all = mergedWith(killed("Refused", { coverageAttribution: "all-green" })).u;
    expect([all.killedByOtherTest.length, all.reachedOnBc.length]).toEqual([1, 0]);
  });
  // Red: read a missing attribution as a placement.
  test("a BC run without coverage cannot say who reaches the table: a survivor is not measured", () => {
    const { u, lines } = mergedWith({ verdict: "survived", coveringTests: ["Tests A.Green"] });
    expect([u.notMeasured, u.agreed, u.reachedOnBc.length]).toEqual([1, 0, 0]);
    expect(lines.join("\n")).not.toContain("CONTRADICTED");
  });
  test("a platform-stub kill, a BC error and a BC no-coverage say nothing about the rule", () => {
    expect(mergedWith(killed("Green", { killingTestFailure: STUB_TEXT })).u.stubKilled).toBe(1);
    const error = mergedWith({ verdict: "error", failureNote: "x" });
    expect([error.u.notMeasured, error.u.agreed]).toEqual([1, 0]);
    expect(error.c.mutants[0]).toMatchObject({ finalVerdict: "no-coverage", flags: ["bc-error"] });
    const nocov = mergedWith({ verdict: "no-coverage" });
    expect([nocov.u.notMeasured, nocov.u.agreed]).toEqual([1, 0]);
  });
  test("no such mutant: no block and no line", () => {
    const c = merge(pair({ v3: [{ verdict: "survived", failureNote: NOTE }] }));
    expect(c.unreached).toBeUndefined();
    expect(renderConfirmation(c).join("\n")).not.toContain("R1427");
  });
});
