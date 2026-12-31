import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { RunEvent, RunEventInput } from "../src/events";
import { generateMutationSet } from "../src/orchestrator";
import { buildReport, renderConsole } from "../src/report";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R399: a left-out `preproc-undecided` or `not-instrumentable` row with sites makes `reliability`
 * narrowed, as an `instrumentation-refused` row has since R307. Every case here is flag-free and
 * carries NO refused row, so the new conditions cannot hide behind R307's or a filter's.
 * `compiled-out` and `declarative` rows stay non-narrowing; a zero-site undecided row too.
 */

const CAPS = {
  kind: "bcdev",
  authoritative: true,
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
} as const;

type Row = { file: string; kinds: string; sites: number };
const UNDECIDED = (sites: number) => ({
  file: "src/Undecided.Codeunit.al",
  kinds: "codeunit_declaration",
  sites,
  reason: "preproc-undecided" as const,
  detail: "unparsed-condition at line 5",
});
const COMPILED_OUT = {
  file: "src/Out.Codeunit.al",
  kinds: "codeunit_declaration",
  sites: 4,
  reason: "compiled-out" as const,
  detail: "symbols []",
};
const QUERY: Row = { file: "src/Q.Query.al", kinds: "query_declaration", sites: 2 };
const PAGE: Row = { file: "src/P.Page.al", kinds: "page_declaration", sites: 3 };

function reportFor(
  input: {
    readonly preproc?: readonly ReturnType<typeof UNDECIDED>[] | readonly (typeof COMPILED_OUT)[];
    readonly skipped?: readonly Row[];
    readonly declarative?: readonly Row[];
  },
  baselineRed = false,
  stop?: Record<string, unknown>,
  // R1423: the planned mutants. No row is ever in this stream, so above 0 they are all missing.
  planned = 0,
  quarantined = false,
  hybrid = false,
) {
  const events: RunEvent[] = (
    [
      {
        type: "mutation-set-generated",
        siteCount: planned,
        deployedCount: planned,
        hangCapableCount: 0,
        totalFiles: 10,
        instrumentableFiles: 8,
        notInstrumentedFiles: input.skipped ?? [],
        declarativeSiteFiles: input.declarative ?? [],
        preprocExcludedFiles: input.preproc ?? [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: baselineRed
          ? [{ name: "T.A", outcome: "fail", durationMs: 1, classification: [] }]
          : [],
      },
      ...(stop !== undefined
        ? [
            {
              type: "time-budget-reached",
              budgetSeconds: 1,
              unscheduledCount: 0,
              batchesNotStarted: 0,
              ...stop,
            },
          ]
        : []),
      ...(quarantined ? [{ type: "quarantined", reason: "stranded" }] : []),
      { type: "session-finished", elapsedMs: 10 },
    ] as RunEventInput[]
  ).map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
  const given = { inputPath: "v3.json", inputSha256: "0", audit: 0, seed: "s" };
  return buildReport(
    { caps: CAPS, buildSymbols: [], ...(hybrid ? { hybrid: given } : {}) },
    events,
  );
}

// R1423 (PR-877): the one fact (fewer rows than planned mutants), then the kinds that hold with no row missing. Each case
// meets one condition only, so each is red without its own.
describe("R1423: a run that measured a part is narrowed", () => {
  const slowdown = { median: 3, rows: 20, spanMs: 1, psi: 1, afterMutantId: 1, afterSeq: 1 };
  const missing = "3 of 3 planned mutant(s) are not in this report";
  for (const [name, stop, planned, quarantined, says] of [
    ["mutants with no row, whatever the cause", undefined, 3, false, missing],
    [
      "the same after a stop",
      { unscheduledCount: 1, batchesNotStarted: 1 },
      3,
      false,
      `stopped early; ${missing}`,
    ],
    [
      "the same after a stop inside a baseline",
      { baselineStopped: { testsRun: 1, testsTotal: 4 } },
      3,
      false,
      `stopped early inside a baseline; ${missing}`,
    ],
    [
      "a tier-slowdown stop with no row missing",
      { stoppedByTierSlowdown: slowdown },
      0,
      false,
      "stopped early, with the slowdown window's mutants as errors",
    ],
    ["a quarantine with no row missing", undefined, 0, true, "quarantined before it finished"],
  ] as const) {
    test(`${name} -> narrowed, and the sentence says so`, () => {
      const { validity } = reportFor({}, false, stop, planned, quarantined);
      expect(validity.reliability).toBe("narrowed");
      expect(validity.scoreDescribes).toBe(`0 scored mutant(s) in 10 .al file(s); ${says}`);
      expect(reportFor({}, true, stop, planned, quarantined).validity.reliability).toBe(
        "narrowed-degraded",
      );
    });
  }
  test("a hybrid run's BC half with no row missing (nothing was trusted) -> narrowed, and the sentence says so", () => {
    const { validity } = reportFor({}, false, undefined, 0, false, true);
    expect(validity.reliability).toBe("narrowed");
    expect(validity.scoreDescribes).toBe(
      "0 scored mutant(s) in 10 .al file(s); only the mutants BC measured in a hybrid run",
    );
  });
  test("a stop after the main pass left nothing out -> full, and the console says no recheck was left open (R1587)", () => {
    const r = reportFor({}, false, { stoppedBySignal: true, afterMainPass: true });
    expect(r.validity.reliability).toBe("full");
    expect(r.validity.scoreDescribes).not.toContain("stopped early");
    expect(r.validity.caveats).toContain("time-budget-reached");
    expect(renderConsole(r)).toContain("every mutant was scored and no recheck was left open");
  });
  test("no stop -> full", () => {
    expect(reportFor({}).validity.reliability).toBe("full");
  });
});

describe("R399: reliability for undecided and not-instrumentable rows", () => {
  test("one undecided row with sites -> narrowed", () => {
    expect(reportFor({ preproc: [UNDECIDED(4)] }).validity.reliability).toBe("narrowed");
  });
  test("one not-instrumentable row -> narrowed", () => {
    expect(reportFor({ skipped: [QUERY] }).validity.reliability).toBe("narrowed");
  });
  test("an undecided row with zero sites -> full", () => {
    expect(reportFor({ preproc: [UNDECIDED(0)] }).validity.reliability).toBe("full");
  });
  test("compiled-out rows only -> full", () => {
    expect(reportFor({ preproc: [COMPILED_OUT] }).validity.reliability).toBe("full");
  });
  test("declarative rows only -> full", () => {
    expect(reportFor({ declarative: [PAGE] }).validity.reliability).toBe("full");
  });
  test("with a red baseline: narrowed-degraded for each new condition", () => {
    expect(reportFor({ preproc: [UNDECIDED(4)] }, true).validity.reliability).toBe(
      "narrowed-degraded",
    );
    expect(reportFor({ skipped: [QUERY] }, true).validity.reliability).toBe("narrowed-degraded");
    // the controls stay merely degraded
    expect(reportFor({ preproc: [UNDECIDED(0)] }, true).validity.reliability).toBe("degraded");
  });
  test("the SCOPE line names the left-out sites", () => {
    const scope = (r: ReturnType<typeof reportFor>) =>
      renderConsole(r)
        .split("\n")
        .filter((l) => l.startsWith("SCOPE: "));
    expect(scope(reportFor({ preproc: [UNDECIDED(4)] }))).toEqual([
      "SCOPE: narrowed [preproc-files-refused] - 0 scored mutant(s) in 10 .al file(s); 1 file(s) with undecided #if, 4 site(s) not mutated",
    ]);
    expect(scope(reportFor({ skipped: [QUERY] }))).toEqual([
      "SCOPE: narrowed [uninstrumentable-files] - 0 scored mutant(s) in 10 .al file(s); 1 file(s) not instrumentable, 2 site(s) not mutated",
    ]);
  });
  test("the console no longer says only a codeunit or a table can carry the selector", () => {
    const text = renderConsole(reportFor({ skipped: [QUERY] }));
    expect(text).not.toContain("Only a codeunit or a table");
    expect(text).toContain("pageextension");
  });
});

const APP_JSON = JSON.stringify({
  id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  name: "T",
  publisher: "P",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 79999 }],
});
// A directive wrapped in a comment: LethAL cannot decide it, so the file is `preproc-undecided`.
const UNDECIDED_AL = `codeunit 50012 "Undecided"
{
    procedure Run(X: Integer)
    begin
/*
#if R12SYM
*/
        Helper(X + 1);
/*
#endif
*/
    end;

    local procedure Helper(V: Integer)
    begin
    end;
}
`;
const MIXED_AL = `codeunit 79302 "Mixed"
{
    procedure Q(): Boolean
    begin
        exit(true);
    end;
}

page 79303 "Mixed Page"
{
    PageType = Card;
    layout { area(Content) { } }
}
`;
const QUERY_AL = `query 79332 "Scope Query"
{
    elements
    {
        dataitem(Main; Customer)
        {
            column(No_; "No.") { }
        }
    }

    var
        Threshold: Integer;

    trigger OnBeforeOpen()
    begin
        if Threshold = 0 then
            Threshold := 10;
    end;
}
`;

const roots: string[] = [];
beforeAll(async () => {
  await initParser();
});
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});
async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r399-"));
  roots.push(root);
  await Bun.write(join(root, "app.json"), APP_JSON);
  for (const [rel, content] of Object.entries(files)) await Bun.write(join(root, rel), content);
  return root;
}

describe("R399: generation", () => {
  test("nothing left to measure: the error names the refused AND the undecided files", async () => {
    const dir = await project({
      "src/Mixed.al": MIXED_AL,
      "src/Undecided.Codeunit.al": UNDECIDED_AL,
    });
    const err = await generateMutationSet(dir, { emit: () => {} }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("nothing is left to measure");
    expect(message).toContain("object-mix in src/Mixed.al");
    expect(message).toContain("src/Undecided.Codeunit.al");
    expect(message).toContain("undecided");
  });

  test("an undecided-only project still does NOT throw", async () => {
    const dir = await project({ "src/Undecided.Codeunit.al": UNDECIDED_AL });
    const set = await generateMutationSet(dir, { emit: () => {} });
    expect(set.files).toEqual([]);
    expect(set.preprocExcluded.map((f) => f.reason)).toEqual(["preproc-undecided"]);
  });

  test("control: an operator filter that removes a query's sites leaves no row", async () => {
    const dir = await project({
      "src/Q.Query.al": QUERY_AL,
      "src/Good.Codeunit.al": MIXED_AL.split("\npage")[0] ?? "",
    });
    const plain = await generateMutationSet(dir, { emit: () => {} });
    expect(plain.skipped.map((s) => s.file)).toEqual(["src/Q.Query.al"]);
    const filtered = await generateMutationSet(dir, {
      emit: () => {},
      operators: ["lethal.return-value"],
    });
    expect(filtered.skipped).toEqual([]);
  });
});
