// R1453 (PR-906): random whole sessions on the faked al-runner, with the switch unset and with two steps, so that every later
// change of the prefetch meets them. The seeds are fixed: a red seed can be run again alone. Verdict, killing test and cause
// must be equal. Notes are not compared: one tells that a request was cut, and two steps cut other requests (spec, section 7).
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { V3_NOT_RUN_SUFFIX, V3_STALE_BUFFER_TEXT } from "../src/al-runner-v3-backend";
import type { FakeRow } from "./helpers/v3-lanes-rig";
import {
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

const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});
const hang = (t: string) => notRun(t, "Test exceeded 60s timeout.");
const refused = (t: string) =>
  notRun(t, "NotRun: out-of-scope: the install baseline read resource active-mutant.txt");
const withheld = (t: string) =>
  notRun(
    t,
    `NotRun: out-of-scope: a test before this one in the codeunit did not pass (T0: failed with X) and left state; this failure is not trusted: Expected 1 got 2 ${V3_NOT_RUN_SUFFIX}`,
  );
const stale = (t: string) => fail(t, `The record ${V3_STALE_BUFFER_TEXT}. Close the page.`);

/**
 * What one test answers under one mutant, the same on every run. A fake cannot tell a kill's repeat for sure (a check can
 * go one test at a time, and a cut request uses up a run), so an answer that changes would differ between the modes by
 * itself. Kills that do not repeat: r1453-two-steps-on.test.ts.
 */
const KINDS: Readonly<Record<string, (t: string) => FakeRow>> = {
  kill: (t) => fail(t),
  hang,
  refused,
  withheld,
  stale,
  disguise: (t) => fail(t, "NotRun: out-of-scope: a thing it does not do"),
  error: (t) => ({ method: t, status: "error", message: "x" }),
  notRunFail: (t) => ({ ...fail(t), notRun: true }),
};
const DRAW = [...Array(4).fill("kill"), "hang", "refused", ...Object.keys(KINDS).slice(1)];

/** mulberry32: a small generator with a fixed seed. */
const generator = (seed: number) => {
  let s = seed;
  return (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * One random session in both modes. Every test covers every mutant, so the walk's order is by name and the steps go by it.
 * Two steps: only a confirmed kill in A or B can leave the rest out. Doubling: one in any codeunit but the last step's.
 */
async function session(
  seed: number,
  density: number,
  steps: 2 | "doubling",
  killCheckAlone: boolean,
) {
  const next = generator(seed * 7919);
  const count = 4 + Math.floor(next() * 3);
  const cus = Array.from({ length: count }, (_, i): TestCu => {
    const l = "ABCDEF".charAt(i);
    // half of the seeds have ids against the names
    const id = 79100 + (seed % 2 === 1 ? i : count - i);
    return { id, name: `${l} Tests`, tests: next() < 0.4 ? [`${l}1`, `${l}2`] : [`${l}1`] };
  });
  const plan = new Map<string, string>();
  for (let p = 3; p <= 9; p++)
    for (let n = 1; n <= 7; n++)
      // a kill in step 1 is drawn more often, or a step 2 would seldom be left out
      for (const [i, cu] of cus.entries())
        for (const t of cu.tests)
          if (i < 2 && next() < 0.2) plan.set(`P${p}#${n}|${t}`, "kill");
          else if (next() < density)
            plan.set(`P${p}#${n}|${t}`, DRAW[Math.floor(next() * DRAW.length)] ?? "kill");
  // in some sessions A or B also fails unmutated when a kill is checked, so no kill of its is confirmed
  const broken = next() < 0.2 ? cus[Math.floor(next() * 2)]?.name : undefined;

  const run = async (prefetchSteps?: 2 | "doubling") => {
    const rig = await v3SessionRig({
      procedures: 9,
      lanes: 2,
      packEntries: 160,
      cus,
      mutant: (m, cu) => cu.tests.map((t) => (KINDS[plan.get(`${m}|${t}`) ?? ""] ?? pass)(t)),
      none: (cu, confirm) =>
        confirm && cu.name === broken ? cu.tests.map((t) => fail(t)) : undefined,
      config: prefetchSteps !== undefined ? { prefetchSteps, killCheckAlone } : {},
    });
    return { rig, table: tableOf(await rig.run(), rig) };
  };
  const off = await run();
  const on = await run(steps);
  const ends = [...on.rig.b.prefetchStepRecords()].map(([id, s]) => ({
    m: on.rig.names.get(id) ?? id,
    end: s.end,
  }));
  // 4 codeunits go as 1, 1, 2 and 5 or 6 as 1, 1, 2 and the rest, so the last step starts at the third or at the fifth
  const beforeLast = steps === 2 || count === 4 ? 2 : 4;
  const confirmable = (m: string): boolean =>
    cus
      .slice(0, beforeLast)
      .some((cu) => cu.name !== broken && cu.tests.some((t) => plan.get(`${m}|${t}`) === "kill"));
  return {
    off: off.table,
    on: on.table,
    sent: ends.filter((e) => e.end === "sent").length,
    leftOut: ends.filter((e) => e.end === "left-out").map((e) => e.m),
    confirmable,
  };
}

// few odd answers, so that kills in step 1 count; then many, so that requests are cut again and again
for (const [steps, density, from, seeds, least, alone] of [
  [2, 0.12, 100, 4, 20, false],
  [2, 0.35, 200, 4, 20, false],
  [2, 0.35, 200, 4, 20, true], // the same seeds: the switch alone may not change how much is left out
  ["doubling", 0.12, 300, 4, 20, false],
  ["doubling", 0.35, 400, 4, 20, false],
  ["doubling", 0.35, 400, 4, 20, true],
] as const)
  test(`${seeds} random sessions, a share of ${density} of the answers is no plain pass: steps ${steps}${alone ? " with each kill checked alone" : ""} give today's table`, async () => {
    let sent = 0;
    let leftOut = 0;
    for (let seed = from; seed < from + seeds; seed++) {
      const s = await session(seed, density, steps, alone);
      expect({ seed, table: s.on }).toEqual({ seed, table: s.off });
      expect(s.off).toHaveLength(63);
      expect({ seed, unconfirmed: s.leftOut.filter((m) => !s.confirmable(m)) }).toEqual({
        seed,
        unconfirmed: [],
      });
      sent += s.sent;
      leftOut += s.leftOut.length;
    }
    // or the sessions prove nothing
    expect(sent).toBeGreaterThan(least);
    expect(leftOut).toBeGreaterThan(least);
  }, 60_000);
