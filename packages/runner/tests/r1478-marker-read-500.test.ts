import { describe, expect, test } from "bun:test";
import type { RunEventInput } from "../src/events";
import { LeaseUnavailableError } from "../src/lease";
import type { LeaseApi } from "../src/lease";
import { LeaseSession, MARKER_READ_500_RETRIES } from "../src/orchestrator";
import { SessionSafety } from "../src/session-safety";

// R1478: BC's named-user license check can answer HTTP 500 when the marker read's new session opens
// its company, before any AL runs. `classifyRetryRefusal` reads the marker again on a 500, at most
// MARKER_READ_500_RETRIES more times; anything else, or a 500 every time, stays a genuine loss.

const completed = {
  opKind: "none",
  opAttemptId: "",
  opSeq: 0,
  lastCompletedOpSeq: 5,
  completed: true,
};

/** A lease session whose marker reads fail with `failures` (in order), then answer `completed`. */
function rig(failures: readonly Error[]) {
  let reads = 0;
  const events: RunEventInput[] = [];
  const client = {
    getOperationStatus: async () => {
      reads += 1;
      const failure = failures[reads - 1];
      if (failure !== undefined) throw failure;
      return completed;
    },
  } as unknown as LeaseApi;
  const session = new LeaseSession({
    client,
    lease: { epoch: 1, token: "t", serverGeneration: "g", lastCompletedOpSeq: 4, expiresAt: "x" },
    safety: new SessionSafety(),
    ttlSeconds: 15,
    timers: { setInterval: () => 1, clearInterval: () => {} },
    sleep: async () => {},
    quarantineStore: undefined,
    resourceKey: undefined,
    nowIso: () => "2026-12-19T00:00:00.000Z",
    runId: 1,
    emit: (e: RunEventInput) => {
      events.push(e);
    },
    onLost: () => {},
    windowMark: () => ({ mutantId: 0, snapshotId: 0, scoredSeq: 0 }),
    onDegraded: () => {},
  });
  return { session, events, reads: () => reads };
}

const bc500 = () =>
  new LeaseUnavailableError("GetOperationStatus failed: HTTP 500: Object reference not set", {
    rejectedStatus: 500,
  });
const op = { attemptId: "a1", opSeq: 5 };
const warnings = (events: readonly RunEventInput[]) =>
  events.filter((e) => e.type === "warning" && e.code === "lease-reconcile-failed");

describe("R1478: a BC 500 on the marker read after a refused retry", () => {
  test("two retries", () => {
    expect(MARKER_READ_500_RETRIES).toBe(2);
  });

  test("a 500, then a good read: the marker decides (original-completed), not a genuine loss", async () => {
    const r = rig([bc500()]);
    expect(await r.session.classifyRetryRefusal(op, 1000)).toBe("original-completed");
    expect(r.reads()).toBe(2);
    expect(warnings(r.events)).toHaveLength(0);
  });

  test("two 500s, then a good read: still read through", async () => {
    const r = rig([bc500(), bc500()]);
    expect(await r.session.classifyRetryRefusal(op, 1000)).toBe("original-completed");
    expect(r.reads()).toBe(3);
  });

  test("a 500 every time: genuine after three reads (fail closed), and the warning says how many", async () => {
    const r = rig([bc500(), bc500(), bc500(), bc500()]);
    expect(await r.session.classifyRetryRefusal(op, 1000)).toBe("genuine");
    expect(r.reads()).toBe(3);
    const w = warnings(r.events);
    expect(w).toHaveLength(1);
    expect(w[0]?.type === "warning" ? w[0].message : "").toContain("read 3 times");
  });

  test("another status (503) is not retried: genuine at once", async () => {
    const r = rig([new LeaseUnavailableError("HTTP 503", { rejectedStatus: 503 })]);
    expect(await r.session.classifyRetryRefusal(op, 1000)).toBe("genuine");
    expect(r.reads()).toBe(1);
  });

  test("a failure with no BC status (a timeout or connect error) is not retried: genuine at once", async () => {
    const r = rig([new LeaseUnavailableError("timed out")]);
    expect(await r.session.classifyRetryRefusal(op, 1000)).toBe("genuine");
    expect(r.reads()).toBe(1);
  });
});
