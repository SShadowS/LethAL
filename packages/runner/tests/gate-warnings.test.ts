import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  legOutcomeOfError,
  observeWithReceiptRefusal,
  v3ReceiptOutcome,
} from "../itest/al-runner-v3-gate";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  GateWarningsMismatchError,
  GateWarningsUnrecordedError,
  OBSERVE_WARNINGS_ENV,
  WarningsObservedError,
  assertGateWarnings,
  assertLanesStarted,
  checkGateWarnings,
  collectWarnings,
  expectedV3Warnings,
  finishGate,
  gateEndLine,
  nearestDotnetMismatch,
  nonPassExit,
  observeRequested,
  preflightObserve,
  settleThrown,
} from "../itest/gate-warnings";
import { HANG_BASELINE_WARNING_CODES } from "../itest/hang-baseline-leg";
import { runtimeNotice } from "../src/resource-selector";

const warn = (code: string, message: string) => ({ type: "warning", code, message }) as never;

describe("PR-98 assertLanesStarted", () => {
  const said = (k: number, n: number) =>
    `[lethal] al-runner-v3-lanes-started: ${k} of ${n} lanes started: x (R785).`;
  test("as many lanes as asked passes; fewer, no notice or an unreadable one fails by name", () => {
    expect(() => assertLanesStarted(said(4, 4), 4)).not.toThrow();
    expect(() => assertLanesStarted(said(2, 4), 4)).toThrow(
      /al-runner-v3-itest-lanes-short: 4 lanes asked.*says 2/,
    );
    expect(() => assertLanesStarted(undefined, 2)).toThrow(
      /al-runner-v3-itest-lanes-short.*no notice/,
    );
    expect(() => assertLanesStarted("lanes happened", 2)).toThrow(/nothing readable/);
  });
});

describe("assertGateWarnings", () => {
  test("an extra observed code fails and names it", () => {
    expect(() => assertGateWarnings("g", "l", ["a", "b"], ["a"])).toThrow(
      /Extra: \["b"\]. Missing: \[\]/,
    );
    expect(() => assertGateWarnings("g", "l", ["a", "b"], ["a"])).toThrow(
      GateWarningsMismatchError,
    );
  });

  test("a missing code fails and names it", () => {
    expect(() => assertGateWarnings("g", "l", ["a"], ["a", "b"])).toThrow(
      /Extra: \[\]. Missing: \["b"\]/,
    );
  });

  test("order and duplicates do not matter; messages are ignored", () => {
    assertGateWarnings("g", "l", ["b", "a", "b"], ["a", "b"]);
    const w = collectWarnings();
    w.subscriber(warn("b", "id 1"));
    w.subscriber(warn("a", "id 2"));
    w.subscriber(warn("b", "id 3"));
    expect(w.codes()).toEqual(["a", "b"]);
    assertGateWarnings("g", "l", w.codes(), ["a", "b"]);
  });

  test("an absent expectation refuses with the observe instruction", () => {
    expect(() => assertGateWarnings("g", "l", [], undefined)).toThrow(GateWarningsUnrecordedError);
    expect(() => assertGateWarnings("g", "l", [], undefined)).toThrow(
      new RegExp(`g/l.*${OBSERVE_WARNINGS_ENV}=1`),
    );
  });

  test("R852: through the collector, a mismatch prints what the extra warning said", () => {
    const w = collectWarnings();
    const send = (code: string, message: string) =>
      w.subscriber({ type: "warning", code, message } as Parameters<typeof w.subscriber>[0]);
    send("lease-renew-unanswered", "renew could not be answered: 503; 503");
    for (const code of GATE_WARNINGS["verify/run"] ?? []) send(code, "an expected code");
    expect(() => checkGateWarnings("verify", "run", w, {})).toThrow(
      /lease-renew-unanswered: renew could not be answered: 503; 503/,
    );
  });

  // Red: hand the committed set on unchanged, or allow the new code without asking for it.
  test("R1590: a v3 leg's set follows the build: with the nearest-.NET line no unknown flags, and its warning exactly when a test is flagged", () => {
    const old = "al-runner-v3-serve-flagged-unknown";
    const own = "al-runner-v3-nearest-dotnet";
    const leg = "al-runner-v3/CT-app";
    expect(expectedV3Warnings(leg, undefined)).toEqual([old]);
    expect(expectedV3Warnings(leg, { flaggedTests: [] })).toEqual([]);
    expect(expectedV3Warnings(leg, { flaggedTests: ["C.a"] })).toEqual([own]);
    expect(expectedV3Warnings(leg, {})).toEqual([own]);
    expect(expectedV3Warnings("al-runner-v3/none", { flaggedTests: ["C.a"] })).toBeUndefined();
    const w = collectWarnings();
    w.subscriber(warn(own, "m"));
    const check = (n: { flaggedTests?: string[] } | undefined) => () =>
      checkGateWarnings("al-runner-v3", "CT-app", w, {}, expectedV3Warnings(leg, n));
    expect(check({ flaggedTests: ["C.a"] })).not.toThrow();
    expect(check({ flaggedTests: [] })).toThrow(own);
    expect(check(undefined)).toThrow(own);
  });

  // Red: compare the report with itself only, as `expectedV3Warnings` does.
  test("R1590: a pinned session's count is held against the number written down before, and the old build has no field", () => {
    const now = "3.0.0-alpha.18+edge.20261231 (4b95b2943)";
    const old = "3.0.0-alpha.18+edge.20261230 (aebcadde0)";
    const report = (...flaggedTests: string[]) => ({
      nearestDotnet: { flaggedTests },
      baselinePassed: ["C.a", "C.b", "C.c"],
    });
    // A flagged test that did not pass is in the list, and not in the pinned number.
    expect(nearestDotnetMismatch("RC", now, report("C.a", "C.b", "C.c", "C.failed"))).toBe(
      undefined,
    );
    expect(nearestDotnetMismatch("TC-alone", now, report("C.failed"))).toBeUndefined();
    expect(nearestDotnetMismatch("RC", now, report())).toContain("0 flagged");
    expect(nearestDotnetMismatch("TC-alone", now, {})).toContain("no nearestDotnet");
    expect(nearestDotnetMismatch("TC-alone", now, {})).toContain("filled the cache");
    expect(nearestDotnetMismatch("RC", undefined, {})).toContain("no nearestDotnet");
    expect(nearestDotnetMismatch("not pinned", now, report("C.a"))).toBeUndefined();
    expect(nearestDotnetMismatch("not pinned", now, {})).toBeUndefined();
    // Red: judge the pinned sessions only: a session that lost its list then expects its own false warning.
    for (const leg of ["RC", "not pinned"])
      expect(nearestDotnetMismatch(leg, now, { nearestDotnet: {} })).toContain("unknown flagged");
    expect(nearestDotnetMismatch("RC", old, {})).toBeUndefined();
    expect(nearestDotnetMismatch("not pinned", old, report())).toContain("0 flagged");
  });

  test("R852: a blip never fails a gate, and the next code along still does", () => {
    expect(() => assertGateWarnings("g", "l", ["lease-renew-blip"], [])).not.toThrow();
    expect(() => assertGateWarnings("g", "l", ["lease-renew-blip", "x"], [])).toThrow(
      GateWarningsMismatchError,
    );
    expect(() => assertGateWarnings("g", "l", ["lease-renew-unanswered"], [])).toThrow(
      GateWarningsMismatchError,
    );
  });

  // PR-264 (PR-252 amendment 3): a sleep of server1 is the environment, never a build's property.
  const SLEPT =
    "[lethal] the machine was suspended (or its clock stepped) for 2178 s at 2026-11-20T13:41:22.432Z";
  test("PR-264: a gate whose only extra code is run-suspended passes, and the log prints it with its length", () => {
    const logged: string[] = [];
    const real = console.log;
    console.log = (...a: unknown[]) => {
      logged.push(a.join(" "));
    };
    try {
      expect(() =>
        assertGateWarnings("g", "l", ["a", "run-suspended"], ["a"], { "run-suspended": SLEPT }),
      ).not.toThrow();
    } finally {
      console.log = real;
    }
    expect(logged.some((l) => l.includes("run-suspended") && l.includes("for 2178 s"))).toBe(true);
  });

  test("PR-264: run-suspended beside any other new code still fails, naming that code alone", () => {
    expect(() =>
      assertGateWarnings("g", "l", ["a", "run-suspended", "x"], ["a"], { "run-suspended": SLEPT }),
    ).toThrow(/Extra: \["x"\]\. Missing: \[\]/);
  });

  test("PR-658: run-froze and run-freeze-watch-blind follow the host: logged only, and another new code still fails", () => {
    const real = console.log;
    console.log = () => {};
    try {
      expect(() =>
        assertGateWarnings("g", "l", ["a", "run-froze", "run-freeze-watch-blind"], ["a"]),
      ).not.toThrow();
      expect(() => assertGateWarnings("g", "l", ["a", "run-froze", "x"], ["a"])).toThrow(
        /Extra: \["x"\]\. Missing: \[\]/,
      );
    } finally {
      console.log = real;
    }
  });

  test("PR-294: al-runner-v3-pinned-not-current is logged only, never compared", () => {
    const real = console.log;
    console.log = () => {};
    try {
      expect(() =>
        assertGateWarnings("g", "l", ["a", "al-runner-v3-pinned-not-current"], ["a"]),
      ).not.toThrow();
    } finally {
      console.log = real;
    }
  });

  test("PR-264: a missing expected code still fails with run-suspended present", () => {
    expect(() => assertGateWarnings("g", "l", ["run-suspended"], ["a"])).toThrow(
      /Extra: \[\]\. Missing: \["a"\]/,
    );
  });

  test("R852: only an extra code's message is printed, not an expected one's", () => {
    let text = "";
    try {
      assertGateWarnings("g", "l", ["a", "b"], ["a"], { a: "text of a", b: "text of b" });
    } catch (e) {
      text = (e as Error).message;
    }
    expect(text).toContain("b: text of b");
    expect(text).not.toContain("text of a");
  });

  test("an empty expectation is a real expectation, not an absent one", () => {
    assertGateWarnings("g", "l", [], []);
    expect(() => assertGateWarnings("g", "l", ["a"], [])).toThrow(GateWarningsMismatchError);
  });
});

describe("observe mode", () => {
  test("never passes: finishGate throws, writes no pass receipt, and the exit is 3", async () => {
    let passed = 0;
    const err = await finishGate(
      async () => {
        passed += 1;
      },
      { [OBSERVE_WARNINGS_ENV]: "1" },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WarningsObservedError);
    expect(passed).toBe(0);
    expect(nonPassExit(err, 1)).toBe(3);
  });

  test("outside observe mode finishGate emits the pass", async () => {
    let passed = 0;
    await finishGate(async () => {
      passed += 1;
    }, {});
    expect(passed).toBe(1);
    expect(nonPassExit(new Error("x"), 1)).toBe(1);
  });

  test("a bad value refuses; 1, unset and empty are accepted", () => {
    expect(() => observeRequested({ [OBSERVE_WARNINGS_ENV]: "yes" })).toThrow(/not valid/);
    expect(() => observeRequested({ [OBSERVE_WARNINGS_ENV]: "0" })).toThrow(/not valid/);
    expect(observeRequested({ [OBSERVE_WARNINGS_ENV]: "1" })).toBe(true);
    expect(observeRequested({})).toBe(false);
    expect(observeRequested({ [OBSERVE_WARNINGS_ENV]: "" })).toBe(false);
  });
});

const OBSERVE = { [OBSERVE_WARNINGS_ENV]: "1" };

/** Run `fn` with console.log captured; returns the printed lines. */
function captured(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(" "));
  };
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

describe("checkGateWarnings", () => {
  const collector = () => {
    const w = collectWarnings();
    w.subscriber(warn("x", "an example message"));
    return w;
  };

  test("observe mode skips the refusal for an unpinned key and prints codes and an example", () => {
    const lines = captured(() => checkGateWarnings("nogate", "leg", collector(), OBSERVE));
    expect(lines[0]).toBe('[gate-warnings] nogate/leg: ["x"]');
    expect(lines.join("\n")).toContain("x: an example message");
  });

  test("normal mode refuses a missing key", () => {
    expect(() => checkGateWarnings("nogate", "leg", collector(), {})).toThrow(
      GateWarningsUnrecordedError,
    );
  });

  test("normal mode asserts a present key, both ways", () => {
    const w = collectWarnings();
    for (const c of GATE_WARNINGS["hang/baseline"] ?? []) w.subscriber(warn(c, "m"));
    checkGateWarnings("hang", "baseline", w, {});
    w.subscriber(warn("surprise", "m"));
    expect(() => checkGateWarnings("hang", "baseline", w, {})).toThrow(/Extra: \["surprise"\]/);
  });
});

describe("a throwing run, the end line and the preflight", () => {
  test("settleThrown prints the codes and asserts nothing, even for an absent key", () => {
    const w = collectWarnings();
    w.subscriber(warn("x", "m"));
    const lines = captured(() => settleThrown("nogate", "leg", w));
    expect(lines.join("\n")).toContain("the run threw");
    expect(lines.join("\n")).toContain('nogate/leg: ["x"]');
  });

  test("the closing line says OBSERVED, never PASS, in observe mode", () => {
    expect(gateEndLine("g", "", OBSERVE)).toBe("g itest: OBSERVED (exit 3, not a pass)");
    expect(gateEndLine("g", " (x)", {})).toBe("g itest: PASS (x)");
  });

  test("preflightObserve refuses a bad value", () => {
    expect(() => preflightObserve({ [OBSERVE_WARNINGS_ENV]: "true" })).toThrow(/not valid/);
    preflightObserve({});
  });
});

describe("al-runner-v3 gate and observe mode (R736)", () => {
  const allPass = { C: "pass" } as never;

  test("observe mode never yields a pass receipt outcome", () => {
    const legs = Object.fromEntries(
      [
        "C",
        "S1",
        "S1E",
        "S3",
        "N1",
        "N1E",
        "N1S",
        "O1",
        "X",
        "D1",
        "D1c",
        "L1",
        "Y-A",
        "Y-B",
        "MO",
        "WR",
        "T",
      ].map((l) => [l, "pass"]),
    ) as never;
    expect(v3ReceiptOutcome(legs, true)).toBe("gate-fail");
    expect(v3ReceiptOutcome(allPass, true)).not.toBe("pass");
  });

  test("observe with a receipt path (the update gate) is refused, by name", () => {
    expect(observeWithReceiptRefusal(true, "/x/receipt.json")).toMatch(/LETHAL_V3_GATE_RECEIPT/);
    expect(observeWithReceiptRefusal(true, undefined)).toBeUndefined();
    expect(observeWithReceiptRefusal(false, "/x/receipt.json")).toBeUndefined();
  });

  test("differing codes are a gate-fail; an unrecorded set is an infra-fail, never a verdict on the build", () => {
    expect(legOutcomeOfError(new GateWarningsMismatchError("m"))).toBe("gate-fail");
    expect(legOutcomeOfError(new GateWarningsUnrecordedError("m"))).toBe("infra-fail");
    expect(legOutcomeOfError(new Error("plain"))).toBe("infra-fail");
  });
});

describe("GATE_WARNINGS", () => {
  test("hang/baseline equals check 11's allow-list", () => {
    expect(GATE_WARNINGS["hang/baseline"]).toEqual([...HANG_BASELINE_WARNING_CODES]);
  });

  test("every set is sorted and unique", () => {
    for (const [key, codes] of Object.entries(GATE_WARNINGS)) {
      expect([...codes], key).toEqual([...new Set(codes)].sort());
    }
  });

  test("envtool is unrecorded on purpose (host-only, R683), so it refuses by name", () => {
    expect(Object.keys(GATE_WARNINGS).filter((k) => k.startsWith("envtool"))).toEqual([]);
    expect(() => assertGateWarnings("envtool", "run", [], GATE_WARNINGS["envtool/run"])).toThrow(
      /envtool\/run: no committed warning set/,
    );
  });

  // R1497: R584's notice reached leg X through scripts/r586-probe, a folder its author did not look in.
  test("R1497: every tracked app.json with a runtime notice is listed with the gate runs that mutate it, and those runs expect the notice", async () => {
    const runs: Readonly<Record<string, readonly string[]>> = {
      "scripts/r586-probe/": ["d", "e", "f1", "f2", "f3"].map((x) => `al-runner-v3/xd-${x}`),
      // no gate runs these
      "scripts/r389-probe/": [],
      "packages/runner/tests/fixtures/r214/": [],
      "packages/runner/tests/fixtures/r364/": [],
    };
    const repo = join(import.meta.dir, "../../..");
    const ls = Bun.spawnSync(["git", "ls-files", "-z", "--", "*app.json"], { cwd: repo });
    expect(ls.exitCode).toBe(0);
    const files = ls.stdout.toString().split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(50);
    const noticed = files.flatMap((file) => {
      const code = runtimeNotice(readFileSync(join(repo, file), "utf8"))?.code;
      return code === undefined
        ? []
        : [{ dir: Object.keys(runs).find((d) => file.startsWith(d)), file, code }];
    });
    expect(noticed.filter((n) => n.dir === undefined)).toEqual([]);
    expect([...new Set(noticed.map((n) => n.dir))].sort()).toEqual(Object.keys(runs).sort());
    for (const { dir, code } of noticed)
      for (const run of runs[dir ?? ""] ?? []) expect(GATE_WARNINGS[run], run).toContain(code);
    const expecting = Object.keys(GATE_WARNINGS).filter((k) =>
      GATE_WARNINGS[k]?.some((c) => c.startsWith("runtime-")),
    );
    expect(expecting.sort()).toEqual(Object.values(runs).flat().sort());
  });

  test("every al-runner-v3 leg that runs a session is pinned, so the update gate never hits an unrecorded set", () => {
    const v3 = [
      "S1",
      "N1",
      "x-s1",
      "L1",
      "MO",
      "K",
      "xd-d",
      "xd-e",
      "xd-f1",
      "xd-f2",
      "xd-f3",
      "Y-A",
      "Y-B",
      "WR",
      "D1",
      "D1c",
      "T",
    ];
    for (const leg of v3) expect(GATE_WARNINGS[`al-runner-v3/${leg}`], leg).toBeDefined();
    // R782: N1E completes on a #5798-fixed build, so its set is pre-committed empty (addendum 5587b588).
    expect(GATE_WARNINGS["al-runner-v3/N1E"]).toEqual([]);
    // R761: S1E's set is pre-committed empty (master a86927e1, from the R-761 observe run).
    expect(GATE_WARNINGS["al-runner-v3/S1E"]).toEqual([]);
  });
});
