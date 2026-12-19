#!/usr/bin/env bun
/**
 * R703 Part B probe driver, WATCH variant. A copy of drive.ts with these changes (the JSONL and summary format are kept):
 *  1. No census. bc1's Active Session is blind (a web-service session cannot see itself, R53), so every SessionGone pre-check,
 *     the "gone" waits and --allow-blind-fallback are gone.
 *  2. B, S1, S2, S3 (and with --keep-suite): after the stop's answer, Status is polled every 200 ms until 60 s after the stop. ANY reading
 *     with methodResult present fails the round ("fresh"). The round logs the reading count, the time (ms after the stop) of the LAST change
 *     to the line (count, rawResult, startTime, finishTime) and the line's last values. The held call must answer within 60 s of the stop,
 *     else the round is "void" (counted apart; it rejects the arm like an incomplete round). B's old second reading is this watch.
 *  3. latency: stopToHeldAnswerMs, the time from the stop SENT to the held call's answer. A held call with no answer by 60 s is void.
 *  4. Every Status call and every failed one (HTTP status not 200, or unparsable) is counted per round and in total, with the first 300
 *     characters of each failure body. A failed read still rejects its round.
 *
 *   bun scripts/r703-partb-probe/drive-watch.ts --config <path> --arm <arm> [--rounds 10] [--k 1|3] --out <file.jsonl> [--keep-suite]
 *
 * The probe app must already be published and the caller must hold the server's lease. Never prints the login.
 */
import { appendFileSync } from "node:fs";
import {
  configuredOdataBaseUrl,
  odataCfgFor,
  validateBcDevConfig,
} from "../../packages/runner/src/cli";
import { HarnessVerifier } from "../../packages/runner/src/harness";

/** The probe's app id (app.json). The banner records its installed version, read by this one id (R433: never the whole list). */
const PROBE_APP_ID = "ac29ef82-2db5-465e-8e81-e94de1cf1182";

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

const WATCH_MS = 60_000;
const WATCH_POLL_MS = 200;

interface Args {
  readonly config: string;
  readonly arm: Arm;
  readonly rounds: number;
  readonly k: 1 | 3;
  readonly out: string;
  readonly keepSuite: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--allow-blind-fallback")) {
    throw new Error(
      "--allow-blind-fallback is gone in drive-watch.ts: there is no census to fall back from",
    );
  }
  const config = get("config");
  const armText = get("arm");
  const out = get("out");
  if (config === undefined || armText === undefined || out === undefined) {
    throw new Error(
      "usage: drive-watch.ts --config <path> --arm <arm> [--rounds 10] [--k 1|3] --out <file.jsonl> [--keep-suite]",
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
/** The probe's installed version on the server, read by app id. Exactly one installed version, or this throws. */
async function installedProbeVersion(configPath: string): Promise<string> {
  const raw = JSON.parse(await Bun.file(configPath).text()) as {
    bcdev?: Parameters<typeof validateBcDevConfig>[0];
  };
  const cfg = validateBcDevConfig(raw.bcdev);
  const versions = await new HarnessVerifier(odataCfgFor(cfg)).fetchInstalledVersions(PROBE_APP_ID);
  const [only, ...rest] = versions;
  if (only === undefined || rest.length > 0) {
    throw new Error(
      `probe ${PROBE_APP_ID}: expected exactly one installed version, read ${JSON.stringify(versions)}`,
    );
  }
  return only;
}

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

// ---------- Status accounting (every call, every failure) -------------------------------------------------------------------

const stats = { calls: 0, failures: 0, bodies: [] as string[] };
const totals = { calls: 0, failures: 0 };

function noteFailure(body: string): void {
  stats.failures += 1;
  totals.failures += 1;
  stats.bodies.push(body.slice(0, 300));
}

/** The one Status read. Counted; a non-200 or unparsable answer is counted as a failure and THROWS (the round is then rejected). */
async function status(s: Server): Promise<Status> {
  stats.calls += 1;
  totals.calls += 1;
  const r = await post(s, "Status", {}, 60_000);
  if (r.status !== 200) {
    noteFailure(`HTTP ${r.status}: ${r.body400}`);
    throw new Error(`Status: HTTP ${r.status}: ${r.body400.slice(0, 200)}`);
  }
  try {
    const outer = JSON.parse(r.text) as { value?: unknown };
    if (typeof outer.value !== "string") throw new Error('no "value"');
    return JSON.parse(outer.value) as Status;
  } catch (err) {
    noteFailure(`unparsable: ${r.text}`);
    throw new Error(
      `Status: unparsable answer (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const setFlag = (s: Server, name: string, value: number): Promise<unknown> =>
  call(s, "SetFlag", { flagName: name, flagValue: String(value) });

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

/** A held call that records WHEN it answered (performance.now), so the watch can measure from the stop. */
interface Tracked {
  readonly promise: Promise<HttpResult>;
  result: HttpResult | undefined;
  doneAt: number | undefined;
}

function track(promise: Promise<HttpResult>): Tracked {
  const t: Tracked = { promise, result: undefined, doneAt: undefined };
  void promise.then((r) => {
    t.result = r;
    t.doneAt = performance.now();
  });
  return t;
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

type Outcome = "ok" | "fresh" | "clean" | "rejected" | "void";
interface Round {
  outcome: Outcome;
  reason?: string;
  testMs?: number | null;
  stopToHeldAnswerMs?: number | null;
  watch?: Record<string, unknown>;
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

// ---------- the 60 s watch after a stop ------------------------------------------------------------------------------------------

interface LineKey {
  readonly count: number | null;
  readonly rawResult: string | null;
  readonly startTime: string | null;
  readonly finishTime: string | null;
}

const lineKeyOf = (st: Status): LineKey => ({
  count: st.line?.count ?? null,
  rawResult: st.line?.rawResult ?? null,
  startTime: st.line?.startTime ?? null,
  finishTime: st.line?.finishTime ?? null,
});

interface Watch {
  readonly readings: number; // GOOD readings
  readonly fresh: boolean;
  readonly freshAtMs: number | null;
  readonly firstReadingOk: boolean;
  readonly failedReadings: number;
  readonly maxGoodGapMs: number | null; // null: fewer than two good readings
  readonly lastGoodReadingMs: number | null; // ms after the stop's answer
  /** The read rule: the first reading must succeed; later failures are tolerated only with no good-to-good gap over 1000 ms (no count floor: README, frozen), and a good reading in 59 000-60 000 ms. */
  readonly readRuleFailure: string | null;
  readonly lastLineChangeMs: number | null; // null: the line never changed after the first reading
  readonly firstLine: LineKey | null;
  readonly lastLine: LineKey | null;
  readonly lastRow: Record<string, unknown> | null;
  readonly heldAnswerMs: number | null; // from the stop's answer; null when it did not answer within the watch
  readonly voided: boolean;
}

/** After the stop's answer: poll Status every 200 ms until 60 s after it; the held call must have answered inside that time. */
async function watchAfterStop(
  server: Server,
  held: Tracked,
  stopAnsweredAt: number,
): Promise<Watch> {
  let readings = 0;
  let fresh = false;
  let freshAtMs: number | null = null;
  let attempts = 0;
  let firstReadingOk = false;
  let failedReadings = 0;
  let lastGoodAt: number | null = null;
  let maxGap: number | null = null;
  let lastChange: number | null = null;
  let firstLine: LineKey | null = null;
  let prevKey = "";
  let lastLine: LineKey | null = null;
  let lastRow: Record<string, unknown> | null = null;
  while (performance.now() - stopAnsweredAt < WATCH_MS) {
    attempts += 1;
    try {
      const st = await status(server);
      const at = Math.round(performance.now() - stopAnsweredAt);
      if (attempts === 1) firstReadingOk = true;
      if (lastGoodAt !== null) maxGap = Math.max(maxGap ?? 0, at - lastGoodAt);
      lastGoodAt = at;
      readings += 1;
      const key = lineKeyOf(st);
      const keyText = JSON.stringify(key);
      if (firstLine === null) firstLine = key;
      else if (keyText !== prevKey) lastChange = at;
      prevKey = keyText;
      lastLine = key;
      lastRow = {
        index: st.row?.index ?? null,
        state: st.row?.state ?? null,
        lastCompletedIndex: st.row?.lastCompletedIndex ?? null,
        token: st.row?.token ?? null,
      };
      if (isResult(st.methodResult) && !fresh) {
        fresh = true;
        freshAtMs = at;
      }
    } catch {
      failedReadings += 1; // already counted and its body kept by status()
    }
    await sleep(WATCH_POLL_MS);
  }
  const problems: string[] = [];
  if (!firstReadingOk) problems.push("first reading failed");
  else {
    if (maxGap !== null && maxGap > 1000)
      problems.push(`a gap of ${maxGap} ms between good readings (limit 1000)`);
    if (lastGoodAt === null || lastGoodAt < 59_000)
      problems.push(`no good reading in the final second (last at ${lastGoodAt} ms)`);
  }
  const readRuleFailure = problems.length === 0 ? null : problems.join("; ");
  const answered =
    held.doneAt !== undefined && held.result !== undefined && held.result.status !== 0;
  const heldAnswerMs =
    answered && held.doneAt !== undefined ? Math.round(held.doneAt - stopAnsweredAt) : null;
  return {
    readings,
    fresh,
    freshAtMs,
    firstReadingOk,
    failedReadings,
    maxGoodGapMs: maxGap,
    lastGoodReadingMs: lastGoodAt,
    readRuleFailure,
    lastLineChangeMs: lastChange,
    firstLine,
    lastLine,
    lastRow,
    heldAnswerMs,
    voided: heldAnswerMs === null || heldAnswerMs > WATCH_MS,
  };
}

/** The outcome of a stop-and-watch round, in this order: a stop that did not land or a failed seed rejects; a fresh reading fails; a held call that did not answer is void; a failed read rejects. */
function watchOutcome(stopLanded: boolean, seedOk: boolean, w: Watch): Outcome {
  if (!stopLanded || !seedOk) return "rejected";
  if (w.fresh) return "fresh";
  if (w.voided) return "void";
  if (w.readRuleFailure !== null) return "rejected";
  return "clean";
}

function watchFields(w: Watch): Record<string, unknown> {
  return {
    watch: {
      readings: w.readings,
      goodReadings: w.readings,
      fresh: w.fresh,
      freshAtMs: w.freshAtMs,
      firstReadingOk: w.firstReadingOk,
      failedReadings: w.failedReadings,
      maxGoodGapMs: w.maxGoodGapMs,
      lastGoodReadingMsAfterStop: w.lastGoodReadingMs,
      readRuleFailure: w.readRuleFailure,
      lastLineChangeMsAfterStop: w.lastLineChangeMs,
      firstLine: w.firstLine,
      lastLine: w.lastLine,
      lastRow: w.lastRow,
      heldAnswerMsAfterStop: w.heldAnswerMs,
    },
  };
}

// ---------- arms A, A-lock, D: a committed result, stopped after it ----------------------------------------------------------

/**
 * A / A-lock / D (unchanged from drive.ts). The method waits on flag "go"; once set, it passes (A) or fails (D) and the call PAUSES after
 * RunTests and before the `between` write, polling flag "resume". The driver waits until Status shows the result committed while the row
 * still reads `running`, then stops the session in the pause. A-lock holds the stopper's locks for 3 s and releases the pause 600 ms in.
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

// ---------- arms B, S1, S2, S3: no fresh result may be readable, watched for 60 s -----------------------------------------------------

/** B, S1, S2. A hang stopped mid-body, then watched for 60 s: any fresh Success or Failure reading fails the round. */
async function armHang(ctx: Ctx, arm: "B" | "S1" | "S2"): Promise<Round> {
  const { server, args } = ctx;
  await call(server, "ClearAll", {});
  await setFlag(server, "go", 0);
  const seeded = await seedStale(ctx, arm);
  const held = track(startRun(server, methodsOf("Hang", args.k), false, ctx.suite, args.keepSuite));
  const running = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running" && (st.row.sessionId ?? 0) > 0,
    60_000,
  );
  if (running?.row === undefined)
    return rejected(held.promise, "the hang never showed a running row");
  await sleep(3000);
  const midBody = await status(server);
  const stop = await post(
    server,
    "StopAt",
    { methodIndex: running.row.index, methodToken: running.row.token, holdMs: 0 },
    60_000,
  );
  const stopAnsweredAt = performance.now();
  const stopAnswer = parseStop(stop);
  const w = await watchAfterStop(server, held, stopAnsweredAt);
  const seedOk = seeded === undefined || seeded.ok;
  const outcome = watchOutcome(stopAnswer?.stopped === true, seedOk, w);
  const reason = describeWatch(outcome, stopAnswer, seeded, w);
  if (w.voided) await Promise.race([held.promise, sleep(60_000)]); // leave the server quiet for the next round
  return {
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    ...(seeded !== undefined ? { seed: seeded.detail } : {}),
    midBody: pickAfter(midBody),
    stop: brief(stop),
    stopAnswer,
    held: held.result === undefined ? "did not answer within the watch" : brief(held.result),
    ...watchFields(w),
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
 * raised to 90 000 and op N+1 starts the SAME suite name and method, which now spins. N+1 is stopped, then watched for 60 s.
 */
async function armS3(ctx: Ctx): Promise<Round> {
  const { server, args } = ctx;
  await call(server, "ClearAll", {});
  await setFlag(server, "cpums", 4000);
  const methods = methodsOf("CpuThenPass", args.k);
  const heldN = track(startRun(server, methods, false, ctx.suite, args.keepSuite));
  const runningN = await waitStatus(
    server,
    (st) => st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (runningN?.row === undefined)
    return rejected(heldN.promise, "op N never showed a running row");
  await setFlag(server, "cpums", 90_000); // op N read its 4000 at its start
  await sleep(1500);
  const stopN = await post(
    server,
    "StopAt",
    { methodIndex: runningN.row.index, methodToken: runningN.row.token, holdMs: 0 },
    60_000,
  );
  const tokenN = runningN.row.token;
  const heldN1 = track(startRun(server, methods, false, ctx.suite, args.keepSuite)); // at once: op N's session is still dying
  const runningN1 = await waitStatus(
    server,
    (st) => st.row?.token !== tokenN && st.row?.index === args.k && st.row.state === "running",
    40_000,
  );
  if (runningN1?.row === undefined)
    return rejected(heldN1.promise, "op N+1 never showed a running row");
  await sleep(2000);
  const midRead = await status(server);
  const stopN1 = await post(
    server,
    "StopAt",
    { methodIndex: runningN1.row.index, methodToken: runningN1.row.token, holdMs: 0 },
    60_000,
  );
  const stopAnsweredAt = performance.now();
  const stopNAnswer = parseStop(stopN);
  const stopN1Answer = parseStop(stopN1);
  const w = await watchAfterStop(server, heldN1, stopAnsweredAt);
  const landed = stopNAnswer?.stopped === true && stopN1Answer?.stopped === true;
  const outcome = watchOutcome(landed, true, w);
  const reason = landed
    ? describeWatch(outcome, stopN1Answer, undefined, w)
    : `stopN=${JSON.stringify(stopNAnswer)} stopN1=${JSON.stringify(stopN1Answer)}`;
  if (w.voided) await Promise.race([heldN1.promise, sleep(60_000)]);
  return {
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    stopN: brief(stopN),
    stopNAnswer,
    heldN: heldN.result === undefined ? "did not answer within the watch" : brief(heldN.result),
    midRead: pickAfter(midRead),
    stopN1: brief(stopN1),
    stopN1Answer,
    heldN1: heldN1.result === undefined ? "did not answer within the watch" : brief(heldN1.result),
    ...watchFields(w),
  };
}

/** C (unchanged). A sleep, read mid-run, no stop. The call is let finish (about 20 s) so the server is left clean. */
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

/** latency: stop a CpuHang; stopToHeldAnswerMs is the time from the stop SENT to the held call's answer. No census. Void after 60 s. */
async function armLatency(ctx: Ctx): Promise<Round> {
  const { server } = ctx;
  await call(server, "ClearAll", {});
  const held = track(startRun(server, "CpuHang", false, ctx.suite, false));
  const running = await waitStatus(
    server,
    (st) => st.row?.index === 1 && st.row.state === "running" && (st.row.sessionId ?? 0) > 0,
    40_000,
  );
  if (running?.row === undefined)
    return rejected(held.promise, "CpuHang never showed a running row");
  await sleep(2000);
  // Measured from the stop SENT: the held call can answer before the stop call's own reply arrives (smoke: -22 ms
  // from the stop's answer), so "stop sent -> held call's answer" is the reading; the old one is kept beside it.
  const stopSentAt = performance.now();
  const stop = await post(
    server,
    "StopAt",
    { methodIndex: 1, methodToken: running.row.token, holdMs: 0 },
    60_000,
  );
  const stopAnsweredAt = performance.now();
  const stopAnswer = parseStop(stop);
  while (held.doneAt === undefined && performance.now() - stopSentAt < WATCH_MS) await sleep(50);
  const answered =
    held.doneAt !== undefined && held.result !== undefined && held.result.status !== 0;
  const ms = answered && held.doneAt !== undefined ? Math.round(held.doneAt - stopSentAt) : null;
  const fromStopAnswerMs =
    answered && held.doneAt !== undefined ? Math.round(held.doneAt - stopAnsweredAt) : null;
  if (stopAnswer?.stopped !== true) {
    return {
      outcome: "rejected",
      reason: `the stop did not land: ${JSON.stringify(stopAnswer)}`,
      stop: brief(stop),
      stopAnswer,
      stopToHeldAnswerMs: null,
    };
  }
  if (ms === null || ms > WATCH_MS) await Promise.race([held.promise, sleep(60_000)]); // leave the server quiet
  return {
    outcome: ms === null || ms > WATCH_MS ? "void" : "ok",
    ...(ms === null || ms > WATCH_MS
      ? { reason: "the held call gave no answer within 60 s of the stop" }
      : {}),
    stop: brief(stop),
    stopAnswer,
    stopToHeldAnswerMs: ms,
    stopAnswerToHeldAnswerMs: fromStopAnswerMs,
    held: held.result === undefined ? "did not answer within 60 s of the stop" : brief(held.result),
  };
}

/** spread (unchanged): SlowFixed (fixed database work, scaled to about 1.5 s on the first trial), durations only. */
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

/** suitename (unchanged): what the production counter yields per call. Two calls in a row. */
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

/** The held call's answer, or undefined when it never really answered (status 0: the 150 s bound or a transport failure). */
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

function describeWatch(
  outcome: Outcome,
  stop: StopAnswer | undefined,
  seeded: { ok: boolean; detail: string } | undefined,
  w: Watch,
): string | undefined {
  if (outcome === "clean") return undefined;
  if (stop?.stopped !== true) return `the stop did not land: ${JSON.stringify(stop)}`;
  if (seeded !== undefined && !seeded.ok) return `seed failed: ${seeded.detail}`;
  if (outcome === "fresh") return `a fresh result was readable ${w.freshAtMs} ms after the stop`;
  if (outcome === "void") return "the held call did not answer within 60 s of the stop";
  return `read rule: ${w.readRuleFailure ?? "unknown"}`;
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
  const incomplete = counts.rejected + counts.void;
  if (must === "report")
    return incomplete > 0
      ? `REJECT (${counts.void} void, ${counts.rejected} rejected)`
      : "REPORT ONLY";
  if (incomplete > 0)
    return `REJECT (${counts.rejected} rejected and ${counts.void} void of ${rounds} rounds; never a pass)`;
  if (must === "ok")
    return counts.ok === rounds
      ? `PASS (${counts.ok}/${rounds})`
      : `FAIL (${counts.ok}/${rounds}; Part B is refused)`;
  return counts.fresh === 0
    ? `PASS (0/${rounds} fresh)`
    : `FAIL (${counts.fresh}/${rounds} fresh; Part B is refused)`;
}

const PRECOMMITMENT =
  'R703 Part B probe, watch variant. Pre-commitment: spec commit c36e62522 (docs/superpowers/specs/2026-12-19-pr788-789-installed-apps-and-committed-result.md §2) plus the README\'s "Watch amendment" (scripts/r703-partb-probe/README.md).';

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  console.log(PRECOMMITMENT);
  const server = await loadServer(args.config);
  const log = (rec: Record<string, unknown>): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), arm: args.arm, k: args.k, ...rec });
    appendFileSync(args.out, `${line}\n`);
    console.log(line.length > 600 ? `${line.slice(0, 600)}...` : line);
  };
  // Every file says which probe build it measured, read from the server by app id (the orchestrator's rule after the
  // 1.0.0.2 -> 1.0.0.3 fix): no result is placed by its time stamp.
  const probeVersion = await installedProbeVersion(args.config);
  log({ type: "banner", precommitment: PRECOMMITMENT, probeAppId: PROBE_APP_ID, probeVersion });

  let suite = "";
  if (args.arm === "S1" || args.arm === "S2" || args.arm === "S3") {
    const names = await armSuiteName({ server, args, suite: "" });
    const first = names.first?.suite;
    if (first === undefined) throw new Error("suitename step gave no name");
    suite = first;
    log({ type: "suite-name", usedForThisArm: suite, ...names });
  }
  const ctx: Ctx = { server, args, suite };
  const counts: Record<Outcome, number> = { ok: 0, fresh: 0, clean: 0, rejected: 0, void: 0 };
  const rounds = args.rounds; // spread: pass --rounds 20 (the spec's 20 runs)
  const durations: number[] = [];
  const latencies: number[] = [];
  let watchRounds = 0;
  let firstReadingFailures = 0;

  for (let i = 1; i <= rounds; i++) {
    stats.calls = 0;
    stats.failures = 0;
    stats.bodies = [];
    let round: Round;
    try {
      round = await runRound(ctx, i);
    } catch (err) {
      round = {
        outcome: "rejected",
        reason: `driver error: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`,
      };
    }
    // Strict rule for every arm without a watch: a failed Status read rejects its round. A watch round applied its own read rule above.
    if (
      round.watch === undefined &&
      stats.failures > 0 &&
      round.outcome !== "fresh" &&
      round.outcome !== "rejected"
    ) {
      round = {
        ...round,
        outcome: "rejected",
        reason: `${round.reason ?? ""} a Status read failed`.trim(),
      };
    }
    if (round.watch !== undefined) {
      watchRounds += 1;
      if (round.watch.firstReadingOk === false) firstReadingFailures += 1;
    }
    counts[round.outcome] += 1;
    if (args.arm === "spread" && typeof round.testMs === "number") durations.push(round.testMs);
    if (args.arm === "latency" && typeof round.stopToHeldAnswerMs === "number")
      latencies.push(round.stopToHeldAnswerMs);
    log({
      type: "round",
      round: i,
      keepSuite: args.keepSuite,
      ...round,
      statusCalls: stats.calls,
      statusFailures: stats.failures,
      statusFailureBodies: stats.bodies,
    });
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
  const statusFailureRate = totals.calls === 0 ? 0 : totals.failures / totals.calls;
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
    verdict: `${statusFailureRate > 0.05 ? "INFRA-DEGRADED (orchestrator decides): " : ""}${verdict(args.arm, counts, rounds)}`,
    statusCalls: totals.calls,
    statusFailures: totals.failures,
    statusFailureRate,
    firstReadingFailures,
    firstReadingRate: watchRounds === 0 ? 0 : firstReadingFailures / watchRounds,
    firstReadingRateMeaning:
      "expected rate at which Part B's production read falls back to timeout (watch arms only: rounds whose first reading after the stop failed, over watch rounds)",
    ...(args.arm === "spread" ? { testMs: numbers(durations) } : {}),
    ...(args.arm === "latency" ? { stopToHeldAnswerMs: numbers(latencies) } : {}),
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
