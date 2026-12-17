// R1471 (PR-920): every live v3 request says why it was sent; the guards around it. The per-purpose triggers are in
// r1471-purpose-triggers.test.ts. Lane rig, request counters and events only, never time. Helpers copied from
// pr679-echo-drop-backend.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type V3RequestTimed, V3_LIVE_PURPOSES } from "../src/backend";
import { AlRunnerV3LivePurposeError } from "../src/al-runner-v3-backend";
import {
  A,
  B,
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref2,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const C2 = ref2("C");
const REFS = [A, B, C2];
const pass = (method: string): FakeRow => ({ method, status: "pass" });
const fail = (method: string): FakeRow => ({
  method,
  status: "fail",
  message: `killed by ${method}`,
});
const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});
const rowsWith =
  (over?: (m: string, cu: number, n: number) => FakeRow[] | undefined): RowsFn =>
  (m, cu, _d, n) =>
    over?.(m, cu, n) ?? (cu === CU ? [pass("A"), pass("B")] : [pass("C")]);
const GOOD = (_entry: string, correct: string): string => correct;

async function rig(rows: RowsFn): Promise<{ r: LanesRig; ev: V3RequestTimed[] }> {
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    echoDropRecord: true,
    rows,
    serve: { hash: GOOD },
  });
  const ev: V3RequestTimed[] = [];
  r.b.setRequestTimedSink((e) => ev.push(e));
  return { r, ev };
}
async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}
const prefetch = (r: LanesRig, mutants: readonly string[]) => {
  const plans = mutants.map((mutantId) => ({ mutantId, refs: REFS }));
  return r.b.prefetchMutants(plans, { batchPlans: plans });
};
const live = (ev: readonly V3RequestTimed[]) => ev.filter((e) => e.kind === "live");

describe("R1471: a purpose on every live request, never unknown", () => {
  test("a session with a prefetch, a kill and walks: every live event has a purpose from the set, and no other kind has one", async () => {
    const { r, ev } = await rig(
      rowsWith((m, cu) => (m === "M0001" && cu === CU ? [fail("A"), pass("B")] : undefined)),
    );
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    for (const m of ["M0001", "M0002", "M0003"]) {
      await r.b.activate(m);
      for (const t of REFS) await r.b.run(t, OPTS);
    }
    const set = new Set<string>(V3_LIVE_PURPOSES);
    expect(live(ev).length).toBeGreaterThan(0);
    for (const e of live(ev)) expect(set.has(e.purpose ?? "none")).toBe(true);
    for (const e of ev.filter((x) => x.kind !== "live")) expect(e.purpose).toBeUndefined();
    // M0003 was never prefetched, so its walk sends live (the batched pairs are not on in this rig: see the triggers file)
    expect(live(ev).some((e) => e.purpose === "walk")).toBe(true);
    // lethal-bugs' count test: one timed event per entries request the daemon got, whoever sent it
    expect(ev.filter((e) => e.kind !== "baseline").length).toBe(r.serve.requests.length);
  });

  test("a live request without a purpose is refused by name before anything is sent", async () => {
    const { r } = await rig(rowsWith());
    await baseline(r);
    // biome-ignore lint/suspicious/noExplicitAny: the private send path, as a caller the types do not see
    const b = r.b as any;
    const before = r.serve.requests.length;
    await expect(
      b.requestOne(b.lane, [{ mutantId: "M0001", codeunits: [CU] }], "liveMs", b.modeOfCall(CU), 1),
    ).rejects.toBeInstanceOf(AlRunnerV3LivePurposeError);
    await expect(
      b.send(b.lane, [{ mutantId: "M0001", codeunits: [CU] }], "live", b.modeOfCall(CU), 1),
    ).rejects.toBeInstanceOf(AlRunnerV3LivePurposeError);
    expect(r.serve.requests.length).toBe(before);
  });
});

describe("R1471: an answer thrown away is marked on its own event, and its repeat says why", () => {
  test("PR-679's cut fallback: the first prefetch request is discarded (echo-fallback), the re-send carries resend", async () => {
    let cutOnce = true;
    const { r, ev } = await rig(
      rowsWith((m, cu) => {
        if (m !== "M0001" || cu !== CU) return undefined;
        if (cutOnce) {
          cutOnce = false;
          return [notRun("A", TIMEOUT_1S), pass("B")];
        }
        return [fail("A"), pass("B")];
      }),
    );
    await baseline(r);
    const from = ev.length;
    await prefetch(r, ["M0001"]);
    const mine = ev.slice(from).filter((e) => e.kind === "prefetch");
    expect(mine.filter((e) => e.discarded === "echo-fallback")).toHaveLength(1);
    expect(mine.filter((e) => e.resend === "echo-fallback")).toHaveLength(1);
    // the discarded one comes first, and is not itself a resend
    const i = mine.findIndex((e) => e.discarded !== undefined);
    const j = mine.findIndex((e) => e.resend !== undefined);
    expect(i).toBeLessThan(j);
    expect(mine[i]?.resend).toBeUndefined();
    // its time was spent: the stats leave it out of the requests counted, the events keep it
    expect(r.b.entriesStats().discardedRequests).toBeGreaterThanOrEqual(1);
  });
});

describe("R1471: the held event goes out exactly once, even when the request throws after its answer", () => {
  test("a throw between the answer and the emit still emits the live event, once, with its purpose", async () => {
    const { r, ev } = await rig(rowsWith());
    await baseline(r);
    // biome-ignore lint/suspicious/noExplicitAny: break one step between `send` returning and the emit
    const b = r.b as any;
    b.dropStopSkips = () => {
      throw new Error("r1471-boom");
    };
    const from = ev.length;
    await r.b.activate("M0003");
    await r.b.run(A, OPTS).catch(() => undefined);
    const mine = live(ev.slice(from));
    expect(mine).toHaveLength(1);
    expect(mine[0]?.purpose).toBe("walk");
  });
});

describe("R1471: the closed set", () => {
  test("the set is pinned, and each purpose is set at a send site in the backend's source", () => {
    expect([...V3_LIVE_PURPOSES]).toEqual([
      "walk",
      "walk-left-out",
      "alone-confirm",
      "alone-cut",
      "alone-rerun",
      "alone-tail",
      "tail-pack",
      "kill-pair",
      "kill-pair-batch",
      "tail-stability",
      "tail-stability-pack",
    ]);
    const src = readFileSync(join(import.meta.dir, "../src/al-runner-v3-backend.ts"), "utf8");
    for (const p of V3_LIVE_PURPOSES) expect(src.includes(`"${p}"`)).toBe(true);
  });
});
