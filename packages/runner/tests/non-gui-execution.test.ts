import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { StopEvidence } from "../src/backend";
import { CAVEAT_INTERPRETATIONS, ERROR_CAUSE_INTERPRETATIONS, renderConsole } from "../src/report";
import type { SessionOutcome } from "../src/report";
import { legacyBuildReport } from "./helpers/legacy-report";

/**
 * R60. LethAL executes every mutant headlessly — the fenced `RunMutant` path runs as
 * `GuiAllowed=No`, `ClientType=ODataV4` (measured under R57), and al-runner is a headless CLI. A
 * developer running the same suite from VS Code runs GUI-allowed, so the two are not measuring the
 * same branches of the same app, and nothing in the report said so.
 *
 * Why a stated limit and not a per-site signal: measured with `scripts/measure-gui-guarded.ts`
 * against one large partner app (551 `.al` files, 2026-07-31), 62 of 19,850 mutation sites — 0.3% — sit
 * lexically inside a `GuiAllowed`/`Confirm`-guarded branch.
 * 0.3% does not justify machinery, and the fact is structural: no LethAL backend runs GUI-allowed,
 * so there is nothing to detect per run.
 */

const CAPS_AUTHORITATIVE = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
} as const;

// R654: re-pointed from the retired .NET al-runner ("al-runner CLI") to al-runner-v3.
const CAPS_AL_RUNNER = {
  ...CAPS_AUTHORITATIVE,
  kind: "al-runner-v3",
  authoritative: false,
} as const;

function entry(): MutantManifestEntry {
  return {
    mutantId: "M0001",
    file: "src/A.Codeunit.al",
    startIndex: 0,
    endIndex: 1,
    startLine: 1,
    operatorName: "lethal.empty-block",
    operatorVersion: "1.0.0",
    astHash: "hash",
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "A",
    procedureName: "P",
    originalText: "Original();",
    mutatedText: "",
  };
}

function build(over: Record<string, unknown> = {}) {
  const outcomes: SessionOutcome[] = [{ mutant: entry(), verdict: "killed", batchIndex: 0 }];
  return legacyBuildReport({
    caps: CAPS_AUTHORITATIVE,
    baselineGreen: true,
    batches: 1,
    outcomes,
    unsupportedTests: [],
    notInstrumented: { totalFiles: 1, files: [] },
    timings: { totalMs: 0, generateMutationSetMs: 0, deployMs: 0, baselineMs: 0 },
    untargetedTriggerCount: 0,
    baselineTests: [{ codeunitName: "Tests" }],
    ...over,
  });
}

describe("validity.executionContexts (R60, widened by R69 Phase 2 Task 5)", () => {
  // The whole point: this is not conditional on anything. A clean, full-reliability run is exactly
  // the one whose reader is most likely to quote the score without qualification.
  test("is present on a FULL-reliability run, not only a degraded one", () => {
    const r = build();
    expect(r.validity.reliability).toBe("full");
    const ctx = r.validity.executionContexts.find((c) => c.runner === "fenced");
    expect(ctx?.guiAllowed).toBe(false);
    expect(ctx?.clientType).toBe("ODataV4");
  });

  // The two backends are known by DIFFERENT evidence. R57 measured the fenced path directly;
  // al-runner is inferred from being a CLI. Reporting both as "measured" would be the static claim
  // R7/R8 exist to stop, so the basis has to differ.
  test("names the fenced path's MEASURED basis on the authoritative backend", () => {
    const r = build();
    const ctx = r.validity.executionContexts.find((c) => c.runner === "fenced");
    expect(ctx?.basis).toContain("measured");
    expect(ctx?.basis).toContain("R57");
  });

  // R895 (R-901): measured on al-runner v3, a test answers GuiAllowed() Yes and a Confirm is raised:
  // the CLIENT branch, the opposite of the fenced path. The old "headless by construction" was wrong.
  test("al-runner v3 runs the client branch: guiAllowed true, on its own measured basis", () => {
    const r = build({ caps: CAPS_AL_RUNNER });
    const ctx = r.validity.executionContexts.find((c) => c.runner === "fenced");
    expect(ctx?.guiAllowed).toBe(true);
    expect(ctx?.clientType).toBe("al-runner v3 CLI");
    expect(ctx?.basis).toContain("GuiAllowed() answers Yes");
    expect(ctx?.basis).toContain("R895");
  });

  test("R895: a v3 run's console names the client branch, and never prints the non-GUI line", () => {
    const text = renderConsole(build({ caps: CAPS_AL_RUNNER }));
    expect(text).toContain("GUI EXECUTION (al-runner v3)");
    expect(text).toContain("GuiAllowed=Yes");
    expect(text).toContain("ConfirmManagement.GetResponseOrDefault");
    expect(text).not.toContain("NON-GUI EXECUTION");
    // R1411: the line offers noClient, so it also says when that cannot be used.
    expect(text).toMatch(/set alRunnerV3\.noClient .*cannot be used where .*#10683/);
  });

  // R907: --no-client. GuiAllowed() answers false on al-runner v3, as on BC's fenced path.
  const NO_CLIENT_BUILD = { version: "alrunner 3.0.0", binarySha256: "a".repeat(64) } as const;

  test("R907: a v3 no-client run: noClient true, guiAllowed false, its own client type and basis", () => {
    const r = build({
      caps: CAPS_AL_RUNNER,
      runnerBuild: { ...NO_CLIENT_BUILD, noClient: true },
    });
    const ctx = r.validity.executionContexts.find((c) => c.runner === "fenced");
    expect(ctx?.noClient).toBe(true);
    expect(ctx?.guiAllowed).toBe(false);
    expect(ctx?.clientType).toBe("al-runner v3 CLI, no client");
    expect(ctx?.basis).toContain("--no-client");
    expect(ctx?.basis).toContain("flagged pass");
  });

  test("R907: a default v3 run has no noClient key and guiAllowed true", () => {
    const r = build({ caps: CAPS_AL_RUNNER, runnerBuild: NO_CLIENT_BUILD });
    const ctx = r.validity.executionContexts.find((c) => c.runner === "fenced");
    expect(ctx).not.toHaveProperty("noClient");
    expect(ctx?.guiAllowed).toBe(true);
    expect(ctx?.clientType).toBe("al-runner v3 CLI");
  });

  test("R907: a carried entry never gets noClient", () => {
    const outcomes: SessionOutcome[] = [
      { mutant: entry(), verdict: "killed", batchIndex: 0, carried: true },
    ];
    const r = build({
      caps: CAPS_AL_RUNNER,
      outcomes,
      runnerBuild: { ...NO_CLIENT_BUILD, noClient: true },
    });
    const ctx = r.validity.executionContexts.find((c) => c.basis.startsWith("carried"));
    expect(ctx).toBeDefined();
    expect(ctx).not.toHaveProperty("noClient");
  });

  test("R907: a v3 no-client run's console prints only the v3 no-client line, not BC's line or the v3 GUI line", () => {
    const text = renderConsole(
      build({ caps: CAPS_AL_RUNNER, runnerBuild: { ...NO_CLIENT_BUILD, noClient: true } }),
    );
    expect(text).toContain("NON-GUI EXECUTION (al-runner v3, no client): 1 verdict(s)");
    expect(text).toContain("not a web-service session");
    expect(text).not.toContain("NON-GUI EXECUTION:");
    expect(text).not.toContain("Page.RunModal ERRORS");
    expect(text).not.toContain("GUI EXECUTION (al-runner v3)");
  });

  test("R907: a bcdev run prints BC's line only; a default v3 run prints the GUI line only", () => {
    const bc = renderConsole(build());
    expect(bc).toContain("NON-GUI EXECUTION:");
    expect(bc).not.toContain("al-runner v3, no client");
    const v3 = renderConsole(build({ caps: CAPS_AL_RUNNER, runnerBuild: NO_CLIENT_BUILD }));
    expect(v3).toContain("GUI EXECUTION (al-runner v3)");
    expect(v3).not.toContain("NON-GUI EXECUTION");
  });

  test("PR-479: a client run prints its own GUI label, never al-runner's; a v3 run keeps al-runner's", () => {
    const client = renderConsole(build({ caps: { ...CAPS_AUTHORITATIVE, kind: "bcdev-client" } }));
    expect(client).toContain("GUI EXECUTION (bcdev-client): 1 verdict(s)");
    expect(client).toContain("/cs web client session");
    expect(client).not.toContain("al-runner v3");
    expect(client).not.toContain("NON-GUI EXECUTION");
    const v3 = renderConsole(build({ caps: CAPS_AL_RUNNER }));
    expect(v3).toContain("GUI EXECUTION (al-runner v3)");
    expect(v3).not.toContain("GUI EXECUTION (bcdev-client)");
  });

  test("R895: a bcdev run's console keeps the non-GUI line and prints no v3 GUI line", () => {
    const text = renderConsole(build());
    expect(text).toContain("NON-GUI EXECUTION");
    expect(text).not.toContain("GUI EXECUTION (al-runner v3)");
  });

  test("the console states it on every run, including a clean one", () => {
    const text = renderConsole(build());
    expect(text).toContain("NON-GUI EXECUTION");
    // The consequence, not just the fact — a reader who sees only "GuiAllowed=No" learns nothing.
    expect(text).toContain("cannot be killed");
    // Confirm and Page.RunModal behave DIFFERENTLY from each other; collapsing them into "GUI
    // code doesn't run" is the imprecision that makes the caveat useless.
    expect(text).toContain("DEFAULT");
    expect(text).toContain("Page.RunModal ERRORS");
    // The measured figure, so the caveat is neither alarmism nor complacency (R1477: the figure stays, no partner name).
    expect(text).toContain("0.3%");
    expect(text).not.toContain("Continia");
  });

  test("the console line survives a degraded run alongside the SCOPE line", () => {
    const text = renderConsole(build({ baselineGreen: false }));
    expect(text).toContain("NON-GUI EXECUTION");
    expect(text).toContain("SCOPE:");
  });
});

/**
 * R53, spec §5: "this verdict is evidentially weaker than every other kill, and the report must
 * say so."
 *
 * A `timeout-killed` scored through `--stop-hung-sessions` rests on BC confirming it stopped the
 * session — not on a failing assertion, and not on any attestation (`ObservedAny` lives in a
 * SingleInstance codeunit's memory and dies with the stopped session, so the run cannot even say
 * whether an instrumented site executed). It is also permanent: the verdict is carryable.
 */
describe("validity caveat: stop-hung-sessions (R53)", () => {
  function withTimeoutKill(over: Record<string, unknown> = {}) {
    const outcomes: SessionOutcome[] = [
      { mutant: entry(), verdict: "timeout-killed", batchIndex: 0 },
    ];
    return build({ outcomes, ...over });
  }

  test("fires when the flag actually produced a timeout-killed", () => {
    expect(withTimeoutKill({ stopHungSessions: true }).validity.caveats).toContain(
      "stop-hung-sessions",
    );
  });

  // The flag alone is a setting; a scored timeout is a CLAIM, and it is the claim that needs
  // qualifying. A caveat on every flagged run would be noise on the runs that scored nothing.
  test("does NOT fire when the flag was on but nothing timed out", () => {
    expect(build({ stopHungSessions: true }).validity.caveats).not.toContain("stop-hung-sessions");
  });

  test("does NOT fire when a timeout-killed exists without the flag", () => {
    expect(withTimeoutKill().validity.caveats).not.toContain("stop-hung-sessions");
  });

  test("its text is true for both stop forms: it no longer says BC confirmed the stop", () => {
    expect(CAVEAT_INTERPRETATIONS["stop-hung-sessions"].meaning).not.toContain(
      "rests on BC confirming",
    );
    expect(CAVEAT_INTERPRETATIONS["stop-hung-sessions"].meaning).toContain("stop-answer-400");
  });
});

/**
 * GitHub #49: a `timeout-killed` that ended in BC 29's exact 400 carries `stopEvidence`
 * `begin-transaction-world`, and the report then says BC did not name the stop. Fires on the
 * evidence alone: never for the 408 form, and never for a row with no evidence (an older store).
 */
describe("validity caveat: stop-answer-400 (GitHub #49)", () => {
  const kill = (stopEvidence?: StopEvidence): SessionOutcome => ({
    mutant: entry(),
    verdict: "timeout-killed",
    batchIndex: 0,
    ...(stopEvidence !== undefined ? { stopEvidence } : {}),
  });
  const caveats = (...outcomes: SessionOutcome[]) =>
    build({ outcomes, stopHungSessions: true }).validity.caveats;

  test("fires with one scored kill that carries begin-transaction-world", () => {
    expect(caveats(kill("begin-transaction-world"))).toContain("stop-answer-400");
  });

  test("fires on a mixed report: one 408 row and one 400 row", () => {
    expect(caveats(kill("bc-named-stop"), kill("begin-transaction-world"))).toContain(
      "stop-answer-400",
    );
  });

  test("does NOT fire with only the 408 form", () => {
    expect(caveats(kill("bc-named-stop"))).not.toContain("stop-answer-400");
  });

  test("does NOT fire for a timeout-killed with no evidence (an older store)", () => {
    const c = caveats(kill());
    expect(c).not.toContain("stop-answer-400");
    expect(c).toContain("stop-hung-sessions");
  });

  test("does NOT fire when no kill is scored", () => {
    expect(caveats()).not.toContain("stop-answer-400");
  });

  test("its text states the evidence limit", () => {
    const t = CAVEAT_INTERPRETATIONS["stop-answer-400"].meaning;
    expect(t).toContain("BC did not name the stop");
    expect(t).toContain("6 of 6");
    expect(t).toContain("4 runs with no stop");
    expect(t).toContain("session list was not read");
    // The two builds: ours (.57673) and the issue's (.57293).
    expect(t).toContain(".57673");
    expect(t).toContain(".57293");
  });

  test("the 408-only wording is gone from the stop texts (they are true on bc4 too)", () => {
    for (const t of [
      CAVEAT_INTERPRETATIONS["baseline-test-stopped"].meaning,
      ERROR_CAUSE_INTERPRETATIONS["confirm-stopped"].meaning,
    ]) {
      expect(t).not.toContain("BC confirmed with its 408");
      expect(t).toContain("exact 400");
    }
  });
});
