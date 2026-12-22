/** R584 (the owner, 2026-12-22): an app below runtime 17.0 runs at the user's own risk: a notice and a caveat, never a refusal. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ExecutionBackend, TestMethodRef } from "../src/backend";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { runtimeNotice } from "../src/resource-selector";
import { ResultsStore } from "../src/store";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();
const app = (runtime?: unknown) =>
  JSON.stringify({
    id: "11111111-1111-1111-1111-111111111111",
    name: "Runtime Notice Fixture",
    publisher: "LethAL",
    version: "1.0.0.0",
    idRanges: [{ from: 79000, to: 79199 }],
    ...(runtime !== undefined ? { runtime } : {}),
  });

describe("runtimeNotice", () => {
  test("below 17.0 is named, compared as numbers; 17.0 and above is silent", () => {
    for (const r of ["9.0", "13.0", "14.0", "16.0", "16.2"]) {
      const n = runtimeNotice(app(r));
      expect(n?.code).toBe("runtime-untested");
      expect(n?.message).toStartWith(
        `runtime ${r} is not tested with LethAL; use at your own risk`,
      );
    }
    for (const r of ["17.0", "17.1", "18.0", "100.0"])
      expect(runtimeNotice(app(r))).toBeUndefined();
  });

  test("a missing or unreadable runtime says so, with another code, and names no version of its own", () => {
    expect(runtimeNotice(app())).toMatchObject({
      code: "runtime-not-stated",
      message: expect.stringContaining('app.json has no "runtime", so LethAL does not know'),
    });
    for (const r of ["sixteen", 16, null, "16"])
      expect(runtimeNotice(app(r))).toMatchObject({
        code: "runtime-not-stated",
        message: expect.stringContaining(`cannot read (${JSON.stringify(r)})`),
      });
  });

  test("no app.json, or one that is not JSON, is left to the step that needs it; a BOM is read", () => {
    expect(runtimeNotice(undefined)).toBeUndefined();
    expect(runtimeNotice("{ not json")).toBeUndefined();
    expect(runtimeNotice(`\uFEFF${app("16.0")}`)?.code).toBe("runtime-untested");
  });
});

describe("runSession", () => {
  async function session(kind: "bcdev" | "al-runner-v3", runtime?: string) {
    const root = scratch("lethal-r584-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await Bun.write(
      join(projectDir, "Logic.Codeunit.al"),
      `codeunit 79000 "Logic"\n{\n    procedure Over(A: Decimal; B: Decimal): Boolean\n    begin\n        exit(A > B);\n    end;\n}\n`,
    );
    await Bun.write(join(projectDir, "app.json"), app(runtime));
    await Bun.write(
      join(testDir, "Tests.Codeunit.al"),
      `codeunit 79100 "Alpha Tests"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure A1() begin end;\n}\n`,
    );
    let active: string | null = null;
    const backend: ExecutionBackend & { runnerBuild: () => Promise<unknown> } = {
      capabilities: () => ({
        coverage: "none",
        deploy: "none",
        isolation: "session",
        kind,
        authoritative: false,
      }),
      runnerBuild: async () => ({
        version: "alrunner 3.0.0-alpha.2 (91253f2d6)",
        binarySha256: "b".repeat(64),
      }),
      status: async () => ({ ok: true, details: "stub" }),
      deploy: async () => null,
      compileCheck: async () => {},
      activate: async (id: string | null) => {
        active = id;
      },
      run: async (ref: TestMethodRef) => ({
        ref,
        outcome: active === null ? ("pass" as const) : ("fail" as const),
        durationMs: 1,
      }),
    };
    const events: RunEvent[] = [];
    const store = new ResultsStore(":memory:");
    const report = await runSession({
      backend,
      store,
      projectDir,
      testDir,
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      emit: [(e) => events.push(e)],
    });
    store.close();
    const said = events.flatMap((e) =>
      e.type === "warning" && e.code.startsWith("runtime-") ? [e.code] : [],
    );
    return {
      said,
      /** The notice came before the first phase of the run. */
      early:
        events.findIndex((e) => e.type === "warning" && e.code.startsWith("runtime-")) <
        events.findIndex((e) => e.type === "phase-entered"),
      caveat: report.validity.caveats.includes("runtime-untested"),
      rest: {
        caveats: report.validity.caveats.filter((c) => c !== "runtime-untested"),
        reliability: report.validity.reliability,
        counts: report.counts,
        score: report.mutationScore,
        verdicts: report.mutants.map((m) => [m.mutantCode, m.verdict]),
      },
    };
  }

  for (const kind of ["bcdev", "al-runner-v3"] as const)
    test(`${kind}: one notice and the caveat below 17.0; nothing else in the report changes`, async () => {
      const tested = await session(kind, "17.0");
      expect(tested.said).toEqual([]);
      expect(tested.caveat).toBe(false);
      expect(tested.rest.verdicts.length).toBeGreaterThan(0);
      for (const r of ["13.0", "14.0", "16.2"]) {
        const old = await session(kind, r);
        expect(old.said).toEqual(["runtime-untested"]);
        expect(old.early).toBe(true);
        expect(old.caveat).toBe(true);
        expect(old.rest).toEqual(tested.rest);
      }
      const missing = await session(kind);
      expect(missing.said).toEqual(["runtime-not-stated"]);
      expect(missing.caveat).toBe(false);
      expect(missing.rest).toEqual(tested.rest);
    });
});
