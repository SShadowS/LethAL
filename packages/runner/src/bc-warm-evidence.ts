/**
 * PR-590 step 2 (PR-585 spec r3 §3, §3.1, §4): the WARM evidence for the bcdev reach prune, as pure functions.
 *
 * A "replay" is an ordered test sequence S sent UNMUTATED through `RunMutantManyWithCoverage` (control 1.0.0.33) in the
 * planned calls of `planCalls`, so each test's lines are recorded warm, in the same session layout its mutants will run
 * in. `replayEvidence` turns one replay's answers into per-test line evidence, or says why the replay gives none;
 * `reaches` is the union rule (warm OR cold line hits the mutant's `bcReachLine`).
 *
 * Nothing here decides a verdict and nothing calls it in a normal run (orchestrator ruling, 2026-12-02: no flag, no
 * verdict change; the shadow switch and P1 are the first readers).
 */
import { createHash } from "node:crypto";
import { compareAppVersions } from "./app-version";
import type { TestMethodRef } from "./backend";

/**
 * The control a replay needs (RunMutantManyWithCoverage, elapsedMs). `MIN_CONTROL_VERSION` stays 1.0.0.29
 * (orchestrator ruling, 2026-12-02): only this path needs more, and it refuses below by name (spec §5).
 */
export const REPLAY_MIN_CONTROL_VERSION = "1.0.0.33";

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
 */
export function planCalls(
  methods: readonly PlannedMethod[],
  s: PlanSettings,
): readonly (readonly number[])[] {
  if (s.plannedCapMs <= 0 || s.overheadFactor < 1 || s.perMethodOverheadMs < 0)
    throw new Error(`planCalls: bad settings ${JSON.stringify(s)}`);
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
    const startsHere =
      current.length === 0 || elapsed + m.budgetMs + s.stopGraceMs <= s.requestCeilingMs;
    if (current.length > 0 && (elapsed + planned(m) > s.plannedCapMs || !startsHere)) {
      calls.push(current);
      current = [];
      elapsed = 0;
    }
    current.push(i);
    elapsed += planned(m);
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

/** The replay key (spec §3, S3): line numbers are only valid in their own build's frame. */
export interface ReplayKeyParts {
  readonly tests: readonly string[];
  readonly calls: readonly (readonly number[])[];
  readonly buildHash: string;
  readonly controlVersion: string;
  readonly server: string;
}

export function replayKey(p: ReplayKeyParts): string {
  for (const [k, v] of Object.entries({
    buildHash: p.buildHash,
    controlVersion: p.controlVersion,
    server: p.server,
  }))
    if (v === "") throw new Error(`replayKey: empty ${k}`);
  if (p.tests.length === 0) throw new Error("replayKey: an empty sequence");
  return createHash("sha256")
    .update(JSON.stringify([p.tests, p.calls, p.buildHash, p.controlVersion, p.server]), "utf8")
    .digest("hex");
}

/** What one planned call of a replay answered, already parsed by the transport. */
export interface ReplayCallAnswer {
  /** The transport's result kind: only a verdict set can give evidence. */
  readonly kind: "verdicts" | "call";
  readonly endedBy?: "complete" | "failure" | "cap";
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

export type ReplayVerdict =
  | { readonly evidence: ReadonlyMap<string, LineEvidence> }
  | { readonly none: string };

/**
 * One replay's answers against its plan (spec §3 "Which replays count"): evidence for every test, or NONE for the
 * whole key, with the reason. None when a call was not a verdict set, did not complete, ran a different set of
 * methods, any test did not pass, any answer was recovered by readback, a call's methods did not share one session or
 * two calls shared one, or any test carries no coverage block.
 */
export function replayEvidence(
  tests: readonly string[],
  calls: readonly (readonly number[])[],
  answers: readonly ReplayCallAnswer[],
): ReplayVerdict {
  if (answers.length !== calls.length)
    return { none: `answered ${answers.length} of ${calls.length} planned calls` };
  const evidence = new Map<string, LineEvidence>();
  const sessions = new Set<number>();
  for (const [c, call] of calls.entries()) {
    const a = answers[c];
    if (a === undefined || a.kind !== "verdicts" || a.tests === undefined)
      return { none: `call ${c + 1} is not a verdict set` };
    if (a.endedBy !== "complete") return { none: `call ${c + 1} ended by ${a.endedBy}` };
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
  objectKey: string,
  bcReachLine: number | null | undefined,
  warm: LineEvidence | undefined,
  cold: LineEvidence | undefined,
): boolean | undefined {
  if (bcReachLine === null || bcReachLine === undefined) return undefined;
  if (warm === undefined) return undefined;
  const hit = (e: LineEvidence | undefined) => e?.[objectKey]?.includes(bcReachLine) === true;
  return hit(warm) || hit(cold);
}

/** What `replaySequence` needs from the bcdev backend (`BcDevMcpBackend` provides both). */
export interface ReplayBackend {
  activate(mutantId: string | null): Promise<void>;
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

function serializeVerdict(v: ReplayVerdict): string {
  return JSON.stringify(
    "none" in v ? { none: v.none } : { evidence: Object.fromEntries(v.evidence) },
  );
}

function parseVerdict(text: string, key: string): ReplayVerdict {
  const o = JSON.parse(text) as { none?: unknown; evidence?: unknown };
  if (typeof o.none === "string") return { none: o.none };
  if (typeof o.evidence === "object" && o.evidence !== null)
    return { evidence: new Map(Object.entries(o.evidence as Record<string, LineEvidence>)) };
  throw new Error(
    `bc_warm_replays row for ${key} is neither evidence nor none: ${text.slice(0, 200)}`,
  );
}

/**
 * Replays one ordered sequence (spec §3) in its planned calls, or reuses the replay already recorded for its key (this
 * process's `cache` first, then the store). The first call that is not a verdict set ends the replay: its later calls
 * could add no evidence. Never activates a mutant; leaves none pending.
 */
export async function replaySequence(a: {
  readonly backend: ReplayBackend;
  readonly store: ReplayStore;
  readonly cache: Map<string, ReplayVerdict>;
  readonly runId: number;
  readonly refs: readonly TestMethodRef[];
  /** Aligned with `refs`. */
  readonly methods: readonly PlannedMethod[];
  readonly settings: PlanSettings;
  readonly buildHash: string;
  readonly controlVersion: string;
  readonly server: string;
}): Promise<{
  readonly key: string;
  readonly verdict: ReplayVerdict;
  readonly reused: "memory" | "store" | false;
}> {
  if (a.refs.length !== a.methods.length)
    throw new Error(`replaySequence: ${a.refs.length} refs for ${a.methods.length} methods`);
  const tests = a.methods.map((m) => m.key);
  const calls = planCalls(a.methods, a.settings);
  const key = replayKey({
    tests,
    calls,
    buildHash: a.buildHash,
    controlVersion: a.controlVersion,
    server: a.server,
  });
  const inMemory = a.cache.get(key);
  if (inMemory !== undefined) return { key, verdict: inMemory, reused: "memory" };
  const stored = a.store.findWarmReplay(key);
  if (stored !== undefined) {
    const verdict = parseVerdict(stored, key);
    a.cache.set(key, verdict);
    return { key, verdict, reused: "store" };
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
    if (answer.kind !== "verdicts") break;
  }
  const verdict = replayEvidence(tests, calls, answers);
  a.store.recordWarmReplay({
    key,
    runId: a.runId,
    buildHash: a.buildHash,
    controlVersion: a.controlVersion,
    server: a.server,
    outcome: serializeVerdict(verdict),
  });
  a.cache.set(key, verdict);
  return { key, verdict, reused: false };
}
