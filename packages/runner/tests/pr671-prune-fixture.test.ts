/**
 * PR-671 step 5: the two guards `itest:bcdev-prune` rests on, pinned without a server.
 * - Condition 1 (orchestrator, 2026-12-06): the gate admits only the pinned hand-built tests app. A changed test body
 *   is refused; a recompile of the recorded source is admitted.
 * - Review MINOR 2: criterion 2's population is read from `decisionC`/`droppedC`, never from `prunedTests`, which is
 *   empty for a walk that ended at its kill before the stop (the empty-vs-empty trap).
 */
import { describe, expect, test } from "bun:test";
import { PRUNE_FIGURES } from "../itest/gate-expected";
import {
  PRUNE_TABLE,
  PruneTestAppRefusedError,
  assertPruneTestApp,
  suffixCKillPopulation,
} from "../itest/prune-fixture";
import { appContentIdentity } from "../src/baseline-snapshot";
import { entriesOf, navxPackage } from "./helpers/navx-package";

const BODY = `codeunit 50100 "Invented Tests"\n{\n    [Test]\n    procedure ReadsEight()\n    begin\n        if 8 <> 8 then Error('x');\n    end;\n}\n`;
const identityOf = (al: string, timestamp: string, id: number) =>
  appContentIdentity(
    navxPackage({ id, level: "stored", time: 0, entries: entriesOf({ al, timestamp }) }),
  );

describe("condition 1: the gate measures only the pinned tests app", () => {
  const pinned = identityOf(BODY, "2026-12-06T03:59:12.0000000Z", 1);

  test("the recorded build is admitted, and so is a recompile of the same source", () => {
    expect(() =>
      assertPruneTestApp({ testAppHash: pinned, testAppProven: true }, pinned, "REF"),
    ).not.toThrow();
    const recompiled = identityOf(BODY, "2026-12-07T10:00:00.5000000Z", 2);
    expect(recompiled).toBe(pinned);
    expect(() =>
      assertPruneTestApp({ testAppHash: recompiled, testAppProven: true }, pinned, "REF"),
    ).not.toThrow();
  });

  test("a tests app with a changed test body is refused by name", () => {
    const changed = identityOf(BODY.replace("8 <> 8", "8 <> 9"), "2026-12-06T03:59:12.0000000Z", 1);
    expect(changed).not.toBe(pinned);
    expect(() =>
      assertPruneTestApp({ testAppHash: changed, testAppProven: true }, pinned, "REF"),
    ).toThrow(PruneTestAppRefusedError);
    expect(() =>
      assertPruneTestApp({ testAppHash: changed, testAppProven: true }, pinned, "REF"),
    ).toThrow(/not the pinned hand build/);
  });

  test("an unproven or missing identity is refused, never read as a match", () => {
    expect(() =>
      assertPruneTestApp({ testAppHash: pinned, testAppProven: false }, pinned, "ON"),
    ).toThrow(PruneTestAppRefusedError);
    expect(() =>
      assertPruneTestApp({ testAppHash: null, testAppProven: true }, pinned, "ON"),
    ).toThrow(PruneTestAppRefusedError);
    expect(() => assertPruneTestApp(null, pinned, "ON")).toThrow(PruneTestAppRefusedError);
  });
});

describe("criterion 2's population (review MINOR 2)", () => {
  const killedKey = "src/PruneStamp.al|13|lethal.remove-assignment|463|469";
  // M0099's ON row as the orchestrator writes it: a decided SUFFIX-C whose walk ended at its kill in call 1, so the
  // stop never happened and `acting.prunedTests` is empty while `droppedC` names the dropped call.
  const killedInCr = {
    siteKey: killedKey,
    payload: {
      decisionC: "SUFFIX",
      droppedC: ["75150::P4Fill"],
      acting: { prunedTests: [], pruned: null },
    },
  };

  test("a SUFFIX-C kill whose walk never reached the stop is in the population", () => {
    expect(suffixCKillPopulation([killedInCr], new Set([killedKey]))).toEqual([killedKey]);
  });

  test("rows that are not a decided SUFFIX-C with a dropped tail, or not a REF kill, are not", () => {
    const rows = [
      {
        siteKey: "a",
        payload: {
          decisionC: "E0",
          droppedC: ["75150::T01ScoreMode1"],
          acting: { prunedTests: [] },
        },
      },
      { siteKey: "b", payload: { decisionC: "SUFFIX", droppedC: [], acting: { prunedTests: [] } } },
      { siteKey: "c", payload: { decisionC: "none", droppedC: [] } },
      { siteKey: "d", payload: { decisionC: "SUFFIX", droppedC: ["75150::P4Fill"] } },
      { siteKey: "e", payload: null },
    ];
    expect(suffixCKillPopulation(rows, new Set(["a", "b", "c", "e"]))).toEqual([]);
  });
});

describe("the hand table agrees with the pre-committed figures", () => {
  const count = (f: (r: (typeof PRUNE_TABLE)[number]) => boolean) => PRUNE_TABLE.filter(f).length;
  test("totals and decisions", () => {
    expect(PRUNE_TABLE.length).toBe(PRUNE_FIGURES.mutants);
    expect(new Set(PRUNE_TABLE.map((r) => r.siteKey)).size).toBe(PRUNE_FIGURES.mutants);
    expect(count((r) => r.verdict === "killed")).toBe(PRUNE_FIGURES.killed);
    expect(count((r) => r.verdict === "survived")).toBe(PRUNE_FIGURES.survived);
    expect(count((r) => r.decision === "E0")).toBe(PRUNE_FIGURES.decisions.e0);
    expect(count((r) => r.decision === "SUFFIX-C")).toBe(PRUNE_FIGURES.decisions.suffixC);
    expect(count((r) => r.decision === "ineligible")).toBe(PRUNE_FIGURES.decisions.ineligible);
  });
  test("per leg: stopped, walk audits and batch-end audits", () => {
    for (const [leg, f] of [
      ["on", PRUNE_FIGURES.legs.on],
      ["onAudit", PRUNE_FIGURES.legs.onAudit],
      ["onMin", PRUNE_FIGURES.legs.onMin],
    ] as const) {
      expect(count((r) => r[leg] === "stopped" || r[leg] === "stopped+batch-end")).toBe(f.stopped);
      expect(PRUNE_TABLE.filter((r) => r[leg] === "walk-audit").map((r) => r.code)).toEqual([
        ...f.walkAudits,
      ]);
      expect(PRUNE_TABLE.filter((r) => r[leg] === "stopped+batch-end").map((r) => r.code)).toEqual([
        ...f.batchEnd,
      ]);
    }
  });
  test("criterion 2's population, from the table", () => {
    expect(
      PRUNE_TABLE.filter((r) => r.verdict === "killed" && r.decision === "SUFFIX-C").map(
        (r) => r.code,
      ),
    ).toEqual([...PRUNE_FIGURES.criterion2]);
  });
});
