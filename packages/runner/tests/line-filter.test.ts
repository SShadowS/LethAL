import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME, dedupeSpecs } from "@lethal/schemata";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import {
  NO_MUTABLE_LINES_EXIT_CODE,
  exitCodeForError,
  parseCliConfig,
  refusalLine,
  resolveLineRanges,
} from "../src/cli";
import { cliError } from "../src/cli-envelope";
import type { RunEvent, RunEventInput } from "../src/events";
import {
  type ChangedSinceSource,
  parseLineArg,
  parseUnifiedDiffAdded,
  spanTouches,
} from "../src/line-filter";
import {
  NoMutableLinesError,
  generateMutationSet,
  operatorTiers,
  runSession,
} from "../src/orchestrator";
import { buildReport, renderConsole } from "../src/report";
import { sessionFingerprint } from "../src/resume";
import { ResultsStore } from "../src/store";

/**
 * Issue #19 (R227): a line-scoped mutant filter for PR runs. Two properties are load-bearing:
 *   - it cannot change a VERDICT, so what it keeps is a subset of an unfiltered run's DEPLOYED set;
 *   - it cannot silently select nothing, so an unknown file and an empty result both throw.
 */

const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
  name: "Line Scope Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});

// Line numbers matter here. `IsOver` is lines 3-6 (its `exit` on 5), `IsUnder` lines 8-11 (its
// `exit` on 10).
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOver(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;

    procedure IsUnder(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount < Budget);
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

async function withProject<T>(body: (projectDir: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-lines-"));
  const projectDir = join(root, "app");
  await Bun.write(join(projectDir, FILE), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "SandboxTests.Codeunit.al"), TEST_AL);
  try {
    return await body(projectDir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const tierOf = (n: string) => operatorTiers.get(n);

describe("parsing", () => {
  test("parseLineArg reads a range, a single line, and backslashes", () => {
    expect(parseLineArg("src/A.al:3-9")).toEqual({ file: "src/A.al", start: 3, end: 9 });
    expect(parseLineArg("src\\A.al:4")).toEqual({ file: "src/A.al", start: 4, end: 4 });
    expect(() => parseLineArg("src/A.al")).toThrow("expected <file>");
    expect(() => parseLineArg("src/A.al:9-3")).toThrow("must not exceed");
    expect(() => parseLineArg("src/A.al:0")).toThrow("1-based");
  });

  test("parseUnifiedDiffAdded keeps added ranges, drops pure deletions and deleted files", () => {
    const diff = [
      "diff --git a/src/A.al b/src/A.al",
      "--- a/src/A.al",
      "+++ b/src/A.al",
      "@@ -3,2 +3,3 @@ procedure",
      "@@ -10 +11 @@",
      "@@ -20,4 +21,0 @@",
      "diff --git a/src/Gone.al b/src/Gone.al",
      "--- a/src/Gone.al",
      "+++ /dev/null",
      "@@ -1,5 +0,0 @@",
    ].join("\n");
    expect(parseUnifiedDiffAdded(diff)).toEqual([
      { file: "src/A.al", start: 3, end: 5 },
      { file: "src/A.al", start: 11, end: 11 },
    ]);
  });

  test("parseUnifiedDiffAdded refuses a binary or quoted .al and keeps a tab-suffixed path (GH-25)", () => {
    expect(() => parseUnifiedDiffAdded("Binary files /dev/null and b/src/Bin.al differ\n")).toThrow(
      /binary \.al file \(src\/Bin\.al\)/,
    );
    expect(parseUnifiedDiffAdded("Binary files a/logo.png and b/logo.png differ\n")).toEqual([]);
    expect(() => parseUnifiedDiffAdded('+++ "b/src/\\303\\206ble.al"\n@@ -1 +1 @@\n')).toThrow(
      /git quoted this path/,
    );
    expect(parseUnifiedDiffAdded('+++ "b/src/\\303\\206ble.txt"\n@@ -1 +1 @@\n')).toEqual([]);
    expect(parseUnifiedDiffAdded("+++ b/My File.al\t\n@@ -2 +2 @@\n")).toEqual([
      { file: "My File.al", start: 2, end: 2 },
    ]);
  });

  test("spanTouches: any shared line counts, and the file compares case-insensitively", () => {
    const r = [{ file: "src/A.al", start: 5, end: 5 }];
    expect(spanTouches(r, "SRC\\a.al", 4, 11)).toBe(true);
    expect(spanTouches(r, "src/A.al", 6, 11)).toBe(false);
    expect(spanTouches(r, "src/B.al", 5, 5)).toBe(false);
  });

  test("the CLI parses --lines (repeatable) and --changed-since, and leaves both absent", () => {
    const base = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];
    const cfg = parseCliConfig([
      ...base,
      "--lines",
      "A.al:1-2",
      "--lines",
      "B.al:7",
      "--changed-since",
      "origin/main",
    ]);
    expect(cfg).toMatchObject({
      lines: [
        { file: "A.al", start: 1, end: 2 },
        { file: "B.al", start: 7, end: 7 },
      ],
      changedSince: "origin/main",
    });
    const bare = parseCliConfig(base);
    expect("lines" in bare).toBe(false);
    expect("changedSince" in bare).toBe(false);
    expect(() => parseCliConfig([...base, "--changed-since", ""])).toThrow("requires a git ref");
  });

  test("resolveLineRanges unions --lines with the diff, keeping only enumerated .al files", async () => {
    const seen: string[][] = [];
    const sha = "a".repeat(40);
    // GH-25: answer each git call by its verb. R205: the diff is `--no-index` over the snapshot.
    const spawn = async (argv: readonly string[]) => {
      seen.push([...argv]);
      const stdout =
        argv[1] === "merge-base"
          ? `${sha}\n`
          : argv.includes("diff")
            ? "+++ b/snap/src/MutationX.al\n@@ -1 +1 @@\n+++ b/snap/src/X.al\n@@ -4,0 +5,2 @@\n"
            : "";
      return { exitCode: argv.includes("diff") ? 1 : 0, stderr: "", stdout };
    };
    const snapshot = new Map([["src/X.al", Buffer.from("a\nb\nc\nd\ne\nf\n")]]);
    const r = await resolveLineRanges(
      { projectDir: "p", lines: [{ file: "A.al", start: 1, end: 1 }], changedSince: "main" },
      spawn,
      snapshot,
    );
    expect(r?.ranges).toEqual([
      { file: "A.al", start: 1, end: 1 },
      { file: "src/X.al", start: 5, end: 6 },
    ]);
    expect(r?.changedSince).toEqual({ ref: "main", mergeBase: sha, untrackedFiles: [] });
    expect(seen[0]).toEqual(["git", "merge-base", "main", "HEAD"]);
    expect(seen.find((a) => a[1] === "ls-tree")).toContain(sha);
    const diffArgv = seen.find((a) => a.includes("diff"));
    expect(diffArgv).toContain("--no-index");
    expect(diffArgv?.slice(-2)).toEqual(["base", "snap"]);
    expect(await resolveLineRanges({ projectDir: "p" }, spawn)).toBeUndefined();
    const linesOnly = await resolveLineRanges(
      { projectDir: "p", lines: [{ file: "A.al", start: 1, end: 1 }] },
      spawn,
    );
    expect(linesOnly?.ranges).toEqual([{ file: "A.al", start: 1, end: 1 }]);
    expect(linesOnly !== undefined && "changedSince" in linesOnly).toBe(false);
  });

  test("a failing git diff throws, naming the ref", async () => {
    const spawn = async () => ({ exitCode: 128, stdout: "", stderr: "bad revision" });
    await expect(
      resolveLineRanges({ projectDir: "p", changedSince: "nope" }, spawn),
    ).rejects.toThrow(/--changed-since nope.*bad revision/);
  });
});

describe("generateMutationSet with a line filter", () => {
  test("keeps only mutants touching the lines, as a subset of the unfiltered DEPLOYED set", async () => {
    await withProject(async (projectDir) => {
      const all = await generateMutationSet(projectDir);
      const scoped = await generateMutationSet(projectDir, {
        lines: [{ file: FILE, start: 5, end: 5 }],
      });
      const deployed = all.files.flatMap((f) => dedupeSpecs(f.specs, tierOf));
      const kept = scoped.files.flatMap((f) => f.specs);
      const key = (s: { operatorName: string; before: { startIndex: number } }) =>
        `${s.operatorName}@${s.before.startIndex}`;
      const deployedKeys = new Set(deployed.map(key));
      expect(kept.length).toBeGreaterThan(0);
      for (const s of kept) expect(deployedKeys.has(key(s))).toBe(true);
      // Every kept mutant touches line 5, and none of IsUnder's (line 10) survived.
      for (const s of kept) {
        expect(s.before.startPosition.row + 1).toBeLessThanOrEqual(5);
        expect(s.before.endPosition.row + 1).toBeGreaterThanOrEqual(5);
      }
      expect(scoped.excludedByLines).toBe(deployed.length - kept.length);
      expect(scoped.excludedByLines).toBeGreaterThan(0);
      expect(all.excludedByLines).toBe(0);
    });
  });

  test("a range naming a file the project does not have is refused", async () => {
    await withProject(async (projectDir) => {
      await expect(
        generateMutationSet(projectDir, { lines: [{ file: "Nope.al", start: 1, end: 1 }] }),
      ).rejects.toThrow(/not \.al files in this project: "Nope\.al"/);
    });
  });

  test("a filter that keeps nothing is refused", async () => {
    await withProject(async (projectDir) => {
      await expect(
        generateMutationSet(projectDir, { lines: [{ file: FILE, start: 1, end: 2 }] }),
      ).rejects.toThrow(/kept no deployable mutation site/);
    });
  });

  // R1079: the refusal is typed, and the CLI maps exactly that class to exit 8.
  test("the refusal is a NoMutableLinesError and exits 8; any other error exits 1", async () => {
    await withProject(async (projectDir) => {
      const err = await generateMutationSet(projectDir, {
        lines: [{ file: FILE, start: 1, end: 2 }],
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(NoMutableLinesError);
      expect(exitCodeForError(err)).toBe(NO_MUTABLE_LINES_EXIT_CODE);
      // the --json envelope names it, and the stderr line is the plain one
      expect(cliError(err)).toMatchObject({
        error: { code: "NO_MUTABLE_LINES", category: "validation", details: { name: "Error" } },
      });
      expect(refusalLine(err as Error)).toBe(refusalLine(new Error((err as Error).message)));
    });
    expect(NO_MUTABLE_LINES_EXIT_CODE).toBe(8);
    expect(
      exitCodeForError(new Error("the line filter ... kept no deployable mutation site")),
    ).toBe(1);
    expect(exitCodeForError("boom")).toBe(1);
  });
});

/** GH-25: a `--changed-since` source, as `changedLinesSince` returns it. */
const SRC = { ref: "main", mergeBase: "b".repeat(40), untrackedFiles: ["src/New.al"] } as const;

// R1525: a commit that changes only tests ends here with exit 8, which a CI reads as a pass.
test("the 'nothing to mutate' refusal names the changed tests of a --changed-since run", async () => {
  await withProject(async (projectDir) => {
    const messageWith = (changedSince?: ChangedSinceSource) =>
      generateMutationSet(projectDir, {
        lines: [{ file: FILE, start: 1, end: 2 }],
        ...(changedSince !== undefined ? { changedSince } : {}),
      }).then(
        () => "resolved",
        (e: Error) => e.message,
      );
    const files = ["A.al", "B.al", "C.al", "D.al", "E.al", "F.al"];
    expect(await messageWith({ ...SRC, changedTestFiles: files })).toContain(
      "changed tests are not measured: 6 changed .al file(s) in the test project (A.al, B.al, C.al, D.al, E.al and 1 more)",
    );
    expect(await messageWith({ ...SRC, changedTestFiles: [] })).toContain(
      "no .al file of the test project changed",
    );
    expect(await messageWith()).not.toContain("NOT MEASURED");
  });
});

describe("the report and the fingerprint", () => {
  const CAPS = {
    kind: "bcdev",
    authoritative: true,
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
  } as const;

  test("buildReport pushes `line-narrowed`, narrows reliability, and renders the ranges", () => {
    const events: RunEvent[] = (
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
          excludedByLines: 7,
        },
        { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
        { type: "session-finished", elapsedMs: 10 },
      ] as RunEventInput[]
    ).map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
    const r = buildReport(
      { caps: CAPS, buildSymbols: [], lines: { ranges: [{ file: FILE, start: 5, end: 5 }] } },
      events,
    );
    expect(r.lines !== undefined && "changedSince" in r.lines).toBe(false);
    // GH-25: the source rides the statics into the report unchanged.
    const sourced = buildReport(
      {
        caps: CAPS,
        buildSymbols: [],
        lines: { ranges: [{ file: FILE, start: 5, end: 5 }], changedSince: SRC },
      },
      events,
    );
    expect(sourced.lines).toEqual({
      ranges: [{ file: FILE, start: 5, end: 5 }],
      excludedSiteCount: 7,
      changedSince: SRC,
    });
    expect(r.validity.caveats).toContain("line-narrowed");
    expect(r.validity.reliability).toBe("narrowed");
    expect(r.lines).toEqual({ ranges: [{ file: FILE, start: 5, end: 5 }], excludedSiteCount: 7 });
    expect(renderConsole(r)).toContain(`NARROWED (lines): ${FILE}:5-5`);
    // R1525: only --changed-since has a base to compare the tests with, so only it gets the line.
    expect(renderConsole(r)).not.toContain("NOT MEASURED");
    expect(renderConsole(sourced)).toContain(
      "NOT MEASURED (--changed-since main): changed tests are not measured, and LethAL could not check whether any test file changed. Survivors on other lines were not looked for.",
    );
    const plain = buildReport({ caps: CAPS, buildSymbols: [] }, events);
    expect(plain.validity.caveats).not.toContain("line-narrowed");
    expect(plain.lines).toBeUndefined();
  });

  test("a different line scope is a different fingerprint; no scope keeps the old digest", () => {
    const base = {
      projectDir: "p",
      testDir: "t",
      backend: "bcdev",
      skipKnownSurvivors: false,
      identityScheme: IDENTITY_SCHEME,
      selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
    };
    const a = sessionFingerprint({ ...base, lines: [{ file: FILE, start: 5, end: 5 }] });
    const b = sessionFingerprint({ ...base, lines: [{ file: FILE, start: 10, end: 10 }] });
    expect(a).not.toBe(b);
    expect(a).not.toBe(sessionFingerprint(base));
  });
});

describe("runSession: the line filter reaches both the mutant set AND the report", () => {
  const RUN_CAPS: BackendCapabilities = {
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
    kind: "al-runner-v3",
    authoritative: false,
  };

  class StubBackend implements ExecutionBackend {
    // R654: re-pointed from the retired .NET al-runner to al-runner-v3, which names its build.
    async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
      return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
    }
    private activations: Array<string | null> = [];
    capabilities(): BackendCapabilities {
      return RUN_CAPS;
    }
    async status(): Promise<BackendStatus> {
      return { ok: true, details: "stub" };
    }
    async deploy(): Promise<CompiledArtifact | null> {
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
                entries: [
                  { objectType: "Codeunit", objectId: 79000, procedure: "IsOver" },
                  { objectType: "Codeunit", objectId: 79000, procedure: "IsUnder" },
                ],
              },
            }
          : {}),
        ...(opts.coverage === "none"
          ? { attestation: { observedAny: true, identityMismatch: false } }
          : {}),
      };
    }
  }

  async function runWith(
    lines: readonly { file: string; start: number; end: number }[] | undefined,
    changedSince?: typeof SRC,
    events: RunEvent[] = [],
  ) {
    return withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        return await runSession({
          emit: [(e) => events.push(e)],
          ...(changedSince !== undefined ? { changedSince } : {}),
          backend: new StubBackend(),
          store,
          projectDir,
          testDir: join(root, "tests"),
          instrumentedDir: join(root, "instr"),
          selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
          ...(lines !== undefined ? { lines } : {}),
        });
      } finally {
        store.close();
      }
    });
  }

  test("R1525: a session with nothing to mutate says what --changed-since did not measure", async () => {
    await expect(runWith([{ file: FILE, start: 1, end: 2 }], SRC)).rejects.toThrow("NOT MEASURED");
  });

  test("only IsOver's mutants run, and the report records the filter", async () => {
    const unfiltered = await runWith(undefined);
    const events: RunEvent[] = [];
    const scoped = await runWith([{ file: FILE, start: 5, end: 5 }], SRC, events);
    expect(scoped.mutants.length).toBeGreaterThan(0);
    expect(scoped.mutants.every((m) => m.procedureName === "IsOver")).toBe(true);
    expect(unfiltered.mutants.some((m) => m.procedureName === "IsUnder")).toBe(true);
    expect(scoped.lines?.excludedSiteCount).toBe(unfiltered.mutants.length - scoped.mutants.length);
    expect(scoped.validity.caveats).toContain("line-narrowed");
    expect(unfiltered.validity.caveats).not.toContain("line-narrowed");
    // GH-25: two assertions, because the orchestrator builds the event and the fold statics at
    // two different sites and either can be forgotten.
    expect(scoped.lines?.changedSince).toEqual(SRC);
    const configured = events.find((e) => e.type === "run-configured");
    expect(
      configured?.type === "run-configured" ? configured.lines?.changedSince : undefined,
    ).toEqual(SRC);
  });
});
