import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser, parseAL, wrapRoot } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { parseEquivalenceMarks } from "../src/equivalence-marks";
import type { RunEvent } from "../src/events";
import { explain } from "../src/explain";
import { droppedSitesOf, generateMutationSet, runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { twinSitesOf } from "../src/selection";
import { ResultsStore } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R1549: a dropped equal neighbour is still a neighbour. Rule 2 of `carryRecord` carries a verdict over an edit to a
 * mutant that stands alone on its (file, tuple) in both runs and whose member's text is the same. "Alone" was counted
 * over the BUILT mutants only. So of two equal statements in one procedure, one compiled out by `#if` or refused by a
 * hang check, an edit outside the procedure could swap which one is built, and the other's result moved onto it.
 */

const APP_JSON = JSON.stringify({
  id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e1549",
  name: "R1549 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 50299 }],
});
const TEST_AL = `codeunit 50200 "Twin Tests"
{
    Subtype = Test;

    [Test]
    procedure Works()
    begin
    end;
}
`;
const FILE = "Twin.Codeunit.al";
const selectorIds = { selectorId: 50290, controlId: 50291, tableId: 50292 };

interface Shape {
  readonly name: string;
  readonly operator: string;
  readonly before: string;
  readonly after: string;
  /** The line of the one twin that is built, before and after the edit. */
  readonly lines: readonly [number, number];
}

/** The same assignment in both arms; the edit is on line 1, outside the procedure. */
const ARMS = (symbol: string) => `#define ${symbol}
codeunit 50100 "Twin"
{
    procedure Run(): Integer
    var
        X: Integer;
    begin
#if ONE
        X := X + 1;
#else
        X := X + 1;
#endif
        Y := 5;
        exit(X);
    end;

    var
        Y: Integer;
}
`;

const LOOPS = `        while N < 9 do
            N += Step;`;
const ADDS = `        N := Step;
        N += 1;`;
/** \`S\` is an argument twice; blanking it is refused where the callee's loop reads the parameter. */
const CALLEES = (first: string, second: string) => `codeunit 50100 "Twin"
{
    procedure Run()
    var
        S: Integer;
    begin
        First(S);
        Second(S);
        Y := 5;
    end;

    local procedure First(Step: Integer)
    var
        N: Integer;
    begin
${first}
    end;

    local procedure Second(Step: Integer)
    var
        N: Integer;
    begin
${second}
    end;

    var
        Y: Integer;
}
`;

/**
 * `TestField` on a record belongs to `remove-testfield`, which drops `void-method-call` there: both write the same
 * bytes. On a codeunit only `void-method-call` is left. The edit swaps the types of two globals.
 */
const WITHS = (t: string, c: string) => `codeunit 50100 "Twin"
{
    procedure Run()
    begin
        with T do begin
            TestField(Code);
        end;
        with C do begin
            TestField(Code);
        end;
        Y := 5;
    end;

    var
        T: ${t};
        C: ${c};
        Y: Integer;
}

table 50102 "Tab"
{
    fields
    {
        field(1; Code; Code[20]) { }
    }
}
`;

const SHAPES: readonly Shape[] = [
  {
    name: "compiled out by #if",
    operator: "lethal.remove-assignment",
    before: ARMS("ONE"),
    after: ARMS("TWO"),
    lines: [9, 11],
  },
  {
    name: "refused by a hang check",
    operator: "lethal.blank-argument",
    before: CALLEES(ADDS, LOOPS),
    after: CALLEES(LOOPS, ADDS),
    lines: [7, 8],
  },
  {
    name: "dropped for a more specific operator's equal mutant",
    operator: "lethal.void-method-call",
    before: WITHS('Record "Tab"', 'Codeunit "Cod"'),
    after: WITHS('Codeunit "Cod"', 'Record "Tab"'),
    lines: [9, 6],
  },
];

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});
beforeAll(async () => {
  await initParser();
});

type Outcome = "pass" | "fail" | "abort";

/** A mutant's result is decided by its line and operator; everything else passes. */
class LineBackend implements ExecutionBackend {
  private active: MutantManifestEntry | null = null;
  private byId = new Map<string, MutantManifestEntry>();
  readonly activated: string[] = [];
  constructor(private readonly outcomes: Readonly<Record<string, Outcome>>) {}
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "bcdev",
      authoritative: true,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(instrumentedDir: string): Promise<CompiledArtifact | null> {
    const manifest = JSON.parse(
      await readFile(join(instrumentedDir, "mutant-manifest.json"), "utf8"),
    ) as MutantManifest;
    this.byId = new Map(manifest.mutants.map((m) => [m.mutantId, m]));
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id === null ? null : (this.byId.get(id) ?? null);
    if (this.active !== null)
      this.activated.push(`${this.active.operatorName}:${this.active.startLine}`);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) {
      const entries = ["Run", "First", "Second"].map((procedure) => ({
        objectType: "Codeunit",
        objectId: 50100,
        procedure,
      }));
      return {
        ref,
        outcome: "pass",
        durationMs: 5,
        coverage: { granularity: "procedure", entries },
      };
    }
    const outcome = this.outcomes[`${this.active.operatorName}:${this.active.startLine}`] ?? "pass";
    if (outcome === "abort") {
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    }
    return {
      ref,
      outcome,
      durationMs: 5,
      ...(outcome === "fail" ? { failureMessage: "killed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

async function world(shape: Shape) {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1549-"));
  roots.push(root);
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, FILE), shape.before);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "TwinTests.Codeunit.al"), TEST_AL);
  await Bun.write(join(testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  const run = async (outcomes: Readonly<Record<string, Outcome>>, extra: object = {}) => {
    const backend = new LineBackend(outcomes);
    const refused: RunEvent[] = [];
    const report = await runSession({
      backend,
      store,
      projectDir,
      testDir,
      instrumentedDir: join(root, "instr"),
      selectorIds,
      ...ONE_SERVER,
      emit: [
        (e: RunEvent) => {
          if (e.type === "warning" && e.code === "history-server-changed") refused.push(e);
        },
      ],
      ...extra,
    });
    // R1555: what is measured again here must be the twin rule's doing, not an unknown server's.
    expect(refused).toEqual([]);
    return { report, ran: backend.activated };
  };
  return { run, store, edit: () => Bun.write(join(projectDir, FILE), shape.after) };
}

/** `@<line> <verdict>` of the built mutants of the shape's operator inside `Run`, the twin only. */
const twin = (r: SessionReport, s: Shape): string[] =>
  r.mutants
    .filter((m) => m.operatorName === s.operator && s.lines.includes(m.line))
    .map((m) => `@${m.line} ${m.verdict}`);

for (const s of SHAPES) {
  const [was, now] = s.lines;
  const at = (line: number) => `${s.operator}:${line}`;

  describe(`R1549: the twin that is not built was ${s.name}`, () => {
    test("premise: each run builds exactly one of the two", async () => {
      const w = await world(s);
      expect(twin((await w.run({})).report, s)).toEqual([`@${was} survived`]);
      await w.edit();
      expect(twin((await w.run({ [at(now)]: "fail" })).report, s)).toEqual([`@${now} killed`]);
    });

    test("--skip-known-survivors: the other twin's survivor is not this one's", async () => {
      const w = await world(s);
      await w.run({});
      await w.edit();
      const { report, ran } = await w.run({ [at(now)]: "fail" }, { skipKnownSurvivors: true });
      expect(twin(report, s)).toEqual([`@${now} killed`]);
      expect(ran).toContain(at(now));
    });

    for (const [old, fresh] of [
      ["pass", "fail"],
      ["fail", "pass"],
    ] as const) {
      test(`--resume: a stored ${old} of the other twin is not copied`, async () => {
        const w = await world(s);
        const last = s.before.split("\n").findIndex((l) => l.includes("Y := 5;")) + 1;
        const dies = { [`lethal.remove-assignment:${last}`]: "abort" } as const;
        await w.run({ [at(was)]: old, ...dies });
        await w.edit();
        const { report, ran } = await w.run({ [at(now)]: fresh }, { resume: "last" });
        expect(report.resumedFrom?.runId).toBeDefined();
        expect(ran).toContain(at(now));
        expect(twin(report, s)).toEqual([`@${now} ${fresh === "fail" ? "killed" : "survived"}`]);
      });
    }

    test("a run from before R1549, which recorded no such twin: this run's own side is enough", async () => {
      const w = await world(s);
      await w.run({});
      w.store.db.run("UPDATE runs SET twin_tuples = '[]'");
      await w.edit();
      const { report } = await w.run({ [at(now)]: "fail" }, { skipKnownSurvivors: true });
      expect(twin(report, s)).toEqual([`@${now} killed`]);
    });

    // Since R1549 `explain` no longer calls it alone in its file; a mark from before says it is.
    for (const [made, proof, reason] of [
      ["now", {}, "renumbered"],
      ["before R1549", { fileSingleton: true }, "twin-in-file"],
    ] as const)
      test(`a mark written ${made} for the other twin is refused by name: ${reason}`, async () => {
        const w = await world(s);
        const { report } = await w.run({});
        const out = explain(report);
        const m = report.mutants.find((x) => x.operatorName === s.operator && x.line === was);
        const found = out.survivors.find(
          (x) => x.batchIndex === m?.batchIndex && x.mutantCode === m?.mutantCode,
        );
        if (found?.mark === undefined) throw new Error("explain printed no mark for the twin");
        const equivalenceMarks = parseEquivalenceMarks(
          JSON.stringify({
            identityScheme: out.markIdentityScheme,
            marks: [{ ...found.mark, ...proof, reason: "reviewed: equivalent" }],
          }),
          "lethal.equivalent.json",
        );
        const same = (await w.run({}, { equivalenceMarks })).report.readerMarkedEquivalent;
        expect(same?.matched).toHaveLength(1);
        await w.edit();
        const marked = (await w.run({}, { equivalenceMarks })).report.readerMarkedEquivalent;
        expect(marked?.matched).toEqual([]);
        expect(marked?.refused?.map((x) => x.reason)).toEqual([reason]);
      });
  });
}

test("R1549: a hang-refused site is a twin of every site of its operator in its procedure, and of nothing else", () => {
  const built = [
    { file: "a.al", tuple: "h1|Obj|P|op|1" },
    { file: "a.al", tuple: "h2|Obj|P|op|1" },
    { file: "a.al", tuple: "h1|Obj|P|other|1" },
    { file: "a.al", tuple: "h1|Obj|Q|op|1" },
    { file: "b.al", tuple: "h1|Obj|P|op|1" },
  ];
  // The refused node's own hash (`h9`) is not the hash its mutant would have had.
  const refused = { file: "a.al", tuple: "h9|Obj|P|op|1", anyHash: true };
  expect(twinSitesOf(built, [refused])).toEqual(["a.al\0h1|Obj|P|op|1", "a.al\0h2|Obj|P|op|1"]);
  // A compiled-out site has a mutant, so its hash is exact.
  expect(twinSitesOf(built, [{ ...refused, anyHash: false }])).toEqual([]);
});

describe("R1549: a dropped site never stops a run that worked", () => {
  const object = (header: string) => `${header}
{
    procedure Run(): Integer
    var
        X: Integer;
    begin
        X := X + 1;
        exit(X);
    end;
}
`;
  const [a, b] = [object('codeunit 50100 "A"'), object('codeunit 50101 "B"')];
  const body = a.slice(a.indexOf("{"));
  const cases: readonly (readonly [string, string, readonly string[]])[] = [
    [
      "an object that stands whole in an arm not built, before the first built one",
      `#if OFF\n${a}#endif\n${b}`,
      ["A"],
    ],
    ["an object in each arm", `#if OFF\n${a}#else\n${b}#endif\n`, ["A"]],
    ["the same object in both arms: its own twin", `#if OFF\n${b}#else\n${b}#endif\n`, ["B"]],
    [
      "both arms hold a header of one body, and all of it is not built",
      `#if OFF\n#if ONE\ncodeunit 50100 "A"\n#else\ncodeunit 50102 "A2"\n#endif\n${body}#endif\n${b}`,
      ["A2"],
    ],
  ];
  for (const [name, text, dropped] of cases)
    test(name, async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-r1549-"));
      roots.push(dir);
      await Bun.write(join(dir, "app.json"), APP_JSON);
      await Bun.write(join(dir, FILE), text);
      const set = await generateMutationSet(dir);
      expect(set.files.map((f) => f.path)).toEqual([FILE]);
      expect(set.refusedFiles).toEqual([]);
      expect([...new Set(set.droppedSites.map((d) => d.tuple.split("|")[1]))]).toEqual([
        ...dropped,
      ]);
    });

  test("a run narrowed by --operator or --lines drops the same sites", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-r1549-"));
    roots.push(dir);
    await Bun.write(join(dir, "app.json"), APP_JSON);
    await Bun.write(join(dir, FILE), WITHS('Record "Tab"', 'Codeunit "Cod"'));
    const all = (await generateMutationSet(dir)).droppedSites;
    expect(all.map((d) => d.tuple.split("|").at(-2))).toContain("lethal.void-method-call");
    const operators = ["lethal.void-method-call"];
    const lines = [{ file: FILE, start: 9, end: 9 }];
    for (const narrowed of [{ operators }, { lines }])
      expect((await generateMutationSet(dir, narrowed)).droppedSites).toEqual(all);
  });

  test("a site before the first header is left out, and the others stay", () => {
    const source = `namespace Q;\n${b}`;
    const root = wrapRoot(parseAL(source));
    const site = (before: typeof root) => ({
      at: { before, operatorName: "op", operatorVersion: "1.0.0" },
      anyHash: false,
    });
    const [inside] = root.namedChildren.filter((n) => n.startIndex >= source.indexOf("codeunit"));
    const [above] = root.namedChildren;
    if (inside === undefined || above === undefined) throw new Error("the parse has no object");
    expect(above.startIndex).toBe(0);
    const file = { path: FILE, source, root };
    const got = droppedSitesOf(file, [site(above), { ...site(inside), anyHash: true }]);
    expect(got.map((d) => [d.file, d.anyHash])).toEqual([[FILE, true]]);
  });
});

// `var Step` is no argument to blank, so the second run finds one site and drops none: only the first run knew of two.
test("R1549: a twin that only the OLDER run dropped counts too", async () => {
  const [, hang] = SHAPES;
  if (hang === undefined) throw new Error("no hang shape");
  const before = CALLEES(LOOPS, ADDS);
  const after = CALLEES(ADDS, ADDS).replace("Second(Step:", "Second(var Step:");
  const w = await world({ ...hang, before, after });
  expect(twin((await w.run({})).report, hang)).toEqual(["@8 survived"]);
  await w.edit();
  const at7 = { "lethal.blank-argument:7": "fail" } as const;
  const { report } = await w.run(at7, { skipKnownSurvivors: true });
  expect(twin(report, hang)).toEqual(["@7 killed"]);
});
