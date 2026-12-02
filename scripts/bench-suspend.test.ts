// PR-589 (R1293): bench-record's suspend stamp (the run's own verdict, never a reconstructed window) and its compare
// refusal. Nothing here reads a log or /coord. Each direction is pinned.
import { describe, expect, test } from "bun:test";
import { compareRefusal, suspendStampOf } from "./bench-suspend";

/** A report with only what the stamp reads. */
const report = (suspendLog: "clean" | "void" | undefined, caveats: string[] = []) =>
  ({
    ...(suspendLog !== undefined ? { suspendLog } : {}),
    validity: { caveats },
  }) as unknown as Parameters<typeof suspendStampOf>[0];

describe("PR-589: suspendStampOf reads the run's own verdict", () => {
  test("suspendLog clean is clean", () => {
    expect(suspendStampOf(report("clean"))).toBe("clean");
  });

  test("suspendLog void is void", () => {
    expect(suspendStampOf(report("void"))).toBe("void");
  });

  test("no verdict (no log on the run's host, or an older report) is no-log, never clean", () => {
    expect(suspendStampOf(report(undefined))).toBe("no-log");
  });

  test("an older report with only the run-timings-void caveat is void", () => {
    expect(suspendStampOf(report(undefined, ["run-timings-void"]))).toBe("void");
  });
});

describe("PR-589: compareRefusal", () => {
  test("two clean runs compare", () => {
    expect(
      compareRefusal({ ts: "a", suspend: "clean" }, { ts: "b", suspend: "clean" }),
    ).toBeUndefined();
  });

  for (const bad of ["void", "no-log"] as const)
    test(`a ${bad} run is refused, naming it`, () => {
      const r = compareRefusal({ ts: "a", suspend: "clean" }, { ts: "b", suspend: bad });
      expect(r).toContain(`b: ${bad}`);
      expect(r).toContain("no override");
    });

  test("a record from before PR-589 (no stamp) is refused, and the message says history rebuilds", () => {
    const r = compareRefusal({ ts: "old" }, { ts: "new", suspend: "clean" });
    expect(r).toContain("old: no stamp (recorded before PR-589)");
    expect(r).toContain("history rebuilds");
  });
});
