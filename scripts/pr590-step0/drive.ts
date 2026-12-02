/**
 * PR-590 step 0 (PR-585 spec §8 step 0, §3.1, §5): measure control 1.0.0.33's RunMany per-method coverage and its
 * 960 s runway on a bc server, through LethAL's own transport (`RunMutantTransport`, `LeaseClient`), every call with
 * mutantId "" (nothing active). The probe apps are the R1290 probe (`scripts/r1290-probe`, plain build) and the
 * registrar beside this file, which registers an invented artifact for the probe app and carries three 240 s tests.
 *
 *   bun scripts/pr590-step0/drive.ts --server bc1|bc2|bc3 --out <dir> [--skip-long | --long-only]
 *
 * Run from the worktree root while `kraken coord holder <server>` names lane preproc, with the three apps published.
 * It REFUSES (exit 2) otherwise. The login is read in-process from the secret file and never printed.
 *
 * Parts, in order, under ONE control-app lease (ttl 15 s, renewed every 5 s; every renew's answer is logged):
 *   cold     one RunMutantWithCoverage call per probe test (the cold, single-call lines);
 *   sentinel one RunMutantManyWithCoverage call of the first 3 tests (each must carry its sentinel);
 *   warm     interleaved: coverage call of all tests, plain call, coverage call, plain call (warm lines, overhead);
 *   long     one coverage call of the three 135 s tests at a 450 s ceiling (spec revision 4: about 405 s, under BC's
 *            480 s OData limit; answered, 0 locked renews). Registrar 1.0.0.0's 3 x 240 s at 900 s was cut by BC.
 * Writes <out>/step0.json and <out>/renews.ndjson; logs to <out>/drive.log. Asserts nothing: the reading is done
 * from the JSON (`summary` holds the per-test line comparison, the overhead and the long call's renew streaks).
 * It STOPS at the first answer that is not a verdict set (a lost reply can leave an op in flight; the release is then
 * refused and the run claim lapses by itself). Afterwards unpublish the registrar BEFORE any control-app change (it
 * depends on LethAL Control), then the probe tests and the probe app. The registry row it wrote stays (keyed by the
 * probe app id; harmless).
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestMethodRef } from "../../packages/runner/src/backend";
import { HarnessVerifier } from "../../packages/runner/src/harness";
import { type Lease, LeaseClient } from "../../packages/runner/src/lease";
import {
  type FencedCoverageRow,
  type RunMutantManyResult,
  RunMutantTransport,
} from "../../packages/runner/src/run-mutant-transport";
import { COMPANY, HOST, SERVERS, type ServerName } from "../bc-app-content.ts";
import { errText, readSecretFile } from "../bc-linux-setup.ts";

const REPO = join(import.meta.dir, "..", "..");
const PROBE_APP = "3f2a9c61-7b1e-4d0a-9c55-12a8e0b4d290";
const ARTIFACT = "590c0de0590c0de0590c0de0590c0de0";
const FILTER = "91500..91549";
const TTL_S = 15;
const BEAT_MS = 5_000;
// Spec revision 4: the prune's ceiling; ceiling + grace = BC's default 480 s OData limit (R1296).
const CEILING_MS = 450_000;
const GRACE_MS = 30_000;
const PROBE_BUDGET_MS = 120_000;
// 3 x 135 s fits: method 3 starts near 270 s, and 270 + 140 + 30 <= 450. (150 s capped at 270.1 + 150 + 30 = 450.1 s,
// measured on bc2.)
const LONG_BUDGET_MS = 140_000;
const MIN_CONTROL = "1.0.0.34";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

/** The probe's test refs, read from its AL: `[Test]` then `procedure Name(` per codeunit, in source order. */
function probeTests(): TestMethodRef[] {
  const refs: TestMethodRef[] = [];
  for (const [file, id, name] of [
    ["ProbeKindsTests.Codeunit.al", 91550, "R1290 Probe Tests"],
    ["ProbeKinds2Tests.Codeunit.al", 91551, "R1290 Probe Tests 2"],
  ] as const) {
    const src = readFileSync(join(REPO, "scripts", "r1290-probe", "tests", "src", file), "utf8");
    for (const m of src.matchAll(/\[Test\]\s*\n\s*procedure (\w+)\(/g))
      refs.push({ codeunitId: id, codeunitName: name, method: m[1] ?? "" });
  }
  if (refs.length === 0) throw new Error("no probe tests parsed");
  return refs;
}

const LONG: TestMethodRef[] = ["Long1", "Long2", "Long3"].map((method) => ({
  codeunitId: 93911,
  codeunitName: "PR590 Step0 Long Tests",
  method,
}));

const key = (t: TestMethodRef) => `${t.codeunitId}.${t.method}`;
/** Hit lines of the probe app's own objects, as `objectId:lineNo`, sorted. */
const lines = (rows: readonly FencedCoverageRow[]) =>
  [...new Set(rows.filter((r) => r.hits > 0).map((r) => `${r.objectId}:${r.lineNo}`))].sort();

function versionAtLeast(have: string, want: string): boolean {
  const a = have.split(".").map(Number);
  const b = want.split(".").map(Number);
  for (let i = 0; i < 4; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

async function main(): Promise<number> {
  const server = arg("--server") as ServerName | undefined;
  const out = arg("--out");
  if (server === undefined || !["bc1", "bc2", "bc3"].includes(server) || out === undefined) {
    console.error("REFUSED: usage --server bc1|bc2|bc3 --out <dir> [--skip-long]");
    return 2;
  }
  const h = Bun.spawnSync(["kraken", "coord", "holder", server]);
  const holder = JSON.parse(h.stdout.toString().trim() || "null") as { lane?: unknown } | null;
  if (h.exitCode !== 0 || holder === null || holder.lane !== "preproc") {
    console.error(`REFUSED: ${server} is not held by lane preproc`);
    return 2;
  }
  mkdirSync(out, { recursive: true });
  const LOG = join(out, "drive.log");
  const RENEWS = join(out, "renews.ndjson");
  const log = (s: string) => {
    const line = `${new Date().toISOString()} ${s}`;
    console.log(line);
    appendFileSync(LOG, `${line}\n`);
  };
  const login = readSecretFile();
  const odata = {
    baseUrl: `${HOST}:${SERVERS[server].odata}/BC`,
    apiBaseUrl: `${HOST}:${SERVERS[server].api}/BC`,
    company: COMPANY,
    username: login.user,
    password: login.password,
    tenant: "default",
  };
  const harness = new HarnessVerifier(odata);
  const control = await harness.fetchControlVersion();
  log(`server ${server}, LethAL Control ${control}`);
  if (!versionAtLeast(control, MIN_CONTROL)) {
    console.error(`REFUSED: LethAL Control ${control} is older than ${MIN_CONTROL}`);
    return 2;
  }
  const info = await harness.verify();
  const leases = new LeaseClient(odata);
  const got = await leases.acquire(
    "pr590-step0 (lane preproc)",
    TTL_S,
    crypto.randomUUID(),
    info.serverGeneration,
  );
  if (!got.granted) {
    console.error(`control-app lease refused: ${JSON.stringify(got)}`);
    return 1;
  }
  const lease: Lease = got.lease;
  const tuple = {
    epoch: lease.epoch,
    token: lease.token,
    serverGeneration: lease.serverGeneration,
  };
  log(`control-app lease epoch ${lease.epoch}, lastCompletedOpSeq ${lease.lastCompletedOpSeq}`);
  let stopBeats = false;
  const beats = (async () => {
    while (!stopBeats) {
      const t0 = performance.now();
      let row: Record<string, unknown>;
      try {
        const r = await leases.renew(tuple, TTL_S);
        row = { at: Date.now(), ms: Math.round(performance.now() - t0), ...r };
      } catch (err) {
        row = { at: Date.now(), error: errText(err) };
      }
      appendFileSync(RENEWS, `${JSON.stringify(row)}\n`);
      await Bun.sleep(BEAT_MS);
    }
  })();

  let opSeq = lease.lastCompletedOpSeq;
  const t = new RunMutantTransport(odata, PROBE_APP, ARTIFACT);
  const tests = probeTests();
  const doc: Record<string, unknown> = { server, control, tests: tests.length };
  const many = async (part: string, refs: TestMethodRef[], budgetMs: number, coverage: boolean) => {
    opSeq += 1;
    const dispatchedAt = Date.now();
    const r: RunMutantManyResult = await t.runMany({
      mutantId: "",
      attemptId: `pr590-${part}-${opSeq}`,
      lease: { ...tuple, opSeq },
      methods: refs.map((ref) => ({ ref, budgetMs })),
      requestCeilingMs: CEILING_MS,
      stopGraceMs: GRACE_MS,
      stopHungSessions: false,
      ...(coverage ? { coverageObjectIdFilter: FILTER } : {}),
    });
    const answeredAt = Date.now();
    log(
      `${part}: ${r.kind === "verdicts" ? `${r.endedBy} ${r.ranCount}/${refs.length}, elapsedMs ${r.elapsedMs}` : `call ${r.verdict.outcome} ${r.cause ?? ""} ${r.verdict.failureMessage ?? ""}`}`,
    );
    if (r.kind !== "verdicts") {
      doc[`stoppedAt-${part}`] = r;
      throw new Error(`${part}: not a verdict set; stopping (review M3)`);
    }
    return { r, dispatchedAt, answeredAt };
  };

  let code = 0;
  try {
    // --long-only: the long call alone (after R1295's fix; the other parts already measured)
    const longOnly = process.argv.includes("--long-only");
    if (!longOnly) {
      // cold: one single-method coverage call per test
      const cold: Record<string, unknown>[] = [];
      for (const ref of tests) {
        opSeq += 1;
        const r = await t.runWithCoverage({
          ref,
          mutantId: "",
          attemptId: `pr590-cold-${opSeq}`,
          timeoutMs: PROBE_BUDGET_MS,
          lease: { ...tuple, opSeq },
          coverageObjectIdFilter: FILTER,
        });
        cold.push({
          test: key(ref),
          outcome: r.verdict.outcome,
          durationMs: r.verdict.measuredDurationMs ?? r.verdict.durationMs,
          testRunsBefore: r.verdict.testRunsBefore,
          lines: lines(r.coverageRows ?? []),
        });
        if (r.verdict.operation !== undefined)
          throw new Error(
            `cold ${key(ref)}: operation ${r.verdict.operation}; stopping (review M3)`,
          );
      }
      log(`cold: ${cold.length} calls, ${cold.filter((c) => c.outcome === "pass").length} pass`);
      doc.cold = cold;

      const sentinel = await many("sentinel", tests.slice(0, 3), PROBE_BUDGET_MS, true);
      doc.sentinel = sentinel.r;

      const warm: { coverage: boolean; r: RunMutantManyResult }[] = [];
      for (const coverage of [true, false, true, false])
        warm.push({
          coverage,
          r: (await many(coverage ? "warm-cov" : "warm-plain", tests, PROBE_BUDGET_MS, coverage)).r,
        });
      doc.warm = warm;
    }

    if (longOnly || !process.argv.includes("--skip-long")) {
      const long = await many("long", LONG, LONG_BUDGET_MS, true);
      doc.long = { ...long, r: long.r };
    }
  } catch (err) {
    log(`FAILED: ${errText(err)}`);
    doc.error = errText(err);
    code = 1;
  } finally {
    stopBeats = true;
    await beats;
    try {
      doc.release = await leases.release(tuple);
    } catch (err) {
      doc.release = { error: errText(err) };
    }
    log(`release ${JSON.stringify(doc.release)}`);
  }
  doc.summary = summarize(doc, tests, RENEWS);
  writeFileSync(join(out, "step0.json"), `${JSON.stringify(doc, null, 2)}\n`);
  log(`summary ${JSON.stringify(doc.summary)}`);
  return code;
}

/** Per test: cold lines vs each warm coverage call's lines; overhead; the long call's renew streaks. */
function summarize(doc: Record<string, unknown>, tests: TestMethodRef[], renewsPath: string) {
  const cold = new Map(
    ((doc.cold as { test: string; lines: string[] }[] | undefined) ?? []).map((c) => [
      c.test,
      c.lines,
    ]),
  );
  const warm = (doc.warm as { coverage: boolean; r: RunMutantManyResult }[] | undefined) ?? [];
  const diffs: Record<string, unknown>[] = [];
  let compared = 0;
  for (const [n, w] of warm.entries()) {
    if (!w.coverage || w.r.kind !== "verdicts" || w.r.coverage === undefined) continue;
    for (const [i, v] of w.r.verdicts.entries()) {
      const k = key(v.ref);
      const c = cold.get(k);
      const wl = lines(w.r.coverage[i] ?? []);
      compared += 1;
      if (c === undefined || c.join() !== wl.join())
        diffs.push({
          call: n,
          test: k,
          onlyCold: (c ?? []).filter((x) => !wl.includes(x)),
          onlyWarm: wl.filter((x) => !(c ?? []).includes(x)),
        });
    }
  }
  const perMethod = (cov: boolean) => {
    const m = new Map<string, number[]>();
    for (const w of warm)
      if (w.coverage === cov && w.r.kind === "verdicts")
        for (const v of w.r.verdicts)
          m.set(key(v.ref), [...(m.get(key(v.ref)) ?? []), v.measuredDurationMs ?? 0]);
    return m;
  };
  const cov = perMethod(true);
  const plain = perMethod(false);
  const sum = (m: Map<string, number[]>) => [...m.values()].flat().reduce((a, b) => a + b, 0);
  // review S2: the per-method durationMs leaves out Start's baseline scan and the row read, so the overhead the plan
  // is priced on comes from the calls' elapsedMs (coverage arm minus plain arm, per method run).
  const elapsedOf = (c: boolean) =>
    warm
      .filter((w) => w.coverage === c && w.r.kind === "verdicts")
      .map((w) =>
        w.r.kind === "verdicts" ? { e: w.r.elapsedMs ?? 0, n: w.r.ranCount } : { e: 0, n: 0 },
      );
  const covCalls = elapsedOf(true);
  const plainCalls = elapsedOf(false);
  const per = (xs: { e: number; n: number }[]) =>
    xs.reduce((a, x) => a + x.e, 0) /
    Math.max(
      1,
      xs.reduce((a, x) => a + x.n, 0),
    );
  const overhead = {
    methods: tests.length,
    covMsTotal: sum(cov),
    plainMsTotal: sum(plain),
    perMethodExtraMsFromElapsed:
      covCalls.length === 0 || plainCalls.length === 0 ? null : per(covCalls) - per(plainCalls),
    perMethodExtraMsInsideDuration:
      plain.size === 0
        ? null
        : (sum(cov) - sum(plain)) / Math.max(1, [...cov.values()].flat().length),
    elapsedMs: warm.map((w) => ({
      coverage: w.coverage,
      elapsedMs: w.r.kind === "verdicts" ? w.r.elapsedMs : null,
    })),
  };
  const long = doc.long as
    | { dispatchedAt: number; answeredAt: number; r: RunMutantManyResult }
    | undefined;
  let longReading: Record<string, unknown> | null = null;
  if (long !== undefined) {
    const renews = readFileSync(renewsPath, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map(
        (l) =>
          JSON.parse(l) as { at: number; renewed?: boolean; expiresAt?: string; error?: string },
      )
      .filter((r) => r.at > long.dispatchedAt + 1_000 && r.at < long.answeredAt - 1_000);
    longReading = {
      endedBy: long.r.kind === "verdicts" ? long.r.endedBy : long.r.verdict.outcome,
      elapsedMs: long.r.kind === "verdicts" ? long.r.elapsedMs : null,
      wallMs: long.answeredAt - long.dispatchedAt,
      renewsDuring: renews.length,
      notRenewed: renews.filter((r) => r.renewed !== true).length,
      distinctExpiresAt: [...new Set(renews.map((r) => r.expiresAt))],
    };
  }
  return { linesCompared: compared, lineDiffs: diffs, overhead, long: longReading };
}

process.exit(await main());
