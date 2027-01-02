/**
 * PR-918 round 2: the login-replay run's census (step 2), per-entry resources, recording caps (step 4), the guard check
 * (step 5) and the per-daemon line. The fake serve answers the census codeunit and prints `login start:` lines the way
 * al-runner does (cumulative per daemon, one per request, before the answer).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ownTimeout } from "@lethal/engine/own-timeout";
import { emitResourceSelector } from "@lethal/schemata";
import {
  AlRunnerV3LoginReplayError,
  AlRunnerV3UnprovenBatchError,
  LOGIN_REPLAY_NO_SYSTEM_APP_CODE,
  assertSystemApplicationDependency,
} from "../src/al-runner-v3-backend";
import {
  assertEntriesWellFormed,
  emitCensusTest,
  encodeGroups,
  parseCensusMessage,
} from "../src/al-runner-v3-entries";
import { daemonLifeText } from "../src/al-runner-v3-login-run";
import {
  CU,
  CU2,
  type FakeRow,
  type LanesRig,
  OPTS,
  type Req,
  TIMEOUT_1S,
  allPass,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const CENSUS_CU = 79197; // the rig manifest's selectorIds.tableId
const REPLAY = "ALRUNNER_LOGIN_REPLAY";
const A = ref("A");

const startLine = (replayed: number, kept: number): string =>
  `login start: ${replayed} replayed, ${kept} kept (0.1 MB), 0 not imaged, 0 too large, 0 refused by the gate, 0 no key`;

/** Rows: the census codeunit reports `ids`; everything else passes. */
const rowsWith =
  (short: string | undefined) =>
  (_m: string, cu: number): FakeRow[] => {
    // `LETHAL-CENSUS:<ids>:END` is shorthand for a census whose login read ran (`...:read:END`); a full message passes as is
    const censusMessage = short?.replace(
      /^LETHAL-CENSUS:([^:]*):END$/,
      "LETHAL-CENSUS:$1:read:END",
    );
    return cu === CENSUS_CU
      ? [
          {
            method: "Census",
            status: "fail",
            ...(censusMessage !== undefined ? { message: censusMessage } : {}),
          },
        ]
      : cu === CU2
        ? [{ method: "C", status: "pass" }]
        : allPass(_m, cu, 0, 0);
  };

/**
 * A daemon's cumulative `login start:` counts: a guard request (entries G1, G2 of one codeunit) replays once when its
 * codeunit is in `replaying`; every other request on a replay daemon replays nothing.
 */
const guardStderr = (replaying: readonly number[]) => {
  const state = new Map<number, { replayed: number; kept: number }>();
  return (_n: number, req: Req, daemon: number): readonly string[] => {
    if (req.mutants.includes("NONE") && req.ids.includes("NONE|census")) return []; // the census daemon is replay off
    const s = state.get(daemon) ?? { replayed: 0, kept: 0 };
    const cu = Number(/^Codeunit(\d+)\./.exec(req.tests[0] ?? "")?.[1]);
    if (req.mutants.includes("G1") && replaying.includes(cu)) s.replayed += 1;
    s.kept += 1;
    state.set(daemon, s);
    return [startLine(s.replayed, s.kept)];
  };
};

async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}
const prefetch = (r: LanesRig, ids: readonly string[]) =>
  r.b.prefetchMutants(
    ids.map((mutantId) => ({ mutantId, refs: [A] })),
    { batchPlans: ids.map((mutantId) => ({ mutantId, refs: [A] })) },
  );
const bodiesOf = (r: LanesRig) =>
  r.serve.bodies.map(
    (b) =>
      JSON.parse(b) as {
        entries?: {
          id: string;
          test: string;
          resources: Record<string, string>;
          excludeTestsExact?: string[];
        }[];
      },
  );
const idsFile = (r: LanesRig) =>
  readFile(join(r.scratch, "active", "LethALResources", "login-ids.txt"), "utf8");
const notices = (r: LanesRig, code: string) => r.notices.filter((n) => n.startsWith(`${code}:`));

describe("PR-918 round 2: the census and the guard check", () => {
  // Red: drop the `cfg.loginReplay !== true` return in loginPreflightOnce.
  test("with the switch OFF: no census, no guard check, no extra request, no warning", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END") },
    });
    await baseline(r);
    const before = r.serve.requests.length;
    await prefetch(r, ["M0001"]);
    const sent = bodiesOf(r).flatMap((b) => b.entries ?? []);
    expect(
      sent.some(
        (e) => e.id.endsWith("|census") || e.id.startsWith("G1|") || e.id.startsWith("G2|"),
      ),
    ).toBe(false);
    expect(r.serve.requests.length - before).toBeLessThanOrEqual(2); // the warm-up and the prefetch, as today
    expect(r.notices.filter((n) => n.includes("al-runner-v3-login-"))).toEqual([]);
    // no replay env anywhere, and no start-mutant.txt / login-ids.txt in any entry
    expect(sent.every((e) => !("start-mutant.txt" in e.resources))).toBe(true);
  });

  test("ON: the census runs once on a replay-OFF daemon, as one NONE entry; the set is written to login-ids.txt; the warning names size, ids and time", async () => {
    let atCensus = "";
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001", "M0002"],
      loginReplay: true,
      loginPreflight: true,
      secondCu: true,
      rows: rowsWith("LETHAL-CENSUS:M0002,M0001:END"),
      serve: {
        rows: rowsWith("LETHAL-CENSUS:M0002,M0001:END"),
        stderr: guardStderr([CU, CU2]),
        hold: async (_n, req) => {
          if (req.ids.includes("NONE|census")) atCensus = await idsFile(rig);
        },
      },
    });
    const rig = r;
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const census = bodiesOf(r).filter((b) => b.entries?.some((e) => e.id === "NONE|census"));
    expect(census).toHaveLength(1);
    expect(census[0]?.entries).toEqual([
      {
        id: "NONE|census",
        resources: { "active-mutant.txt": "NONE", "start-mutant.txt": "NONE" },
        test: `Codeunit${CENSUS_CU}.`,
      },
    ]);
    expect(atCensus).toBe("CENSUS");
    expect(await idsFile(r)).toBe("M0001\nM0002\n");
    const [ok] = notices(r, "al-runner-v3-login-census");
    expect(ok).toContain("2 login id(s)");
    expect(ok).toContain("M0001,M0002");
    expect(ok).toMatch(/in \d+ ms/);
    // the census daemon is replay OFF
    const censusDaemon = r.serve.requests.findIndex((q) => q.ids.includes("NONE|census"));
    expect(r.serve.envs[r.serve.requests[censusDaemon]?.daemon ?? -1]?.[REPLAY]).toBe("0");
  });

  test("a failed census (no parse) turns replay OFF for the run and warns with its own code; login-ids.txt is the empty set", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("something else"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const [failed] = notices(r, "al-runner-v3-login-census-failed");
    expect(failed).toContain("login replay is OFF for this batch");
    expect(failed).toContain("no LETHAL-CENSUS text");
    expect(notices(r, "al-runner-v3-login-census")).toEqual([]);
    expect(notices(r, "al-runner-v3-login-guard-check")).toEqual([]); // no guard check without a census
    expect(await idsFile(r)).toBe("\n");
    // every daemon started after it carries =0
    const after = r.serve.envs.slice(
      r.serve.requests.findIndex((q) => q.ids.includes("NONE|census")) + 1,
    );
    expect(after.length).toBeGreaterThan(0);
    for (const env of after) expect(env?.[REPLAY]).toBe("0");
  });

  test("a census that finds nothing is valid only because it ran and parsed, and says so", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS::END"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(notices(r, "al-runner-v3-login-census")[0]).toContain("none (the census ran and parsed");
    expect(notices(r, "al-runner-v3-login-census-failed")).toEqual([]);
  });

  test("a census id the manifest does not know is a failed census", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0777:END") },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(notices(r, "al-runner-v3-login-census-failed")[0]).toContain(
      "M0777, which the manifest does not know",
    );
  });

  test("a daemon error in the census is a failed census, not an empty set", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: {
        rows: rowsWith("LETHAL-CENSUS:M0001:END"),
        eofAt: (_n, req) => req.ids.includes("NONE|census"),
      },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(notices(r, "al-runner-v3-login-census-failed")).toHaveLength(1);
  });

  // Red: let the guard check read the replay count of the whole request instead of its own codeunit's request.
  test("the guard check names a codeunit whose second entry did not replay, one request per codeunit, start NONE, two body ids", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      secondCu: true,
      rows: rowsWith("LETHAL-CENSUS:M0001:END"),
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const guard = bodiesOf(r).filter((b) => b.entries?.some((e) => e.id.startsWith("G1|")));
    expect(guard).toHaveLength(2);
    for (const g of guard) {
      expect(g.entries?.map((e) => e.resources["active-mutant.txt"])).toEqual(["G1", "G2"]);
      expect(g.entries?.every((e) => e.resources["start-mutant.txt"] === "NONE")).toBe(true);
    }
    const [text] = notices(r, "al-runner-v3-login-guard-check");
    expect(text).toContain("2 test codeunit(s) checked");
    expect(text).toContain(`1 test codeunit(s) did not replay their second entry: ${CU2}`);
    expect(text).not.toContain(`: ${CU},`);
    expect(text).toMatch(/in \d+ ms/);
    // the guard daemon is replay ON with the caps
    const g = r.serve.requests.find((q) => q.mutants.includes("G1"));
    expect(r.serve.envs[g?.daemon ?? -1]?.[REPLAY]).toBe("1");
  });

  // Red: drop `exactlyLeftOut` from the guard check's entries: the slow test runs to the limit twice.
  test("R1433: a test left out at its time limit is left out of the guard check too", async () => {
    let leftOut = false;
    const rows = (m: string, cu: number): FakeRow[] =>
      rowsWith("LETHAL-CENSUS:M0001:END")(m, cu).flatMap((x) =>
        x.method !== "B"
          ? [x]
          : leftOut
            ? []
            : [{ ...x, status: "error" as const, notRun: true, message: TIMEOUT_1S }],
      );
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      rows,
      serve: { rows, stderr: guardStderr([CU]) },
    });
    r.b.baselinePhase(true);
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
    expect(r.b.leaveOutTimeouts(OPTS.timeoutMs).leftOut).toEqual([`Codeunit${CU}.B`]);
    leftOut = true;
    await r.b.run(A, OPTS);
    await r.b.baselinePhase(false, true);
    await prefetch(r, ["M0001"]);
    const guard = bodiesOf(r)
      .flatMap((b) => b.entries ?? [])
      .filter((e) => /^G\d\|/.test(e.id));
    expect(guard).toHaveLength(2);
    for (const e of guard) expect(e.excludeTestsExact).toEqual([`Codeunit${CU}.B`]);
  });

  test("when no codeunit replays, the run says replay did nothing", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END"), stderr: guardStderr([]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(notices(r, "al-runner-v3-login-guard-check")[0]).toContain(
      "replay did nothing in this batch",
    );
  });

  test(
    "a daemon that prints no login start line leaves the codeunit unread, never taken as replayed",
    async () => {
      const r = await lanesRig({
        lanes: 0,
        mutants: ["M0001"],
        loginReplay: true,
        loginPreflight: true,
        serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END") },
      });
      await baseline(r);
      await prefetch(r, ["M0001"]);
      expect(notices(r, "al-runner-v3-login-guard-check")[0]).toContain(
        "left no readable 'login start:' line",
      );
    },
    ownTimeout(30_000),
  );
});

describe("PR-918 round 2: per-entry resources and the constant login-ids.txt", () => {
  test("a login-set id travels in start-mutant.txt, any other id in active-mutant.txt", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001", "M0002"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    const entries = bodiesOf(r)
      .flatMap((b) => b.entries ?? [])
      .filter((e) => e.id.startsWith("M0001|") || e.id.startsWith("M0002|"));
    const of = (m: string) => entries.filter((e) => e.id.startsWith(`${m}|`));
    expect(of("M0001").length).toBeGreaterThan(0);
    for (const e of of("M0001"))
      expect(e.resources).toEqual({ "active-mutant.txt": "NONE", "start-mutant.txt": "M0001" });
    for (const e of of("M0002"))
      expect(e.resources).toEqual({ "active-mutant.txt": "M0002", "start-mutant.txt": "NONE" });
  });

  // Red: let encodeGroups ignore `census`.
  test("CENSUS never reaches a scoring entry: the encoder refuses while the census is on, and a scoring group is encoded only after", () => {
    const groups = [{ mutantId: "M0001", codeunits: [CU] }];
    expect(() =>
      encodeGroups(groups, 79198, undefined, undefined, true, { set: new Set(), census: true }),
    ).toThrow(/CENSUS/);
    expect(() =>
      encodeGroups(groups, 79198, undefined, undefined, true, {
        set: new Set(["M0001"]),
        census: false,
      }),
    ).not.toThrow();
    // an entry that carries login-ids.txt = CENSUS as its own override is refused by the well-formedness check too
    const sent = encodeGroups(groups, 79198, undefined, undefined, true, {
      set: new Set(),
      census: false,
    });
    const tainted = sent.map((e) => ({
      ...e,
      resources: { ...e.resources, "login-ids.txt": "CENSUS" },
    }));
    expect(() => assertEntriesWellFormed(tainted, "Codeunit79198.", true, new Set())).toThrow(
      /never reads the census/,
    );
    expect(() => assertEntriesWellFormed(sent, "Codeunit79198.", true, new Set())).not.toThrow();
  });

  test("login-ids.txt is constant after the census: a changed file refuses the next request by name; the set is written to every lane", async () => {
    const r = await lanesRig({
      lanes: 2,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END"), stderr: guardStderr([CU]) },
    });
    await r.b.baselinePhase(true);
    try {
      await r.views[0]?.activate(null);
      for (const t of r.suite) await r.views[0]?.run(t, OPTS);
    } finally {
      await r.b.baselinePhase(false, true);
    }
    await r.b.prefetchMutants([{ mutantId: "M0001", refs: [A] }], {
      batchPlans: [{ mutantId: "M0001", refs: [A] }],
    });
    for (const dir of ["active", "active.1"])
      expect(await readFile(join(r.scratch, dir, "LethALResources", "login-ids.txt"), "utf8")).toBe(
        "M0001\n",
      );
    await writeFile(
      join(r.scratch, "active", "LethALResources", "login-ids.txt"),
      "M0001\nM0009\n",
    );
    const lane = (r.b as unknown as { lane: unknown }).lane;
    const err = await (r.b as unknown as { assertBound(l: unknown): Promise<void> })
      .assertBound(lane)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect(String(err)).toContain("login-ids.txt changed after the census");
  });

  test("the proof check refuses start-mutant.txt holding an id outside an entry for a login-set id", async () => {
    const r = await lanesRig({ lanes: 0, mutants: ["M0001"], loginReplay: true, serve: {} });
    await writeFile(join(r.scratch, "active", "LethALResources", "start-mutant.txt"), "M0001");
    const lane = (r.b as unknown as { lane: unknown }).lane;
    const err = await (r.b as unknown as { assertBound(l: unknown): Promise<void> })
      .assertBound(lane)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(String(err)).toContain("start-mutant.txt holds");
  });
});

describe("PR-918 round 2: the per-daemon line", () => {
  test("a replay daemon's close prints one line with its replays, the most recordings kept and the lane", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const lines = notices(r, "al-runner-v3-login-replay-daemon");
    expect(lines.length).toBeGreaterThan(0);
    // the guard daemon replayed once over one codeunit's request
    expect(lines.some((l) => /lane 0: at least 1 replayed, most recordings kept \d+/.test(l))).toBe(
      true,
    );
  });

  // The first line is al-runner's own, from a walk over two codeunits on edge-add508f78.
  // Red: take the reason in brackets out of `START`; or print the last line's counts as the total.
  test("R1518: a line with reasons in brackets is read, and the counts of each walk are added", () => {
    const walk =
      "login start: 1 replayed, 1 kept (0.0 MB), 0 not imaged, 0 too large, 1 refused by the gate (1: single instances moved in), 0 no key";
    const all =
      "login start: 3 replayed, 2 kept (0.0 MB), 2 not imaged (1: a, 1: b (c)), 0 too large, 1 refused by the gate (1: x), 4 no key (4: y)";
    expect(daemonLifeText(2, `${walk}\n${startLine(1, 1)}\n${startLine(2, 5)}\n`)).toContain(
      "lane 2: at least 3 replayed, most recordings kept 5, at least 0 not imaged, 0 too large, 1 refused by the gate, 0 no key, over 3 request(s)",
    );
    expect(daemonLifeText(0, `${all}\n`)).toContain(
      "at least 3 replayed, most recordings kept 2, at least 2 not imaged, 0 too large, 1 refused by the gate, 4 no key, over 1 request(s)",
    );
    expect(() => daemonLifeText(0, "login start: not a line\n")).toThrow(/does not parse/);
  });

  test("with the switch off, no daemon prints it", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      serve: { rows: rowsWith(undefined) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.closeDaemons();
    expect(notices(r, "al-runner-v3-login-replay-daemon")).toEqual([]);
  });
});

describe("PR-918 round 4 (MUST 3): the guard check is report-only, in fact", () => {
  const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
  const isGuardOf = (req: Req, cu: number) =>
    req.mutants.includes("G1") && (req.tests[0] ?? "").startsWith(`Codeunit${cu}.`);

  // Red: rethrow a non-request error in the per-codeunit catch (the old `if (!(err instanceof AlRunnerServerRequestError)) throw err`).
  test("a codeunit whose login start line does not parse is named unread with its reason; the other codeunit is checked and the run goes on", async () => {
    const good = guardStderr([CU, CU2]);
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      secondCu: true,
      rows: rowsWith("LETHAL-CENSUS:M0001:END"),
      serve: {
        rows: rowsWith("LETHAL-CENSUS:M0001:END"),
        stderr: (n, req, daemon) =>
          isGuardOf(req, CU2) ? ["login start: not a line"] : good(n, req, daemon),
      },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]); // does not throw
    const [text] = notices(r, "al-runner-v3-login-guard-check");
    expect(text).toContain("2 test codeunit(s) checked");
    expect(text).toContain(`1 test codeunit(s) unread: ${CU2} (`);
    expect(text).toContain("does not parse");
    expect(text).not.toContain(`unread: ${CU} `);
    // the run went on: M0001's prefetched rows are served
    await r.b.activate("M0001");
    expect((await r.b.run(A, OPTS)).outcome).toBeDefined();
  });

  // Red: give the guard request `v3CallDeadlineMs(s, 2)` again, or drop the catch of a timeout.
  test("a codeunit whose guard request times out is named, with a deadline of two times its test count; the run goes on", async () => {
    const good = guardStderr([CU, CU2]);
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      secondCu: true,
      rows: rowsWith("LETHAL-CENSUS:M0001:END"),
      serve: {
        rows: rowsWith("LETHAL-CENSUS:M0001:END"),
        stderr: good,
        hold: async (_n, req) => {
          if (isGuardOf(req, CU2)) await sleep(1500);
        },
      },
    });
    const asked: number[] = [];
    r.b.seams.guardDeadlineMs = (_s, tests) => {
      asked.push(tests);
      return tests * 100; // CU holds A and B (2 tests), CU2 holds C (1): 400 ms and 200 ms
    };
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(asked).toEqual([4, 2]); // 2 x the codeunit's test count, in codeunit order
    const [text] = notices(r, "al-runner-v3-login-guard-check");
    expect(text).toContain(`1 test codeunit(s) unread: ${CU2} (`);
    expect(text).toMatch(/no summary line within \d+ ms/);
    expect(text).not.toContain(`unread: ${CU} `);
    await r.b.activate("M0001");
    expect((await r.b.run(A, OPTS)).outcome).toBeDefined();
  });
});

describe("PR-918 round 4 (MUST 4): the login read is proved per project", () => {
  // Red: parseCensusMessage ignores the flag.
  test("a census whose login-path read did not run fails the census: replay is OFF for the run", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      loginPreflight: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:noread:END"), stderr: guardStderr([CU]) },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const [failed] = notices(r, "al-runner-v3-login-census-failed");
    expect(failed).toContain("the login-path read did not run");
    expect(notices(r, "al-runner-v3-login-census")).toEqual([]);
    expect(notices(r, "al-runner-v3-login-guard-check")).toEqual([]);
    // replay OFF: the daemons that scored M0001 started with =0
    const after = r.serve.requests.findIndex((q) => q.ids.includes("NONE|census")) + 1;
    for (const q of r.serve.requests.slice(after))
      expect(r.serve.envs[q.daemon]?.[REPLAY]).toBe("0");
  });

  test("the census codeunit's text reports the flag beside the ids, and a text without it is refused", () => {
    expect(parseCensusMessage("LETHAL-CENSUS:M0001,M0002:read:END")).toEqual({
      ids: ["M0001", "M0002"],
    });
    expect(parseCensusMessage("LETHAL-CENSUS:M0001:END")).toHaveProperty("why");
    expect(parseCensusMessage("LETHAL-CENSUS::noread:END")).toHaveProperty("why");
    expect(emitCensusTest(79197)).toContain("Selector.LoginRead()");
  });

  test("the emitted selector sets its flag in the login-path subscriber, and exposes LoginRead()", () => {
    const al = emitResourceSelector({
      objectId: 79199,
      artifactId: "a".repeat(32),
      targetAppId: "",
      loginReplay: true,
    });
    const sub = /ReadLoginIdsOnLogin\(\)\n {4}begin\n([\s\S]*?)\n {4}end;/.exec(al)?.[1] ?? "";
    expect(sub).toContain("LoginEventRead := true;");
    expect(al).toContain("procedure LoginRead(): Boolean");
  });

  // Red: drop assertSystemApplicationDependency in stage().
  test("with replay ON and no System Application dependency, stage refuses with a clear code, not an alc error", async () => {
    const err = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      loginReplay: true,
      noApplication: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END") },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AlRunnerV3LoginReplayError);
    expect((err as AlRunnerV3LoginReplayError).code).toBe(LOGIN_REPLAY_NO_SYSTEM_APP_CODE);
    expect((err as Error).message).toContain("System Application");
  });

  test("the dependency check: the System Application directly, or `application`, passes; neither refuses; the switch off never asks", () => {
    const SA = "63ca2fa4-4f03-4f2b-a480-172fef340d3f";
    expect(() => assertSystemApplicationDependency({ dependencies: [{ id: SA }] })).not.toThrow();
    expect(() => assertSystemApplicationDependency({ application: "28.0.0.0" })).not.toThrow();
    expect(() => assertSystemApplicationDependency({ dependencies: [{ id: "x" }] })).toThrow(
      /System Application/,
    );
    expect(() => assertSystemApplicationDependency({})).toThrow(/System Application/);
  });

  test("the switch off with no System Application dependency stages as before", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      noApplication: true,
      serve: { rows: rowsWith("LETHAL-CENSUS:M0001:END") },
    });
    expect(r.b).toBeDefined();
  });
});
