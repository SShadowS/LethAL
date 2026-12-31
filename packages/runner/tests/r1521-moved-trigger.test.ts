import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { initParser } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R1521: a trigger's identity key and its member hash (R474) did not say which field, action or control it belongs to. So
 * the same trigger text moved from field Alpha to field Beta looked unchanged, and `carryRecord`'s rule 2 gave Beta's
 * mutant the verdict measured on Alpha: a survivor through `--skip-known-survivors`, a KILL through `--resume`.
 */

const TRIGGER = `            trigger OnValidate()
            var
                X: Integer;
                Y: Integer;
            begin
                X := X + 1;
                Y := 5;
            end;`;

/** `S` (`X := X + 1;`) is the first assignment of the one trigger; `extra` is a field before both. */
const TABLE_AL = (owner: "Alpha" | "Beta", extra = "") => `table 50100 "Moved"
{
    fields
    {
        field(1; Id; Integer) { }${extra}
        field(2; Alpha; Integer)
        {
${owner === "Alpha" ? TRIGGER : ""}
        }
        field(3; Beta; Integer)
        {
${owner === "Beta" ? TRIGGER : ""}
        }
    }
}
`;

const TEST_AL = `codeunit 50200 "Moved Tests"
{
    Subtype = Test;

    [Test]
    procedure Validates()
    begin
    end;
}
`;

const APP_JSON = JSON.stringify({
  id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e1521",
  name: "R1521 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 50299 }],
});
const FILE = "Moved.Table.al";
const OP = "lethal.remove-assignment";
const selectorIds = { selectorId: 50290, controlId: 50291, tableId: 50292 };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});

type Outcome = "pass" | "fail" | "abort";

/** A mutant's result is decided by its line (as in r474-context.test.ts). */
class LineBackend implements ExecutionBackend {
  private active: MutantManifestEntry | null = null;
  private byId = new Map<string, MutantManifestEntry>();
  readonly activated: number[] = [];
  constructor(
    private readonly outcomes: Readonly<Record<number, Outcome>>,
    private readonly coverage: BackendCapabilities["coverage"],
  ) {}
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  capabilities(): BackendCapabilities {
    return {
      coverage: this.coverage,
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
    const m = id === null ? null : this.byId.get(id);
    if (m === undefined) throw new Error(`LineBackend: ${id} is not in the deployed manifest`);
    this.active = m;
    if (m !== null) this.activated.push(m.startLine);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) {
      return {
        ref,
        outcome: "pass",
        durationMs: 5,
        coverage: {
          granularity: "procedure",
          entries: [{ objectType: "Table", objectId: 50100, procedure: "OnValidate" }],
        },
      };
    }
    const outcome = this.outcomes[this.active.startLine] ?? "pass";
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

/** The 1-based line of `text` in the table as written. */
const lineOf = (al: string, text: string): number =>
  al.split("\n").findIndex((l) => l.includes(text)) + 1;

async function world(coverage: BackendCapabilities["coverage"] = "procedure") {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1521-"));
  roots.push(root);
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
    ...ONE_SERVER,
  };
  await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
  await Bun.write(join(dirs.testDir, "Moved.Codeunit.al"), TEST_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  return async (al: string, s: Outcome, y: Outcome, extra: object = {}) => {
    await Bun.write(join(dirs.projectDir, FILE), al);
    const line = lineOf(al, "X := X + 1;");
    const backend = new LineBackend({ [line]: s, [lineOf(al, "Y := 5;")]: y }, coverage);
    const report: SessionReport = await runSession({
      backend,
      store,
      ...dirs,
      selectorIds,
      ...extra,
    });
    const at = report.mutants.filter(
      (m) => m.operatorName === OP && basename(m.file) === FILE && m.line === line,
    );
    expect(at).toHaveLength(1);
    return { verdict: at[0]?.verdict, ran: backend.activated.includes(line) };
  };
}

const BODY = "begin\nX := X + 1;\nY := 5;\nend;";
const VARS = "var\nX: Integer;\nY: Integer;";

/** Each pair moves or retargets one member and leaves its own text as it was. */
const SHAPES: Readonly<Record<string, readonly [string, string]>> = {
  // Its header and var section are split by `#if`, so no trigger node is found and it had the hash "" everywhere.
  "a trigger with a split header, to another field": (() => {
    const t = `#if FLAG\ntrigger OnValidate()\nvar\nX: Integer;\n#else\ntrigger OnValidate()\n${VARS}\n#endif\n${BODY}`;
    const table = (a: string, b: string) =>
      `table 50100 "Moved"\n{\nfields\n{\nfield(1; A; Integer)\n{\n${a}\n}\nfield(2; B; Integer)\n{\n${b}\n}\n}\n}`;
    return [table(t, ""), table("", t)] as const;
  })(),
  ...(() => {
    const t = `trigger OnAfterAssignField()\n${VARS}\n${BODY}`;
    const node = (inside: string) => `fieldelement(No; C.A)\n{\n${inside}\n}`;
    const port = (g: string, h: string) =>
      `xmlport 50100 "Moved"\n{\nschema\n{\ntextelement(Root)\n{\ntableelement(C; "O")\n{\ntextelement(G)\n{\n${g}\n}\ntextelement(H)\n{\n${h}\n}\n}\n}\n}\n}`;
    return {
      "an XMLport trigger, to a node with the same header under another parent": [
        port(node(t), node("")),
        port(node(""), node(t)),
      ] as const,
      "an XMLport trigger, to the next node with the same header": [
        port(`${node(t)}\n${node("")}`, ""),
        port(`${node("")}\n${node(t)}`, ""),
      ] as const,
    };
  })(),
  "a subscriber, to another event, with an #if that holds only a pragma below its attribute":
    (() => {
      const c = (event: string) =>
        `codeunit 50100 "Moved"\n{\n[EventSubscriber(ObjectType::Codeunit, Codeunit::"A", '${event}', '', false, false)]\n#if not FLAG\n#pragma warning disable AL0432\n#endif\nlocal procedure H()\n${VARS}\n${BODY}\n}`;
      return [c("OnA"), c("OnB")] as const;
    })(),
  // Its action is opened once in each arm, so the parser puts the headers beside the trigger, not around it.
  "a trigger, to another action that each #if arm opens": (() => {
    const page = (a: string) =>
      `page 50100 "Moved"\n{\nactions\n{\narea(Processing)\n{\n#if FLAG\naction(${a})\n{\nVisible = true;\n#else\naction(${a})\n{\n#endif\ntrigger OnAction()\n${VARS}\n${BODY}\n}\n}\n}\n}`;
    return [page("A"), page("B")] as const;
  })(),
  "a procedure, to an object of another type with the same name": (() => {
    const p = `procedure P()\n${VARS}\n${BODY}`;
    const two = (inCodeunit: string, inTable: string) =>
      `codeunit 50100 "Moved"\n{\n${inCodeunit}\n}\ntable 50100 "Moved"\n{\nfields\n{\nfield(1; A; Integer) { }\n}\n${inTable}\n}`;
    return [two(p, ""), two("", p)] as const;
  })(),
};

describe("R1521: a trigger moved to another field with the same text is another trigger", () => {
  beforeAll(async () => {
    await initParser();
  });

  // The resumes here carry a survivor: since R1523 a kill is measured again after every edit, moved or not.
  // Red: hash the trigger's own text alone: Beta's mutant then reads `survived` without a run.
  test("resume: the survivor measured on Alpha is not given to Beta", async () => {
    const run = await world();
    expect(await run(TABLE_AL("Alpha"), "pass", "abort")).toEqual({
      verdict: "survived",
      ran: true,
    });
    expect(await run(TABLE_AL("Beta"), "fail", "pass", { resume: "last" })).toEqual({
      verdict: "killed",
      ran: true,
    });
  });

  // Red: the same: Beta's mutant then reads `known-survivor`.
  test("history: the survivor measured on Alpha is not lent to Beta", async () => {
    const run = await world();
    expect((await run(TABLE_AL("Alpha"), "pass", "pass")).verdict).toBe("survived");
    expect(await run(TABLE_AL("Beta"), "fail", "pass", { skipKnownSurvivors: true })).toEqual({
      verdict: "killed",
      ran: true,
    });
  });

  for (const [name, [before, after]] of Object.entries(SHAPES)) {
    test(`moved, its text unchanged: ${name}`, async () => {
      const run = await world("none");
      expect((await run(before, "pass", "abort")).verdict).toBe("survived");
      expect(await run(after, "fail", "pass", { resume: "last" })).toEqual({
        verdict: "killed",
        ran: true,
      });
      const again = await world("none");
      expect((await again(before, "pass", "pass")).verdict).toBe("survived");
      expect(await again(after, "fail", "pass", { skipKnownSurvivors: true })).toEqual({
        verdict: "killed",
        ran: true,
      });
    });
  }

  test("control: a new object id moves no code, so a procedure still carries", async () => {
    const c = (id: number) => `codeunit ${id} "Moved"\n{\nprocedure P()\n${VARS}\n${BODY}\n}`;
    const run = await world("none");
    expect((await run(c(50100), "pass", "abort")).verdict).toBe("survived");
    expect(await run(c(50101), "fail", "pass", { resume: "last" })).toEqual({
      verdict: "survived",
      ran: false,
    });
  });

  test("control: a trigger that stays on its field still carries across an edit elsewhere", async () => {
    const extra = "\n        field(9; Added; Integer) { }";
    const run = await world();
    expect((await run(TABLE_AL("Alpha"), "pass", "abort")).verdict).toBe("survived");
    expect(await run(TABLE_AL("Alpha", extra), "fail", "pass", { resume: "last" })).toEqual({
      verdict: "survived",
      ran: false,
    });
    const again = await world();
    expect((await again(TABLE_AL("Alpha"), "pass", "pass")).verdict).toBe("survived");
    expect(
      await again(TABLE_AL("Alpha", extra), "fail", "pass", { skipKnownSurvivors: true }),
    ).toEqual({ verdict: "known-survivor", ran: false });
  });
});
