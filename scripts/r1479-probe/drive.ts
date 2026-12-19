/**
 * R1479 probe driver: which session writes a stopped test's late result, and can it reach the next call's line?
 *
 *   bun scripts/r1479-probe/drive.ts --config <fixtures/.../lethal.config.bcN.json> --arm P0|P1|P2|P3|P4 --k 1|3
 *     --rounds N [--spin 4000] [--first-op 1] --out <file.jsonl>
 *
 * Arms (README.md has the pre-commitment): P0 control (no stop); P1 op N stopped, op N+1 same method stopped, watched;
 * P2 as P1 but op N+1 runs suite B (another method on the same line); P3 op N stopped, op N+1 runs 30 s unstopped;
 * P4 (k=3 only) op N stopped, op N+1's first method spins 25 s before Work runs, unstopped.
 * One JSON line per round, then one summary line. Talks to the one server the config names; never lists extensions;
 * never prints the login.
 */
import { appendFileSync } from "node:fs";
import { configuredOdataBaseUrl, validateBcDevConfig } from "../../packages/runner/src/cli";

type Arm = "P0" | "P1" | "P2" | "P3" | "P4";
const ARMS: readonly Arm[] = ["P0", "P1", "P2", "P3", "P4"];

interface Server {
  readonly baseUrl: string;
  readonly company: string;
  readonly tenant: string | undefined;
  readonly auth: string;
}

interface LineRow {
  readonly codeunit: number;
  readonly method: string;
  readonly lineNo: number;
  readonly result: string;
  readonly startTime: string;
  readonly finishTime: string;
  readonly message?: string;
  readonly stack?: string;
  readonly readAt: string;
}
interface ProgressRow {
  readonly opId: number;
  readonly index: number;
  readonly sessionId: number;
  readonly state: string;
  readonly startedAt: string;
  readonly betweenAt: string;
}
interface LinesAnswer {
  readonly lines: LineRow[];
  readonly progress: ProgressRow[];
  readonly readAt: string;
}
interface CallAnswer {
  readonly opId: number;
  readonly sessionId: number;
  readonly results: LineRow[];
  /** Single path only: production's own read, `Mgt.TestResultsToJSON(codeunit line)`, as text. */
  readonly testResultsJson?: string;
  readonly endedAt: string;
}

function args() {
  const argv = process.argv.slice(2);
  const get = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const config = get("config");
  const arm = get("arm") as Arm | undefined;
  const out = get("out");
  const k = Number(get("k") ?? "1");
  const rounds = Number(get("rounds") ?? "1");
  const spin = Number(get("spin") ?? "4000");
  const firstOp = Number(get("first-op") ?? "1");
  if (config === undefined || arm === undefined || out === undefined || !ARMS.includes(arm)) {
    throw new Error(
      `usage: drive.ts --config <path> --arm ${ARMS.join("|")} --k 1|3 --rounds N [--spin ms] [--first-op n] --out <file>`,
    );
  }
  if (k !== 1 && k !== 3) throw new Error("--k must be 1 or 3");
  if (arm === "P4" && k !== 3) throw new Error("P4 needs --k 3 (its first method holds Work back)");
  if (!Number.isInteger(rounds) || rounds < 1)
    throw new Error("--rounds must be a positive integer");
  if (!Number.isInteger(firstOp) || firstOp < 1)
    throw new Error("--first-op must be a positive integer");
  return { config, arm, out, k, rounds, spin, firstOp };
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

interface Http {
  readonly status: number; // 0: the request failed (reason in text)
  readonly ms: number;
  readonly text: string;
}

async function post(
  s: Server,
  action: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<Http> {
  const p = new URLSearchParams({ company: s.company });
  if (s.tenant !== undefined) p.set("tenant", s.tenant);
  const t0 = performance.now();
  try {
    const res = await fetch(`${s.baseUrl}/ODataV4/R1479Probe_${action}?${p.toString()}`, {
      method: "POST",
      headers: { authorization: s.auth, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, ms: Math.round(performance.now() - t0), text: await res.text() };
  } catch (err) {
    return {
      status: 0,
      ms: Math.round(performance.now() - t0),
      text: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

function unwrap<T>(action: string, r: Http): T {
  if (r.status !== 200) throw new Error(`${action}: HTTP ${r.status}: ${r.text.slice(0, 300)}`);
  const v = (JSON.parse(r.text) as { value?: unknown }).value;
  if (typeof v !== "string") throw new Error(`${action}: no value in ${r.text.slice(0, 200)}`);
  return JSON.parse(v) as T;
}

async function call<T>(
  s: Server,
  action: string,
  body: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<T> {
  return unwrap<T>(action, await post(s, action, body, timeoutMs));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until op `opId`'s progress row reads running at `index`; returns the client time it was seen. Bounded. */
async function waitRunning(
  s: Server,
  opId: number,
  index: number,
  boundMs: number,
): Promise<number> {
  const t0 = Date.now();
  while (Date.now() - t0 < boundMs) {
    const l = await call<LinesAnswer>(s, "Lines", {});
    const row = l.progress.find((p) => p.opId === opId);
    if (row !== undefined && row.state === "running" && row.index === index) return Date.now();
    await sleep(100);
  }
  throw new Error(`op ${opId} never read running at index ${index} within ${boundMs} ms`);
}

/** MARK op=.. sid=.. m=.. ms=.. t=.. parsed, or undefined for any other text (BC's stop text, a runner error). */
function parseMark(
  msg: string | undefined,
): { op: number; sid: number; m: string; ms: number; t: string } | undefined {
  if (msg === undefined) return undefined;
  const x = /MARK op=(\d+) sid=(-?\d+) m=(\S+) ms=(\d+) t=(\S+)/.exec(msg);
  if (x === null) return undefined;
  const [, op, sid, m, ms, t] = x;
  if (
    op === undefined ||
    sid === undefined ||
    m === undefined ||
    ms === undefined ||
    t === undefined
  )
    return undefined;
  return { op: Number(op), sid: Number(sid), m, ms: Number(ms), t };
}

async function setFlags(s: Server, flags: Record<string, number>): Promise<Record<string, string>> {
  const at: Record<string, string> = {};
  for (const [name, value] of Object.entries(flags)) {
    at[name] = (
      await call<{ setAt: string }>(s, "SetFlag", { flagName: name, flagValue: value })
    ).setAt;
  }
  return at;
}

function methodsFor(suite: "A" | "B", k: number): string {
  const all = suite === "A" ? ["Q1", "Q2", "Work"] : ["R1", "R2", "Other"];
  return (k === 1 ? all.slice(2) : all).join(",");
}

/** The answer of op N+1's own call: each line it read must carry ITS OWN marker (op tag and session id). */
function ownCheck(ans: CallAnswer): { foreign: number; rows: unknown[] } {
  let foreign = 0;
  const rows = ans.results.map((r) => {
    const mk = parseMark(r.message);
    const own = mk !== undefined && mk.op === ans.opId && mk.sid === ans.sessionId;
    if (!own) foreign++;
    return {
      method: r.method,
      lineNo: r.lineNo,
      result: r.result,
      own,
      mark: mk ?? null,
      message: r.message ?? null,
      start: r.startTime,
      finish: r.finishTime,
      readAt: r.readAt,
    };
  });
  // Single path: production's own answer (TestResultsToJSON) may carry every function line of the codeunit. The probe's
  // methods never pass, so any Success, or any message that is not this call's own MARK, is foreign (README rule 2).
  const prod: unknown[] = [];
  if (ans.testResultsJson !== undefined) {
    const parsed = JSON.parse(ans.testResultsJson) as {
      testResults?: { method?: string; result?: number; message?: string }[];
    };
    for (const t of parsed.testResults ?? []) {
      const mk = parseMark(t.message);
      const ownMark = mk !== undefined && mk.op === ans.opId && mk.sid === ans.sessionId;
      const isForeign = t.result === 2 || (t.message !== undefined && t.message !== "" && !ownMark);
      if (isForeign) foreign++;
      prod.push({
        method: t.method ?? null,
        result: t.result ?? null,
        foreign: isForeign,
        mark: mk ?? null,
        message: t.message ?? null,
      });
    }
  }
  return { foreign, rows, ...(ans.testResultsJson !== undefined ? { production: prod } : {}) };
}

async function round(
  s: Server,
  arm: Arm,
  k: number,
  spin: number,
  opN: number,
): Promise<Record<string, unknown>> {
  const opM = opN + 1;
  const ev: Record<string, unknown> = { arm, k, opN, opM, startedAt: new Date().toISOString() };
  const suiteM: "A" | "B" = arm === "P2" ? "B" : "A";

  // op N
  ev.flagsN = await setFlags(s, {
    op: opN,
    ms: arm === "P0" ? 1000 : arm === "P3" ? spin : 4000,
    q1ms: 0,
    q2ms: 0,
  });
  const callN = post(
    s,
    "RunCall",
    { suiteLetter: "A", methodsCsv: methodsFor("A", k), opId: opN },
    200_000,
  );
  if (arm === "P0") {
    const r = await callN;
    ev.callN = {
      status: r.status,
      ms: r.ms,
      own: r.status === 200 ? ownCheck(unwrap<CallAnswer>("RunCall", r)) : r.text.slice(0, 300),
    };
  } else {
    await waitRunning(s, opN, k, 60_000);
    await sleep(1500);
    ev.stopN = await call(s, "StopOp", { opId: opN, methodIndex: k });
    ev.stopNClient = new Date().toISOString();
  }

  // op N+1, started at once
  const flagsM: Record<string, number> = { op: opM, ms: 1000, q1ms: 0, q2ms: 0 };
  if (arm === "P1" || arm === "P2") flagsM.ms = 90_000;
  if (arm === "P3") flagsM.ms = 30_000;
  if (arm === "P4") Object.assign(flagsM, { q1ms: 25_000, ms: 5_000 });
  ev.flagsM = await setFlags(s, flagsM);
  const callM = post(
    s,
    "RunCall",
    { suiteLetter: suiteM, methodsCsv: methodsFor(suiteM, k), opId: opM },
    200_000,
  );

  if (arm === "P1" || arm === "P2") {
    await waitRunning(s, opM, k, 60_000);
    await sleep(2500);
    ev.stopM = await call(s, "StopOp", { opId: opM, methodIndex: k });
    ev.stopMClient = new Date().toISOString();
  } else {
    const r = await callM;
    ev.callM = { status: r.status, ms: r.ms };
    if (r.status === 200) {
      const own = ownCheck(unwrap<CallAnswer>("RunCall", r));
      ev.ownM = own;
    } else ev.callMText = r.text.slice(0, 300);
  }

  // The watch: 60 s of Lines readings; every change of any line's (result, message) is logged with its time.
  const seen = new Map<number, string>();
  const changes: unknown[] = [];
  let good = 0;
  let failed = 0;
  let maxGap = 0;
  let last = Date.now();
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000) {
    const r = await post(s, "Lines", {}, 15_000);
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    if (r.status !== 200) {
      failed++;
      continue;
    }
    good++;
    const l = unwrap<LinesAnswer>("Lines", r);
    for (const line of l.lines) {
      const key = `${line.result}|${line.finishTime}|${line.message ?? ""}`;
      if (seen.get(line.lineNo) !== key) {
        seen.set(line.lineNo, key);
        const mk = parseMark(line.message);
        changes.push({
          atMs: now - t0,
          readAt: line.readAt,
          lineNo: line.lineNo,
          method: line.method,
          result: line.result,
          start: line.startTime,
          finish: line.finishTime,
          mark: mk ?? null,
          message: line.message ?? null,
          stack: line.stack ?? null,
        });
      }
    }
    ev.progress = l.progress.filter((p) => p.opId === opN || p.opId === opM);
    await sleep(250);
  }
  ev.watch = { good, failed, maxGapMs: maxGap, changes };

  // The held calls' own ends (their HTTP answers), for the record.
  const [rn, rm] = await Promise.all([callN, callM]);
  ev.callNEnd = { status: rn.status, ms: rn.ms, text: rn.text.slice(0, 300) };
  ev.callMEnd = { status: rm.status, ms: rm.ms, text: rm.text.slice(0, 300) };

  // Classification. FOREIGN on op N+1's own read (P0, P3, P4) = production exposed. In the watch, a mark of op N on
  // any line after op N+1 rebuilt the suite = H1 (the previous op's session wrote it).
  const workMethod = suiteM === "A" ? "Work" : "Other";
  const marks = changes as {
    method: string;
    mark: { op: number; sid: number } | null;
    message: string | null;
  }[];
  ev.lateFromN = marks.some((c) => c.mark !== null && c.mark.op === opN);
  // H2 is only a question where op N+1 was STOPPED (P1, P2); elsewhere its own finished mark is expected.
  ev.lateFromM =
    (arm === "P1" || arm === "P2") &&
    marks.some((c) => c.method === workMethod && c.mark !== null && c.mark.op === opM);
  ev.nonMarkFailure = marks.some((c) => c.mark === null && c.message !== null);
  ev.ownForeign = (ev.ownM as { foreign: number } | undefined)?.foreign ?? null;
  return ev;
}

async function main(): Promise<void> {
  const a = args();
  const s = await loadServer(a.config);
  // Banner: the installed probe as the app itself reports it (by its own module info), so no result is placed by time.
  const version = await call<Record<string, unknown>>(s, "Version", {});
  appendFileSync(
    a.out,
    `${JSON.stringify({ banner: true, at: new Date().toISOString(), ...version, ...a, config: undefined })}\n`,
  );
  console.log(`[r1479 probe] ${JSON.stringify(version)}`);
  await call(s, "ClearAll", {});
  const tally = {
    rounds: 0,
    errors: 0,
    lateFromN: 0,
    lateFromM: 0,
    nonMarkFailure: 0,
    ownForeign: 0,
  };
  for (let i = 0; i < a.rounds; i++) {
    const opN = a.firstOp + 2 * i;
    let ev: Record<string, unknown>;
    try {
      ev = await round(s, a.arm, a.k, a.spin, opN);
    } catch (err) {
      ev = { arm: a.arm, k: a.k, opN, error: err instanceof Error ? err.message : String(err) };
      tally.errors++;
    }
    tally.rounds++;
    if (ev.lateFromN === true) tally.lateFromN++;
    if (ev.lateFromM === true) tally.lateFromM++;
    if (ev.nonMarkFailure === true) tally.nonMarkFailure++;
    if (typeof ev.ownForeign === "number" && ev.ownForeign > 0) tally.ownForeign++;
    appendFileSync(a.out, `${JSON.stringify(ev)}\n`);
    console.log(
      `${a.arm} k=${a.k} round ${i + 1}: lateFromN=${String(ev.lateFromN)} lateFromM=${String(ev.lateFromM)} ownForeign=${String(ev.ownForeign)}${ev.error !== undefined ? ` ERROR ${String(ev.error)}` : ""}`,
    );
  }
  appendFileSync(
    a.out,
    `${JSON.stringify({ summary: true, arm: a.arm, k: a.k, spin: a.spin, ...tally })}\n`,
  );
  console.log(JSON.stringify({ summary: true, arm: a.arm, k: a.k, spin: a.spin, ...tally }));
}

await main();
