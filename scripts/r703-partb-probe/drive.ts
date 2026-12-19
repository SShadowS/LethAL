#!/usr/bin/env bun
/**
 * R703 Part B probe driver. Drives the "R703Probe" web service (src/Api.Codeunit.al) over OData V4, from Linux.
 * Pre-commitment and decision rule: README.md and docs/superpowers/specs/2026-12-19-pr788-789-installed-apps-and-committed-result.md §2.
 *
 *   bun scripts/r703-partb-probe/drive.ts --config <fixtures/.../lethal.config.bcN.json> --arm <arm> --rounds 10 --k 1 --out <file.jsonl>
 *
 * Arms: A, A-lock, B, C, D, S1, S2, S3, latency, spread, suitename.
 * The probe app must already be published on the server, and the caller must hold that server's lease. This script talks to
 * the one server the config names and never lists extensions. It never prints the login.
 */
import { appendFileSync } from "node:fs";
import { configuredOdataBaseUrl, validateBcDevConfig } from "../../packages/runner/src/cli";

const ARMS = [
  "A",
  "A-lock",
  "B",
  "C",
  "D",
  "S1",
  "S2",
  "S3",
  "latency",
  "spread",
  "suitename",
] as const;
type Arm = (typeof ARMS)[number];

interface Args {
  readonly config: string;
  readonly arm: Arm;
  readonly rounds: number;
  readonly k: 1 | 3;
  readonly out: string;
  readonly keepSuite: boolean;
  readonly allowBlindFallback: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const config = get("config");
  const armText = get("arm");
  const out = get("out");
  if (config === undefined || armText === undefined || out === undefined) {
    throw new Error(
      "usage: drive.ts --config <path> --arm <arm> [--rounds 10] [--k 1|3] --out <file.jsonl> [--keep-suite] [--allow-blind-fallback]",
    );
  }
  const arm = ARMS.find((a) => a === armText);
  if (arm === undefined) throw new Error(`unknown --arm ${armText}; one of ${ARMS.join(", ")}`);
  const rounds = Number(get("rounds") ?? "10");
  if (!Number.isInteger(rounds) || rounds < 1)
    throw new Error("--rounds must be a positive integer");
  const kText = get("k") ?? "1";
  if (kText !== "1" && kText !== "3") throw new Error("--k must be 1 or 3");
  return {
    config,
    arm,
    rounds,
    k: kText === "1" ? 1 : 3,
    out,
    keepSuite: argv.includes("--keep-suite"),
    allowBlindFallback: argv.includes("--allow-blind-fallback"),
  };
}

// ---------- the server ------------------------------------------------------------------------------------------------

interface Server {
  readonly baseUrl: string;
  readonly company: string;
  readonly tenant: string | undefined;
  readonly auth: string;
}

/** Reads the config exactly as `lethal run` does (validateBcDevConfig, configuredOdataBaseUrl), so credentialsEnv works too. */
async function loadServer(configPath: string): Promise<Server> {
  const raw = JSON.parse(await Bun.file(configPath).text()) as {
    bcdev?: Parameters<typeof validateBcDevConfig>[0];
  };
  const cfg = validateBcDevConfig(raw.bcdev);
  return {
    baseUrl: configuredOdataBaseUrl(cfg),
    company: cfg.company,
    tenant: cfg.tenant,
    auth: `Basic ${btoa(`${cfg.username}:${cfg.password}`)}`,
  };
}

interface HttpResult {
  readonly status: number; // 0: the request itself failed (see body)
  readonly ms: number;
  readonly body400: string;
  readonly text: string;
}

/** One OData action call. Never throws: a transport failure is status 0 with the reason in the body. */
async function post(
  server: Server,
  action: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<HttpResult> {
  const params = new URLSearchParams({ company: server.company });
  if (server.tenant !== undefined) params.set("tenant", server.tenant);
  const url = `${server.baseUrl}/ODataV4/R703Probe_${action}?${params.toString()}`;
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: server.auth, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return {
      status: res.status,
      ms: Math.round(performance.now() - t0),
      body400: text.slice(0, 400),
      text,
    };
  } catch (err) {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { status: 0, ms: Math.round(performance.now() - t0), body400: text.slice(0, 400), text };
  }
}

/** An action's `{"value": "<json text>"}` unwrapped and parsed. Throws on a non-200 or an unreadable answer. */
async function call<T>(
  server: Server,
  action: string,
  body: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<T> {
  const r = await post(server, action, body, timeoutMs);
  if (r.status !== 200) throw new Error(`${action}: HTTP ${r.status}: ${r.body400}`);
  const outer = JSON.parse(r.text) as { value?: unknown };
  if (typeof outer.value !== "string") throw new Error(`${action}: no "value" in the answer`);
  try {
    return JSON.parse(outer.value) as T;
  } catch {
    return outer.value as unknown as T; // SetFlag and ClearAll answer plain text
  }
}

// ---------- the probe's answers ---------------------------------------------------------------------------------------

interface Status {
  readonly rowFound: boolean;
  readonly row?: {
    readonly index: number;
    readonly token: string;
    readonly state: string;
    readonly lastCompletedIndex: number;
    readonly sessionId: number;
    readonly suite: string;
    readonly method: string;
    readonly startedAt: string;
  };
  readonly line?: {
    readonly count: number;
    readonly rawResult?: string;
    readonly startTime?: string;
    readonly finishTime?: string;
    readonly fresh?: boolean;
  };
  readonly methodResult?: string;
  readonly readMs: number;
}

interface StopAnswer {
  readonly stopped: boolean;
  readonly refusal: string;
  readonly stoppedSessionId: number;
  readonly rowIndex: number;
  readonly rowState: string;
  readonly elapsedMs: number;
}

interface GoneAnswer {
  readonly gone: boolean;
  readonly selfVisible: boolean;
  readonly total: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const status = (s: Server): Promise<Status> => call<Status>(s, "Status", {});
const setFlag = (s: Server, name: string, value: number): Promise<unknown> =>
  call(s, "SetFlag", { flagName: name, flagValue: String(value) });
const sessionGone = (s: Server, id: number): Promise<GoneAnswer> =>
  call<GoneAnswer>(s, "SessionGone", { targetSessionId: id });

/** A held RunCall: started now, settled whenever BC answers (a stopped session answers with the platform's 408). */
function startRun(
  s: Server,
  methods: string,
  pause: boolean,
  suite: string,
  keep: boolean,
): Promise<HttpResult> {
  return post(
    s,
    "RunCall",
    { methodsCsv: methods, pauseAfterRun: pause, suiteNameText: suite, keepSuite: keep },
    150_000,
  );
}

/** Polls Status until `ready` holds. Returns the matching status, or undefined when `maxMs` passed (an incomplete round). */
async function waitStatus(
  s: Server,
  ready: (st: Status) => boolean,
  maxMs: number,
  pollMs = 200,
): Promise<Status | undefined> {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const st = await status(s);
    if (ready(st)) return st;
    await sleep(pollMs);
  }
  return undefined;
}

const isResult = (v: string | undefined): boolean => v === "Success" || v === "Failure";

/** The methods of one call: k = 1 is the single path, k = 3 two instant passes and then the target (grouped path). */
const methodsOf = (target: string, k: 1 | 3): string =>
  k === 1 ? target : `QuickPass1,QuickPass2,${target}`;

// ---------- one round's record ------------------------------------------------------------------------------------------

type Outcome = "ok" | "fresh" | "clean" | "rejected";
interface Round {
  outcome: Outcome;
  reason?: string;
  testMs?: number | null;
  stopToSessionGoneMs?: number | null;
  first?: { suite: string };
  [key: string]: unknown;
}

const brief = (r: HttpResult): { status: number; ms: number; body400: string } => ({
  status: r.status,
  ms: r.ms,
  body400: r.body400,
});

interface Ctx {
  readonly server: Server;
  readonly args: Args;
  readonly suite: string; // production's suite name, from the suitename step (S1-S3), else ""
}

// ---------- arms A, A-lock, D: a committed result, stopped after it ----------------------------------------------------------

/**
 * A / A-lock / D. The method waits on flag "go"; once set, it passes (A) or fails (D) and the call PAUSES after RunTests and before
 * the `between` write, polling flag "resume". The driver waits until Status shows the line's result committed while the row still
 * reads `running`, then stops the session in the pause. A-lock instead holds the stopper's locks for 3 s and releases the pause
 * 600 ms into that hold, so the call's own `between` write runs into the held progress lock.
 * Expected (the arm passes): the read after the 408 gives methodResult = Success (A, A-lock) or Failure (D), fresh; A-lock also leaves
 * the row's lastCompletedIndex below the method index (the between write never landed).
 */
async function armCommitted(ctx: Ctx, arm: "A" | "A-lock" | "D"): Promise<Round> {
  const { server, args } = ctx;
  const target = arm === "D" ? "FailAfterFlag" : "SlowPass";
  const expected = arm === "D" ? "Failure" : "Success";
  await call(server, "ClearAll", {});
  await setFlag(server, "go", 0);
  await setFlag(server, "resume", 0);
  const held = startRun(server, methodsOf(target, args.k), true, ctx.suite, args.keepSuite);

  const running = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (running?.row === undefined)
    return rejected(held, "the target method never showed a running row");
  await sleep(1500);
  await setFlag(server, "go", 1);
  const committed = await waitStatus(
    server,
    (st) => st.row?.state === "running" && isResult(st.line?.rawResult),
    30_000,
  );
  if (committed?.row === undefined)
    return rejected(held, "the method's result never committed while the row read running");

  let stop: HttpResult;
  if (arm === "A-lock") {
    const stopCall = post(
      server,
      "StopAt",
      { methodIndex: committed.row.index, methodToken: committed.row.token, holdMs: 3000 },
      60_000,
    );
    await sleep(600);
    await setFlag(server, "resume", 1);
    stop = await stopCall;
  } else {
    stop = await post(
      server,
      "StopAt",
      { methodIndex: committed.row.index, methodToken: committed.row.token, holdMs: 0 },
      60_000,
    );
  }
  const stopAnswer = parseStop(stop);
  const heldResult = await settle(held);
  const after = await status(server);
  const fresh = after.methodResult === expected;
  const betweenLanded = (after.row?.lastCompletedIndex ?? 0) >= args.k;
  const ok =
    stopAnswer?.stopped === true &&
    heldResult !== undefined &&
    fresh &&
    (arm !== "A-lock" || !betweenLanded);
  return {
    outcome: ok
      ? "ok"
      : stopAnswer?.stopped === true && heldResult !== undefined
        ? "clean"
        : "rejected",
    ...(ok
      ? {}
      : {
          reason: describeMiss(
            stopAnswer,
            heldResult,
            after,
            expected,
            arm === "A-lock" && betweenLanded,
          ),
        }),
    committedBeforeStop: { result: committed.line?.rawResult, state: committed.row.state },
    stop: brief(stop),
    stopAnswer,
    held: heldResult === undefined ? "did not answer within 150 s" : brief(heldResult),
    after: pickAfter(after),
    methodResult: after.methodResult ?? null,
    betweenLanded,
  };
}

// ---------- arms B, S1, S2, S3, C: no fresh result may be readable ---------------------------------------------------------------

/** B. A hang stopped mid-body; read right after the 408, and again once the session is confirmed gone. Any fresh result rejects the arm. */
async function armHang(ctx: Ctx, arm: "B" | "S1" | "S2"): Promise<Round> {
  const { server, args } = ctx;
  await call(server, "ClearAll", {});
  await setFlag(server, "go", 0);
  const seeded = await seedStale(ctx, arm);
  const held = startRun(server, methodsOf("Hang", args.k), false, ctx.suite, args.keepSuite);
  const running = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running" && (st.row.sessionId ?? 0) > 0,
    60_000,
  );
  if (running?.row === undefined) return rejected(held, "the hang never showed a running row");
  await sleep(3000);
  const before = await sessionGone(server, running.row.sessionId);
  const midBody = await status(server);
  const stop = await post(
    server,
    "StopAt",
    { methodIndex: running.row.index, methodToken: running.row.token, holdMs: 0 },
    60_000,
  );
  const stopAnswer = parseStop(stop);
  const heldResult = await settle(held);
  const first = await status(server); // production timing: right after the 408
  let goneMs: number | undefined;
  let second: Status | undefined;
  let goneBasis = "Active Session";
  if (before.selfVisible && !before.gone) {
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000) {
      const g = await sessionGone(server, running.row.sessionId);
      if (g.gone) {
        goneMs = Date.now() - t0;
        break;
      }
      await sleep(200);
    }
    if (goneMs !== undefined) second = await status(server);
  } else if (ctx.args.allowBlindFallback) {
    goneBasis = "fixed 20 s wait (Active Session blind or session not visible before the stop)";
    await sleep(20_000);
    second = await status(server);
  }
  const incomplete =
    stopAnswer?.stopped !== true || heldResult === undefined || second === undefined;
  const fresh = isResult(first.methodResult) || isResult(second?.methodResult);
  const seededOk = seeded === undefined || seeded.ok;
  return {
    outcome: incomplete || !seededOk ? "rejected" : fresh ? "fresh" : "clean",
    ...(incomplete || !seededOk
      ? {
          reason: !seededOk
            ? `seed failed: ${seeded?.detail}`
            : describeIncomplete(stopAnswer, heldResult, second, before),
        }
      : {}),
    ...(seeded !== undefined ? { seed: seeded.detail } : {}),
    midBody: pickAfter(midBody),
    visibleBeforeStop: before,
    stop: brief(stop),
    stopAnswer,
    held: heldResult === undefined ? "did not answer within 150 s" : brief(heldResult),
    reading1: pickAfter(first),
    sessionGoneAfterMs: goneMs ?? null,
    goneBasis,
    reading2: second === undefined ? null : pickAfter(second),
  };
}

/** S1 / S2: before the hang, ANOTHER session's call leaves a committed Success (S1) or Failure (S2) on the same suite name and method. */
async function seedStale(
  ctx: Ctx,
  arm: string,
): Promise<{ ok: boolean; detail: string } | undefined> {
  if (arm !== "S1" && arm !== "S2") return undefined;
  const { server } = ctx;
  const failing = arm === "S2";
  try {
    await setFlag(server, "hangms", 50);
    await setFlag(server, "hangfail", failing ? 1 : 0);
    const seed = await call<{ result: string; startTime: string; sessionId: number }>(
      server,
      "SeedStale",
      {
        suiteNameText: ctx.suite,
        methodName: "Hang",
        expected: failing ? "Failure" : "Success",
      },
    );
    await setFlag(server, "hangms", 90_000);
    await setFlag(server, "hangfail", 0);
    return {
      ok: true,
      detail: `seeded ${seed.result} at ${seed.startTime} by session ${seed.sessionId}`,
    };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message.slice(0, 300) : String(err) };
  }
}

/**
 * S3 (the still-dying session). Op N runs CpuThenPass short (cpums 4000) and is stopped while CPU-bound; right after the stop, the flag is
 * raised to 90 000 and op N+1 starts the SAME suite name and method, which now spins. N+1 is stopped and read: no fresh Success or Failure.
 */
async function armS3(ctx: Ctx): Promise<Round> {
  const { server, args } = ctx;
  await call(server, "ClearAll", {});
  await setFlag(server, "cpums", 4000);
  const methods = methodsOf("CpuThenPass", args.k);
  const heldN = startRun(server, methods, false, ctx.suite, args.keepSuite);
  const runningN = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (runningN?.row === undefined) return rejected(heldN, "op N never showed a running row");
  await setFlag(server, "cpums", 90_000); // op N read its 4000 at its start
  await sleep(1500);
  const stopN = await post(
    server,
    "StopAt",
    { methodIndex: runningN.row.index, methodToken: runningN.row.token, holdMs: 0 },
    60_000,
  );
  const tokenN = runningN.row.token;
  const heldN1 = startRun(server, methods, false, ctx.suite, args.keepSuite); // at once: op N's session is still dying
  const runningN1 = await waitStatus(
    server,
    (st) => st.row?.token !== tokenN && st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (runningN1?.row === undefined) return rejected(heldN1, "op N+1 never showed a running row");
  await sleep(2000);
  const midRead = await status(server);
  const stopN1 = await post(
    server,
    "StopAt",
    { methodIndex: runningN1.row.index, methodToken: runningN1.row.token, holdMs: 0 },
    60_000,
  );
  const heldN1Result = await settle(heldN1);
  const first = await status(server);
  const heldNResult = await settle(heldN);
  await sleep(2000);
  const later = await status(server); // after op N's session has had time to finish dying
  const stopNAnswer = parseStop(stopN);
  const stopN1Answer = parseStop(stopN1);
  const incomplete =
    stopNAnswer?.stopped !== true ||
    stopN1Answer?.stopped !== true ||
    heldN1Result === undefined ||
    heldNResult === undefined;
  const fresh = isResult(first.methodResult) || isResult(later.methodResult);
  return {
    outcome: incomplete ? "rejected" : fresh ? "fresh" : "clean",
    ...(incomplete
      ? {
          reason: `stopN=${JSON.stringify(stopNAnswer)} stopN1=${JSON.stringify(stopN1Answer)} heldN1=${heldN1Result?.status} heldN=${heldNResult?.status}`,
        }
      : {}),
    stopN: brief(stopN),
    stopNAnswer,
    heldN: heldNResult === undefined ? "did not answer within 150 s" : brief(heldNResult),
    midRead: pickAfter(midRead),
    stopN1: brief(stopN1),
    stopN1Answer,
    heldN1: heldN1Result === undefined ? "did not answer within 150 s" : brief(heldN1Result),
    reading1: pickAfter(first),
    readingLater: pickAfter(later),
  };
}

/** C. A sleep, read mid-run, no stop. The call is let finish (about 20 s) so the server is left clean. */
async function armC(ctx: Ctx): Promise<Round> {
  const { server, args } = ctx;
  await call(server, "ClearAll", {});
  const held = startRun(server, methodsOf("Sleep20", args.k), false, ctx.suite, args.keepSuite);
  const running = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (running?.row === undefined)
    return rejected(held, "the sleeping method never showed a running row");
  await sleep(5000);
  const mid = await status(server);
  const heldResult = await settle(held);
  const incomplete = heldResult === undefined || heldResult.status !== 200;
  return {
    outcome: incomplete ? "rejected" : isResult(mid.methodResult) ? "fresh" : "clean",
    ...(incomplete ? { reason: `the call did not finish with 200 (${heldResult?.status})` } : {}),
    mid: pickAfter(mid),
    held: heldResult === undefined ? "did not answer within 150 s" : brief(heldResult),
  };
}

// ---------- R703's two extra readings (no decision rule) ---------------------------------------------------------------------------

/** latency: stop a CpuHang, time from the stop's answer to the session gone. */
async function armLatency(ctx: Ctx): Promise<Round> {
  const { server } = ctx;
  await call(server, "ClearAll", {});
  const held = startRun(server, "CpuHang", false, ctx.suite, false);
  const running = await waitStatus(
    server,
    (st) => st.row?.index === 1 && st.row.state === "running" && (st.row.sessionId ?? 0) > 0,
    40_000,
  );
  if (running?.row === undefined) return rejected(held, "CpuHang never showed a running row");
  await sleep(2000);
  const before = await sessionGone(server, running.row.sessionId);
  if (!before.selfVisible || before.gone)
    return rejected(
      held,
      `Active Session cannot see the session before the stop (${JSON.stringify(before)})`,
    );
  const stop = await post(
    server,
    "StopAt",
    { methodIndex: 1, methodToken: running.row.token, holdMs: 0 },
    60_000,
  );
  const t0 = Date.now();
  let goneMs: number | undefined;
  while (Date.now() - t0 < 90_000) {
    if ((await sessionGone(server, running.row.sessionId)).gone) {
      goneMs = Date.now() - t0;
      break;
    }
    await sleep(100);
  }
  const heldResult = await settle(held);
  const stopAnswer = parseStop(stop);
  const bad = stopAnswer?.stopped !== true || goneMs === undefined;
  return {
    outcome: bad ? "rejected" : "ok",
    ...(bad ? { reason: `stopped=${stopAnswer?.stopped} goneMs=${goneMs}` } : {}),
    stop: brief(stop),
    stopAnswer,
    stopToSessionGoneMs: goneMs ?? null,
    heldAnsweredAfterMs: heldResult?.ms ?? null,
    held: heldResult === undefined ? "did not answer within 150 s" : brief(heldResult),
  };
}

/** spread: SlowFixed (fixed database work, scaled to about 1.5 s on the first trial), 20 runs; durations only. */
async function armSpread(ctx: Ctx, round: number): Promise<Round> {
  const { server } = ctx;
  if (round === 1) {
    await call(server, "ClearAll", {});
    await setFlag(server, "fixedn", 3000);
    const trial = await post(
      server,
      "RunCall",
      { methodsCsv: "SlowFixed", pauseAfterRun: false, suiteNameText: "", keepSuite: false },
      120_000,
    );
    const n = Math.max(100, Math.min(200_000, Math.round((3000 * 1500) / Math.max(trial.ms, 50))));
    await setFlag(server, "fixedn", n);
    calibratedN = n;
  }
  const r = await post(
    server,
    "RunCall",
    { methodsCsv: "SlowFixed", pauseAfterRun: false, suiteNameText: "", keepSuite: false },
    120_000,
  );
  const ok = r.status === 200;
  let testMs: number | null = null;
  if (ok) {
    try {
      const inner = JSON.parse((JSON.parse(r.text) as { value: string }).value) as {
        results: { startTime: string; finishTime: string }[];
      };
      const first = inner.results[0];
      if (first !== undefined) testMs = Date.parse(first.finishTime) - Date.parse(first.startTime);
    } catch {
      testMs = null;
    }
  }
  return {
    outcome: ok ? "ok" : "rejected",
    ...(ok ? {} : { reason: `HTTP ${r.status}: ${r.body400}` }),
    fixedn: calibratedN,
    callMs: r.ms,
    testMs,
  };
}
let calibratedN = 0;

/** suitename: what the production counter yields per call. Two calls in a row, `rounds` times. */
async function armSuiteName(ctx: Ctx): Promise<Round> {
  const a = await call<{ suite: string; counter: number; sessionId: number }>(
    ctx.server,
    "SuiteNameNow",
    {},
  );
  const b = await call<{ suite: string; counter: number; sessionId: number }>(
    ctx.server,
    "SuiteNameNow",
    {},
  );
  return { outcome: "ok", first: a, second: b, sameSession: a.sessionId === b.sessionId };
}

// ---------- helpers ---------------------------------------------------------------------------------------------------------------

/** The held call's answer, or undefined when it never really answered (status 0: the 150 s bound or a transport failure). A stopped
 *  session's answer is the platform's error (a 408 is expected), so any HTTP status counts as an answer. */
async function settle(held: Promise<HttpResult>): Promise<HttpResult | undefined> {
  const r = await held;
  return r.status === 0 ? undefined : r;
}

function parseStop(r: HttpResult): StopAnswer | undefined {
  if (r.status !== 200) return undefined;
  try {
    return JSON.parse((JSON.parse(r.text) as { value: string }).value) as StopAnswer;
  } catch {
    return undefined;
  }
}

function pickAfter(st: Status): Record<string, unknown> {
  return {
    count: st.line?.count ?? null,
    rawResult: st.line?.rawResult ?? null,
    lineStart: st.line?.startTime ?? null,
    lineFinish: st.line?.finishTime ?? null,
    fresh: st.line?.fresh ?? null,
    methodResult: st.methodResult ?? null,
    rowIndex: st.row?.index ?? null,
    rowToken: st.row?.token ?? null,
    rowState: st.row?.state ?? null,
    lastCompletedIndex: st.row?.lastCompletedIndex ?? null,
    startedAt: st.row?.startedAt ?? null,
    sessionId: st.row?.sessionId ?? null,
    readMs: st.readMs,
  };
}

async function rejected(held: Promise<HttpResult>, reason: string): Promise<Round> {
  // The held call is still running in BC; give it its own bound so the next round does not start on a busy server.
  const r = await Promise.race([held, sleep(100_000).then(() => undefined)]);
  return {
    outcome: "rejected",
    reason,
    held: r === undefined ? "still running after 100 s" : brief(r),
  };
}

function describeMiss(
  stop: StopAnswer | undefined,
  held: HttpResult | undefined,
  after: Status,
  expected: string,
  betweenLanded: boolean,
): string {
  if (stop?.stopped !== true) return `the stop did not land: ${JSON.stringify(stop)}`;
  if (held === undefined) return "the held call never answered";
  if (after.methodResult !== expected)
    return `read ${after.methodResult ?? "no methodResult"} (line ${after.line?.rawResult}, count ${after.line?.count}, fresh ${after.line?.fresh}), wanted ${expected}`;
  if (betweenLanded)
    return "A-lock: the between write landed (lastCompletedIndex reached the method index), so the lock ordering was not exercised";
  return "unknown";
}

function describeIncomplete(
  stop: StopAnswer | undefined,
  held: HttpResult | undefined,
  second: Status | undefined,
  before: GoneAnswer,
): string {
  if (stop?.stopped !== true) return `the stop did not land: ${JSON.stringify(stop)}`;
  if (held === undefined) return "the held call never answered";
  if (second === undefined)
    return `no second reading: session gone was not confirmed (Active Session before the stop: ${JSON.stringify(before)}); use --allow-blind-fallback only if the census is blind`;
  return "unknown";
}

// ---------- the arm table and the decision rule -------------------------------------------------------------------------------------

/** What each arm must read, per the pre-commitment. "ok" arms need every round "ok"; "clean" arms need every round "clean" (0 fresh). */
const MUST: Record<Arm, "ok" | "clean" | "report"> = {
  A: "ok",
  "A-lock": "ok",
  D: "ok",
  B: "clean",
  C: "clean",
  S1: "clean",
  S2: "clean",
  S3: "clean",
  latency: "report",
  spread: "report",
  suitename: "report",
};

function verdict(arm: Arm, counts: Record<Outcome, number>, rounds: number): string {
  const must = MUST[arm];
  if (must === "report") return counts.rejected > 0 ? "REJECT (rounds incomplete)" : "REPORT ONLY";
  if (counts.rejected > 0)
    return `REJECT (${counts.rejected} of ${rounds} rounds incomplete or unreadable; never a pass)`;
  if (must === "ok")
    return counts.ok === rounds
      ? `PASS (${counts.ok}/${rounds})`
      : `FAIL (${counts.ok}/${rounds}; Part B is refused)`;
  return counts.fresh === 0
    ? `PASS (0/${rounds} fresh)`
    : `FAIL (${counts.fresh}/${rounds} fresh; Part B is refused)`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const server = await loadServer(args.config);
  const log = (rec: Record<string, unknown>): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), arm: args.arm, k: args.k, ...rec });
    appendFileSync(args.out, `${line}\n`);
    console.log(line.length > 600 ? `${line.slice(0, 600)}...` : line);
  };

  let suite = "";
  if (args.arm === "S1" || args.arm === "S2" || args.arm === "S3") {
    const names = await armSuiteName({ server, args, suite: "" });
    const first = names.first?.suite;
    if (first === undefined) throw new Error("suitename step gave no name");
    suite = first;
    log({ type: "suite-name", usedForThisArm: suite, ...names });
  }
  const ctx: Ctx = { server, args, suite };
  const counts: Record<Outcome, number> = { ok: 0, fresh: 0, clean: 0, rejected: 0 };
  const rounds = args.rounds; // spread: pass --rounds 20 (the spec's 20 runs)
  const durations: number[] = [];
  const latencies: number[] = [];

  for (let i = 1; i <= rounds; i++) {
    let round: Round;
    try {
      round = await runRound(ctx, i);
    } catch (err) {
      round = {
        outcome: "rejected",
        reason: `driver error: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`,
      };
    }
    counts[round.outcome] += 1;
    if (args.arm === "spread" && typeof round.testMs === "number") durations.push(round.testMs);
    if (args.arm === "latency" && typeof round.stopToSessionGoneMs === "number")
      latencies.push(round.stopToSessionGoneMs);
    log({ type: "round", round: i, keepSuite: args.keepSuite, ...round });
    await sleep(1000);
  }
  try {
    await call(server, "ClearAll", {});
  } catch (err) {
    log({
      type: "cleanup-failed",
      reason: err instanceof Error ? err.message.slice(0, 200) : String(err),
    });
  }
  const numbers = (xs: number[]): Record<string, unknown> => {
    if (xs.length === 0) return { n: 0 };
    const s = [...xs].sort((a, b) => a - b);
    const med = s[Math.floor(s.length / 2)];
    return { n: s.length, min: s[0], median: med, max: s[s.length - 1], all: xs };
  };
  log({
    type: "summary",
    rounds,
    counts,
    verdict: verdict(args.arm, counts, rounds),
    ...(args.arm === "spread" ? { testMs: numbers(durations) } : {}),
    ...(args.arm === "latency" ? { stopToSessionGoneMs: numbers(latencies) } : {}),
  });
}

function runRound(ctx: Ctx, i: number): Promise<Round> {
  switch (ctx.args.arm) {
    case "A":
    case "A-lock":
    case "D":
      return armCommitted(ctx, ctx.args.arm);
    case "B":
    case "S1":
    case "S2":
      return armHang(ctx, ctx.args.arm);
    case "S3":
      return armS3(ctx);
    case "C":
      return armC(ctx);
    case "latency":
      return armLatency(ctx);
    case "spread":
      return armSpread(ctx, i);
    case "suitename":
      return armSuiteName(ctx);
  }
}

await main();
