// R1585: a test that al-runner could not run because of .NET is named with its cause. The texts are al-runner's own, copied from
// runs of edge aebcadde0; only the cache path is shortened.
import { describe, expect, test } from "bun:test";
import { classifyLegC } from "../itest/al-runner-v3-gate";
import { V3_NOT_RUN_SUFFIX } from "../src/al-runner-v3-backend";
import { DOTNET_REFUSAL_TEST, judgeDotnetRefusal } from "../src/al-runner-v3-contract";
import {
  DOTNET_ASSUMPTION,
  type DotnetCause,
  dotnetRefusalOf,
  dotnetRefusedWarning,
  dotnetStartCause,
  dotnetStartLine,
  dotnetTestsOf,
  groupDotnetRefusals,
  mergeNearestDotnet,
  nearestDotnetOf,
  nearestDotnetWarning,
} from "../src/dotnet-refusal";
import { notRunCausesLines } from "../src/report";
import { checkNotRunCausesSum, groupNotRunCauses } from "../src/report-fold";

const BUILD = "28.4.53241.56646";
const FILE = `/cache/artifacts/${BUILD}/service/Microsoft.Dynamics.Nav.Server.runtimeconfig.json`;
const NOT_KNOWN = `the .NET runtime of BC build ${BUILD}'s service tier is not known: `;
const OFFLINE = `${NOT_KNOWN}Microsoft.Dynamics.Nav.Server.runtimeconfig.json of build ${BUILD} is not in the artifact cache (${FILE}) and downloading is off; a run without --no-download caches it at its first DotNet call`;
const FEED = `https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net/sandbox/${BUILD}/platform`;
const NOT_FOUND = `${NOT_KNOWN}${FEED}: ${FEED}: not found (HTTP 404)`;
const START = `warning: every DotNet call of this run will be refused: ${OFFLINE}`;
/** Edge 4b95b2943's line, copied from a run; only the builds and the path are changed. */
const NEAREST = `warning: the .NET version of BC build ${BUILD} is not known, using .NET 8 of BC build 28.4.53241.55685 (tests that use DotNet are flagged): Microsoft.Dynamics.Nav.Server.runtimeconfig.json of build ${BUILD} is not in the artifact cache (${FILE}) and downloading is off; a run without --no-download caches it at its first DotNet call`;
const refusal = (reason: string) =>
  `NotRun: out-of-scope: dotnet-unavailable: DotNet 'System.AppContext' ${reason}`;
/** As the backend passes it on: LethAL's own words follow. */
const row = (reason: string) => `${refusal(reason)} ${V3_NOT_RUN_SUFFIX}`;

const offline: DotnetCause = { cause: "offline", build: BUILD, missingFile: FILE };

describe("the two texts of al-runner", () => {
  test("the start line and the offline refusal give the build and the file that is missing", () => {
    expect(dotnetStartCause(`one\n${START}\ntwo`)).toEqual(offline);
    expect(dotnetRefusalOf(row(OFFLINE))).toEqual(offline);
  });

  test("a build the feed does not have", () => {
    expect(dotnetRefusalOf(row(NOT_FOUND))).toEqual({ cause: "withdrawn", build: BUILD });
  });

  // Red: return undefined, or drop the text, when the reason is not one of the two.
  test("a reason that LethAL does not know is quoted, without LethAL's own words", () => {
    for (const reason of [
      "sidecar not built; run 'dotnet publish tools/dotnet-sidecar'",
      `${NOT_KNOWN}something new`,
      "words of a later build",
    ]) {
      expect(dotnetRefusalOf(row(reason))).toEqual({ cause: "not-determined", reason });
      expect(
        dotnetStartCause(`warning: every DotNet call of this run will be refused: ${reason}`),
      ).toEqual({ cause: "not-determined", reason });
    }
    // The part before the reason can change too.
    expect(dotnetRefusalOf("NotRun: out-of-scope: dotnet-unavailable (new form)")).toEqual({
      cause: "not-determined",
      reason: "(new form)",
    });
  });

  test("another refusal, a failure and a run without the line give nothing", () => {
    for (const text of [
      "NotRun: out-of-scope: DotNet System.Environment.Version: a member the runtime does not implement",
      `Assert.AreEqual failed: ${refusal(OFFLINE)}`, // Red: drop the `^` of REFUSED.
      "",
    ])
      expect(dotnetRefusalOf(text)).toBeUndefined();
    expect(
      dotnetStartCause("note: test data is off: the demo data of build 28 ..."),
    ).toBeUndefined();
  });
});

describe("R1590: the line of edge 4b95b2943 that names the nearest known .NET version", () => {
  const nearest = { build: BUILD, dotnet: "8", usedBuild: "28.4.53241.55685" };

  test("it gives both builds and the version, and is no refusal; the older line and other text give nothing", () => {
    expect(nearestDotnetOf(`one\n${NEAREST}\ntwo`)).toEqual(nearest);
    expect(dotnetStartCause(NEAREST)).toBeUndefined();
    expect(nearestDotnetOf(START)).toBeUndefined();
    expect(nearestDotnetOf("")).toBeUndefined();
  });

  // Red: say a count when it is not known, or leave out why it can be high.
  test("the warning gives an upper limit and why it can be high; without the flags it says that the limit is not known", () => {
    const known = nearestDotnetWarning({ ...nearest, flaggedTests: ["C.a", "C.b", "C.c"] });
    expect(known).toContain("At most 3 baseline test(s)");
    expect(known).toContain("marks tests for other reasons too");
    expect(known).toContain("nearestDotnet.flaggedTests");
    const unknown = nearestDotnetWarning(nearest);
    expect(unknown).toContain("How many tests call .NET is not known in this run");
    expect(unknown).not.toContain("At most");
    const exact = nearestDotnetWarning({ ...nearest, flaggedTests: ["C.a"], exact: true });
    expect(exact).toContain("1 baseline test(s) used that .NET version, in a .NET call");
    expect(exact).not.toContain("At most");
    expect(exact).not.toContain("other reasons");
  });

  // Red: exact as soon as one flagged test has its reasons, or read an empty list of reasons as none given.
  test("R1601: the list is exact only when every flagged test came with its reasons", () => {
    const row = { outcome: "pass", flagged: true } as const;
    const dotnet = { ...row, test: "C.net", assumptions: ["x", DOTNET_ASSUMPTION] };
    const other = { ...row, test: "C.other", assumptions: ["x"] };
    const none = { ...row, test: "C.none", assumptions: [] };
    const old = { ...row, test: "C.old" };
    const clean = { test: "C.clean", outcome: "pass" } as const;
    const stopped = { test: "C.stopped", outcome: "deadline-exceeded" } as const;
    expect(dotnetTestsOf([clean, dotnet, other, none])).toEqual({
      flaggedTests: ["C.net"],
      exact: true,
    });
    expect(dotnetTestsOf([dotnet, other, old, clean])).toEqual({
      flaggedTests: ["C.net", "C.other", "C.old"],
    });
    expect(dotnetTestsOf([clean])).toEqual({ flaggedTests: [], exact: true });
    // Red: do not look at the outcome. LethAL stopped this test before al-runner gave a row, so it may have called .NET.
    expect(dotnetTestsOf([clean, stopped])).toEqual({ flaggedTests: [] });
    expect(dotnetTestsOf([dotnet, other, stopped])).toEqual({
      flaggedTests: ["C.net", "C.other"],
    });
  });

  // Red: take the mark of one note. The joined list then holds tests flagged for other reasons, and says it does not.
  test("R1601: two notes are exact together only when both are, either way round", () => {
    const exact = { ...nearest, flaggedTests: ["C.a"], exact: true } as const;
    const limit = { ...nearest, flaggedTests: ["C.b"] };
    expect(mergeNearestDotnet(undefined, exact)).toEqual(exact);
    expect(mergeNearestDotnet(exact, { ...exact, flaggedTests: ["C.c"] })).toEqual({
      ...exact,
      flaggedTests: ["C.a", "C.c"],
    });
    expect(mergeNearestDotnet(exact, limit)).toEqual({ ...nearest, flaggedTests: ["C.a", "C.b"] });
    expect(mergeNearestDotnet(limit, exact)).toEqual({ ...nearest, flaggedTests: ["C.b", "C.a"] });
    expect(mergeNearestDotnet(nearest, exact)).toEqual(nearest); // one that does not know
    expect(mergeNearestDotnet(exact, nearest)).toEqual(nearest);
  });
});

describe("the words for the user", () => {
  test("the start line names the file and what to do, and no survivors", () => {
    const line = dotnetStartLine(offline);
    expect(line).toContain(`the .NET version of BC ${BUILD} is not in al-runner's cache`);
    expect(line).toContain('"alRunnerV3.downloadDemoData": true');
    expect(line).toContain(FILE);
  });

  // Red: one cause for all, or no count.
  test("several causes in one run: each with its own count, the largest first", () => {
    const groups = groupDotnetRefusals(
      new Map<string, DotnetCause>([
        ["C.d", { cause: "not-determined", reason: "sidecar not built" }],
        ["C.b", offline],
        ["C.a", { ...offline }],
        ["C.c", { cause: "withdrawn", build: BUILD }],
      ]),
    );
    expect(groups.map((g) => [g.cause, g.tests])).toEqual([
      ["offline", ["C.a", "C.b"]],
      ["not-determined", ["C.d"]],
      ["withdrawn", ["C.c"]],
    ]);
    const text = dotnetRefusedWarning(groups);
    expect(text).toContain("refused 4 test(s) at baseline because it could not run .NET");
    expect(text).toContain("2 test(s): the .NET version of BC");
    expect(text).toContain("1 test(s): al-runner says: sidecar not built.");
    expect(text).toContain("1 test(s): Microsoft's feed does not have BC");
    expect(text).toContain("Allowing downloads does not help");
    expect(text).toContain('Set "alRunnerV3.bcVersion" to a build');
    expect(text).toContain('Or run once with "alRunnerV3.downloadDemoData": false');
    // Both causes that a copied file mends: a resumed run can keep the old refusals.
    expect(text.split("Then start a new run, not a `--resume`.")).toHaveLength(3);
    expect(text).toContain("say so in `unjudged`");
  });
});

describe("the report's notRunCauses", () => {
  const notRun = ["C.a", "C.b", "C.c"];
  const messages = new Map([
    ["C.a", [row(OFFLINE), row("sidecar not built")]], // two batches: the first cause stands
    ["C.b", ["Test exceeded 30s timeout."]],
    ["C.c", [row(OFFLINE), "Test exceeded 30s timeout."]],
  ]);

  // Red: leave the .NET tests in notRecognised, or count them in both.
  test("the .NET tests have a list of their own, and the sum still holds", () => {
    const c = groupNotRunCauses(notRun, messages);
    expect(c).toEqual({
      groups: [],
      dotnet: [{ ...offline, tests: ["C.a"] }],
      notRecognised: ["C.b", "C.c"],
    });
    expect(() => checkNotRunCausesSum(c, notRun)).not.toThrow();
    expect(() => checkNotRunCausesSum({ ...c, dotnet: [] }, notRun)).toThrow();
    expect(notRunCausesLines({ notRunCauses: c })).toEqual([
      "3 test(s) were not run at baseline (notRunCauses, R1461)",
      `1 test(s) call .NET: the .NET version of BC ${BUILD} is not in al-runner's cache, and downloads are off (R1585)`,
      "2 not-run test(s): cause not recognised",
    ]);
  });

  test("no .NET refusal: the field is as it was", () => {
    expect(groupNotRunCauses(["C.b"], messages)).toEqual({ groups: [], notRecognised: ["C.b"] });
  });
});

describe("leg C: dotnet-refusal-parses", () => {
  const answer = (message: string) => ({
    rows: [{ name: DOTNET_REFUSAL_TEST, status: "error", notRun: true, message }],
  });

  test("matches only when both texts are read, for the build of the run", () => {
    const judge = (message: string, stderr: string, build = BUILD) =>
      judgeDotnetRefusal(answer(message), stderr, build).verdict;
    expect(judge(refusal(OFFLINE), `${START}\n`)).toBe("matches");
    expect(judge(refusal(OFFLINE), "")).toBe("diverged"); // a build before aebcadde0
    expect(judge(refusal("new words"), START)).toBe("diverged");
    expect(judge(refusal(OFFLINE), START, "28.0.1.2")).toBe("diverged");
    expect(judgeDotnetRefusal({ failed: "deadline" }, START, BUILD).verdict).toBe("unmeasurable");
  });

  // Red: take any pass beside the line as `matches`, or do not compare the build.
  test("R1590: the nearest-.NET line matches only with a flagged pass, for the build of the run", () => {
    const judge = (o: { flagged?: true; status?: string; assumptions?: unknown }, build = BUILD) =>
      judgeDotnetRefusal(
        {
          rows: [
            {
              name: DOTNET_REFUSAL_TEST,
              status: "pass",
              notRun: false,
              message: o.status === undefined ? undefined : "dotnet-unavailable: no helper",
              ...o,
            },
          ],
        },
        `one\n${NEAREST}\n`,
        build,
      );
    expect(judge({ flagged: true }).verdict).toBe("matches");
    expect(judge({}).verdict).toBe("diverged");
    expect(judge({}).measured).toStartWith("row: pass, not flagged");
    expect(judge({ flagged: true }, "28.0.1.2").verdict).toBe("diverged");
    expect(judge({ flagged: true, status: "error" }).verdict).toBe("diverged");
    // R1601. Red: do not look at the ids. A build that names its reasons, but .NET not, makes our exact list wrong.
    expect(judge({ flagged: true, assumptions: ["x", DOTNET_ASSUMPTION] }).verdict).toBe("matches");
    for (const assumptions of [["version-inherits-nearest-measured"], [], DOTNET_ASSUMPTION]) {
      const { verdict, measured } = judge({ flagged: true, assumptions });
      expect(verdict).toBe("diverged");
      expect(measured).toStartWith(`assumptions ${JSON.stringify(assumptions)} without`);
      expect(measured).toContain("`nearestDotnet.exact` is wrong");
    }
  });

  // Red: call these diverged. That says al-runner's texts changed, when nobody saw them.
  test("a test that did not get as far as .NET is unmeasurable, with what came instead; one that passes is diverged", () => {
    const judge = (a: Parameters<typeof judgeDotnetRefusal>[0]) =>
      judgeDotnetRefusal(a, START, BUILD);
    for (const [a, said] of [
      [{ refused: "no System package" }, "no System package"],
      [{ rows: [] }, "no row for it"],
      // The probe's own names say "Dotnet" and "dotnet-refusal"; al-runner's texts say "DotNet" and "dotnet-unavailable".
      [answer('codeunit "Dotnet Refusal Tests" does not load'), '"Dotnet Refusal Tests" does not'],
      [answer("LethAL R1585 dotnet-refusal: not loaded"), "dotnet-refusal: not loaded"],
    ] as const) {
      expect(judge(a).verdict).toBe("unmeasurable");
      expect(judge(a).measured).toContain(said);
    }
    const passed = { name: DOTNET_REFUSAL_TEST, status: "pass", notRun: false, message: undefined };
    expect(judge({ rows: [passed] }).verdict).toBe("diverged");
  });

  // Red: leave the start line first. The gate's line cuts `measured`, so the reworded refusal is not in it.
  test("a reworded text is shown first, under its own code, and blocks nothing", () => {
    const { verdict, measured } = judgeDotnetRefusal(answer(refusal("new words")), START, BUILD);
    const c = classifyLegC([{ fact: "dotnet-refusal-parses", verdict, measured }], [], 1);
    expect(c.outcome).toBe("pass");
    expect(c.lines).toHaveLength(1);
    expect(c.lines[0]).toStartWith("al-runner-v3-dotnet-refusal-moved: dotnet-refusal-parses");
    expect(c.lines[0]).toContain("new words");
  });
});
