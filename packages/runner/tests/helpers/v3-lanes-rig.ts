// R766 (b): a rig for the lane tests of AlRunnerV3Backend: the fakes of al-runner-v3-entries.test.ts
// (a scripted `serve` daemon that records each request with the tree and cwd it was started in, a
// fake one-shot v3, a fake alc), cut down to what the lane tests read. No coverage, no windows.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initParser } from "@lethal/engine";
import type { ServerProcessHandle, ServerSpawnFn } from "../../src/al-runner-server";
import { AlRunnerV3Backend, type V3LaneView } from "../../src/al-runner-v3-backend";
import { resourcesDigest } from "../../src/al-runner-v3-entries";
import type { ArtifactIo } from "../../src/artifact";
import type { RunOpts, TestMethodRef } from "../../src/backend";
import type { SpawnFn } from "../../src/publisher";
import { buildFakeAppWithEntries } from "./fake-app";

export const TARGET_ID = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";
export const SELECTOR_ID = 79199;
export const ECHO = 79198;
export const ARTIFACT = "0123456789abcdef0123456789abcdef";
export const CU = 79100;
export const OPTS: RunOpts = { coverage: "none", timeoutMs: 1000 };
export const TIMEOUT_1S = "Test exceeded 1s timeout.";
export const MUTANT_IDS = ["M0001", "M0002", "M0003", "M0004", "M0005", "M0006"];

export const ref = (method: string): TestMethodRef => ({
  codeunitId: CU,
  codeunitName: `Tests${CU}`,
  method,
});
/** PR-679: the second test codeunit's id, and its test refs. */
export const CU2 = CU + 1;
export const ref2 = (method: string): TestMethodRef => ({
  codeunitId: CU2,
  codeunitName: `Tests${CU2}`,
  method,
});
export const A = ref("A");
export const B = ref("B");
export const SUITE = [A, B];

const TARGET_AL = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
// The Sleep sits on line 5, so the §6 index is not empty and a pass under a mutant would open a window.
export const SLEEPER_AL = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        Sleep(600000);
        exit(X * 2);
    end;
}
`;
/** PR-250: the test codeunit with `methods` (default A and B). */
const testAlOf = (methods: readonly string[]) => `codeunit ${CU} "Tests${CU}"
{
    Subtype = Test;
${methods.map((m) => `\n    [Test]\n    procedure ${m}()\n    begin\n    end;\n`).join("")}}
`;

export interface FakeRow {
  method: string;
  status: "pass" | "fail" | "error";
  message?: string;
  notRun?: boolean;
  /** PR-739: the row's `clock` (PR-43: `cpu` with a stop makes a `cpuStop`). Absent: none sent. */
  clock?: string;
  /** R1429: the row's `durationMs` in a serve answer. Absent: a timeout text's seconds, else 0. */
  durationMs?: number;
}
const stopMsOf = (message: string | undefined): number => {
  const m = /^Test exceeded (\d+)s timeout\./.exec(message ?? "");
  return m?.[1] === undefined ? 0 : Number(m[1]) * 1000;
};
/** `daemon` is the daemon's index over the whole fake (every lane), `n` the request's index. */
export type RowsFn = (mutant: string, cu: number, daemon: number, n: number) => FakeRow[];
export const allPass: RowsFn = () => [
  { method: "A", status: "pass" },
  { method: "B", status: "pass" },
];
export const resourceFile = (active: string) =>
  join(active, "LethALResources", "active-mutant.txt");

class Chan implements AsyncIterable<Uint8Array> {
  private readonly q: Uint8Array[] = [];
  private readonly waiting: Array<(r: IteratorResult<Uint8Array>) => void> = [];
  private closed = false;
  push(line: string): void {
    if (this.closed) return;
    const v = new TextEncoder().encode(`${line}\n`);
    const w = this.waiting.shift();
    if (w !== undefined) w({ value: v, done: false });
    else this.q.push(v);
  }
  end(): void {
    this.closed = true;
    for (const w of this.waiting.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        const v = this.q.shift();
        if (v !== undefined) return Promise.resolve({ value: v, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiting.push(r));
      },
      return: async () => {
        this.end();
        return { value: undefined, done: true };
      },
    };
  }
}

export interface Req {
  readonly daemon: number;
  /** `sourcePaths[0]`: the tree this request names. */
  readonly active: string;
  readonly ids: string[];
  /** The mutant ids of the entries (echo entries leave out), in order. */
  readonly mutants: string[];
  /** PR-99 test 10: the request carried `runSelectedOnly: true` (PR-94). */
  readonly selectedOnly: boolean;
  /** PR-250: each entry's `excludeTests`, by entry id (absent: none). */
  readonly excludes: Record<string, readonly string[]>;
  /** PR-297: each non-echo entry's `test` (`Codeunit<n>.` whole, `Codeunit<n>.<Method>` one test alone). */
  readonly tests: string[];
  /** PR-250 (`honorExcludes`): excluded tests that RAN with their rows hidden (an unflagged request, R1094). */
  readonly hiddenRan: string[];
}

export interface ServeCtl {
  rows: RowsFn;
  /** The request (by index over every daemon) whose answer is an end of stream: a server error. */
  eofAt?: (n: number, req: Req) => boolean;
  /** PR-885: such an answer sends every line but the last (the summary) before its stream ends. Absent: no line. */
  eofBeforeSummary?: boolean;
  /** The echo answer for a mutant; default vouches for it. */
  echo?: (m: string, daemon: number, n: number) => FakeRow;
  /** PR-98: the fake child's pid for daemon `d`; absent (as in a real fake) unless a test asks. */
  pid?: (daemon: number) => number;
  /**
   * PR-250: leave out the rows of an entry's `excludeTests`, by prefix as v3 does (default: rows as `rows`
   * gives). With `runSelectedOnly` they do not run; without it they run hidden (`Req.hiddenRan`).
   */
  honorExcludes?: boolean;
  /**
   * PR-679: put `resourcesHash` on each entry summary. `correct` is the digest of the entry's own resources
   * (al-runner's recipe); return it, a wrong text, or `undefined` to leave the field out. Absent: `correct`,
   * as every build from 2dc353892 on answers (PR-885).
   */
  hash?: (entry: string, correct: string, request: number) => string | undefined;
  /** PR-865: rewrites a request's whole answer (its lines, in order) before it is sent. */
  answer?: (
    lines: readonly Record<string, unknown>[],
    body: Readonly<Record<string, unknown>>,
  ) => readonly Record<string, unknown>[];
  /** PR-918: the stderr lines a request prints (al-runner's `login start:` line), before its answer. */
  stderr?: (n: number, req: Req, daemon: number) => readonly string[];
  /** PR-907: awaited after the request is logged and before any of its rows is made (hold it, or fire a stop signal). */
  hold?: (n: number, req: Req) => Promise<void> | void;
  /**
   * PR-907: the whole answer (its lines) to a request WITHOUT entries (the carry walk's batch-shaped request).
   * Absent: such a request gets the empty summary, as before.
   */
  plain?: (
    body: Readonly<Record<string, unknown>>,
    active: string,
  ) => Promise<readonly Record<string, unknown>[]>;
}

export function fakeServe(ctl: ServeCtl) {
  const daemons: string[][] = [];
  const requests: Req[] = [];
  /** PR-256: each request's line as sent, by the index of `requests`. */
  const bodies: string[] = [];
  const closes: number[] = [];
  const cwds: (string | undefined)[] = [];
  /** PR-402: the environment each daemon was spawned with (the spawn options' `env`), by daemon index. */
  const envs: (Readonly<Record<string, string | undefined>> | undefined)[] = [];
  const spawn: ServerSpawnFn = (argv, opts) => {
    const daemon = daemons.length;
    daemons.push([...argv]);
    cwds.push(opts?.cwd);
    envs.push(opts?.env);
    const out = new Chan();
    const err = new Chan();
    let compiled = new Set<number>();
    out.push(JSON.stringify({ ready: true }));
    const handle: ServerProcessHandle = {
      ...(ctl.pid !== undefined ? { pid: ctl.pid(daemon) } : {}),
      stdout: out,
      stderr: err,
      kill: () => out.end(),
      write: (line) => {
        void (async () => {
          const body = JSON.parse(line) as Record<string, unknown>;
          if (body.command === "shutdown") {
            closes.push(daemon);
            out.push("{}");
            out.end();
            return;
          }
          const sources = body.sourcePaths as string[];
          const entries = (body.entries as Record<string, unknown>[] | undefined) ?? [];
          const n = requests.length;
          const mutants = entries
            .filter((e) => !String(e.id).endsWith("|echo"))
            .map((e) => String((e.resources as Record<string, string>)["active-mutant.txt"]));
          const req: Req = {
            daemon,
            active: sources[0] ?? "",
            ids: entries.map((e) => String(e.id)),
            mutants,
            selectedOnly: body.runSelectedOnly === true,
            excludes: Object.fromEntries(
              entries
                .filter((e) => Array.isArray(e.excludeTests))
                .map((e) => [String(e.id), (e.excludeTests as string[]).map(String)]),
            ),
            tests: entries
              .filter((e) => !String(e.id).endsWith("|echo"))
              .map((e) => String(e.test)),
            hiddenRan: [],
          };
          requests.push(req);
          bodies.push(line);
          await ctl.hold?.(n, req); // PR-907
          if (entries.length === 0 && ctl.plain !== undefined) {
            for (const l of await ctl.plain(body, req.active)) out.push(JSON.stringify(l));
            return;
          }
          // PR-256: upstream's stop (PR-257): with `stopAfterFirstFailure`, after the first failing row of a
          // `stopGroup`, that group's later tests do not run and answer the pinned skip row.
          const stop = body.stopAfterFirstFailure === true;
          const failedIn = new Map<string, string>();
          const stopped = (group: unknown, cu: number, r: FakeRow): FakeRow => {
            if (!stop || typeof group !== "string") return r;
            const f = failedIn.get(group);
            if (f !== undefined)
              return { method: r.method, status: "error", notRun: true, message: stopSkipText(f) };
            if (r.status === "fail" && r.notRun !== true)
              failedIn.set(group, `Codeunit${cu}.${r.method}`);
            return r;
          };
          const cuOf = (t: unknown) => Number(/^Codeunit(\d+)\./.exec(String(t))?.[1]);
          // PR-297: `Codeunit<n>.<Method>` selects that one test (an alone request); `Codeunit<n>.` the whole codeunit
          const methodOf = (t: unknown) => /^Codeunit\d+\.(.+)$/.exec(String(t))?.[1];
          const lines: Record<string, unknown>[] = [];
          const sums = { passed: 0, failed: 0, errors: 0, notRun: 0, total: 0 };
          const count = (rs: FakeRow[]) => {
            const c = {
              passed: rs.filter((r) => r.status === "pass" && r.notRun !== true).length,
              failed: rs.filter((r) => r.status === "fail" && r.notRun !== true).length,
              errors: rs.filter((r) => r.status === "error").length,
              notRun: rs.filter((r) => r.notRun === true).length,
              total: rs.length,
            };
            for (const k of Object.keys(sums) as (keyof typeof sums)[]) sums[k] += c[k];
            return c;
          };
          const testLine = (cu: number, r: FakeRow, entry: string) => ({
            type: "test",
            name: `Codeunit${cu}.${r.method}`,
            status: r.status,
            durationMs: r.durationMs ?? stopMsOf(r.message),
            ...(r.message !== undefined ? { message: r.message } : {}),
            ...(r.notRun === true ? { notRun: true } : {}),
            ...(r.clock !== undefined ? { clock: r.clock } : {}),
            entry,
          });
          // PR-865: upstream's `stopAfterTimeout`: after the first timeout row nothing runs, in this entry or a later one.
          let timedOut: string | undefined;
          const timeoutStopped = (cu: number, r: FakeRow): FakeRow => {
            if (body.stopAfterTimeout !== true) return r;
            if (timedOut !== undefined)
              return {
                method: r.method,
                status: "error",
                notRun: true,
                message: timeoutSkipText(timedOut),
              };
            if (/^Test exceeded \d+s timeout\.$/.test(r.message ?? ""))
              timedOut = `Codeunit${cu}.${r.method}`;
            return r;
          };
          const selected = new Set(entries.map((e) => cuOf(e.test)));
          const per: Record<string, unknown>[] = [];
          for (const e of entries) {
            const m = String((e.resources as Record<string, string>)["active-mutant.txt"]);
            const cu = cuOf(e.test);
            const rs: FakeRow[] =
              cu === ECHO
                ? [
                    ctl.echo?.(m, daemon, n) ?? {
                      method: "Echo",
                      status: "fail",
                      message: `LETHAL-ECHO:${m}:true`,
                    },
                  ]
                : ctl.rows(m, cu, daemon, n).filter((r) => {
                    const only = methodOf(e.test);
                    if (only !== undefined && r.method.toLowerCase() !== only.toLowerCase())
                      return false;
                    const name = `Codeunit${cu}.${r.method}`;
                    const out =
                      ctl.honorExcludes === true &&
                      (req.excludes[String(e.id)] ?? []).some((x) =>
                        name.toLowerCase().startsWith(x.toLowerCase()),
                      );
                    // R1094: unflagged, v3 still RUNS an excluded test and only hides its row
                    if (out && !req.selectedOnly) req.hiddenRan.push(name);
                    return !out;
                  });
            const neverRan = timedOut !== undefined; // PR-865: al-runner gives a skipped entry no hash
            const shown = rs.map((r) => timeoutStopped(cu, stopped(e.stopGroup, cu, r))); // PR-256, PR-865
            for (const r of shown) lines.push(testLine(cu, r, String(e.id)));
            const hash = neverRan
              ? undefined
              : (ctl.hash ?? ((_entry: string, correct: string) => correct))(
                  String(e.id),
                  resourcesDigest(e.resources as Record<string, string>),
                  n,
                );
            per.push({
              type: "entrySummary",
              entry: e.id,
              ...count(shown),
              ...(hash !== undefined ? { resourcesHash: hash } : {}),
            });
          }
          lines.push(...per);
          const cached = [...selected].every((c) => compiled.has(c));
          if (!cached) compiled = selected;
          lines.push({ type: "summary", cached, exitCode: 0, ...sums });
          for (const l of ctl.stderr?.(n, req, daemon) ?? []) err.push(l); // PR-918: before the answer, as al-runner's are
          if (ctl.eofAt?.(n, req) === true) {
            if (ctl.eofBeforeSummary === true)
              for (const l of lines.slice(0, -1)) out.push(JSON.stringify(l));
            out.end();
            return;
          }
          for (const l of ctl.answer?.(lines, body) ?? lines) out.push(JSON.stringify(l));
        })();
      },
    };
    return handle;
  };
  return { spawn, daemons, requests, bodies, closes, cwds, envs };
}

/** PR-865: upstream's skip row text for `stopAfterTimeout` (measured on c45721d7d), naming the test that timed out. */
export const timeoutSkipText = (test: string): string =>
  `NotRun: out-of-scope: the test ${test} was stopped at the time limit before it, and stopAfterTimeout (--stop-after-timeout) runs no test of its codeunit or of a later entry after a timeout`;

/** PR-256: upstream's skip row text (PR-257, measured), naming the test `failed` (`Codeunit<n>.<Method>`). */
export const stopSkipText = (failed: string): string =>
  `NotRun: out-of-scope: the test ${failed} failed before it, and stopAfterFirstFailure (--stop-after-first-failure) runs no test of its codeunit or of a later entry of its group`;

export function fakeOneShot(rows: RowsFn) {
  const calls: string[][] = [];
  /** PR-402: the environment of each call (the spawn options' `env`), by call index. */
  const envs: (Record<string, string> | undefined)[] = [];
  const spawn: SpawnFn = async (argv, opts) => {
    calls.push([...argv]);
    envs.push(opts?.env);
    // PR-907: `--test-exact Codeunit<n>.<Method>` runs that one test (R857), `--codeunit <n>` the whole codeunit.
    const exact = argv.indexOf("--test-exact");
    const one = exact < 0 ? null : /^Codeunit(\d+)\.(.+)$/.exec(argv[exact + 1] ?? "");
    const cu = Number(one?.[1] ?? argv[argv.indexOf("--codeunit") + 1]);
    // The fourth argument tells a test alone (-2) from a whole codeunit (-1).
    const picked = rows("STATIC", cu, -1, one === null ? -1 : -2).filter(
      (r) => one === null || r.method.toLowerCase() === one[2]?.toLowerCase(),
    );
    const tests = picked.map((r) => ({
      codeunit: cu,
      method: r.method,
      name: `Codeunit${cu}.${r.method}`,
      status: r.status,
      // PR-250: a refusal's text and notRun, as v3 writes them
      ...(r.message !== undefined ? { message: r.message } : {}),
      ...(r.notRun === true ? { notRun: true } : {}),
      // PR-739: the clock and the stop's duration, as v3 writes a CPU stop
      ...(r.clock !== undefined ? { clock: r.clock, durationMs: stopMsOf(r.message) } : {}),
    }));
    return { exitCode: 0, stdout: JSON.stringify({ tests }), stderr: "" };
  };
  return { spawn, calls, envs };
}

export function fakeAlc(onSpawn?: () => Promise<void>): ArtifactIo {
  return {
    spawn: async (argv) => {
      await onSpawn?.();
      const out = (argv.find((a) => a.startsWith("/out:")) ?? "").slice(5);
      await writeFile(out, "app");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    readArtifact: async (p) => new Uint8Array(await readFile(p)),
    writeArtifact: async (from, to) => {
      const { rename } = await import("node:fs/promises");
      await rename(from, to);
    },
  };
}

const rigRoots: string[] = [];
/** `afterEach`: removes every scratch root a rig made, whether or not its deploy succeeded. */
export async function cleanRigs(): Promise<void> {
  for (const r of rigRoots.splice(0)) await rm(r, { recursive: true, force: true });
}

export interface LanesRig {
  readonly root: string;
  readonly batch: string;
  readonly scratch: string;
  readonly b: AlRunnerV3Backend;
  /** The lane views (empty when the rig was built with `lanes: 0`). */
  readonly views: readonly V3LaneView[];
  readonly serve: ReturnType<typeof fakeServe>;
  readonly one: ReturnType<typeof fakeOneShot>;
  readonly notices: string[];
  /** PR-250: the test codeunit's tests (`SUITE` unless `methods` was given). */
  readonly suite: readonly TestMethodRef[];
  /** `rm -rf` of the scratch root. */
  dispose(): Promise<void>;
}

/**
 * A backend with `lanes` lane views (0: none), deployed. `sleepRule`: the seam `sleepRuleRetired`
 * (default true, so the lanes are allowed). The baseline is NOT run: the caller does it on `views[0]`.
 */
export async function lanesRig(
  o: {
    lanes?: number;
    rows?: RowsFn;
    serve?: Partial<ServeCtl>;
    targetAl?: string;
    mutants?: readonly string[];
    afterLaneCopy?: (dir: string) => Promise<void>;
    /** R1446: more files of the batch, by their path in it. */
    batchFiles?: Readonly<Record<string, string>>;
    /** R1446: runs at each alc call, so after the batch is staged in `active` and before its proof is taken. */
    beforeProof?: (active: string) => Promise<void>;
    /** R778: turn the kill-pair batch ON (default off: these tests measure today's per-kill pair). */
    pairBatch?: boolean;
    /** PR-644: the backend's `testWindowMethods` option (checked like the env value). */
    testWindowMethods?: number;
    /** PR-241: the pack cap (the backend's `packEntries` option; the env var is not read when set). */
    packEntries?: number;
    /** PR-250: the test codeunit's methods, in order (default A and B). */
    methods?: readonly string[];
    /** PR-297: `alRunnerV3.refusedCutTail`. */
    refusedCutTail?: boolean;
    /** PR-715: `--isolate-tests` (each test its own call id). */
    isolateTests?: boolean;
    /** PR-256: `alRunnerV3.stopGroups` (true, false or absent). */
    stopGroups?: boolean;
    /** PR-256: the `stop-groups` build fact (the seam; default: present when `stopGroups` is true). */
    stopGroupsFact?: boolean;
    /** PR-402: `alRunnerV3.loginReplay` (true, false or absent). */
    loginReplay?: boolean;
    /** R1468: the session's own results store, for the default known hangs. */
    knownHangsOwnStore?: string;
    /** PR-402: the `login-replay` build fact (the seam; default: present when `loginReplay` is true). */
    loginReplayFact?: boolean;
    /** PR-918 (R1223): the `confirmFreshKey` seam (absent: the shipped constant, true). */
    confirmFreshKey?: boolean;
    /** PR-918: run the census and the guard check (default false in the rig: the seam skips them). */
    loginPreflight?: boolean;
    /** PR-918: the target's app.json names no `application` and no dependency (no System Application). */
    noApplication?: boolean;
    /** PR-679: add a second test codeunit (`CU2`, one test `C`) to the suite. */
    secondCu?: boolean;
    /** PR-679: `alRunnerV3.echoDrop`. */
    echoDrop?: "auto" | "off";
    /** PR-679: the echo-drop record seam (`seams.echoDropRecord`). */
    echoDropRecord?: boolean;
    /** PR-679: `alRunnerV3.dotnetSidecar` names a file the rig writes under its root. */
    dotnetSidecar?: boolean;
    /** PR-685: the binary sits in a folder with a `dotnet-sidecar/` beside it (al-runner loads it whatever the config says). */
    sidecarBeside?: boolean;
    /** PR-685 (review): the configured binary is a symlink in a sidecar-free folder, to the binary beside the sidecar. */
    sidecarBesideViaLink?: boolean;
    /** PR-685 (review): the binary sits in `<root>/bin` with NO dotnet-sidecar/ (a test may add one later). */
    binaryInFolder?: boolean;
    /**
     * PR-688: the daemons may start al-runner's embedded .NET helper, as every production session's may. Default: the
     * rig sets `seams.noEmbeddedHelper`, so the PR-679/PR-685 tests keep measuring the drop's own path.
     */
    embeddedHelper?: boolean;
    /** PR-680 (r5b): `alRunnerV3.assemblyProbingPaths`, the folders passed as `--dotnet-assembly-dir` with a passed sidecar. */
    assemblyDirs?: readonly string[];
    /** PR-739: `--al-runner-measure`'s facts value (the backend's `measure`). */
    measure?: "none" | `pin:${string}`;
    /** R1490: `alRunnerV3.laneCharge` (absent: not passed). */
    laneCharge?: "session-max" | "own-reading";
    /** R952: `alRunnerV3.daemonMaxRequests` (absent: not passed). */
    daemonMaxRequests?: number;
    /** R1619: the backend's `checkBesideRequest` option (absent: the env variable decides). */
    checkBesideRequest?: boolean;
  } = {},
): Promise<LanesRig> {
  const first = o.methods === undefined ? SUITE : o.methods.map(ref);
  // PR-679: a second test codeunit (method C), so a group can hold two codeunit entries
  const suite = o.secondCu === true ? [...first, ref2("C")] : first;
  await initParser();
  const root = await mkdtemp(join(tmpdir(), "lethal-v3lanes-"));
  rigRoots.push(root);
  const batch = join(root, "batch");
  const testDir = join(root, "tests");
  const deps = join(root, "deps");
  for (const d of [batch, testDir, deps]) await mkdir(d, { recursive: true });
  await writeFile(
    join(batch, "app.json"),
    JSON.stringify({
      id: TARGET_ID,
      name: "T",
      version: "1.0.0.0",
      runtime: "17.0",
      ...(o.noApplication === true ? {} : { application: "28.0.0.0" }),
    }),
  );
  await writeFile(
    join(batch, "mutant-manifest.json"),
    JSON.stringify({
      selectorIds: { selectorId: SELECTOR_ID, controlId: ECHO, tableId: 79197 },
      artifactId: ARTIFACT,
      mutants: (o.mutants ?? MUTANT_IDS).map((mutantId) => ({
        mutantId,
        objectType: "Codeunit",
        codeunitId: 79000,
      })),
    }),
  );
  await writeFile(join(batch, "MutationSelector.Codeunit.al"), "codeunit 79199 x { }");
  await writeFile(join(batch, "MutationRegister.Codeunit.al"), "codeunit 79198 r { }");
  await writeFile(join(batch, "Logic.Codeunit.al"), o.targetAl ?? TARGET_AL);
  for (const [rel, text] of Object.entries(o.batchFiles ?? {})) {
    await mkdir(dirname(join(batch, rel)), { recursive: true });
    await writeFile(join(batch, rel), text);
  }
  await writeFile(
    join(testDir, "app.json"),
    JSON.stringify({ id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7", name: "Tests" }),
  );
  await writeFile(join(testDir, `Tests${CU}.Codeunit.al`), testAlOf(first.map((t) => t.method)));
  if (o.secondCu === true)
    await writeFile(
      join(testDir, `Tests${CU2}.Codeunit.al`),
      testAlOf(["C"]).replace(`codeunit ${CU} `, `codeunit ${CU2} `),
    );
  const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
  await writeFile(
    join(deps, "Microsoft_System.app"),
    buildFakeAppWithEntries({
      "NavxManifest.xml": `<?xml version="1.0" encoding="utf-8"?><Package ${NS}><App Id="8874ed3a-0643-4247-9ced-7a7002f7135d" Name="X" Publisher="LethAL" Version="1.0.0.0" /></Package>`,
    }),
  );
  const sidecarDll = join(root, "Sidecar.dll");
  if (o.dotnetSidecar === true) await writeFile(sidecarDll, "not a real dll");
  // PR-685: a real folder holding the (never run) binary and a dotnet-sidecar/ beside it
  const binDir = join(root, "bin");
  if (o.sidecarBeside === true || o.sidecarBesideViaLink === true) {
    await mkdir(join(binDir, "dotnet-sidecar"), { recursive: true });
    await writeFile(join(binDir, "al-runner"), "not a real binary");
  }
  if (o.binaryInFolder === true) {
    await mkdir(binDir, { recursive: true });
    await writeFile(join(binDir, "al-runner"), "not a real binary");
  }
  const linkDir = join(root, "link");
  if (o.sidecarBesideViaLink === true) {
    await mkdir(linkDir, { recursive: true });
    await symlink(join(binDir, "al-runner"), join(linkDir, "al-runner"));
  }
  const rows = o.rows ?? allPass;
  const serve = fakeServe({ rows, ...o.serve });
  const one = fakeOneShot(rows);
  const scratch = join(root, "scratch");
  const b = new AlRunnerV3Backend(
    {
      alRunnerPath:
        o.sidecarBesideViaLink === true
          ? join(linkDir, "al-runner")
          : o.sidecarBeside === true || o.binaryInFolder === true
            ? join(binDir, "al-runner")
            : "/fake/al-runner",
      environmentChoice: { value: "saas", source: "config" },
      instrumentedDir: scratch,
      testDir,
      packagesDir: deps,
      bcVersion: "28.0.46665.47126",
      selectorObjectId: SELECTOR_ID,
      alcPath: "/fake/alc",
      coverage: "none",
      transport: "serve-entries",
      ...(o.packEntries !== undefined ? { packEntries: o.packEntries } : {}),
      ...(o.testWindowMethods !== undefined ? { testWindowMethods: o.testWindowMethods } : {}),
      ...(o.refusedCutTail !== undefined ? { refusedCutTail: o.refusedCutTail } : {}), // PR-347: `false` is passed too
      ...(o.isolateTests !== undefined ? { isolateTests: o.isolateTests } : {}),
      ...(o.stopGroups !== undefined ? { stopGroups: o.stopGroups } : {}),
      ...(o.loginReplay !== undefined ? { loginReplay: o.loginReplay } : {}),
      ...(o.knownHangsOwnStore !== undefined ? { knownHangsOwnStore: o.knownHangsOwnStore } : {}),
      ...(o.echoDrop !== undefined ? { echoDrop: o.echoDrop } : {}),
      ...(o.dotnetSidecar === true ? { dotnetSidecar: sidecarDll } : {}),
      ...(o.assemblyDirs !== undefined ? { assemblyProbingPaths: [...o.assemblyDirs] } : {}),
      ...(o.measure !== undefined ? { measure: o.measure } : {}),
      ...(o.laneCharge !== undefined ? { laneCharge: o.laneCharge } : {}),
      ...(o.daemonMaxRequests !== undefined ? { daemonMaxRequests: o.daemonMaxRequests } : {}),
      ...(o.checkBesideRequest !== undefined ? { checkBesideRequest: o.checkBesideRequest } : {}),
    },
    one.spawn,
    fakeAlc(async () => o.beforeProof?.(join(scratch, "active"))),
    serve.spawn,
  );
  const notices: string[] = [];
  b.setNotify((code, message) => notices.push(`${code}: ${message}`));
  b.seams.sleepRuleRetired = true;
  if (o.echoDropRecord === true) b.seams.echoDropRecord = true;
  if (o.embeddedHelper !== true) b.seams.noEmbeddedHelper = true;
  if (o.stopGroupsFact !== undefined || o.stopGroups === true)
    b.seams.stopGroupsFact = o.stopGroupsFact ?? true;
  if (o.loginReplayFact !== undefined || o.loginReplay === true)
    b.seams.loginReplayFact = o.loginReplayFact ?? true;
  if (o.confirmFreshKey !== undefined) b.seams.confirmFreshKey = o.confirmFreshKey;
  // PR-918: no census and no guard check unless a test asks for them (`loginPreflight: true`).
  b.seams.skipLoginPreflight = o.loginPreflight !== true;
  // R778: these tests measure today's per-kill pair; the batch has its own tests.
  (b as unknown as { pairBatch: boolean }).pairBatch = o.pairBatch === true;
  if (o.afterLaneCopy !== undefined) b.seams.afterLaneCopy = o.afterLaneCopy;
  // As `status()` leaves it in a session (R1433 reads the version).
  Object.assign(b, { build: { version: "al-runner 3.0.0 (000000000)", binarySha256: "0" } });
  b.useBuildSymbols([]);
  b.useDiscoveredTests(suite);
  b.useSessionTests(suite);
  b.useMutantBudgetFloor(1000, 1000);
  const views = o.lanes === 0 ? [] : b.lanes(o.lanes ?? 3);
  await b.deploy(batch);
  return {
    root,
    batch,
    scratch,
    b,
    views,
    serve,
    one,
    notices,
    suite,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

/** The orchestrator's baseline step on lane 0's view: the bracket, a null activation, one run per ref. */
export async function laneBaseline(r: LanesRig): Promise<void> {
  const v0 = r.views[0];
  if (v0 === undefined) throw new Error("no lane 0");
  r.b.baselinePhase(true);
  try {
    await v0.activate(null);
    for (const t of r.suite) await v0.run(t, OPTS);
  } finally {
    r.b.baselinePhase(false);
  }
}
