/**
 * PR-590 (PR-585 spec §5, S5): `runMany` with `coverageObjectIdFilter` calls `RunMutantManyWithCoverage` (control app
 * 1.0.0.33) and returns each method's own rows; a missing or failed sentinel, or a missing/malformed coverage block, is
 * refused by name as a malformed answer, never read as "this test ran none of the target". Without the filter the call
 * is `RunMutantMany`, unchanged, and `elapsedMs` is carried when the control sends it.
 */
import { describe, expect, test } from "bun:test";
import type { ActivationConfig } from "../src/activation";
import type { TestMethodRef } from "../src/backend";
import { RunMutantTransport } from "../src/run-mutant-transport";
import type { RunMutantManyRequest } from "../src/run-mutant-transport";

const CFG: ActivationConfig = {
  baseUrl: "http://bc:7048/BC",
  company: "CRONUS",
  username: "u",
  password: "p",
  tenant: "default",
};
const TA = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";
const AR = "5c0a4c0a5c0a4c0a5c0a4c0a5c0a4c0a";
const SESSION = 2037;
const ref = (method: string): TestMethodRef => ({ codeunitId: 79100, codeunitName: "T", method });
const M = [ref("Alpha"), ref("Beta")];

function req(over: Partial<RunMutantManyRequest> = {}): RunMutantManyRequest {
  return {
    mutantId: "",
    attemptId: "a1",
    lease: { epoch: 3, token: "tok", serverGeneration: "gen", opSeq: 7 },
    methods: M.map((r) => ({ ref: r, budgetMs: 60_000 })),
    requestCeilingMs: 900_000,
    stopGraceMs: 30_000,
    stopHungSessions: false,
    watchdogPollMs: 1_000,
    ...over,
  };
}

const ROW = { objectType: 5, objectId: 79001, lineNo: 12, hits: 1 };

function entry(i: number, method: string, over: Record<string, unknown> = {}) {
  return {
    index: i,
    codeunitId: 79100,
    method,
    lineNo: 20000 + i * 10,
    sessionId: SESSION,
    workDate: "2026-12-02",
    codeunitResults: JSON.stringify({ testResults: [{ method, result: 2 }] }),
    durationMs: 40,
    observedActive: false,
    coverage: [ROW],
    coverageSentinel: true,
    coverageScannedRows: 3,
    coverageEmittedRows: 1,
    ...over,
  };
}

function answer(over: Record<string, unknown> = {}, second: Record<string, unknown> = {}) {
  return {
    status: "ran",
    targetAppId: TA,
    artifactId: AR,
    attemptId: "a1",
    mutantId: "",
    observedAny: false,
    identityMismatch: false,
    testRunsBefore: 0,
    sessionId: SESSION,
    endedBy: "complete",
    ranCount: 2,
    elapsedMs: 1234,
    methods: [entry(1, "Alpha"), entry(2, "Beta", second)],
    ...over,
  };
}

/** The live lost-reply shape (R236b): a 200 whose body breaks off before its envelope closes. */
function truncated(inner: Record<string, unknown>): Response {
  const text = JSON.stringify({ value: JSON.stringify(inner) }).slice(0, -1);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.error(new Error("The socket connection was closed unexpectedly."));
      },
    }),
    { status: 200 },
  );
}

/** `kept` set: the call's reply is lost and `GetOpAnswer` serves `kept` as the committed answer. */
function run(
  inner: Record<string, unknown>,
  r: RunMutantManyRequest,
  kept?: Record<string, unknown>,
) {
  const seen: { action: string; body: Record<string, unknown> }[] = [];
  const fetchFn = ((url: unknown, init?: RequestInit) => {
    const action = /LethALControl_(\w+)/.exec(String(url))?.[1] ?? String(url);
    if (action === "GetOperationStatus") return new Promise<Response>(() => {});
    seen.push({ action, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    if (action === "GetOpAnswer") {
      const answerKey = { attemptId: "a1", opSeq: 7, epoch: 3, generation: "gen" };
      const body = { found: true, ...answerKey, answer: JSON.stringify(kept) };
      return Promise.resolve(
        new Response(JSON.stringify({ value: JSON.stringify(body) }), { status: 200 }),
      );
    }
    if (kept !== undefined) return Promise.resolve(truncated(inner));
    return Promise.resolve(
      new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 }),
    );
  }) as typeof fetch;
  return { seen, result: new RunMutantTransport(CFG, TA, AR, fetchFn).runMany(r) };
}

const FILTER = "79000..79199";

describe("PR-590 review M4: a lost reply's kept coverage answer is judged by the same rules", () => {
  test("a kept answer with its sentinels is the verdicts, rows included", async () => {
    const { seen, result } = run(answer(), req({ coverageObjectIdFilter: FILTER }), answer());
    const r = await result;
    expect(seen.map((s) => s.action)).toEqual(["RunMutantManyWithCoverage", "GetOpAnswer"]);
    if (r.kind !== "verdicts") throw new Error(`expected verdicts, got ${JSON.stringify(r)}`);
    expect(r.coverage).toEqual([[ROW], [ROW]]);
    expect(r.verdicts.every((v) => v.replyRecovered !== undefined)).toBe(true);
  });

  test("a kept answer without a sentinel is not accepted", async () => {
    const kept = answer({}, { coverageSentinel: false });
    const { result } = run(answer(), req({ coverageObjectIdFilter: FILTER }), kept);
    const r = await result;
    if (r.kind !== "call") throw new Error(`expected a call result, got ${JSON.stringify(r)}`);
    expect(r.verdict.operation).toBe("in-flight-unknown");
    expect(r.verdict.failureMessage).toContain("answer readback not accepted");
  });
});

describe("PR-590: RunMutantManyWithCoverage on the client", () => {
  test("a filter selects the coverage action and sends the filter; rows come back per method", async () => {
    const { seen, result } = run(answer(), req({ coverageObjectIdFilter: FILTER }));
    const r = await result;
    expect(seen.map((s) => s.action)).toEqual(["RunMutantManyWithCoverage"]);
    expect(seen[0]?.body.coverageObjectIdFilter).toBe(FILTER);
    expect(r.kind).toBe("verdicts");
    if (r.kind !== "verdicts") return;
    expect(r.coverage).toEqual([[ROW], [ROW]]);
    expect(r.elapsedMs).toBe(1234);
  });

  test("no filter: the plain action, no filter key, no coverage on the result", async () => {
    const { seen, result } = run(answer(), req());
    const r = await result;
    expect(seen.map((s) => s.action)).toEqual(["RunMutantMany"]);
    expect("coverageObjectIdFilter" in (seen[0]?.body ?? {})).toBe(false);
    if (r.kind !== "verdicts") throw new Error(`expected verdicts, got ${JSON.stringify(r)}`);
    expect(r.coverage).toBeUndefined();
    expect(r.elapsedMs).toBe(1234);
  });

  test("no filter, an older control without elapsedMs: still verdicts, elapsedMs absent", async () => {
    const { result } = run(answer({ elapsedMs: undefined }), req());
    const r = await result;
    if (r.kind !== "verdicts") throw new Error(`expected verdicts, got ${JSON.stringify(r)}`);
    expect("elapsedMs" in r).toBe(false);
  });

  for (const [name, second, needle] of [
    ["the sentinel false", { coverageSentinel: false }, "coverage-sentinel-missing"],
    ["the sentinel absent", { coverageSentinel: undefined }, "coverage-sentinel-missing"],
    ["the coverage block absent", { coverage: undefined }, "`coverage` is absent"],
    ["a malformed row", { coverage: [{ ...ROW, lineNo: "12" }] }, "coverage row 0 is malformed"],
  ] as const) {
    test(`${name} on method 2 is refused as a malformed answer, by name`, async () => {
      const { result } = run(answer({}, second), req({ coverageObjectIdFilter: FILTER }));
      const r = await result;
      expect(r.kind).toBe("call");
      if (r.kind !== "call") return;
      expect(r.cause).toBe("group-answer-malformed");
      expect(r.verdict.failureMessage).toContain("entry 2");
      expect(r.verdict.failureMessage).toContain(needle);
    });
  }

  test("a coverage answer without elapsedMs is refused (control 1.0.0.33 always sends it)", async () => {
    const { result } = run(
      answer({ elapsedMs: undefined }),
      req({ coverageObjectIdFilter: FILTER }),
    );
    const r = await result;
    if (r.kind !== "call") throw new Error(`expected a call result, got ${JSON.stringify(r)}`);
    expect(r.cause).toBe("group-answer-malformed");
    expect(r.verdict.failureMessage).toContain("without elapsedMs");
  });

  for (const blank of ["", "  "]) {
    test(`an empty filter (${JSON.stringify(blank)}) is a caller-contract violation, thrown before any call`, async () => {
      const { seen, result } = run(answer(), req({ coverageObjectIdFilter: blank }));
      await expect(result).rejects.toThrow("empty coverageObjectIdFilter");
      expect(seen).toEqual([]);
    });
  }
});
