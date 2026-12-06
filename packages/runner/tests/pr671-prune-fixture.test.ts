/**
 * PR-671 step 5: the predicates `itest:bcdev-prune` rests on, pinned without a server. Besides the two below, the
 * layout, criterion 2's killer join and criterion 5's checks (gate review B1, B2, M1, M2, MINOR 2), on rows whose test
 * keys come from the orchestrator's own `pruneTestKey`.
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
  batchEndProblems,
  layoutProblems,
  leakedDropped,
  mutantPruneRows,
  pruneKey,
  pruneLease,
  prunedKillers,
  prunedTestsOf,
  suffixCKillPopulation,
} from "../itest/prune-fixture";
import { appContentIdentity } from "../src/baseline-snapshot";
import { pruneRowOf, pruneTestKey } from "../src/bc-reach-prune";
import { PENDING_SUFFIX, REVOKED_SUFFIX, guardedTestAppHash } from "../src/closed-world";
import type { LeaseSessionConfig } from "../src/orchestrator";
import { testKeyOf } from "../src/selection";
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

  // bc1's first REF (2026-12-06) recorded `<pinned>|closed-world:public+internal` and the gate refused its own build.
  test("the run's confirmed closed-world tag is admitted; pending, revoked or another package's tag is not", () => {
    const ok = (testAppHash: string) => () =>
      assertPruneTestApp({ testAppHash, testAppProven: true }, pinned, "REF");
    expect(ok(guardedTestAppHash(pinned, { public: true, internal: true }))).not.toThrow();
    expect(ok(guardedTestAppHash(pinned, { public: true, internal: false }))).not.toThrow();
    const both = guardedTestAppHash(pinned, { public: true, internal: true });
    expect(ok(`${both}${PENDING_SUFFIX}`)).toThrow(PruneTestAppRefusedError);
    expect(ok(`${pinned}${REVOKED_SUFFIX}`)).toThrow(PruneTestAppRefusedError);
    const changed = identityOf(BODY.replace("8 <> 8", "8 <> 9"), "2026-12-06T03:59:12.0000000Z", 1);
    expect(ok(guardedTestAppHash(changed, { public: true, internal: true }))).toThrow(
      PruneTestAppRefusedError,
    );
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

// Every key below is built by the orchestrator's own `pruneTestKey` (review B1: the gate once spelled them `75150::X`).
const ref = (method: string) => ({ codeunitId: 75150, codeunitName: "Prune Tests", method });
const K = (method: string) => pruneTestKey(ref(method));
const row = (siteKey: string, payload: unknown, mutantId = "M") => ({ mutantId, siteKey, payload });
const keyOf = (code: string) => PRUNE_TABLE.find((r) => r.code === code)?.siteKey ?? code;

describe("the gate's test keys are the prune's own", () => {
  test("pruneKey is pruneTestKey for the fixture's one codeunit", () => {
    expect(pruneKey("P4Fill")).toBe(K("P4Fill"));
    expect(pruneKey("P4Fill")).not.toBe(testKeyOf(ref("P4Fill")));
  });
});

describe("criterion 2's population (review MINOR 2)", () => {
  const killedKey = keyOf("M0099");
  // M0099's ON row as the orchestrator writes it: a decided SUFFIX-C whose walk ended at its kill in call 1, so the
  // stop never happened and `prunedTests` is empty while `droppedC` names the dropped call.
  const killedInCr = row(killedKey, {
    decisionC: "SUFFIX",
    droppedC: [K("P4Fill")],
    prunedTests: [],
    pruned: null,
  });

  test("a SUFFIX-C kill whose walk never reached the stop is in the population", () => {
    expect(suffixCKillPopulation([killedInCr], new Set([killedKey]))).toEqual([killedKey]);
  });

  test("rows that are not a decided SUFFIX-C with a dropped tail, or not a REF kill, are not", () => {
    const rows = [
      row("a", { decisionC: "E0", droppedC: [K("T01ScoreMode1")], prunedTests: [] }),
      row("b", { decisionC: "SUFFIX", droppedC: [], prunedTests: [] }),
      row("c", { decisionC: "none", droppedC: [] }),
      row("d", { decisionC: "SUFFIX", droppedC: [K("P4Fill")] }),
      row("e", null),
    ];
    expect(suffixCKillPopulation(rows, new Set(["a", "b", "c", "e"]))).toEqual([]);
  });

  // bc1, 2026-12-06: the gate read `payload.acting.prunedTests`, which no row has. This row is the orchestrator's own
  // writer's output (`pruneRowOf` with `acting`, as the `on` path passes it), never a hand-typed shape.
  const realRow = (prunedTests: string[]) =>
    pruneRowOf({
      mode: "plan",
      mutant: {
        objectType: "Codeunit",
        objectId: 75148,
        reachGrain: undefined,
        reachLine: undefined,
        bcReachLine: undefined,
        attribution: undefined,
        stranded: false,
      },
      cold: () => undefined,
      reachLines: [],
      walk: 0,
      verdict: "survived",
      cause: undefined,
      killer: undefined,
      doubleReplay: false,
      methods: ["P1Stamp", "P2Read", "P3Fill", "P4Fill"].map((m) => ({
        key: K(m),
        budgetMs: 1000,
      })),
      plan: { calls: [[0, 1, 2], [3]], offPlan: undefined },
      steps: [],
      od: new Set(),
      odFoundBy: new Map(),
      replay: undefined,
      acting: { qualification: { act: true, netMs: 1 }, prunedTests, pruned: "suffix 1" },
    });

  test("the pruned tests are read where the orchestrator's writer puts them", () => {
    expect(prunedTestsOf(realRow([K("P4Fill")]))).toEqual([K("P4Fill")]);
    expect(prunedKillers([row(keyOf("M0098"), realRow([K("P4Fill")]))], new Map()).pruned).toBe(1);
    expect(prunedTestsOf(realRow([]))).toEqual([]);
  });

  test("a pruned REF killer is caught, and the pairs compared are counted", () => {
    const stopped = row(keyOf("M0098"), { prunedTests: [K("P4Fill")] });
    const none = prunedKillers([stopped], new Map());
    expect(none).toEqual({ problems: [], pruned: 1, pairs: 0 });
    const hit = prunedKillers([stopped], new Map([[keyOf("M0098"), "P4Fill"]]));
    expect(hit.pairs).toBe(1);
    expect(hit.problems.join()).toContain("REF killer P4Fill was pruned");
    const foreign = prunedKillers([row("x", { prunedTests: ["75150::P4Fill"] })], new Map());
    expect(foreign.problems.join()).toContain("outside the codeunit");
  });
});

describe("every leg's layout (review B2)", () => {
  // A plan row for every table mutant; M0099's carries the planned calls [P1,P2,P3],[P4].
  const sc = {
    tests: ["P1Stamp", "P2Read", "P3Fill", "P4Fill"].map(K),
    calls: [[0, 1, 2], [3]],
    od: [],
  };
  const rows = PRUNE_TABLE.map((r) => row(r.siteKey, r.code === "M0099" ? sc : { od: [] }, r.code));
  const markers = [
    row("(run)", { mode: "on", doubleReplay: false }, ""),
    row("(reuse-audit)|k1", { key: "k1", auditMs: 31000 }, ""),
  ];

  test("the run and reuse-audit marker rows are not counted as mutants", () => {
    expect(mutantPruneRows([...markers, ...rows])).toHaveLength(PRUNE_FIGURES.mutants);
    expect(layoutProblems([...markers, ...rows])).toEqual([]);
  });

  test("a missing row, an od entry or another plan is a problem", () => {
    expect(layoutProblems(rows.slice(1)).join()).toContain("prune rows: 114");
    const od = rows.map((r) =>
      r.mutantId === "M0001" ? row(r.siteKey, { od: [K("P1Stamp")] }, "M0001") : r,
    );
    expect(layoutProblems(od).join()).toContain("od");
    const split = rows.map((r) =>
      r.mutantId === "M0099" ? row(r.siteKey, { ...sc, calls: [[0], [1, 2], [3]] }, "M0099") : r,
    );
    expect(layoutProblems(split).join()).toContain("M0099's plan");
    const spelled = rows.map((r) =>
      r.mutantId === "M0099"
        ? row(r.siteKey, { ...sc, tests: sc.tests.map((t) => t.replace(".", "::")) }, "M0099")
        : r,
    );
    expect(layoutProblems(spelled).join()).toContain("M0099's plan");
  });
});

describe("criterion 5: the batch-end audit (review M1 and MINOR 2)", () => {
  test("a dropped test written under the audited mutant's code is a leak", () => {
    expect(leakedDropped([K("P4Fill")], ["P1Stamp", "P2Read", "P3Fill"])).toEqual([]);
    expect(leakedDropped([K("P4Fill")], ["P1Stamp", "P4Fill"])).toEqual([K("P4Fill")]);
  });

  test("the audit must have run its full S, every test passing", () => {
    const tests = (o: string) =>
      ["P1Stamp", "P2Read", "P3Fill", "P4Fill"].map((m) => ({ test: K(m), outcome: o }));
    expect(batchEndProblems("M0098", tests("pass"))).toEqual([]);
    expect(batchEndProblems("M0098", tests("pass").slice(0, 3)).join()).toContain("not its full S");
    expect(batchEndProblems("M0098", tests("fail")).join()).toContain("not passing");
    expect(batchEndProblems("M0098", []).join()).toContain("not its full S");
    expect(batchEndProblems("M0015", [{ test: K("T01ScoreMode1"), outcome: "pass" }])).toEqual([]);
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

describe("the gate's lease reads the database id (bc1 record rerun 3)", () => {
  test("generation and database id come from one harness read, as the CLI's lease does", async () => {
    let reads = 0;
    const verifier = {
      verify: async () => {
        reads++;
        return { serverGeneration: `g${reads}`, databaseId: `db${reads}` };
      },
    };
    // Typed as the session's own lease, so a lease without the reader is what the session would get.
    const lease: LeaseSessionConfig = pruneLease({} as LeaseSessionConfig["client"], verifier);
    expect(lease.databaseId).toBeDefined();
    expect(await lease.serverGeneration()).toBe("g1");
    expect(await lease.databaseId?.()).toBe("db1");
    expect(reads).toBe(1);
  });
});
