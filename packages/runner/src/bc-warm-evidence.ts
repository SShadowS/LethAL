/**
 * PR-590 step 2 (PR-585 spec r3 §3, §3.1, §4): the WARM evidence for the bcdev reach prune, as pure functions.
 *
 * A "replay" is an ordered test sequence S sent UNMUTATED through `RunMutantManyWithCoverage` (control 1.0.0.34) in the
 * planned calls of `planCalls`, so each test's lines are recorded warm, in the same session layout its mutants will run
 * in. `replayEvidence` turns one replay's answers into per-test line evidence, or says why the replay gives none;
 * `reaches` is the union rule (warm OR cold line hits the mutant's `bcReachLine`).
 *
 * Nothing here decides a verdict and nothing calls it in a normal run (orchestrator ruling, 2026-12-02: no flag, no
 * verdict change; the shadow switch and P1 are the first readers).
 */
import { createHash } from "node:crypto";
import { compareAppVersions } from "./app-version";
import type { RunManyResult, TestMethodRef } from "./backend";
import { objectKeyOf } from "./selection";

/**
 * The control a replay needs (RunMutantManyWithCoverage, elapsedMs). `MIN_CONTROL_VERSION` stays 1.0.0.29
 * (orchestrator ruling, 2026-12-02): only this path needs more, and it refuses below by name (spec §5). 1.0.0.34, not
 * 1.0.0.33: 1.0.0.33 built `elapsedMs` but its answer builder dropped it (PR-590 step 0 on bc2).
 */
export const REPLAY_MIN_CONTROL_VERSION = "1.0.0.34";

export class ReplayControlTooOldError extends Error {
  readonly reason = "bc-reach-prune-control-too-old";
  constructor(readonly found: string) {
    super(
      `bc-reach-prune-control-too-old: the server's LethAL Control is ${found}, and the warm replay needs ${REPLAY_MIN_CONTROL_VERSION} (RunMutantManyWithCoverage); publish it there, or run without the prune`,
    );
    this.name = "ReplayControlTooOldError";
  }
}

/** Throws `ReplayControlTooOldError` below `REPLAY_MIN_CONTROL_VERSION`, or for a version that does not parse. */
export function assertReplayControlVersion(found: string): void {
  let older: boolean;
  try {
    older = compareAppVersions(found, REPLAY_MIN_CONTROL_VERSION) < 0;
  } catch {
    throw new ReplayControlTooOldError(found);
  }
  if (older) throw new ReplayControlTooOldError(found);
}

/** Per object (`objectKeyOf` keys), the sorted lines a test executed: the shape of `CoverageMap.lineEvidence`. */
export type LineEvidence = Readonly<Record<string, readonly number[]>>;

/** One method of a sequence, in run order, with the planning inputs. */
export interface PlannedMethod {
  /** `codeunitId.method`, unique within a sequence. */
  readonly key: string;
  /** Its frozen baseline duration (ms), the batch's own and fixed for the whole batch (spec §3.1, delta M4). */
  readonly baselineMs: number;
  /** The per-test budget RunMany holds it to. */
  readonly budgetMs: number;
}

export interface PlanSettings {
  /** P: the planned elapsed time a call may reach, the joining method included (spec: 400 s). */
  readonly plannedCapMs: number;
  /** Multiplies each baseline duration (step 0's measured coverage overhead; 1 = none). */
  readonly overheadFactor: number;
  /** Additive per-method overhead (ms), from step 0's elapsedMs difference. */
  readonly perMethodOverheadMs: number;
  readonly requestCeilingMs: number;
  readonly stopGraceMs: number;
}

/**
 * Greedy, deterministic boundaries: a method joins the current call while the call's planned elapsed time, the method
 * included, stays at or below P AND RunMany would start it (its budget plus the grace fits the ceiling from the
 * call's planned elapsed time). A method that fits no call with others goes alone. Returns the calls as index lists.
 * PR-646 (P2): a method whose key is in `od` (it did not pass in an unmutated replay of this batch) also goes alone, and
 * the methods after it are packed from a fresh call; with no method of S in `od` the output is today's, call for call.
 */
export function planCalls(
  methods: readonly PlannedMethod[],
  s: PlanSettings,
  od: ReadonlySet<string>,
): readonly (readonly number[])[] {
  // Written as positive tests so a NaN fails each one.
  const good =
    s.plannedCapMs > 0 &&
    s.overheadFactor >= 1 &&
    s.perMethodOverheadMs >= 0 &&
    s.stopGraceMs >= 0 &&
    s.plannedCapMs <= s.requestCeilingMs &&
    Number.isFinite(s.overheadFactor + s.perMethodOverheadMs + s.requestCeilingMs);
  if (!good) throw new Error(`planCalls: bad settings ${JSON.stringify(s)}`);
  const seen = new Set<string>();
  for (const m of methods) {
    if (seen.has(m.key)) throw new Error(`planCalls: ${m.key} appears twice in one sequence`);
    seen.add(m.key);
  }
  const planned = (m: PlannedMethod) => m.baselineMs * s.overheadFactor + s.perMethodOverheadMs;
  const calls: number[][] = [];
  let current: number[] = [];
  let elapsed = 0;
  for (const [i, m] of methods.entries()) {
    const alone = od.has(m.key);
    const startsHere =
      current.length === 0 || elapsed + m.budgetMs + s.stopGraceMs <= s.requestCeilingMs;
    if (current.length > 0 && (alone || elapsed + planned(m) > s.plannedCapMs || !startsHere)) {
      calls.push(current);
      current = [];
      elapsed = 0;
    }
    current.push(i);
    elapsed += planned(m);
    // PR-606 (review MINOR): a method no call can start (budget + grace over the ceiling) goes ALONE (spec §3.1), as the
    // walker sends it; without this a short next method would join it, a layout the walker never sends.
    if (alone || m.budgetMs + s.stopGraceMs > s.requestCeilingMs) {
      calls.push(current);
      current = [];
      elapsed = 0;
    }
  }
  if (current.length > 0) calls.push(current);
  return calls;
}

/**
 * RunMany's own start rule for the first DROPPED method after a call's last kept one (spec §3.1, delta M2): true when
 * `elapsedMs` (with a 10% margin) plus its budget and the grace exceeds the ceiling, i.e. the unpruned run would have
 * capped before it.
 */
export function capEdgeWouldStop(
  elapsedMs: number,
  budgetMs: number,
  stopGraceMs: number,
  requestCeilingMs: number,
): boolean {
  return elapsedMs * 1.1 + budgetMs + stopGraceMs > requestCeilingMs;
}

/**
 * The rules that turn a replay into evidence (`replayEvidence`, `BcDevMcpBackend.replayLineEvidence`). Part of every
 * key: bump it whenever those rules change, so no row recorded under older rules is reused (review M1).
 */
// 2: PR-606, an unfittable method ends its planned call. 3: PR-646, isolation of `od`, the forced keep, stored answers.
export const REPLAY_EVIDENCE_FORMAT = 3;

/**
 * The replay key (spec §3, S3): line numbers are only valid in their own build's frame, and a date-dependent branch
 * only on its own start WorkDate (review S1). `server` is the bc server's NAME (bc1-bc3 share one host).
 */
export interface ReplayKeyParts {
  readonly tests: readonly string[];
  readonly calls: readonly (readonly number[])[];
  readonly buildHash: string;
  readonly controlVersion: string;
  readonly server: string;
  readonly workDate: string;
}

export function replayKey(p: ReplayKeyParts): string {
  for (const [k, v] of Object.entries({
    buildHash: p.buildHash,
    controlVersion: p.controlVersion,
    server: p.server,
    workDate: p.workDate,
  }))
    if (v === "") throw new Error(`replayKey: empty ${k}`);
  if (p.tests.length === 0) throw new Error("replayKey: an empty sequence");
  return createHash("sha256")
    .update(
      JSON.stringify([
        REPLAY_EVIDENCE_FORMAT,
        p.tests,
        p.calls,
        p.buildHash,
        p.controlVersion,
        p.server,
        p.workDate,
      ]),
      "utf8",
    )
    .digest("hex");
}

/** What one planned call of a replay answered, already parsed by the transport. */
export interface ReplayCallAnswer {
  /** The transport's result kind: only a verdict set can give evidence. */
  readonly kind: "verdicts" | "call";
  /** On a `call` answer: why it was not a verdict set (the cause or failure text), kept for the "none" reason. */
  readonly why?: string;
  readonly endedBy?: "complete" | "failure" | "cap";
  /** R206: test methods the call's session had run before it; 0 = a fresh session, as the plan assumes (review M3). */
  readonly testRunsBefore?: number;
  /** One per method that ran, in order. */
  readonly tests?: readonly {
    readonly key: string;
    readonly outcome: string;
    readonly sessionId?: number;
    /** Set when the answer came back by R236b's readback: a retried replay gives no evidence (S7). */
    readonly replyRecovered?: boolean;
    readonly lineEvidence?: LineEvidence;
  }[];
}

/** PR-606: a replay call's `runMany` answer (`replayCoverage`) in the shape `replayEvidence` judges. Never a verdict. */
export function replayAnswerOf(result: RunManyResult): ReplayCallAnswer {
  if (result.kind !== "verdicts")
    return {
      kind: "call",
      why: `${result.cause ?? result.verdict.outcome}: ${result.verdict.failureMessage ?? ""}`.slice(
        0,
        400,
      ),
    };
  const [first] = result.verdicts;
  return {
    kind: "verdicts",
    endedBy: result.endedBy,
    ...(first?.testRunsBefore !== undefined ? { testRunsBefore: first.testRunsBefore } : {}),
    tests: result.verdicts.map((v, i) => {
      const lineEvidence = result.lineEvidence?.[i];
      return {
        key: `${v.ref.codeunitId}.${v.ref.method}`,
        outcome: v.outcome,
        ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
        ...(v.replyRecovered !== undefined ? { replyRecovered: true } : {}),
        ...(lineEvidence !== undefined ? { lineEvidence } : {}),
      };
    }),
  };
}

/** R1309: why one call ended a replay: not a verdict set (its cause), or how it ended and its first test that did not pass. */
function stopCause(a: ReplayCallAnswer): string {
  if (a.kind !== "verdicts" || a.tests === undefined)
    return `is not a verdict set${a.why !== undefined ? `: ${a.why}` : ""}`;
  const bad = a.tests.find((t) => t.outcome !== "pass");
  return `ended by ${a.endedBy}${bad !== undefined ? `, first test that did not pass: ${bad.key} (${bad.outcome})` : ", every test passed"}`;
}

export type ReplayVerdict =
  | { readonly evidence: ReadonlyMap<string, LineEvidence> }
  | { readonly none: string };

/**
 * One replay's answers against its plan (spec §3 "Which replays count"): evidence for every test, or NONE for the
 * whole key, with the reason. None when a call was not a verdict set, did not complete, ran a different set of
 * methods, any test did not pass, any answer was recovered by readback, a call's methods did not share one session or
 * two calls shared one, a call did not start in a fresh session, or any test carries no coverage block.
 */
export function replayEvidence(
  tests: readonly string[],
  calls: readonly (readonly number[])[],
  answers: readonly ReplayCallAnswer[],
): ReplayVerdict {
  if (answers.length !== calls.length) {
    const count = `answered ${answers.length} of ${calls.length} planned calls`;
    const last = answers.at(-1);
    if (last === undefined || answers.length > calls.length) return { none: count };
    // R1309 (PR-625): `replaySequence` stops at the call that rules the key out, so that call's cause leads the reason.
    return { none: `call ${answers.length} ${stopCause(last)}; ${count}` };
  }
  const evidence = new Map<string, LineEvidence>();
  const sessions = new Set<number>();
  for (const [c, call] of calls.entries()) {
    const a = answers[c];
    if (a === undefined || a.kind !== "verdicts" || a.tests === undefined)
      return {
        none: `call ${c + 1} is not a verdict set${a?.why !== undefined ? `: ${a.why}` : ""}`,
      };
    if (a.endedBy !== "complete") return { none: `call ${c + 1} ended by ${a.endedBy}` };
    if (a.testRunsBefore !== 0)
      return {
        none: `call ${c + 1} did not start in a fresh session (testRunsBefore ${a.testRunsBefore})`,
      };
    const want = call.map((i) => tests[i]);
    const got = a.tests.map((t) => t.key);
    if (want.join("\n") !== got.join("\n"))
      return { none: `call ${c + 1} ran ${got.length} methods that differ from its plan` };
    const callSessions = new Set(a.tests.map((t) => t.sessionId));
    const [session] = callSessions;
    if (callSessions.size !== 1 || session === undefined)
      return { none: `call ${c + 1} did not run in one known session` };
    if (sessions.has(session)) return { none: `call ${c + 1} reused an earlier call's session` };
    sessions.add(session);
    for (const t of a.tests) {
      if (t.outcome !== "pass") return { none: `${t.key} did not pass (${t.outcome})` };
      if (t.replyRecovered === true) return { none: `${t.key}'s answer was recovered by readback` };
      if (t.lineEvidence === undefined) return { none: `${t.key} has no coverage block` };
      evidence.set(t.key, t.lineEvidence);
    }
  }
  return { evidence };
}

/**
 * The union rule (spec §3, S5): a test REACHES the mutant when its warm OR its cold lines hit `bcReachLine` in the
 * mutant's object. Undecided (`undefined`) when the line is null or absent, or when the test has no WARM evidence:
 * cold lines alone never decide "not reached" (PR-578's P1 measured warm-only reach), they can only add a reach.
 */
export function reaches(
  objectType: string,
  objectId: number,
  bcReachLine: number | null | undefined,
  warm: LineEvidence | undefined,
  cold: LineEvidence | undefined,
): boolean | undefined {
  if (bcReachLine === null || bcReachLine === undefined) return undefined;
  if (warm === undefined) return undefined;
  // The evidence's own key spelling (review S2): a caller's "Codeunit:5" against "codeunit:5" would read every test
  // as NOT reached, a decided answer.
  const objectKey = objectKeyOf(objectType, objectId, "bc reach evidence");
  const hit = (e: LineEvidence | undefined) => e?.[objectKey]?.includes(bcReachLine) === true;
  return hit(warm) || hit(cold);
}

/** What `replaySequence` needs from the bcdev backend (`BcDevMcpBackend` provides each). */
export interface ReplayBackend {
  activate(mutantId: string | null): Promise<void>;
  /** The deployed control's version, read from the server: the key's, never the caller's word (review M1). */
  controlVersion(): Promise<string>;
  /** The batch's start WorkDate (R1131); `undefined` when none is known, which refuses the replay. */
  batchWorkDate(): string | undefined;
  replayCall(opts: {
    readonly methods: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[];
    readonly requestCeilingMs: number;
    readonly stopGraceMs: number;
  }): Promise<ReplayCallAnswer>;
}

/** What `replaySequence` needs from the results store (`ResultsStore` provides both). */
export interface ReplayStore {
  recordWarmReplay(r: {
    readonly key: string;
    readonly runId: number;
    readonly buildHash: string;
    readonly controlVersion: string;
    readonly server: string;
    readonly outcome: string;
  }): void;
  findWarmReplay(key: string): string | undefined;
}

/**
 * PR-646 (spec §2, §4): one replay round as cached and stored: its verdict AND every call it answered, with each test's
 * outcome, session and lines, so a cache hit can name its non-pass tests and a later scoring is exact.
 */
export interface ReplayRound {
  readonly verdict: ReplayVerdict;
  readonly answers: readonly ReplayCallAnswer[];
}

/**
 * The tests that did not pass in the call that ended a round (`replaySequence` stops at the first such call). Empty
 * when it ended for any other reason: a call that was not a verdict set, or a cap; or when any call of the round did
 * not start in a fresh session or had an answer recovered by readback (spec §2 step 4: only a non-pass TEST, in an
 * otherwise sound round, extends `od`; review r2 finding 3).
 */
export function nonPassOf(answers: readonly ReplayCallAnswer[]): readonly string[] {
  const last = answers.at(-1);
  if (last === undefined || last.kind !== "verdicts" || last.endedBy === "cap") return [];
  if (
    answers.some(
      (a) => a.testRunsBefore !== 0 || (a.tests ?? []).some((t) => t.replyRecovered === true),
    )
  )
    return [];
  return (last.tests ?? []).filter((t) => t.outcome !== "pass").map((t) => t.key);
}

/** The stored outcome (format 3): `{ verdict, calls: [{ n, kind, endedBy?, why?, testRunsBefore?, tests }] }`. */
export function serializeRound(r: ReplayRound): string {
  const v = r.verdict;
  return JSON.stringify({
    verdict: "none" in v ? { none: v.none } : { evidence: Object.fromEntries(v.evidence) },
    calls: r.answers.map((a, i) => ({
      n: i + 1,
      kind: a.kind,
      ...(a.endedBy !== undefined ? { endedBy: a.endedBy } : {}),
      ...(a.why !== undefined ? { why: a.why } : {}),
      ...(a.testRunsBefore !== undefined ? { testRunsBefore: a.testRunsBefore } : {}),
      ...(a.tests !== undefined
        ? {
            tests: a.tests.map((t) => ({
              key: t.key,
              outcome: t.outcome,
              ...(t.sessionId !== undefined ? { sessionId: t.sessionId } : {}),
              ...(t.replyRecovered !== undefined ? { replyRecovered: t.replyRecovered } : {}),
              ...(t.lineEvidence !== undefined ? { lines: t.lineEvidence } : {}),
            })),
          }
        : {}),
    })),
  });
}

/** A stored outcome, checked to the line (review M5): a corrupt row throws, never reads as evidence. */
export function parseRound(text: string, key: string): ReplayRound {
  const bad = (what: string) =>
    new Error(`bc_warm_replays row for ${key} is malformed (${what}): ${text.slice(0, 200)}`);
  const isObj = (x: unknown): x is Record<string, unknown> =>
    typeof x === "object" && x !== null && !Array.isArray(x);
  const lines = (x: unknown, what: string): LineEvidence => {
    if (!isObj(x)) throw bad(what);
    for (const l of Object.values(x))
      if (!Array.isArray(l) || !l.every((n) => Number.isInteger(n) && n > 0)) throw bad(what);
    return x as LineEvidence;
  };
  const o: unknown = JSON.parse(text);
  if (!isObj(o) || !isObj(o.verdict) || !Array.isArray(o.calls)) throw bad("not a format-3 round");
  const v = o.verdict;
  let verdict: ReplayVerdict;
  if (typeof v.none === "string") verdict = { none: v.none };
  else {
    if (!isObj(v.evidence)) throw bad("neither evidence nor none");
    const evidence = new Map<string, LineEvidence>();
    for (const [test, perObject] of Object.entries(v.evidence))
      evidence.set(test, lines(perObject, `evidence of ${test}`));
    verdict = { evidence };
  }
  const ENDS = ["complete", "failure", "cap"];
  const answers = o.calls.map((c: unknown, i: number): ReplayCallAnswer => {
    const at = `call ${i + 1}`;
    if (!isObj(c) || c.n !== i + 1 || (c.kind !== "verdicts" && c.kind !== "call")) throw bad(at);
    if (c.endedBy !== undefined && !ENDS.includes(c.endedBy as string)) throw bad(`${at} endedBy`);
    if (c.why !== undefined && typeof c.why !== "string") throw bad(`${at} why`);
    if (c.testRunsBefore !== undefined && !Number.isInteger(c.testRunsBefore))
      throw bad(`${at} testRunsBefore`);
    if (c.tests !== undefined && !Array.isArray(c.tests)) throw bad(`${at} tests`);
    const tests = (c.tests as unknown[] | undefined)?.map((t) => {
      if (!isObj(t) || typeof t.key !== "string" || typeof t.outcome !== "string")
        throw bad(`${at} test`);
      if (t.sessionId !== undefined && !Number.isInteger(t.sessionId)) throw bad(`${at} sessionId`);
      if (t.replyRecovered !== undefined && t.replyRecovered !== true)
        throw bad(`${at} replyRecovered`);
      return {
        key: t.key,
        outcome: t.outcome,
        ...(t.sessionId !== undefined ? { sessionId: t.sessionId as number } : {}),
        ...(t.replyRecovered !== undefined ? { replyRecovered: true } : {}),
        ...(t.lines !== undefined ? { lineEvidence: lines(t.lines, `${at} ${t.key}`) } : {}),
      };
    });
    return {
      kind: c.kind,
      ...(c.endedBy !== undefined ? { endedBy: c.endedBy as "complete" | "failure" | "cap" } : {}),
      ...(c.why !== undefined ? { why: c.why as string } : {}),
      ...(c.testRunsBefore !== undefined ? { testRunsBefore: c.testRunsBefore as number } : {}),
      ...(tests !== undefined ? { tests } : {}),
    };
  });
  return { verdict, answers };
}

/**
 * Replays one ordered sequence (spec §3) in its planned calls, or reuses the replay already recorded for its key (this
 * process's `cache` first, then the store). The first call that is not a verdict set ends the replay: its later calls
 * could add no evidence. Never activates a mutant; leaves none pending.
 */
export async function replaySequence(a: {
  readonly backend: ReplayBackend;
  readonly store: ReplayStore;
  readonly cache: Map<string, ReplayRound>;
  readonly runId: number;
  readonly refs: readonly TestMethodRef[];
  /** Aligned with `refs`. */
  readonly methods: readonly PlannedMethod[];
  readonly settings: PlanSettings;
  /** PR-646: the tests planned alone (`planCalls`); the caller's snapshot, never grown here. */
  readonly od: ReadonlySet<string>;
  /** The deployed artifact's hash (the instrumented build's frame). */
  readonly buildHash: string;
  /** The bc server's NAME (bc1-bc3 share one host). */
  readonly server: string;
  /** PR-653: a stored layout to replay in, instead of planning one (an audit). Absent: `planCalls`, as before. */
  readonly calls?: readonly (readonly number[])[];
}): Promise<{
  readonly key: string;
  readonly calls: readonly (readonly number[])[];
  readonly verdict: ReplayVerdict;
  /** The tests that did not pass in the call that ended this round (`nonPassOf`). */
  readonly nonPass: readonly string[];
  readonly reused: "memory" | "store" | false;
}> {
  if (a.refs.length !== a.methods.length)
    throw new Error(`replaySequence: ${a.refs.length} refs for ${a.methods.length} methods`);
  for (const [i, ref] of a.refs.entries()) {
    const want = `${ref.codeunitId}.${ref.method}`;
    if (a.methods[i]?.key !== want)
      throw new Error(
        `replaySequence: method ${i} is keyed ${a.methods[i]?.key}, its ref is ${want}`,
      );
  }
  const workDate = a.backend.batchWorkDate();
  if (workDate === undefined)
    throw new Error(
      "replaySequence: the batch has no start WorkDate yet (R1131), so no replay key",
    );
  const controlVersion = await a.backend.controlVersion();
  const tests = a.methods.map((m) => m.key);
  const calls = a.calls ?? planCalls(a.methods, a.settings, a.od);
  const key = replayKey({
    tests,
    calls,
    buildHash: a.buildHash,
    controlVersion,
    server: a.server,
    workDate,
  });
  const out = (r: ReplayRound, reused: "memory" | "store" | false) => ({
    key,
    calls,
    verdict: r.verdict,
    nonPass: nonPassOf(r.answers),
    reused,
  });
  const inMemory = a.cache.get(key);
  if (inMemory !== undefined) return out(inMemory, "memory");
  const stored = a.store.findWarmReplay(key);
  if (stored !== undefined) {
    const round = parseRound(stored, key);
    a.cache.set(key, round);
    return out(round, "store");
  }
  await a.backend.activate(null);
  const answers: ReplayCallAnswer[] = [];
  for (const call of calls) {
    const methods = call.map((i) => {
      const ref = a.refs[i];
      const m = a.methods[i];
      if (ref === undefined || m === undefined)
        throw new Error(`replaySequence: no method at ${i}`);
      return { ref, budgetMs: m.budgetMs };
    });
    const answer = await a.backend.replayCall({
      methods,
      requestCeilingMs: a.settings.requestCeilingMs,
      stopGraceMs: a.settings.stopGraceMs,
    });
    answers.push(answer);
    // Any call that already rules the key out ends the replay: its later calls could add no evidence (review N3).
    if (
      answer.kind !== "verdicts" ||
      answer.endedBy !== "complete" ||
      answer.tests?.some((t) => t.outcome !== "pass") === true
    )
      break;
  }
  const round: ReplayRound = { verdict: replayEvidence(tests, calls, answers), answers };
  a.store.recordWarmReplay({
    key,
    runId: a.runId,
    buildHash: a.buildHash,
    controlVersion,
    server: a.server,
    outcome: serializeRound(round),
  });
  a.cache.set(key, round);
  return out(round, false);
}

/** PR-646 (spec §2 step 3): the most re-plans one mutant's replay may need; one more gives no evidence. */
export const MAX_REPLANS = 3;

/**
 * PR-646 (spec §2): the replay loop. Each round replays S planned with a snapshot of the batch's `od`. A round that
 * ended at a call whose non-pass tests are ALL outside `od` adds them to the batch's `od` (the only writer of the set:
 * no flag, config or file reaches it) and re-plans; one that names a test already in `od` (it ran alone in a fresh
 * session and still did not pass) gives no evidence, as does a fourth re-plan. Returns the final round's layout and
 * the `od` it was planned with, which the mutant's walk must be planned with too.
 */
export async function replayIsolating(
  a: Omit<Parameters<typeof replaySequence>[0], "od"> & { readonly od: Set<string> },
): Promise<{
  readonly key: string;
  readonly keys: readonly string[];
  readonly verdict: ReplayVerdict;
  readonly replans: number;
  /** The tests this mutant's replay added to the batch's `od`. */
  readonly odAdded: readonly string[];
  /** The snapshot the final round was planned with. */
  readonly od: ReadonlySet<string>;
}> {
  const keys: string[] = [];
  const odAdded: string[] = [];
  for (let replans = 0; ; replans++) {
    const od = new Set(a.od);
    const r = await replaySequence({ ...a, od });
    keys.push(r.key);
    const out = (verdict: ReplayVerdict) => ({ key: r.key, keys, verdict, replans, odAdded, od });
    if (!("none" in r.verdict) || r.nonPass.length === 0) return out(r.verdict);
    const isolated = r.nonPass.filter((t) => od.has(t));
    if (isolated.length > 0)
      return out({
        none: `${isolated.join(", ")} ran alone in a fresh session and still did not pass (PR-646): ${r.verdict.none}`,
      });
    if (replans === MAX_REPLANS)
      return out({
        none: `a re-plan past ${MAX_REPLANS} was needed (PR-646): ${r.verdict.none}`,
      });
    for (const t of r.nonPass) {
      a.od.add(t);
      odAdded.push(t);
    }
  }
}
