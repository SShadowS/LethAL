import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { ActivationConfig } from "../src/activation";
import type { TestMethodRef, TestVerdict } from "../src/backend";
import {
  RunMutantTransport,
  STOP_400_WINDOW_MS,
  transportClock,
} from "../src/run-mutant-transport";
import type { StopHookAnswer } from "../src/run-mutant-transport";

/**
 * R-204b, the single path (`RunMutant`). Part A: a recognised stop 408 is refused as
 * `stopped-after-completion` when the op's own progress row shows the method recorded its
 * completion. Part R: the stop hook's outcome is recorded on the verdict as `stopState`, settled
 * before the call returns, inside the REMAINING grace. Every test drives the order by hand with
 * deferred promises and fake timers; none waits on the wall clock.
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
const REF: TestMethodRef = { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "Hangs" };
const LEASE = { epoch: 3, token: "tok-abc", serverGeneration: "gen-1", opSeq: 7 } as const;
const BUDGET = 1000;
const GRACE = 500;
const AL_STOP_BODY = JSON.stringify({
  error: {
    message:
      "The server stopped the session (ID: 2683) because of a stop session request. The session was stopped by an AL StopSession call.",
  },
});

function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise chain run; fake timers do not advance here. */
async function flush(): Promise<void> {
  for (let i = 0; i < 300; i++) await Promise.resolve();
}

const odata = (inner: Record<string, unknown>) =>
  new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    opKind: "none",
    opAttemptId: "a1",
    opSeq: 7,
    lastCompletedOpSeq: 7,
    completed: true,
    serverNow: "2026-10-06T10:00:10Z",
    opProgress: {
      attemptId: "a1",
      opSeq: 7,
      methodIndex: 1,
      codeunitId: 79100,
      method: "Hangs",
      token: "tok-m1",
      startedAt: "2026-10-06T10:00:00Z",
      lastCompletedIndex: 0,
      state: "running",
      ...over,
    },
  };
}

/**
 * One single-path call. `RunMutant` answers when the test resolves `run`; `GetOperationStatus`
 * answers from `status` (or rejects); `GetOpAnswer` (R236b) rejects unless `kept` is given.
 */
function start(o: {
  hook: () => Promise<StopHookAnswer>;
  status?: () => Record<string, unknown> | Error;
  kept?: () => Response;
  /** R658: `""` is an unmutated run (the baseline, a confirm). */
  mutantId?: string;
}) {
  const run = deferred<Response>();
  const calls: string[] = [];
  let fired = 0;
  const fetchFn = ((url: unknown, init?: RequestInit) => {
    const action = /LethALControl_(\w+)/.exec(String(url))?.[1] ?? String(url);
    calls.push(action);
    if (action === "RunMutant") {
      // Honours the abort signal like a real fetch, so the hard cap can end the held request.
      init?.signal?.addEventListener("abort", () => run.reject(new Error("aborted")), {
        once: true,
      });
      return run.promise;
    }
    if (action === "GetOperationStatus") {
      const s = o.status === undefined ? new Error("no status in this test") : o.status();
      return s instanceof Error ? Promise.reject(s) : Promise.resolve(odata(s));
    }
    if (action === "GetOpAnswer" && o.kept !== undefined) return Promise.resolve(o.kept());
    return Promise.reject(new Error(`unexpected action ${action}`));
  }) as typeof fetch;
  let out: TestVerdict | undefined;
  const p = new RunMutantTransport(CFG, TA, AR, fetchFn).run({
    ref: REF,
    mutantId: o.mutantId ?? "M0003",
    attemptId: "a1",
    timeoutMs: BUDGET,
    stopGraceMs: GRACE,
    lease: LEASE,
    onBudgetExceeded: () => {
      fired += 1;
      return o.hook();
    },
  });
  void p.then((v) => {
    out = v;
  });
  return { run, calls, fired: () => fired, out: () => out };
}

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("R-204b Part A: a stop 408 after the method recorded its completion is refused (single path)", () => {
  async function stoppedWith(status: () => Record<string, unknown> | Error) {
    const c = start({ hook: async () => ({ stopped: true }), status });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    expect(c.fired()).toBe(1);
    c.run.resolve(new Response(AL_STOP_BODY, { status: 408 }));
    await flush();
    const v = c.out();
    if (v === undefined) throw new Error("the call did not return");
    return { v, calls: c.calls };
  }

  test("1. row ours with lastCompletedIndex 1: error / stopped-after-completion, no operation", async () => {
    const { v, calls } = await stoppedWith(() => row({ lastCompletedIndex: 1, state: "between" }));
    expect(calls).toContain("GetOperationStatus");
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("stopped-after-completion");
    expect(v.operation).toBeUndefined();
  });

  test("2. lastCompletedIndex 0: the stop stands, timeout", async () => {
    const { v } = await stoppedWith(() => row({ lastCompletedIndex: 0 }));
    expect(v.outcome).toBe("timeout");
    expect(v.stopRefusal).toBeUndefined();
    // GitHub #49: the 408 form says so on the single path.
    expect(v.stopEvidence).toBe("bc-named-stop");
  });

  test("3. the status read throws: unread evidence is error / completion-unread, never timeout (R1478)", async () => {
    const { v } = await stoppedWith(() => new Error("GetOperationStatus unreachable"));
    expect(v.outcome).toBe("error");
    expect(v.stopRefusal).toBe("completion-unread");
  });

  test("4. the row names another attemptId: not ours, timeout", async () => {
    const { v } = await stoppedWith(() => row({ lastCompletedIndex: 1, attemptId: "a0" }));
    expect(v.outcome).toBe("timeout");
    expect(v.stopRefusal).toBeUndefined();
  });

  test("4b. the row names another opSeq: not ours, timeout", async () => {
    const { v } = await stoppedWith(() => row({ lastCompletedIndex: 1, opSeq: 6 }));
    expect(v.outcome).toBe("timeout");
  });
});

describe("R658 (M5): the stop 408's text says what the stop was for", () => {
  async function stoppedAs(mutantId: string) {
    const c = start({
      hook: async () => ({ stopped: true }),
      status: () => row({ lastCompletedIndex: 0 }),
      mutantId,
    });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(new Response(AL_STOP_BODY, { status: 408 }));
    await flush();
    const v = c.out();
    if (v === undefined) throw new Error("the call did not return");
    return v;
  }

  test("T1. an UNMUTATED run's 408 is neutral: no claim it was scored", async () => {
    const v = await stoppedAs("");
    expect(v.outcome).toBe("timeout");
    expect(v.failureMessage).toContain("so it would not strand the server");
    expect(v.failureMessage).not.toContain("scored");
  });

  test("T2. a MUTANT run's 408 text is unchanged", async () => {
    const v = await stoppedAs("M0003");
    expect(v.outcome).toBe("timeout");
    expect(v.failureMessage).toContain("so it could be scored rather than strand the tier");
  });
});

/**
 * GitHub #49, the single path: BC 29's exact 400 scores as the 408 does, but only once the stop is
 * known `confirmed` (the 400 may arrive before the stop's own reply, so the call waits for it).
 * The body is the issue's text copied in: it proves only the recogniser's sample.
 */
describe("GitHub #49: the single path scores BC 29's 400 only after a confirmed stop", () => {
  const WORLD = () =>
    new Response(
      JSON.stringify({
        error: {
          code: "Internal_ServerError",
          message:
            "begin transaction world not called  CorrelationId:  6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab.",
        },
      }),
      { status: 400 },
    );
  async function go(
    hook: () => Promise<StopHookAnswer>,
    over: { status?: () => Record<string, unknown> | Error; mutantId?: string } = {},
  ) {
    const c = start({ hook, status: () => row({ lastCompletedIndex: 0 }), ...over });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(WORLD());
    await flush();
    return c;
  }

  /** A fake clock: `lateBy` ms pass between the stop firing and the 400 arriving. */
  async function lateGo(lateBy: number) {
    const realNow = transportClock.now;
    let clock = 5_000;
    transportClock.now = () => clock;
    try {
      const c = start({
        hook: async () => ({ stopped: true }),
        status: () => row({ lastCompletedIndex: 0 }),
      });
      await flush();
      jest.advanceTimersByTime(BUDGET);
      await flush();
      clock += lateBy;
      c.run.resolve(WORLD());
      await flush();
      return c;
    } finally {
      transportClock.now = realNow;
    }
  }

  test("W10. the 400 exactly at the window's edge scores", async () => {
    const c = await lateGo(STOP_400_WINDOW_MS);
    expect(c.out()?.outcome).toBe("timeout");
    expect(c.out()?.stopEvidence).toBe("begin-transaction-world");
  });

  test("W11. the 400 one ms past the window quarantines", async () => {
    const c = await lateGo(STOP_400_WINDOW_MS + 1);
    expect(c.out()?.outcome).not.toBe("timeout");
    expect(c.out()?.operation).toBe("in-flight-unknown");
  });

  test("W1. the stop's reply first, then the 400: timeout, confirmed, no operation, no readback", async () => {
    const c = await go(async () => ({ stopped: true }));
    expect(c.out()?.outcome).toBe("timeout");
    expect(c.out()?.operation).toBeUndefined();
    expect(c.out()?.stopState).toBe("confirmed");
    // GitHub #49: the 400 form says so on the single path.
    expect(c.out()?.stopEvidence).toBe("begin-transaction-world");
    expect(c.out()?.failureMessage).toContain("begin transaction world not called");
    expect(c.calls).not.toContain("GetOpAnswer");
  });

  test("W2. the 400 BEFORE the stop's reply: the call waits, then scores", async () => {
    const hook = deferred<StopHookAnswer>();
    const c = start({ hook: () => hook.promise, status: () => row({ lastCompletedIndex: 0 }) });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(WORLD());
    await flush();
    expect(c.out()).toBeUndefined();
    hook.resolve({ stopped: true });
    await flush();
    expect(c.out()?.outcome).toBe("timeout");
    expect(c.out()?.stopState).toBe("confirmed");
  });

  test("W3. a confirmed stop and the method's completion recorded: stopped-after-completion", async () => {
    const c = await go(async () => ({ stopped: true }), {
      status: () => row({ lastCompletedIndex: 1, state: "between" }),
    });
    expect(c.out()?.outcome).toBe("error");
    expect(c.out()?.stopRefusal).toBe("stopped-after-completion");
  });

  test("W4. an unmutated run's 400 is neutral, like the 408's", async () => {
    const c = await go(async () => ({ stopped: true }), { mutantId: "" });
    expect(c.out()?.outcome).toBe("timeout");
    expect(c.out()?.failureMessage).toContain("so it would not strand the server");
  });

  test("W5. a stop that threw: the 400 keeps the quarantine", async () => {
    const c = await go(() => Promise.reject(new Error("ECONNRESET")));
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.stopState).toBe("unknown");
  });

  test("W6. an already-completed refusal: the 400 keeps the quarantine", async () => {
    const c = await go(async () => ({ stopped: false, reason: "already-completed" }));
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.stopState).toBe("refused");
  });

  test("W7. a stop that never answers: the quarantine, at the remaining grace", async () => {
    const hook = deferred<StopHookAnswer>();
    const c = start({ hook: () => hook.promise });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(WORLD());
    await flush();
    jest.advanceTimersByTime(GRACE);
    await flush();
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.stopState).toBe("unknown");
  });

  test("W8. the same text with no stop of ours: the quarantine", async () => {
    const c = start({ hook: async () => ({ stopped: true }) });
    await flush();
    c.run.resolve(WORLD());
    await flush();
    expect(c.fired()).toBe(0);
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.failureMessage).toContain("RunMutant failed: HTTP 400");
  });

  test("W9. another 400 after a confirmed stop keeps the quarantine and its body note", async () => {
    const c = start({ hook: async () => ({ stopped: true }) });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(new Response("Cannot establish a connection", { status: 400 }));
    await flush();
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.failureMessage).toContain("Cannot establish a connection");
  });
});

describe("R-204b Part R: the stop's outcome is settled before the call returns (single path)", () => {
  const BAD_REQUEST = () => new Response("Cannot establish a connection", { status: 400 });

  test("13. 400 BEFORE the stop's reply: the call waits, and the reply's `confirmed` is recorded", async () => {
    const hook = deferred<StopHookAnswer>();
    const c = start({ hook: () => hook.promise });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.out()).toBeUndefined(); // still waiting on the stop's reply
    hook.resolve({ stopped: true });
    await flush();
    expect(c.out()?.stopState).toBe("confirmed");
    expect(c.out()?.operation).toBe("in-flight-unknown");
  });

  test("14. the stop's reply BEFORE the 400: confirmed", async () => {
    const c = start({ hook: async () => ({ stopped: true }) });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.out()?.stopState).toBe("confirmed");
  });

  test("15. a stop that never answers is `unknown`, and the wait ends at the REMAINING grace, not a fresh one", async () => {
    const hook = deferred<StopHookAnswer>(); // never settled
    const c = start({ hook: () => hook.promise });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    // The answer arrives 100 ms before the grace ends: it must not buy another full grace.
    jest.advanceTimersByTime(GRACE - 100);
    c.run.resolve(BAD_REQUEST());
    await flush();
    jest.advanceTimersByTime(99);
    await flush();
    expect(c.out()).toBeUndefined();
    jest.advanceTimersByTime(1);
    await flush();
    expect(c.out()?.stopState).toBe("unknown");
  });

  test("15b. the grace already spent when the call ends: `unknown` at once", async () => {
    const hook = deferred<StopHookAnswer>();
    const c = start({ hook: () => hook.promise });
    await flush();
    jest.advanceTimersByTime(BUDGET + GRACE);
    await flush();
    // The hard cap aborted the held request; the stop is still unanswered.
    expect(c.out()?.stopState).toBe("unknown");
    expect(c.out()?.outcome).toBe("deadline-exceeded");
  });

  test("16a. the stop REJECTS (its reply was lost): unknown, never refused", async () => {
    const c = start({ hook: () => Promise.reject(new Error("ECONNRESET")) });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.out()?.stopState).toBe("unknown");
  });

  test("16b. the stop RESOLVES with a typed refusal: refused", async () => {
    const c = start({ hook: async () => ({ stopped: false, reason: "already-completed" }) });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.out()?.stopState).toBe("refused");
    expect(c.out()?.failureMessage).toContain("already-completed");
  });

  test("no stop fired: no stopState at all", async () => {
    const c = start({ hook: async () => ({ stopped: true }) });
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.fired()).toBe(0);
    expect(c.out()?.operation).toBe("in-flight-unknown");
    expect(c.out()?.stopState).toBeUndefined();
  });

  test("11. a valid kept answer is still recovered and scored after a confirmed stop (R236b runs first)", async () => {
    const answer = JSON.stringify({
      status: "ran",
      targetAppId: TA,
      artifactId: AR,
      attemptId: "a1",
      mutantId: "M0003",
      codeunitId: 79100,
      method: "Hangs",
      codeunitResults: JSON.stringify({ testResults: [{ method: "Hangs", result: 2 }] }),
      testRunsBefore: 0,
      sessionId: 2037,
      workDate: "2026-11-19",
      observedActive: true,
    });
    const c = start({
      hook: async () => ({ stopped: true }),
      kept: () =>
        odata({ found: true, attemptId: "a1", opSeq: 7, epoch: 3, generation: "gen-1", answer }),
    });
    await flush();
    jest.advanceTimersByTime(BUDGET);
    await flush();
    c.run.resolve(BAD_REQUEST());
    await flush();
    expect(c.out()?.outcome).toBe("pass");
    expect(c.out()?.replyRecovered).toContain("HTTP 400");
  });
});
