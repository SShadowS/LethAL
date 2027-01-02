// R1453, LETHAL_V3_PREFETCH_STEPS=doubling: the two-step rules with steps of 1, 1, 2 ... codeunits, over a whole session on a
// faked al-runner. As in r1453-two-steps-on.test.ts the verdict alone proves nothing (the walk asks live for what is
// missing), so every case also names the requests. Four codeunits: the steps are A, B and CD.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { FakeRow } from "./helpers/v3-lanes-rig";
import {
  type LoggedRequest,
  type SessionRigOpts,
  type TestCu,
  cleanSessionRigs,
  fail,
  pass,
  tableOf,
  v3SessionRig,
} from "./helpers/v3-session-rig";

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  quiet.mockRestore();
  await cleanSessionRigs();
});

const M = "P9#2"; // in the last pack, so a prefetch has come back before it (R912)
const LETTERS = "ABCDEFGHI";
/** Nine codeunits: the steps are A, B, CD, EFGH and I. */
const NINE: readonly TestCu[] = [...LETTERS].map((l, i) => ({
  id: 79100 + i,
  name: `${l} Tests`,
  tests: [`${l}1`],
}));
type Script = (letter: string, run: number, test: string) => FakeRow | undefined;

async function run(
  script: Script,
  prefetchSteps?: "doubling",
  more: Pick<SessionRigOpts, "none" | "cus" | "serve"> & {
    readonly killCheckAlone?: true;
    /** The mutants' names by id, before the run. */
    readonly onRig?: (names: ReadonlyMap<string, string>) => void;
  } = {},
) {
  const { killCheckAlone = false, onRig, ...opts } = more;
  const rig = await v3SessionRig({
    procedures: 9,
    lanes: 2,
    packEntries: 128,
    mutant: (m, cu, n) => {
      const row = m === M ? script(cu.name.slice(0, 1), n, cu.tests[0] ?? "") : undefined;
      return row === undefined ? undefined : [row];
    },
    ...opts,
    config: prefetchSteps === undefined ? {} : { prefetchSteps, killCheckAlone },
  });
  onRig?.(rig.names);
  const report = await rig.run();
  const of = (kind: LoggedRequest["kind"]): string[] =>
    rig.log
      .filter((q) => q.kind === kind)
      .flatMap((q) => q.groups)
      .filter((g) => g.startsWith(`${M}:`))
      .map((g) => g.slice(M.length + 1));
  const id = [...rig.names].find(([, x]) => x === M)?.[0] ?? "";
  const record = rig.b.prefetchStepRecords().get(id);
  const rest = [...(record?.rest ?? [])].map((cu) => LETTERS[cu - 79100]).sort();
  return { table: tableOf(report, rig), of, end: record?.end, rest: rest.join("") };
}
const failing =
  (who: string): Script =>
  (l, _run, t) =>
    who.includes(l) ? fail(t) : undefined;

describe("R1453's rules with doubling steps", () => {
  // Red: send every later step at once, or go on after a confirmed kill.
  for (const [who, sent, leftOut] of [
    ["A", ["A"], "BCD"],
    ["B", ["A", "B"], "CD"],
    ["BD", ["A", "B"], "CD"],
    ["C", ["A", "B", "CD"], undefined],
    ["", ["A", "B", "CD"], undefined],
  ] as const)
    test(`${who || "nobody"} kills: the prefetch is ${sent.join(", ")}`, async () => {
      const off = await run(failing(who));
      const on = await run(failing(who), "doubling");
      expect(on.table).toEqual(off.table);
      expect(off.of("prefetch")).toEqual(["ABCD"]);
      expect(on.of("prefetch")).toEqual([...sent]);
      // a mutant that went in all its steps records everything after step 1
      expect([on.end, on.rest]).toEqual(
        leftOut === undefined ? ["sent", "BCD"] : ["left-out", leftOut],
      );
      expect(on.of("live")).toEqual([]);
      expect(on.of("pairs")).toEqual(off.of("pairs"));
    });

  // Red: take the failing rows of step 1 only, not of every earlier step (C's kill then gets a second stored pair).
  test("a kill that does not repeat leaves nothing out, and no later kill gets a second stored pair", async () => {
    const chance: Script = (l, n, t) =>
      l === "B" ? (n === 2 ? pass(t) : fail(t)) : l === "C" ? fail(t) : undefined;
    const off = await run(chance);
    const on = await run(chance, "doubling");
    expect(on.table).toEqual(off.table);
    expect(on.table).toContain(`${M} killed C1`);
    expect(on.of("prefetch")).toEqual(["A", "B", "CD"]);
    expect(on.of("pairs")).toEqual(["B"]);
    expect(on.end).toBe("sent");
  });

  // Red: count a failing row as a confirmed kill.
  test("a kill whose test fails without the mutant too leaves nothing out", async () => {
    const none = (cu: TestCu, confirm: boolean) =>
      cu.name.startsWith("A") && confirm ? [fail(cu.tests[0] ?? "")] : undefined;
    const off = await run(failing("AD"), undefined, { none });
    const on = await run(failing("AD"), "doubling", { none });
    expect(on.table).toEqual(off.table);
    expect(on.table).toContain(`${M} killed D1`);
    expect(on.of("prefetch")).toEqual(["A", "B", "CD"]);
  });

  // Run 1 is the prefetch, run 2 the check alone; what comes after is a whole pair.
  // Red: read a check alone that passed as a confirmed kill.
  test("with each kill checked alone: one that confirms leaves the rest out, one that passes does not", async () => {
    const confirmed = await run(failing("A"), "doubling", { killCheckAlone: true });
    expect(confirmed.table).toContain(`${M} killed A1`);
    expect(confirmed.of("prefetch")).toEqual(["A"]);
    expect([confirmed.end, confirmed.rest]).toEqual(["left-out", "BCD"]);

    const passes: Script = (l, n, t) => (l === "A" ? (n === 2 ? pass(t) : fail(t)) : undefined);
    const unsettled = await run(passes, "doubling", { killCheckAlone: true });
    expect(unsettled.table).toContain(`${M} killed A1`); // by two whole pairs, when it is scored
    expect(unsettled.of("prefetch")).toEqual(["A", "B", "CD"]);
    expect(unsettled.end).toBe("sent");
  });

  // Red: end the steps too early, or count the left-out codeunits from step 1.
  for (const [who, sent, leftOut] of [
    ["D", ["A", "B", "CD"], "EFGHI"],
    ["H", ["A", "B", "CD", "EFGH"], "I"],
    ["I", ["A", "B", "CD", "EFGH", "I"], undefined],
  ] as const)
    test(`nine codeunits, ${who} kills: the prefetch is ${sent.join(", ")}`, async () => {
      const off = await run(failing(who), undefined, { cus: NINE });
      const on = await run(failing(who), "doubling", { cus: NINE });
      expect(on.table).toEqual(off.table);
      expect(on.table).toContain(`${M} killed ${who}1`);
      expect(on.of("prefetch")).toEqual([...sent]);
      expect([on.end, on.rest]).toEqual(
        leftOut === undefined ? ["sent", "BCDEFGHI"] : ["left-out", leftOut],
      );
      expect(on.of("live")).toEqual([]);
    });
});

// Every step is a request that can close the daemon, and PR-250's guard stops the session after 10 closes in a row without a
// finished mutant. Red: go on with the next step alone after a step that closed a daemon.
describe("after a step that closed a daemon, all that is left goes at once", () => {
  const hang = (method: string): FakeRow => ({
    method,
    status: "error",
    notRun: true,
    message: "Test exceeded 60s timeout.",
  });
  test("the mutant hangs in every codeunit", async () => {
    const hangs: Script = (_l, _n, t) => hang(t);
    const off = await run(hangs, undefined, { cus: NINE });
    const on = await run(hangs, "doubling", { cus: NINE });
    expect(on.table).toEqual(off.table);
    expect(on.of("prefetch")).toEqual(["A", "BCDEFGHI", "CDEFGHI"]); // the third is the one re-send after a cut
    expect(on.end).toBe("sent");
  });
  test("it hangs in the second step, and a later codeunit kills", async () => {
    const script: Script = (l, _n, t) => (l === "B" ? hang(t) : l === "H" ? fail(t) : undefined);
    const off = await run(script, undefined, { cus: NINE });
    const on = await run(script, "doubling", { cus: NINE });
    expect(on.table).toEqual(off.table);
    expect(on.table).toContain(`${M} killed H1`);
    expect(on.of("prefetch")).toEqual(["A", "B", "CDEFGHI"]);
  });
  test("the request of the first step breaks off", async () => {
    let names: ReadonlyMap<string, string> = new Map();
    let broken = 0;
    const on = await run(failing("D"), "doubling", {
      cus: NINE,
      onRig: (n) => {
        names = n;
      },
      // M's first request is step 1 of its pack
      serve: {
        eofAt: (_n, q) => q.mutants.some((id) => names.get(id) === M) && broken++ === 0,
      },
    });
    const off = await run(failing("D"), undefined, { cus: NINE });
    expect(broken).toBeGreaterThan(0);
    expect(on.table).toEqual(off.table);
    expect(on.of("prefetch")).toEqual(["A", "BCDEFGHI"]);
  });
});
