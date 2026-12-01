// PR-586 (R1290): `bcReachLine`, the line BC records when a mutant's reach statement runs. Preproc's probe
// (/coord/handoff/PR-578/probe/probe-result.md) measured BC to record the reach line of every kind it covered except a
// `repeat`, whose next recorded line is its body's first statement. Rules agreed with preproc for PR-585: a measured
// kind gives reachLine; a `repeat` gives its body's first statement (through begin...end and nested repeats); any
// other kind, an empty body or a directive first gives null (undecided). Each direction is pinned.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import {
  type TierResolver,
  assignMutantIds,
  bcReachLinesOf,
  dedupeSpecs,
  emitOneFile,
  planOneFile,
  reachLinesOf,
} from "@lethal/schemata";
import { generateMutationSet, operatorTiers } from "../src/orchestrator";
import { removeScratchDirs } from "./helpers/scratch";

const tierOf: TierResolver = (name) => operatorTiers.get(name);

const AL = `codeunit 50860 "BcLine Probe"
{
    procedure RepeatPlain(var I: Integer)
    begin
        repeat
            // a comment, then a blank line

            I += 1;
            I := I + 8;
        until I > 3;
    end;

    procedure RepeatEmpty(var I: Integer)
    begin
        repeat
        until I > 9;
    end;

    procedure RepeatBlock(var I: Integer)
    begin
        repeat
            begin
                I += 5;
            end;
        until I > 10;
    end;

    procedure RepeatNested(var I: Integer)
    begin
        repeat
            repeat
                I += 7;
            until I > 11;
        until I > 12;
    end;

    procedure RepeatWith(var C: Record Customer; var I: Integer)
    begin
        repeat
            with C do
                Validate(Name, 'x');
        until I > 13;
    end;

    procedure RepeatIf(var I: Integer)
    begin
        repeat
#if FOO
            I += 1;
#endif
            I += 2;
        until I > 14;
    end;

    procedure ForeachFirst(L: List of [Integer]; var I: Integer)
    var
        K: Integer;
    begin
        if I > 0 then begin
            foreach K in L do
                I += K;
        end;
    end;

    procedure Unprobed(var C: Record Customer; var I: Integer)
    begin
        with C do
            Validate(Name, 'with');
    end;

    procedure Kinds(var I: Integer; L: List of [Integer]): Integer
    var
        K: Integer;
    begin
        I := I + 1;
        Helper(I);
        if I > 1 then
            I := 2;
        case I of
            1:
                I := 4;
        end;
        while I < 9 do
            I += 1;
        for K := 1 to 3 do
            I += 1;
        foreach K in L do
            I += 1;
        asserterror Helper(I);
        exit(I + 1);
    end;

    procedure Helper(var I: Integer)
    begin
        I := I * 2;
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a86",
  name: "PR586 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50860, to: 50869 }],
});

interface Row {
  /** The procedure its reach statement sits in. */
  readonly proc: string;
  /** The source line its reach statement starts on, trimmed. */
  readonly reachSrc: string;
  readonly reachLine: number | undefined;
  readonly bcReachLine: number | null | undefined;
}

const roots: string[] = [];
afterEach(() => removeScratchDirs(roots.splice(0)));
let rows: Row[] = [];
let compiledLines: string[] = [];

beforeAll(async () => {
  await initParser();
  const root = mkdtempSync(join(tmpdir(), "lethal-pr586-"));
  roots.push(root);
  await Bun.write(join(root, "app.json"), APP_JSON);
  await Bun.write(join(root, "src", "Probe.Codeunit.al"), AL);
  const set = await generateMutationSet(root, { emit: () => {} });
  const f = set.files[0];
  if (f === undefined) throw new Error("no file");
  const deduped = dedupeSpecs(f.specs, tierOf);
  const ided = assignMutantIds(new Map([[f.path, deduped]])).get(f.path) ?? [];
  const plan = planOneFile(f, deduped, ided);
  const compiled = emitOneFile(plan);
  compiledLines = compiled.split("\n");
  const reach = reachLinesOf(plan, compiled);
  const bc = bcReachLinesOf(plan, compiled);
  const srcLines = f.source.split("\n");
  const srcLineAt = (offset: number) =>
    (srcLines[f.source.slice(0, offset).split("\n").length - 1] ?? "").trim();
  rows = plan.compile.members.flatMap((m) =>
    m.reachSite === undefined
      ? []
      : [
          {
            proc:
              [...f.source.slice(0, m.reachSite.stmt).matchAll(/procedure (\w+)/g)].at(-1)?.[1] ??
              "",
            reachSrc: srcLineAt(m.reachSite.stmt),
            reachLine: reach.get(m.mutantId),
            bcReachLine: bc.get(m.mutantId),
          },
        ],
  );
});

/** The instrumented text on a line (one object in the file, so the frame is the file's own lines). */
const textAt = (line: number) => (compiledLines[line - 1] ?? "").trim();
const of = (reachSrc: string) => rows.filter((r) => r.reachSrc === reachSrc);

describe("PR-586: bcReachLine", () => {
  // Operators aim at statements INSIDE case/for/asserterror, not at those statements, so those kinds carry no reach
  // site here (foreach does, as a block's first statement in ForeachFirst); the kinds that do are checked below.
  const MEASURED = [
    "I := I + 1;",
    "if I > 1 then",
    "while I < 9 do",
    "I += 1;",
    // PR-588: measured by PR-587's probe (R1290).
    "Helper(I);",
    "exit(I + 1);",
    "foreach K in L do", // a block's first statement, reached through R976 (empty-block), as PR-587 measured it
  ];
  // No probe measured `with` as a reach statement: it stays undecided (PR-586 review: never trust an unprobed kind).
  const UNMEASURED = ["with C do"];
  const REPEAT_PROCS = [
    "RepeatPlain",
    "RepeatEmpty",
    "RepeatBlock",
    "RepeatNested",
    "RepeatWith",
    "RepeatIf",
  ];
  const repeatIn = (proc: string) => rows.filter((r) => r.reachSrc === "repeat" && r.proc === proc);

  test("the fixture has mutants on every case (the precondition of every other test)", () => {
    for (const s of [...MEASURED, ...UNMEASURED]) expect(of(s).length).toBeGreaterThan(0);
    for (const p of REPEAT_PROCS) expect(repeatIn(p).length).toBeGreaterThan(0);
  });

  test("a measured kind: bcReachLine equals reachLine", () => {
    for (const s of MEASURED)
      for (const r of of(s)) {
        expect(r.reachLine).toBeDefined();
        expect(r.bcReachLine).toBe(r.reachLine);
      }
  });

  test("an unmeasured kind (with) is null, never reachLine", () => {
    for (const s of UNMEASURED)
      for (const r of of(s)) {
        expect(r.reachLine).toBeDefined();
        expect(r.bcReachLine).toBeNull();
      }
  });

  test("a repeat: its body's first statement's ORIGINAL line, never reachLine; undecided when it cannot be decided", () => {
    const textOf = (r: Row) =>
      typeof r.bcReachLine === "number" ? textAt(r.bcReachLine) : r.bcReachLine;
    const expected: Record<string, string | null> = {
      RepeatPlain: "I += 1;", // past a comment and a blank line
      RepeatBlock: "I += 5;", // through begin ... end
      RepeatNested: "I += 7;", // the outer repeat recurses into the inner one's body
      RepeatEmpty: null, // an empty body
      RepeatWith: null, // the first body statement is an unmeasured kind
      RepeatIf: null, // a directive first: its line may be compiled out
    };
    // Review SHOULD 1: the text alone also appears in a mutant copy, so the distance from the repeat's own (original)
    // line pins the ORIGINAL copy: the copy is verbatim, so it keeps the source's line distance.
    // From the FIRST (outermost) repeat line of the procedure: RepeatNested's inner repeat is one line nearer.
    const distance: Record<string, number> = { RepeatPlain: 3, RepeatBlock: 2, RepeatNested: 2 };
    for (const p of REPEAT_PROCS) {
      const rs = repeatIn(p);
      const outer = Math.min(...rs.map((r) => r.reachLine ?? Number.POSITIVE_INFINITY));
      for (const r of rs) {
        expect(textOf(r)).toBe(p in expected ? (expected[p] ?? null) : "missing");
        expect(r.bcReachLine).not.toBe(r.reachLine);
        const d = distance[p];
        if (d !== undefined) expect(r.bcReachLine).toBe(outer + d);
      }
    }
  });

  // (A mutant INSIDE a mutated repeat shares the repeat's component, so its reach statement is the repeat and the
  // repeat rule covers it; a measured kind elsewhere is covered by the measured-kind test.)
});
