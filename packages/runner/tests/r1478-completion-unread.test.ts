import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { ActivationConfig } from "../src/activation";
import type { TestMethodRef, TestVerdict } from "../src/backend";
import {
  AFTER_STOP_READ_RETRIES,
  type RunMutantManyRequest,
  RunMutantTransport,
  transportClock,
} from "../src/run-mutant-transport";

/**
 * R1478: the read after a confirmed stop (`completedBeforeStop`) is retried on HTTP 500 only, at most
 * `AFTER_STOP_READ_RETRIES` more times, and a read that still fails is `unread`: the run is `error` /
 * `completion-unread`, never `timeout`. One red test per direction, on the single path (`RunMutant`) and
 * the grouped path (`RunMutantMany`). The orchestrator's side (an unmutated run reads it as a timeout,
 * R577's reproduction) is pinned in orchestrator.test.ts and pr51-held-timeout.test.ts. Every order is
 * driven by call counters on stateful fakes; none reads the wall clock.
 */

const CFG: ActivationConfig = {
  baseUrl: "http://bc:7048/BC",
  company: "CRONUS Danmark A/S",
  username: "u",
  password: "p",
  tenant: "default",
};
const TA = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";
const AR = "5c0a4c0a5c0a4c0a5c0a4c0a5c0a4c0a";
const LEASE = { epoch: 3, token: "tok-abc", serverGeneration: "gen-1", opSeq: 7 } as const;
const REF: TestMethodRef = { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "Alpha" };
const AL_STOP_BODY = JSON.stringify({
  error: {
    message:
      "The server stopped the session (ID: 2683) because of a stop session request. The session was stopped by an AL StopSession call.",
  },
});

const odata = (inner: Record<string, unknown>) =>
  new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });

/** A status answer whose progress row is ours, with `lastCompletedIndex` as given. */
function statusRow(lastCompletedIndex: number): Record<string, unknown> {
  return {
    opKind: lastCompletedIndex >= 1 ? "none" : "run",
    opAttemptId: "a1",
    opSeq: 7,
    lastCompletedOpSeq: lastCompletedIndex >= 1 ? 7 : 6,
    completed: lastCompletedIndex >= 1,
    serverNow: "2026-12-19T10:00:10Z",
    opProgress: {
      attemptId: "a1",
      opSeq: 7,
      methodIndex: 1,
      codeunitId: 79100,
      method: "Alpha",
      token: "tok-m1",
      startedAt: "2026-12-19T10:00:00Z",
      lastCompletedIndex,
      state: lastCompletedIndex >= 1 ? "between" : "running",
    },
  };
}

/** What one after-stop status read answers. A factory, so each call gets a fresh body. */
type Read = () => Response | Error;
const http500: Read = () => new Response("license check failed", { status: 500 });
const completed: Read = () => odata(statusRow(1));
const notCompleted: Read = () => odata(statusRow(0));
const connectError: Read = () => new Error("connect ECONNREFUSED");
/** The same read, three times: R1478's worst case. */
const THREE_500S: Read[] = Array.from({ length: 1 + AFTER_STOP_READ_RETRIES }, () => http500);

async function flush(): Promise<void> {
  for (let i = 0; i < 300; i++) await Promise.resolve();
}

describe("R1478: the retry count", () => {
  test("two more reads after the first: three in all", () => {
    expect(AFTER_STOP_READ_RETRIES).toBe(2);
  });
});

describe("R1478 single path: the read after a confirmed stop", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Runs one single call to its stop 408; `reads[i]` answers the i-th after-stop read (the last one repeats). */
  async function stoppedWith(reads: readonly Read[], mutantId = "M0003") {
    let held: ((r: Response) => void) | undefined;
    let rejectHeld: ((e: unknown) => void) | undefined;
    let statusReads = 0;
    const fetchFn = ((url: unknown, init?: RequestInit) => {
      const action = /LethALControl_(\w+)/.exec(String(url))?.[1] ?? String(url);
      if (action === "RunMutant") {
        return new Promise<Response>((resolve, reject) => {
          held = resolve;
          rejectHeld = reject;
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      if (action === "GetOperationStatus") {
        const read = reads[Math.min(statusReads, reads.length - 1)];
        statusReads += 1;
        if (read === undefined) return Promise.reject(new Error("no reads scripted"));
        const a = read();
        return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
      }
      return Promise.reject(new Error(`unexpected action ${action}`));
    }) as typeof fetch;
    let out: TestVerdict | undefined;
    const p = new RunMutantTransport(CFG, TA, AR, fetchFn).run({
      ref: REF,
      mutantId,
      attemptId: "a1",
      timeoutMs: 1000,
      stopGraceMs: 500,
      lease: LEASE,
      onBudgetExceeded: async () => ({ stopped: true }),
    });
    void p.then((v) => {
      out = v;
    });
    await flush();
    jest.advanceTimersByTime(1000);
    await flush();
    held?.(new Response(AL_STOP_BODY, { status: 408 }));
    await flush();
    void rejectHeld;
    if (out === undefined) throw new Error("the call did not return");
    return { v: out, statusReads };
  }

  test("three HTTP 500s: error / completion-unread, never timeout, the last error named", async () => {
    const { v, statusReads } = await stoppedWith(THREE_500S);
    expect(statusReads).toBe(3);
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("completion-unread");
    expect(v.failureMessage).toContain("HTTP 500");
    expect(v.failureMessage).toContain("R1478");
    expect(v.stopEvidence).toBeUndefined();
  });

  test("one 500, then a good read showing completion: stopped-after-completion", async () => {
    const { v, statusReads } = await stoppedWith([http500, completed]);
    expect(statusReads).toBe(2);
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("stopped-after-completion");
  });

  test("one 500, then a good read showing no completion: timeout", async () => {
    const { v, statusReads } = await stoppedWith([http500, notCompleted]);
    expect(statusReads).toBe(2);
    expect(v.outcome).toBe("timeout");
    expect(v.stopRefusal).toBeUndefined();
    expect(v.stopEvidence).toBe("bc-named-stop");
  });

  test("a non-500 failure is not retried: one read, completion-unread", async () => {
    const { v, statusReads } = await stoppedWith([connectError, completed]);
    expect(statusReads).toBe(1);
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("completion-unread");
    expect(v.failureMessage).toContain("ECONNREFUSED");
  });

  // Review N4: once the outer read bound is used up, no further read is sent (it would only be an
  // orphan fetch); the answer is `unread`. The stub clock jumps past the bound at the first read.
  test("no time left in the read bound after a 500: no second read is sent, completion-unread", async () => {
    const real = transportClock.now;
    let jumped = 0;
    transportClock.now = () => real() + jumped;
    try {
      const { v, statusReads } = await stoppedWith([
        () => {
          jumped = 1_000_000_000;
          return http500();
        },
        completed,
      ]);
      expect(statusReads).toBe(1);
      expect(v.outcome).toBe("error");
      expect(v.stopRefusal).toBe("completion-unread");
    } finally {
      transportClock.now = real;
    }
  });

  test("an HTTP 503 is not retried either: the retry is for 500 only", async () => {
    const { v, statusReads } = await stoppedWith([
      () => new Response("busy", { status: 503 }),
      completed,
    ]);
    expect(statusReads).toBe(1);
    expect(v.stopRefusal).toBe("completion-unread");
  });

  test("an unmutated run gets the same verdict (the orchestrator maps it, R658)", async () => {
    const { v } = await stoppedWith(THREE_500S, "");
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("completion-unread");
  });
});

describe("R1478 grouped path: the read after a confirmed stop", () => {
  const METHODS = [REF, { ...REF, method: "Beta" }, { ...REF, method: "Gamma" }];
  function req(mutantId: string): RunMutantManyRequest {
    return {
      mutantId,
      attemptId: "a1",
      lease: LEASE,
      methods: METHODS.map((r) => ({ ref: r, budgetMs: 1000 })),
      requestCeilingMs: 5_000,
      stopGraceMs: 1_000,
      stopHungSessions: true,
      watchdogPollMs: 5,
    };
  }

  /** `reads[i]` answers the i-th status read AFTER the stop's 408 was released (the last repeats). */
  async function stoppedWith(reads: readonly Read[], mutantId = "M0003") {
    let release: ((r: Response) => void) | undefined;
    let after408 = false;
    let afterReads = 0;
    const fetchFn = ((url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("_RunMutantMany")) {
        return new Promise<Response>((resolve, reject) => {
          release = resolve;
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      if (u.includes("_GetOperationStatus")) {
        if (!after408) return Promise.resolve(odata(statusRow(0)));
        const read = reads[Math.min(afterReads, reads.length - 1)];
        afterReads += 1;
        if (read === undefined) return Promise.reject(new Error("no reads scripted"));
        const a = read();
        return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
      }
      if (u.includes("_StopHungRunAt")) {
        setTimeout(() => {
          after408 = true;
          release?.(new Response(AL_STOP_BODY, { status: 408 }));
        }, 5);
        return Promise.resolve(odata({ stopped: true, sessionId: 9 }));
      }
      return Promise.reject(new Error(`unexpected action ${u}`));
    }) as typeof fetch;
    const r = await new RunMutantTransport(CFG, TA, AR, fetchFn).runMany(req(mutantId));
    if (r.kind !== "call") throw new Error("expected a call-level answer");
    return { r, afterReads: () => afterReads };
  }

  test("three HTTP 500s: error / completion-unread, never timeout, the last error named", async () => {
    const { r, afterReads } = await stoppedWith(THREE_500S);
    expect(afterReads()).toBe(3);
    expect(r.verdict.outcome).toBe("error");
    expect(r.cause).toBe("completion-unread");
    expect(r.verdict.failureMessage).toContain("HTTP 500");
    expect(r.verdict.failureMessage).toContain("R1478");
  });

  test("one 500, then a good read showing completion: stopped-after-completion", async () => {
    const { r, afterReads } = await stoppedWith([http500, completed]);
    expect(afterReads()).toBe(2);
    expect(r.verdict.outcome).toBe("error");
    expect(r.cause).toBe("stopped-after-completion");
  });

  test("one 500, then a good read showing no completion: timeout", async () => {
    const { r, afterReads } = await stoppedWith([http500, notCompleted]);
    expect(afterReads()).toBe(2);
    expect(r.verdict.outcome).toBe("timeout");
    expect(r.cause).toBeUndefined();
  });

  test("a non-500 failure is not retried: one read, completion-unread", async () => {
    const { r, afterReads } = await stoppedWith([connectError, completed]);
    expect(afterReads()).toBe(1);
    expect(r.verdict.outcome).toBe("error");
    expect(r.cause).toBe("completion-unread");
    expect(r.verdict.failureMessage).toContain("ECONNREFUSED");
  });

  test("an unmutated replay gets the same cause (the orchestrator maps it, R658 and R206)", async () => {
    const { r } = await stoppedWith(THREE_500S, "");
    expect(r.verdict.outcome).toBe("error");
    expect(r.cause).toBe("completion-unread");
  });
});
