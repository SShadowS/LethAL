// R1429: a prefetch answer without echoes that holds a kept refusal before its last entry. Rig and cases taken over from
// commit 690af677b (v3-keep-refused-answers.test.ts). Request bodies, events and counters on the lane rig's fake daemon.
import { afterEach, describe, expect, test } from "bun:test";
import type { TestMethodRef, V3RequestTimed } from "../src/backend";
import {
  A,
  B,
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  cleanRigs,
  lanesRig,
  ref2,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const C2 = ref2("C");
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const pass = (method: string): FakeRow => ({ method, status: "pass", durationMs: 100 });
const refused = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: KEPT,
});

/** The entry ids of every request that holds a mutant. */
const sentIds = (r: LanesRig): string[][] =>
  r.serve.bodies
    .map((b) => (JSON.parse(b).entries ?? []).map((e: { id: string }) => e.id) as string[])
    .filter((ids) => ids.some((id) => /^M\d+\|/.test(id)));

/** M0001 to M0003 prefetched in one request, two entries each; `cu` answers for the first codeunit (A and B), the second one's C passes. */
async function sent(o: {
  cu: (m: string, run: number) => FakeRow[] | undefined;
  refs?: readonly TestMethodRef[];
}) {
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    echoDropRecord: true,
    rows: (m, cu, _d, n) => (cu === CU ? (o.cu(m, n) ?? [pass("A"), pass("B")]) : [pass("C")]),
    serve: { hash: (_e, correct) => correct },
  });
  const timed: V3RequestTimed[] = [];
  r.b.setRequestTimedSink((e) => timed.push(e));
  await r.b.baselinePhase(true);
  await r.b.activate(null);
  for (const t of r.suite) await r.b.run(t, OPTS);
  await r.b.baselinePhase(false, true);
  const plans = ["M0001", "M0002", "M0003"].map((mutantId) => ({
    mutantId,
    refs: o.refs ?? [A, B, C2],
  }));
  await r.b.prefetchMutants(plans, { batchPlans: plans });
  return { r, ids: sentIds(r), timed: timed.filter((e) => e.kind === "prefetch") };
}

describe("R1429: the timed event of a discarded answer says where its first kept refusal stood", () => {
  // Red: emit without `hold.refusal`, or take the last refusal instead of the first.
  test("the first of two refusals: its entry, and the test time before it", async () => {
    const { ids, timed } = await sent({
      cu: (m) => (m === "M0002" || m === "M0003" ? [refused("A"), pass("B")] : undefined),
    });
    const at = ids[0]?.findIndex((id) => id.startsWith("M0002|"));
    expect(at).toBe(2); // M0001's two entries stand before it: A, B and C at 100 ms each
    expect(timed[0]).toMatchObject({
      discarded: "echo-fallback",
      firstRefusedEntry: 2,
      testMsBeforeRefusal: 300,
    });
    expect(timed[1]?.resend).toBe("echo-fallback");
    expect(timed[1]).not.toHaveProperty("firstRefusedEntry"); // it stands, though it holds the same refusals
  });

  test("an answer that is not discarded, or holds no refusal, has neither field", async () => {
    const { timed } = await sent({ cu: () => undefined });
    expect(timed).toHaveLength(1);
    expect(timed[0]).not.toHaveProperty("firstRefusedEntry");
    expect(timed[0]).not.toHaveProperty("testMsBeforeRefusal");
  });
});
