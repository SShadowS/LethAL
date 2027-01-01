// PR-680 (R1327 step 3 prerequisite), r5b: the echo-mode probe's judge and run loop (fake daemons that answer from the
// expected row tables), the folders' fingerprint, and the backend's consumer (the lane rig's fake serve daemon). Spec:
// docs/superpowers/specs/2026-12-05-pr680-echo-drop-modes.md. Call counters and request bodies only, never time.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SELECTOR_RESOURCE_NAME } from "@lethal/schemata";
import {
  AssemblyFingerprintError,
  assemblyFingerprint,
} from "../src/al-runner-v3-assembly-fingerprint";
import { AlRunnerV3EchoDropError } from "../src/al-runner-v3-backend";
import {
  ENTRY_CHANNELS,
  ENTRY_MODES,
  ENTRY_RESOURCE,
  ENTRY_TARGET_AL,
  ENTRY_TESTS_AL,
  type EntryMode,
} from "../src/al-runner-v3-contract";
import {
  ECHO_ECHO_ID,
  ECHO_ES_CU,
  ECHO_ES_IDS,
  ECHO_HANG_CU,
  ECHO_ID_MAP,
  ECHO_MODE_CU,
  ECHO_MODE_POOL,
  ECHO_MODE_REQUESTS,
  ECHO_NAME_FROM,
  ECHO_NAME_TO,
  ECHO_READER_ID,
  ECHO_READ_CU,
  EVIDENCE_CAP,
  type EchoCacheState,
  type EchoDaemonOpts,
  type EchoLayout,
  type EchoModeAnswer,
  type EchoModeConfig,
  type EchoModeDaemon,
  type EchoModeJudgeInput,
  type EchoModeRow,
  type EchoRunKind,
  LONG_NO_ECHO_CELL,
  RENAMED_READERS_AL,
  RENAMED_SELECTOR_AL,
  capEvidence,
  echoModeBody,
  echoModeCarryLine,
  echoModeExpectedRows,
  echoModePlanFor,
  echoModeRequestPlan,
  echoModeResources,
  echoModeServeArgs,
  echoModeWarmStepBody,
  echoModeWarmupBody,
  echoSidecarValue,
  judgeDaemonCache,
  judgeEchoModeFacts,
  parseEchoModeConfig,
  parseEchoModeFile,
  prepareDaemonCache,
  prepareWarmBinary,
  probeTargetAl,
  readersWithDotnetCall,
  renameEntryAl,
  runEchoModeProbe,
} from "../src/al-runner-v3-echo-mode";
import { encodeGroups, resourcesDigest } from "../src/al-runner-v3-entries";
import { parseGated } from "../src/al-runner-v3-pin";
import { ECHO_MODE_FACTS, echoModeKeyFor, parseGatedBuilds } from "../src/al-runner-v3-pins";
import {
  A,
  B,
  CU,
  CU2,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  cleanRigs,
  lanesRig,
  ref2,
  timeoutSkipText,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// The probe: a fake daemon that answers every request from the expected row tables
// ---------------------------------------------------------------------------------------------------------------------

const BIN = "/fake/sidecar/al-runner";
// Platform-neutral fake paths: `resolve` gives "/fake/..." on Linux and "D:\fake\..." on Windows, and the probe builds its
// own paths with path.join / path.resolve, so every expectation below is built the same way (never a "/" literal).
const SIDECAR_DIR = resolve("/fake/sidecar/dotnet-sidecar");
const FAKE_SIDECAR = { path: join(SIDECAR_DIR, "AlDotNetSidecar.dll") };
const CACHE = resolve("/fake/cache");
const ASM_DIR = resolve("/fake/asm");
const EMBEDDED_BASE = join(CACHE, "dotnet-sidecar", "embedded-key");
/** The probe's cache folders: `<root>/warm` and `<root>/d<k>`, as path.join builds them. */
const WARM_CACHE = join(CACHE, "warm");
const DAEMON_CACHE = (k: number): string => join(CACHE, `d${k}`);
/** The daemon index a cache path ends with (either separator). */
const DAEMON_OF = /[\\/]d(\d+)$/;
const CONFIG: EchoModeConfig = {
  assemblyDirs: [ASM_DIR],
  probeType: { assembly: "Probe.Assembly", type: "Probe.Ns.Type" },
};
const SKIP_TEXT = `NotRun: out-of-scope: the test ${ECHO_MODE_CU}.A_Reader1 failed before it, and stopAfterFirstFailure (--stop-after-first-failure) so it was not run`;
/** Few requests a daemon, so a probe runs fast; the plan's own shapes all occur (P's plan has five). */
const SMALL = 8;

interface Info {
  readonly run: EchoRunKind;
  readonly mode: EntryMode;
  readonly replay: boolean;
  /** Which request of its daemon (the warm-up not counted). */
  readonly req: number;
  readonly stop: boolean;
  readonly echoed: boolean;
}
interface Sim {
  /** A selector value other than the entry's own for a reader (a carry), or undefined for its own. */
  carry?: (i: Info, entry: string, name: string) => string | undefined;
  /** What an echo row reports instead of its own resource twice. */
  echo?: (i: Info, entry: string, own: string) => { echo?: string; selector?: string } | undefined;
  /** What an es row reports instead of the right values; `drop` leaves the row out. */
  es?: (
    i: Info,
    entry: string,
    nonce: string,
    prev: string | undefined,
  ) => { sidecar?: string; base?: string } | "drop" | undefined;
  /** What A_Reader1 reports as dn and asm instead of the right values. */
  dotnet?: (i: Info, entry: string, own: string) => { dn?: string; asm?: string } | undefined;
  /** Replaces what a reader reports (`<omit>` as a value leaves that field out). */
  channels?: (
    i: Info,
    entry: string,
    name: string,
    isCtrl: boolean,
    base: Record<string, string>,
  ) => Record<string, string>;
  /** A wrong or missing hash for an entry. */
  hash?: (i: Info, entry: string, right: string) => string | undefined;
  /** The warm step's answer instead of the embedded helper's es (nonce given). */
  warm?: (nonce: string) => EchoModeAnswer;
  /** A daemon's warm-up answer instead of the right one (undefined: right). */
  warmup?: (i: { mode: EntryMode; replay: boolean; run: EchoRunKind }) =>
    | EchoModeAnswer
    | undefined;
  /** A request answered with a failure. */
  fail?: (i: Info) => boolean;
  /** A_Reader1 refused by al-runner's policy (a NotRun row), as the pool smoke saw it. */
  refuse?: (i: Info) => boolean;
  /** An echo row answered where the request asked for none. */
  extraEcho?: (i: Info) => boolean;
  /** The echo rows of a request report the missing-resource failure (the Echo codeunit is in the wrong app). */
  echoBroken?: (i: Info) => boolean;
  /** R1399: B_Writer finds one of its own writes gone and fails. */
  writerDead?: (i: Info) => boolean;
  /** PR-865: what the timeout request answers instead of the right answer (given). */
  timeout?: (good: EchoModeAnswer) => EchoModeAnswer;
}
const REFUSED_TEXT =
  "NotRun: out-of-scope: GetDotNetType of an unassigned DotNet variable declared as Newtonsoft.Json.Linq.JObject (not pinned; docs/probes-needed.md)";

const DEFAULTS: Record<string, string> = {
  lasterr: "[]",
  selector: "",
  fresh: "",
  appSI: "0",
  testSI: "0",
  global: "0",
  lib: "0",
  workdate: "2030-12-30",
  language: "1033",
  temp: "0",
  static: "0",
  manual: "0",
  rows: "0",
  iso: "No",
  seq: "No",
};
const WRITTEN: Record<string, string> = {
  appSI: "7",
  testSI: "8",
  global: "9",
  lib: "5",
  workdate: "2031-01-01",
  language: "1030",
  temp: "1",
  static: "1",
  manual: "1",
};

interface Start {
  readonly binary: string;
  readonly replay: boolean;
  readonly opts: EchoDaemonOpts;
}
interface Trace {
  starts: Start[];
  closes: number;
  asks: { body: Record<string, unknown> }[][];
  /** "prepare:<daemon cache>" and "start:<cache>" in the order they happened (counters, never time). */
  events: string[];
  /** Daemons started and not yet closed, and the most there ever were at once. */
  live: number;
  maxLive: number;
}
type BodyEntry = { id: string; resources: Record<string, string>; stopGroup?: string };

/** The layout (reader and echo ids) of a request body, read from the body alone. */
function layoutOf(mode: EntryMode, entries: readonly BodyEntry[]): EchoLayout {
  const readers = entries.filter(
    (e) => !(ECHO_ES_IDS as readonly string[]).includes(e.id) && !e.id.endsWith("|echo"),
  );
  const echoed = entries.some((e) => e.id.endsWith("|echo"));
  const [a, b, c] = readers.map((r) => r.id);
  const key = (id: string | undefined) => `${(id ?? "").split("|")[0]}|echo`;
  if (mode === "C-method")
    return {
      ids: { e0: a ?? "?", e1: b ?? "?", e2: c ?? "?" },
      ...(echoed ? { echoIds: { e0: key(a), e1: key(b), e2: key(c) } } : {}),
    };
  return {
    ids: { e1: a ?? "?", e2: b ?? "?" },
    ...(echoed ? { echoIds: { e1: key(a), e2: key(b) } } : {}),
  };
}

function fakeDaemons(sim: Sim, trace: Trace, closeDelay?: (k: number) => number) {
  return async (binary: string, replay: boolean, opts: EchoDaemonOpts): Promise<EchoModeDaemon> => {
    trace.starts.push({ binary, replay, opts });
    trace.events.push(`start:${opts.cache}`);
    trace.live += 1;
    trace.maxLive = Math.max(trace.maxLive, trace.live);
    let prevEs: string | undefined;
    let daemonRun: EchoRunKind | undefined;
    let served = 0;
    const mine: { body: Record<string, unknown> }[] = [];
    trace.asks.push(mine);
    const passed = opts.sidecar !== undefined;
    return {
      close: async () => {
        const k = Number(DAEMON_OF.exec(opts.cache ?? "")?.[1]);
        const ms = closeDelay?.(k) ?? 0;
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        trace.closes += 1;
        trace.live -= 1;
        trace.events.push(`close:${opts.cache}`);
      },
      ask: async (body): Promise<EchoModeAnswer> => {
        mine.push({ body });
        const entries = body.entries as BodyEntry[];
        const hashes = Object.fromEntries(
          entries.map((e) => [e.id, resourcesDigest(e.resources)] as const),
        );
        const nonceOf = (id: string) =>
          entries.find((e) => e.id === id)?.resources[ENTRY_RESOURCE] ?? "";
        // The warm step: one es entry on a daemon that is NOT given the sidecar.
        if (entries[0]?.id === "w0") {
          const nonce = nonceOf("w0");
          return (
            sim.warm?.(nonce) ?? {
              rows: [
                {
                  entry: "w0",
                  name: `${ECHO_ES_CU}.Proof`,
                  status: "fail",
                  notRun: false,
                  message: `MEASURED sidecar=${echoSidecarValue(nonce)} base=${EMBEDDED_BASE}`,
                },
              ],
              hashes,
            }
          );
        }
        // PR-865: the timeout request.
        if (entries[0]?.id === "t1") {
          const read = (entry: string, cu: string): EchoModeRow => ({
            entry,
            name: `${cu}.A_Read`,
            status: "fail",
            notRun: false,
            message: `MEASURED selector=${nonceOf(entry)} fresh=${nonceOf(entry)}`,
          });
          const error = (entry: string, name: string, message: string): EchoModeRow => ({
            entry,
            name,
            status: "error",
            notRun: true,
            message,
          });
          const skip = timeoutSkipText(`${ECHO_HANG_CU}.B_Hang`);
          const good: EchoModeAnswer = {
            rows: [
              read("t1", ECHO_READ_CU),
              read("t2", ECHO_HANG_CU),
              error("t2", `${ECHO_HANG_CU}.B_Hang`, "Test exceeded 3s timeout."),
              error("t2", `${ECHO_HANG_CU}.C_Read`, skip),
              error("t3", `${ECHO_READ_CU}.A_Read`, skip),
            ],
            hashes,
          };
          return sim.timeout?.(good) ?? good;
        }
        const mode: EntryMode =
          body.testIsolation === "codeunit"
            ? "C-method"
            : body.runSelectedOnly === true
              ? "T-flag"
              : "T-plain";
        // The backend's warm-up request: judged only for an answer.
        if (entries[0]?.id === "NONE|echo") {
          const run0: EchoRunKind = "N";
          return (
            sim.warmup?.({ mode, replay, run: run0 }) ?? {
              rows: entries.map((e) => ({
                entry: e.id,
                name: `${ECHO_MODE_CU}.A_Reader1`,
                status: "fail",
                notRun: false,
                message: "MEASURED",
              })),
              hashes,
            }
          );
        }
        const stop = body.stopAfterFirstFailure === true;
        daemonRun ??= stop ? "P" : "N";
        const echoed = entries.some((e) => e.id.endsWith("|echo"));
        const info: Info = { run: daemonRun, mode, replay, req: served, stop, echoed };
        served += 1;
        if (sim.fail?.(info) === true) return { failed: "request-failed: fake" };
        const layout = layoutOf(mode, entries);
        const rows: {
          entry: string;
          name: string;
          status: string;
          notRun: boolean;
          message: string | undefined;
        }[] = [];
        for (const [entry, n, k] of echoModeExpectedRows(mode, stop, layout)) {
          const own = nonceOf(entry);
          if (k === "es") {
            const v = sim.es?.(info, entry, own, prevEs);
            prevEs = echoSidecarValue(own);
            if (v === "drop") continue;
            const sidecar = v?.sidecar ?? echoSidecarValue(own);
            const base = v?.base ?? (passed ? SIDECAR_DIR : EMBEDDED_BASE);
            rows.push({
              entry,
              name: `${ECHO_ES_CU}.${n}`,
              status: "fail",
              notRun: false,
              message: `MEASURED sidecar=${sidecar} base=${base}`,
            });
            continue;
          }
          if (k === "echo") {
            const o = sim.echo?.(info, entry, own);
            rows.push({
              entry,
              name: `Codeunit${ECHO_ECHO_ID}.Echo`,
              status: "fail",
              notRun: false,
              message:
                sim.echoBroken?.(info) === true
                  ? "A resource matching 'active-mutant.txt' could not be found in app 'PR680 Echo Mode Tests by LethAL 1.0.0.0'"
                  : `MEASURED echo=${o?.echo ?? own} selector=${o?.selector ?? own}`,
            });
            continue;
          }
          const name = `${ECHO_MODE_CU}.${n}`;
          if (n === "A_Reader1" && k === "fail" && sim.refuse?.(info) === true) {
            rows.push({ entry, name, status: "error", notRun: true, message: REFUSED_TEXT });
            continue;
          }
          if (k === "pass" && n === "B_Writer" && sim.writerDead?.(info) === true)
            rows.push({
              entry,
              name,
              status: "fail",
              notRun: false,
              message: "P680-WRITER-DEAD missing: rows iso",
            });
          else if (k === "pass")
            rows.push({ entry, name, status: "pass", notRun: false, message: undefined });
          else if (k === "skip")
            rows.push({ entry, name, status: "error", notRun: true, message: SKIP_TEXT });
          else {
            const s = sim.carry?.(info, entry, n) ?? own;
            const isCtrl =
              !stop &&
              n === "C_Reader2" &&
              entry === (mode === "C-method" ? layout.ids.e0 : layout.ids.e1);
            const base: Record<string, string> = {
              ...DEFAULTS,
              ...(isCtrl ? WRITTEN : {}),
              selector: s,
              fresh: s,
            };
            const got = sim.channels?.(info, entry, n, isCtrl, base) ?? base;
            const dot = n === "A_Reader1" ? sim.dotnet?.(info, entry, own) : undefined;
            const extra =
              n === "A_Reader1"
                ? ` dn=${dot?.dn ?? own} asm=${dot?.asm ?? join(ASM_DIR, "Probe.dll")}`
                : "";
            rows.push({
              entry,
              name,
              status: "fail",
              notRun: false,
              message: `MEASURED ${Object.entries(got)
                .filter(([, x]) => x !== "<omit>")
                .map(([k2, x]) => `${k2}=${x}`)
                .join(" ")}${extra}`,
            });
          }
        }
        if (sim.extraEcho?.(info) === true)
          rows.push({
            entry: "extra|echo",
            name: `Codeunit${ECHO_ECHO_ID}.Echo`,
            status: "fail",
            notRun: false,
            message: "MEASURED echo=x selector=x",
          });
        return {
          rows,
          hashes: Object.fromEntries(
            entries.map((e) => {
              const right = hashes[e.id] ?? "";
              return [e.id, sim.hash !== undefined ? sim.hash(info, e.id, right) : right] as const;
            }),
          ),
        };
      },
    };
  };
}

const EMBEDDED_DLL = "dotnet-sidecar/embedded-key/AlDotNetSidecar.dll";
const EMBEDDED_SHA = "a".repeat(64);
const GOOD_CACHE: EchoCacheState = {
  embeddedDlls: [EMBEDDED_DLL],
  embeddedShas: { [EMBEDDED_DLL]: EMBEDDED_SHA },
  hasRun: true,
  top: ["dotnet-sidecar", "compile"],
  listing: ["dotnet-sidecar", "compile"],
};

interface ProbeOpts {
  sim?: Sim;
  nonce?: () => string;
  requests?: number;
  config?: EchoModeConfig;
  /**
   * The warm cache as listed after the warm step, and each measured daemon's own cache as listed after it closed
   * (`daemon(k, path)`: undefined means the good one; `null` means it could not be listed).
   */
  cache?: {
    afterWarm?: EchoCacheState;
    daemon?: (k: number, path: string) => EchoCacheState | null | undefined;
  };
  /** The warm step's binary copy: its path, or a fault. Default: `<dir>/al-runner`. */
  warmBin?: (
    binary: string,
    dir: string,
  ) => Promise<{ path: string } | { fault: string; evidence: string }>;
  /** The step that puts the warm build into a daemon's own cache: its fault text, or undefined. Default: none. */
  prepare?: (
    warmCache: string,
    daemonCache: string,
    warm: EchoCacheState | undefined,
  ) => Promise<string | undefined>;
  /** R1581: the step that puts the service file into a cache: its fault text, or undefined. Default: none. */
  service?: (cache: string) => string | undefined;
  /** Milliseconds daemon k waits inside its close: makes the daemons finish out of their index order. */
  closeDelay?: (k: number) => number;
  /** A daemon whose start throws (by index). */
  startThrows?: (k: number) => boolean;
  fingerprintFails?: boolean;
  /** The fingerprint read after the last daemon: `"changed"` reads another hash, `"throws"` throws. */
  fingerprintAfter?: "changed" | "throws";
}

async function probe(o: ProbeOpts = {}) {
  const root = await mkdtemp(join(tmpdir(), "pr680-"));
  roots.push(root);
  const trace: Trace = { starts: [], closes: 0, asks: [], events: [], live: 0, maxLive: 0 };
  let n = 0;
  let fingerprints = 0;
  const out = await runEchoModeProbe(
    { alRunnerPath: BIN, expectedVersion: "", packagesDir: "/p", bcVersion: "28" },
    root,
    {
      startDaemon: (binary, replay, opts) => {
        const k = Number(DAEMON_OF.exec(opts.cache ?? "")?.[1]);
        if (o.startThrows?.(k) === true) return Promise.reject(new Error(`start ${k} refused`));
        return fakeDaemons(o.sim ?? {}, trace, o.closeDelay)(binary, replay, opts);
      },
      sidecar: FAKE_SIDECAR,
      config: o.config ?? CONFIG,
      nonce: o.nonce ?? (() => `NONCE${n++}`),
      requests: o.requests ?? SMALL,
      cacheDir: CACHE,
      realpath: (p) => p,
      fingerprint: async (dirs) => {
        if (o.fingerprintFails === true) throw new AssemblyFingerprintError("fake");
        fingerprints += 1;
        if (fingerprints > 1 && o.fingerprintAfter === "throws")
          throw new AssemblyFingerprintError("fake, after");
        const hash = fingerprints > 1 && o.fingerprintAfter === "changed" ? "c" : "b";
        return { dirs: [...dirs], hash: hash.repeat(64), files: 3 }; // the order given, as the real one keeps it
      },
      prepareWarmBinary: async (binary, dir) =>
        o.warmBin?.(binary, dir) ?? { path: join(dir, "al-runner") },
      prepareDaemonCache: async (warmCache, daemonCache, warm) => {
        trace.events.push(`prepare:${daemonCache}`);
        return o.prepare?.(warmCache, daemonCache, warm);
      },
      putServiceFile: async (cache) => {
        trace.events.push(`service:${cache}`);
        return o.service?.(cache);
      },
      inspectCache: async (path) => {
        trace.events.push(`inspect:${path}`);
        if (path === WARM_CACHE) return o.cache?.afterWarm ?? GOOD_CACHE;
        const k = Number(DAEMON_OF.exec(path)?.[1]);
        const r = o.cache?.daemon?.(k, path);
        if (r === null) throw new Error("not listed");
        return r ?? GOOD_CACHE;
      },
    },
  );
  return { ...out, trace, root };
}

/** Is `entry` the e2 entry of request `i.req` of its daemon (its resource is that request's e2 resource)? */
const isE2 = (i: Info, entry: string): boolean =>
  entry.startsWith(`${echoModeResources(i.run, i.req).e2}|`);

const verdicts = (f: ReturnType<typeof judgeEchoModeFacts>): Record<string, string> =>
  Object.fromEntries(f.map((x) => [x.fact, x.verdict]));
const MATCH = { "echo-drop:sidecar+timeout-stop": "matches", "echo-drop:sidecar+stop": "matches" };
const ALL = (v: string) => Object.fromEntries(ECHO_MODE_FACTS.map((k) => [k, v]));
const judged = async (o: ProbeOpts = {}) => {
  const r = await probe(o);
  return { ...r, facts: judgeEchoModeFacts(r.input) };
};

describe("PR-680 r5b: the probe's plan, bodies and expected rows", () => {
  test("a clean probe matches on both keys, each measured to its end", async () => {
    const { facts } = await judged();
    expect(verdicts(facts)).toEqual(MATCH);
    expect(facts.every((x) => x.measured)).toBe(true);
    // the output holds exactly the two keys (no echo-drop:stop)
    expect(ECHO_MODE_FACTS).toEqual(["echo-drop:sidecar+timeout-stop", "echo-drop:sidecar+stop"]);
  });

  // PR-865. Red: send the field on echoed or P requests, leave it off a no-echo N request, or ask anything after the timeout.
  test("stopAfterTimeout: on every N request without echoes, on no echoed and no P request; the timeout request is each N daemon's last, and is not in the plan", async () => {
    const { trace, input } = await probe();
    let timeouts = 0;
    for (const a of trace.asks.slice(1)) {
      const bodies = a.slice(1).map((x) => x.body);
      const n = bodies.every((b) => b.stopAfterFirstFailure !== true);
      for (const [i, b] of bodies.entries()) {
        const ids = (b.entries as BodyEntry[]).map((e) => e.id);
        const echoed = ids.some((id) => id.endsWith("|echo"));
        expect(b.stopAfterTimeout).toBe(n && !echoed ? true : undefined);
        if (ids[0] !== "t1") continue;
        timeouts += 1;
        expect(n).toBe(true);
        expect(i).toBe(bodies.length - 1);
        expect(ids).toEqual(["t1", "t2", "t3"]);
      }
    }
    expect(timeouts).toBe(6);
    for (const r of input.runs) {
      expect(r.requests).toHaveLength(SMALL);
      expect(r.timeout !== undefined).toBe(r.run === "N");
    }
  });

  // PR-865: each reading of the timeout request alone breaks the N key, and only it. Red: drop that reading's check.
  test("a wrong reading of the timeout request: the N key does not match, the P key does, and the detail names the reading", async () => {
    type Good = { rows: EchoModeRow[]; hashes: Record<string, string | undefined> };
    const row = (g: Good, i: number, over: Partial<EchoModeRow>): EchoModeAnswer => ({
      ...g,
      rows: g.rows.map((r, j) => (j === i ? { ...r, ...over } : r)),
    });
    const cases: [string, (g: Good) => EchoModeAnswer, string, RegExp][] = [
      ["no answer", () => ({ failed: "deadline: fake" }), "unmeasurable", /deadline: fake/],
      [
        "nothing timed out",
        (g) => row(g, 2, { status: "pass", notRun: false, message: undefined }),
        "unmeasurable",
        /B_Hang=pass/,
      ],
      [
        "a test ran after the timeout",
        (g) => row(g, 4, { status: "fail", notRun: false, message: "MEASURED selector=x fresh=x" }),
        "unmeasurable",
        /t3:Codeunit50825\.A_Read=read/,
      ],
      [
        "another skip text",
        (g) => row(g, 3, { message: "NotRun: out-of-scope: something else" }),
        "unmeasurable",
        /C_Read=refused/,
      ],
      [
        "the skip names another test",
        (g) => row(g, 3, { message: timeoutSkipText("Codeunit50826.A_Read") }),
        "unmeasurable",
        /C_Read=refused/,
      ],
      [
        "the entry that timed out has no hash",
        (g) => ({ ...g, hashes: { ...g.hashes, t2: undefined } }),
        "unmeasurable",
        /entry t2 reports resourcesHash none/,
      ],
      [
        "a wrong hash before the timeout",
        (g) => ({ ...g, hashes: { ...g.hashes, t1: "0".repeat(64) } }),
        "unmeasurable",
        /entry t1 reports resourcesHash 0/,
      ],
      [
        "the entry that timed out read another entry's resource",
        (g) => row(g, 1, { message: "MEASURED selector=MUT-T1 fresh=MUT-T1" }),
        "diverged",
        /t2: selector=MUT-T1/,
      ],
      [
        "only its fresh read is another entry's",
        (g) => row(g, 1, { message: "MEASURED selector=MUT-T2 fresh=MUT-T1" }),
        "diverged",
        /t2: selector=MUT-T2 fresh=MUT-T1/,
      ],
    ];
    for (const [name, timeout, verdict, detail] of cases) {
      const { facts } = await judged({ sim: { timeout: (g) => timeout(g as Good) } });
      const n = facts.find((f) => f.fact === "echo-drop:sidecar+timeout-stop");
      expect([name, n?.verdict]).toEqual([name, verdict]);
      expect(n?.detail).toMatch(detail);
      expect(facts.find((f) => f.fact === "echo-drop:sidecar+stop")?.verdict).toBe("matches");
    }
  });

  // PR-865. Red: require a hash on the entry that never ran (al-runner gives it none, probe of c45721d7d).
  test("the skipped entry may lack its hash", async () => {
    const sim: Sim = {
      timeout: (g) => ("failed" in g ? g : { ...g, hashes: { ...g.hashes, t3: undefined } }),
    };
    expect(verdicts((await judged({ sim })).facts)).toEqual(MATCH);
  });

  test("the depth is ONE exported constant: 600; the probe's requests parameter replaces it", async () => {
    expect(ECHO_MODE_REQUESTS).toBe(600);
    expect(echoModeRequestPlan("N")).toHaveLength(600);
    expect(echoModeRequestPlan("P")).toHaveLength(600);
    const { trace } = await probe({ requests: 6 });
    // each probe daemon: its warm-up, then 6 requests (an N daemon then has PR-865's timeout request)
    expect(trace.asks.slice(1).map((a) => a.length)).toEqual(
      trace.asks.slice(1).map((a) => (a.some((x) => x.body.stopAfterFirstFailure) ? 7 : 8)),
    );
  });

  test("the plan: N is no-echo, ECHOED, no-echo; P is stop, stop ECHOED, stop, no-stop, stop; then repeated", () => {
    const shape = (run: EchoRunKind, total: number) =>
      echoModeRequestPlan(run, total).map((q) => `${q.stop ? "s" : "-"}${q.echoed ? "E" : "-"}`);
    expect(shape("N", 3)).toEqual(["--", "-E", "--"]);
    expect(shape("P", 5)).toEqual(["s-", "sE", "s-", "--", "s-"]);
    expect(shape("N", 7)).toEqual(["--", "-E", "--", "--", "-E", "--", "--"]);
    expect(shape("P", 7)).toEqual(["s-", "sE", "s-", "--", "s-", "s-", "sE"]);
    expect(() => echoModeRequestPlan("P", 4)).toThrow(/fewer than the 5/);
  });

  // Review M4. Red: leave the repeating plan in the production-default cell (its echoes are never measured past request 2),
  // or drop P's stop cycle there, or reshape another cell too.
  test("the production-default cell (replay 0, T-flag) asks one echo, at request 2, in 600 requests; P keeps its stop cycle; other cells are unchanged", () => {
    expect(LONG_NO_ECHO_CELL).toEqual({ replay: false, mode: "T-flag" });
    for (const run of ["N", "P"] as const) {
      const long = echoModePlanFor(run, false, "T-flag");
      expect(long).toHaveLength(600);
      expect(long.filter((q) => q.echoed).map((q) => q.index)).toEqual([1]);
      // the first cycle is the base plan, unchanged
      const cycle = run === "N" ? 3 : 5;
      expect(long.slice(0, cycle)).toEqual(echoModeRequestPlan(run, 600).slice(0, cycle));
    }
    // P: every request still carries the stop except the base cycle's no-stop one, repeating every 5
    const p = echoModePlanFor("P", false, "T-flag");
    expect(p.map((q) => q.stop)).toEqual(echoModeRequestPlan("P", 600).map((q) => q.stop));
    expect(p.some((q) => !q.stop)).toBe(true);
    // every other cell is the repeating plan (many echoed requests)
    for (const [replay, mode] of [
      [true, "T-flag"],
      [false, "T-plain"],
      [false, "C-method"],
      [true, "T-plain"],
      [true, "C-method"],
    ] as const)
      for (const run of ["N", "P"] as const)
        expect(echoModePlanFor(run, replay, mode)).toEqual(echoModeRequestPlan(run, 600));
    expect(echoModeRequestPlan("N", 600).filter((q) => q.echoed).length).toBe(200);
  });

  // Red: generate resources from a table of fixed size, or reuse a name once the first plan is used up.
  test("resources: the first requests are the named ones; every request of a daemon, over all 600, gets names never used before on it", () => {
    expect(echoModeResources("N", 0)).toEqual({ e0: "MUT-Z", e1: "MUT-A", e2: "MUT-B" });
    expect(echoModeResources("N", 1)).toEqual({ e0: "MUT-V", e1: "MUT-I", e2: "MUT-J" });
    expect(echoModeResources("P", 1)).toEqual({ e0: "MUT-U", e1: "MUT-K", e2: "MUT-L" });
    expect(echoModeResources("P", 3)).toEqual({ e0: "MUT-X", e1: "MUT-E", e2: "MUT-F" });
    expect(echoModeResources("P", 4)).toEqual({ e0: "MUT-W", e1: "MUT-G", e2: "MUT-H" });
    for (const run of ["N", "P"] as const) {
      const seen = new Set<string>();
      for (const q of echoModeRequestPlan(run))
        for (const v of Object.values(echoModeResources(run, q.index))) {
          expect(seen.has(v)).toBe(false);
          seen.add(v);
        }
      expect(seen.size).toBe(600 * 3);
    }
  });

  test("a request carries two es entries, first and last, the readers ADJACENT; in P each entry (es and echo too) is its own stop group; the stop carries only in a stop request", async () => {
    const { trace } = await probe();
    for (const a of trace.asks.slice(1)) {
      for (const [i, x] of a.slice(1).entries()) {
        const entries = x.body.entries as BodyEntry[];
        const ids = entries.map((e) => e.id);
        if (ids[0] === "t1") continue; // PR-865's timeout request has its own test
        expect(ids[0]).toBe("s1");
        expect(ids[ids.length - 1]).toBe("s3");
        // no es between two readers: it would be exactly the extra entry an echo is
        expect(ids.slice(1, -1).some((id) => (ECHO_ES_IDS as readonly string[]).includes(id))).toBe(
          false,
        );
        const stop = x.body.stopAfterFirstFailure === true;
        for (const e of entries) expect(e.stopGroup).toBe(stop ? e.id : undefined);
        expect(typeof i).toBe("number");
      }
    }
  });

  // Red (review S2): start the warm daemon with `assemblyDirs: []` again.
  test("the daemons: a warm daemon with the folders and NO sidecar, then 12 started with the passed sidecar, EVERY folder and the probe's one cache; each closed", async () => {
    const { trace } = await probe();
    expect(trace.starts).toHaveLength(13);
    expect(trace.closes).toBe(13);
    const [warm, ...rest] = trace.starts;
    expect(warm?.opts.sidecar).toBeUndefined();
    expect(warm?.opts.assemblyDirs).toEqual([ASM_DIR]);
    expect(rest).toHaveLength(12);
    for (const s of rest) {
      expect(s.opts.sidecar).toBe(FAKE_SIDECAR);
      expect(s.opts.assemblyDirs).toEqual([ASM_DIR]);
    }
    // Red: give the daemons one shared cache again, or name them by anything but their index.
    // The warm step has `<root>/warm`; measured daemon k has its OWN `<root>/d<k>`, in loop order.
    expect(warm?.opts.cache).toBe(WARM_CACHE);
    expect(rest.map((s) => s.opts.cache)).toEqual(
      Array.from({ length: 12 }, (_, k) => DAEMON_CACHE(k)),
    );
    expect(new Set(trace.starts.map((s) => s.opts.cache)).size).toBe(13);
    // the loop order: replay, mode, then N before P; each (replay, mode, run) once
    expect(rest.map((s) => (s.replay ? 1 : 0)).join("")).toBe("000000111111");
    expect(trace.asks[0]).toHaveLength(1); // the warm step: one request
    // each probe daemon answers the backend's warm-up first, then the plan; an N daemon (even k) then the timeout request
    for (const [k, a] of trace.asks.slice(1).entries()) {
      expect((a[0]?.body.entries as BodyEntry[])[0]?.id).toBe("NONE|echo");
      expect(a).toHaveLength(1 + SMALL + (k % 2 === 0 ? 1 : 0));
    }
  });

  // Red: pass two folders as one, drop one, emit the folders only with a sidecar (review S2), or start the warm daemon with the sidecar.
  test("the serve argv: --dotnet-sidecar <dll> then one --dotnet-assembly-dir per folder; the warm daemon's has the folders and no sidecar", () => {
    const args = echoModeServeArgs("28", FAKE_SIDECAR, ["/a", "/b c"]);
    expect(args.slice(0, 5)).toEqual([
      "--bc-version",
      "28",
      "--no-download",
      "--environment",
      "onprem",
    ]);
    expect(args.slice(5)).toEqual([
      "--dotnet-sidecar",
      FAKE_SIDECAR.path,
      "--dotnet-assembly-dir",
      "/a",
      "--dotnet-assembly-dir",
      "/b c",
    ]);
    // the warm daemon: the folders, in order, and NO sidecar
    expect(echoModeServeArgs("28", undefined, ["/a", "/b c"]).slice(5)).toEqual([
      "--dotnet-assembly-dir",
      "/a",
      "--dotnet-assembly-dir",
      "/b c",
    ]);
    expect(echoModeServeArgs("28").join(" ")).not.toContain("dotnet");
  });

  // Red: build the echoed body by hand (another id shape, a missing echo, the wrong echo codeunit).
  // LIMIT (review m6): this pins the GROUPS the probe builds against `encodeGroups`. The base fields it passes to the
  // encoder are hand-built here, not the backend's `requestBase`, so a change to the real request's base fields (for
  // example a new flag the backend sends on every request) is NOT caught by this test.
  test("the echoed body and the warm-up are the backend's own encoding (encodeGroups)", () => {
    const res = { e0: "MUT-U", e1: "MUT-K", e2: "MUT-L" };
    const made = echoModeBody("T-flag", true, true, ["/a", "/t"], res, ["n1", "n3"]);
    const groups = [
      { mutantId: "MUT-K", codeunits: [ECHO_READER_ID] },
      { mutantId: "MUT-L", codeunits: [ECHO_READER_ID] },
    ];
    const theirs = encodeGroups(
      groups,
      ECHO_ECHO_ID,
      undefined,
      (_cu, g) =>
        g.mutantId === "MUT-L"
          ? [`${ECHO_MODE_CU}.B_Writer`, `${ECHO_MODE_CU}.C_Reader2`]
          : undefined,
      true,
    );
    const mine = (made.body.entries as BodyEntry[]).filter(
      (e) => !(ECHO_ES_IDS as readonly string[]).includes(e.id),
    );
    expect(mine.map((e) => e.id)).toEqual(theirs.map((e) => e.id));
    expect(mine.map((e) => e.id)).toEqual([
      "MUT-K|echo",
      `MUT-K|${ECHO_READER_ID}`,
      "MUT-L|echo",
      `MUT-L|${ECHO_READER_ID}`,
    ]);
    for (const [i, e] of theirs.entries()) {
      expect(mine[i]?.resources).toEqual(e.resources);
      expect(mine[i]).toMatchObject({ test: e.test });
      expect(e.resources).toEqual({ [SELECTOR_RESOURCE_NAME]: e.mutantId });
    }
    expect(theirs[0]?.test).toBe(`Codeunit${ECHO_ECHO_ID}.`);
    // the without-echo twin: the same groups, no echo entry (what a lifted request sends)
    const plain = echoModeBody("T-flag", true, false, ["/a", "/t"], res, ["n1", "n3"]);
    expect((plain.body.entries as BodyEntry[]).map((e) => e.id)).toEqual([
      "s1",
      `MUT-K|${ECHO_READER_ID}`,
      `MUT-L|${ECHO_READER_ID}`,
      "s3",
    ]);
    // C-method: e1 and e2 are the backend's isolated calls
    const c = echoModeBody("C-method", false, true, ["/a", "/t"], res, ["n1", "n3"]);
    expect((c.body.entries as BodyEntry[]).map((e) => `${e.id}`)).toEqual([
      "s1",
      "MUT-U|echo",
      `MUT-U|${ECHO_READER_ID}`,
      "MUT-K|echo",
      `MUT-K|${ECHO_READER_ID}|1`,
      "MUT-L|echo",
      `MUT-L|${ECHO_READER_ID}|2`,
      "s3",
    ]);
    expect(SELECTOR_RESOURCE_NAME).toBe(ENTRY_RESOURCE);
    // the warm-up: NONE group over the reader codeunit with its echo, as the backend's warm-up
    const warm = echoModeWarmupBody("T-flag", ["/a", "/t"]);
    expect((warm.entries as BodyEntry[]).map((e) => e.id)).toEqual([
      "NONE|echo",
      `NONE|${ECHO_READER_ID}`,
    ]);
    expect(echoModeWarmStepBody(["/a"], "n").entries).toHaveLength(1);
  });

  test("an echoed request's expected rows hold each group's echo row before its readers (contract code)", () => {
    const layout: EchoLayout = {
      ids: { e1: "r1", e2: "r2" },
      echoIds: { e1: "x1", e2: "x2" },
    };
    expect(echoModeExpectedRows("T-flag", false, layout)).toEqual([
      ["s1", "Proof", "es"],
      ["x1", "Echo", "echo"],
      ["r1", "A_Reader1", "fail"],
      ["r1", "B_Writer", "pass"],
      ["r1", "C_Reader2", "fail"],
      ["x2", "Echo", "echo"],
      ["r2", "A_Reader1", "fail"],
      ["s3", "Proof", "es"],
    ]);
    expect(echoModeExpectedRows("T-plain", true, { ids: layout.ids }).map((r) => r[2])).toEqual([
      "es",
      "fail",
      "skip",
      "skip",
      "fail",
      "es",
    ]);
    const c: EchoLayout = {
      ids: { e0: "r0", e1: "r1", e2: "r2" },
      echoIds: { e0: "x0", e1: "x1", e2: "x2" },
    };
    expect(echoModeExpectedRows("C-method", true, c).map((r) => `${r[0]}:${r[1]}:${r[2]}`)).toEqual(
      [
        "s1:Proof:es",
        "x0:Echo:echo",
        "r0:A_Reader1:fail",
        "r0:B_Writer:skip",
        "r0:C_Reader2:skip",
        "x1:Echo:echo",
        "r1:B_Writer:pass",
        "x2:Echo:echo",
        "r2:A_Reader1:fail",
        "s3:Proof:es",
      ],
    );
    expect(() =>
      echoModeBody("T-flag", false, false, [], echoModeResources("N", 0), ["one"]),
    ).toThrow(/es entries/);
  });
});

describe("PR-680 r5b: the probe's AL", () => {
  test("the readers are PR-442's AL moved by a mechanical rename: ids into 50810-50829, P442 to P680, nothing else", () => {
    expect(ECHO_NAME_FROM).toBe("P442");
    expect(ECHO_NAME_TO).toBe("P680");
    const back = (s: string) =>
      s
        .replaceAll("P680", "P442")
        .replace(
          /\b508[12]\d\b/g,
          (id) => Object.entries(ECHO_ID_MAP).find(([, to]) => to === id)?.[0] ?? id,
        );
    expect(back(RENAMED_SELECTOR_AL)).toBe(ENTRY_TARGET_AL);
    expect(back(RENAMED_READERS_AL)).toBe(ENTRY_TESTS_AL);
    for (const id of new Set(`${ENTRY_TARGET_AL}${ENTRY_TESTS_AL}`.match(/\b504[56]\d\b/g)))
      expect(ECHO_ID_MAP[id]).toBeDefined();
    expect(() => renameEntryAl("codeunit 50469 x { }")).toThrow(/no mapping/);
  });

  // Red: drop one of the three insertions, or add anything else to the readers.
  test("A_Reader1's added .NET call is pinned: exactly three insertions into the renamed readers, no selector state touched", () => {
    const out = readersWithDotnetCall();
    // removing the three insertions gives the renamed readers back, byte for byte
    const undone = out
      .replace("        Extra: Text;\n", "")
      .replace(
        `    procedure A_Reader1()
    var
        Selector: Codeunit "P680 Selector";
        Dn: Codeunit "P680 Dn";
        Read: Text;
    begin
        Read := Selector.Current();
        Extra := StrSubstNo(' dn=%1 asm=%2', Dn.Round(Selector.Fresh()), Dn.ProbeAsm());
        Report();
    end;
`,
        `    procedure A_Reader1()
    begin
        Report();
    end;
`,
      )
      .replace("Error(Part1 + Part2 + Extra);", "Error(Part1 + Part2);");
    expect(undone).toBe(RENAMED_READERS_AL);
    // it reads the selector FIRST, then calls .NET, then reports
    const body = out.slice(out.indexOf("procedure A_Reader1"), out.indexOf("procedure B_Writer"));
    expect(body.indexOf("Selector.Current()")).toBeLessThan(body.indexOf("Dn.Round"));
    expect(body.indexOf("Dn.Round")).toBeLessThan(body.indexOf("Report()"));
    // the other reader, the writer and the shared state are untouched
    expect(out).toContain(`procedure C_Reader2()
    begin
        Report();
    end;`);
    // a source that drifted from what the insertions expect is refused, never half-patched
    expect(() => readersWithDotnetCall("codeunit 1 x { }")).toThrow(/exactly once/);
  });

  // Red: put a cwd read back into the AL (al-runner's policy refuses Directory, Environment, File, Path, AppDomain and
  // Process: the NotRun row would make every es row, and so both keys, unmeasurable).
  test("the extra target AL names the configured probe type and reads base and the probe's assembly, and has NO cwd read", () => {
    const al = probeTargetAl({ assembly: "My.Asm", type: "My.Ns.T" });
    expect(al).toContain('assembly("My.Asm")');
    expect(al).toContain('type("My.Ns.T"; "P680 Probe")');
    expect(al).toContain("Context.BaseDirectory");
    // Red: go back to GetDotNetType on an unassigned variable (al-runner refuses it: "not pinned"), or drop the
    // constructor, or read Location off something that was never constructed.
    expect(al).not.toContain("GetDotNetType");
    const ctor = al.indexOf("Probe := Probe.T();");
    expect(ctor).toBeGreaterThan(0);
    expect(al.indexOf("T := Probe.GetType();")).toBeGreaterThan(ctor);
    expect(al.indexOf("A := T.Assembly;")).toBeGreaterThan(ctor);
    expect(al.indexOf("A.Location")).toBeGreaterThan(ctor);
    for (const banned of [
      "Cwd",
      "cwd",
      "Directory",
      "Environment",
      "CurrentDirectory",
      "GetCurrentDirectory",
      "AppDomain",
      "Process",
      "System.IO",
    ])
      expect(al.replaceAll("Context.BaseDirectory", ""), banned).not.toContain(banned);
  });

  test("the written apps use unique object ids, all in 50810-50829", async () => {
    const { root } = await probe();
    const { readFile } = await import("node:fs/promises");
    const a = await readFile(join(root, "echo-mode", "app", "src", "Probe.al"), "utf8");
    const t = await readFile(join(root, "echo-mode", "tests", "src", "ProbeTests.al"), "utf8");
    const ids = [...`${a}\n${t}`.matchAll(/^(?:codeunit|table) (\d+) /gm)].map((m) => m[1] ?? "");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(12);
    for (const id of ids) {
      expect(Number(id)).toBeGreaterThanOrEqual(50810);
      expect(Number(id)).toBeLessThanOrEqual(50829);
    }
    expect(ids).toContain(String(ECHO_ECHO_ID));
    expect(t).toContain("Extra: Text;");
  });

  // Red: put the Echo codeunit back in the tests app: its GetResourceAsText finds no resource there (the resource folder
  // is the TARGET's), every echoed request's echo entry fails and both keys read a dead probe (smoke 3acd66932).
  test("the Echo codeunit is in the TARGET app next to the selector, with its Test subtype and MEASURED message, and not in the tests app", async () => {
    const { root } = await probe();
    const { readFile } = await import("node:fs/promises");
    const a = await readFile(join(root, "echo-mode", "app", "src", "Probe.al"), "utf8");
    const t = await readFile(join(root, "echo-mode", "tests", "src", "ProbeTests.al"), "utf8");
    const head = `codeunit ${ECHO_ECHO_ID} "P680 Echo Tests"`;
    expect(a).toContain(head);
    expect(t).not.toContain(head);
    expect(t).not.toContain("MEASURED echo=");
    const echo = a.slice(a.indexOf(head));
    expect(echo).toContain("Subtype = Test;");
    expect(echo).toContain("NavApp.GetResourceAsText('active-mutant.txt'");
    expect(echo).toContain("Error('MEASURED echo=%1 selector=%2', Written, Seen);");
    expect(a).toMatch(/codeunit \d+ "P680 Selector"/);
    // the target's id ranges allow the echo id
    const json = JSON.parse(await readFile(join(root, "echo-mode", "app", "app.json"), "utf8")) as {
      idRanges: { from: number; to: number }[];
    };
    expect(json.idRanges.some((r) => r.from <= ECHO_ECHO_ID && ECHO_ECHO_ID <= r.to)).toBe(true);
  });
});

describe("PR-680: evidence, the raw material behind an unmeasurable or diverged key", () => {
  const warmRow = (message: string): EchoModeAnswer => ({
    rows: [{ entry: "w0", name: `${ECHO_ES_CU}.Proof`, status: "fail", notRun: false, message }],
    hashes: {},
  });
  const evOf = (f: ReturnType<typeof judgeEchoModeFacts>): string[] =>
    f.map((x) => x.evidence ?? "");

  // Red: build the warm refusal without the answer (the old "sidecar=none" with no way to see what came back).
  test("(a) a failed warm step stores its failed text", async () => {
    const r = await judged({
      sim: { warm: () => ({ failed: "protocol: compile refused AL0185" }) },
    });
    expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
    for (const e of evOf(r.facts)) expect(e).toContain("failed: protocol: compile refused AL0185");
  });

  // Red: store only the verdict text, not the rows the warm step answered.
  test("(b) a warm step whose rows lack MEASURED stores the rows as the server returned them", async () => {
    const r = await judged({
      sim: { warm: () => warmRow("Error: a compile refusal, no MEASURED line") },
    });
    expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
    for (const e of evOf(r.facts)) {
      expect(e).toContain("rows: [");
      expect(e).toContain("a compile refusal, no MEASURED line");
      expect(e).toContain('"status":"fail"');
    }
  });

  // Red: drop the cut, or the marker (a reader could not tell the text was cut).
  test("(c) the cap cuts with a visible marker naming how much was cut", () => {
    const out = capEvidence("x".repeat(EVIDENCE_CAP + 123));
    expect(out).toBe(`${"x".repeat(EVIDENCE_CAP)}...(cut, 123 chars)`);
    expect(capEvidence("short")).toBe("short");
    expect(capEvidence("x".repeat(EVIDENCE_CAP))).toBe("x".repeat(EVIDENCE_CAP));
    // Red (gap 1): change the cap's value; the literal is pinned here, not through the imported constant.
    expect(EVIDENCE_CAP).toBe(4000);
    expect(capEvidence("x".repeat(4001)).endsWith("...(cut, 1 chars)")).toBe(true);
    expect(capEvidence("x".repeat(4001))).toHaveLength(4000 + "...(cut, 1 chars)".length);
    expect(capEvidence("x".repeat(4000))).toHaveLength(4000);
  });

  // Red: a refuse() path that passes no evidence (or an empty one).
  test("(d) every refusal path sets evidence, naming the raw thing it judged", async () => {
    const cases: [string, ProbeOpts, string][] = [
      ["no folders", { config: { ...CONFIG, assemblyDirs: [] } }, "config assemblyDirs: []"],
      ["fingerprint fails", { fingerprintFails: true }, "fingerprint of"],
      ["folders changed after", { fingerprintAfter: "changed" }, "before:"],
      ["fingerprint throws after", { fingerprintAfter: "throws" }, "second fingerprint threw"],
      ["warm failed", { sim: { warm: () => ({ failed: "boom" }) } }, "failed: boom"],
      [
        "warm wrong rows",
        { sim: { warm: () => warmRow("MEASURED sidecar=REFUSED base=/x cwd=/y") } },
        "REFUSED",
      ],
      [
        "warm built no dll",
        { cache: { afterWarm: { ...GOOD_CACHE, embeddedDlls: [] } } },
        "cache after the warm step",
      ],
      [
        "a daemon's own cache lacks run/",
        { cache: { daemon: (k) => (k === 0 ? { ...GOOD_CACHE, hasRun: false } : undefined) } },
        "its own cache listing",
      ],
      [
        "the warm build could not be put into a daemon's cache",
        { prepare: async () => "copy refused" },
        "copy refused",
      ],
      // Red (gap 2): drop `v.evid.es ??= raw()` (the "(none)" fallback would still contain "first raw:").
      ["es fault", { sim: { es: () => ({ sidecar: "REFUSED" }) } }, "first raw: N replay=0"],
      ["request failed", { sim: { fail: (i) => i.req === 2 } }, "failed: request-failed: fake"],
      [
        "warm-up failed",
        { sim: { warmup: () => ({ failed: "no answer from warm-up" }) } },
        "no answer from warm-up",
      ],
      ["bad hash (dead probe)", { sim: { hash: () => "f".repeat(64) } }, "rows: ["],
    ];
    for (const [name, opts, want] of cases) {
      const r = await judged(opts);
      const bad = r.facts.filter((f) => f.verdict === "unmeasurable");
      expect(bad.length, name).toBeGreaterThan(0);
      for (const f of bad) {
        expect(f.evidence, name).toBeDefined();
        expect(f.evidence ?? "", name).toContain(want);
      }
    }
    // a request out of plan: the as-built and planned summaries
    const planned = await probe();
    const reversed = {
      ...planned.input,
      runs: planned.input.runs.map((x) =>
        x.run === "P" && !x.replay && x.mode === "T-flag"
          ? { ...x, requests: [...x.requests].reverse() }
          : x,
      ),
    };
    const ooo = judgeEchoModeFacts(reversed).find((f) => f.verdict === "unmeasurable");
    expect(ooo?.evidence).toContain("as built [");
    expect(ooo?.evidence).toContain("vs planned [");
    // Red (gap 3): drop the `r === undefined` evidence in judgeRuns.
    const noRun = judgeEchoModeFacts({
      ...planned.input,
      runs: planned.input.runs.filter((x) => !(x.run === "N" && !x.replay && x.mode === "T-flag")),
    }).find((f) => f.fact === "echo-drop:sidecar+timeout-stop");
    expect(noRun?.verdict).toBe("unmeasurable");
    expect(noRun?.evidence).toContain("holds no such run");
    // a diverged key keeps the FIRST diverging request's raw rows, not a later one's
    // Red (gap 4): `??=` turned into `=` (the last diverging request wins).
    const carry = await judged({
      sim: {
        carry: (i, _e, name) =>
          i.run === "N" && name === "A_Reader1" && i.req === 1
            ? "MUT-FIRST"
            : i.run === "N" && name === "A_Reader1" && i.req === 3
              ? "MUT-SECOND"
              : undefined,
      },
    });
    const div = carry.facts.find((f) => f.verdict === "diverged");
    expect(div?.evidence).toContain("MUT-FIRST");
    expect(div?.evidence).not.toContain("MUT-SECOND");
    expect(div?.evidence).toContain("rows: [");
    // a matching key has none
    expect((await judged()).facts.every((f) => f.evidence === undefined)).toBe(true);
  });

  // Red: take any string, or drop the type check.
  test("(e) the output parser accepts a string evidence and refuses a non-string one", () => {
    const text = (evidence: unknown) =>
      JSON.stringify({
        binarySha256: "a".repeat(64),
        sidecarSha256: "b".repeat(64),
        assemblyDirs: ["/x"],
        assemblyHash: "c".repeat(64),
        assemblyFiles: 1,
        requests: 600,
        pool: 4,
        facts: ECHO_MODE_FACTS.map((fact) => ({
          fact,
          verdict: "unmeasurable",
          detail: "d",
          measured: false,
          ...(evidence === undefined ? {} : { evidence }),
        })),
      });
    expect(parseEchoModeFile(text("raw")).facts[0]?.evidence).toBe("raw");
    expect(parseEchoModeFile(text(undefined)).facts[0]?.evidence).toBeUndefined();
    for (const bad of [3, null, { a: 1 }, ["x"]])
      expect(() => parseEchoModeFile(text(bad))).toThrow("non-string evidence");
  });
});

describe("PR-680: the record's config-file fields", () => {
  const row = {
    id: "edge-x",
    track: "edge",
    version: "v",
    binarySha256: "a".repeat(64),
    readingsFrom: "p",
    readingsDigest: "c".repeat(64),
    lethalCommit: "b".repeat(40),
    gatedAt: "2026-12-05T00:00:00Z",
  };
  const parse = (extra: Record<string, unknown>) =>
    parseGatedBuilds([{ ...row, ...extra }], new Set(["p"]));

  // Red: leave the key out of GATED_BUILD_KEYS (a good record is refused), or skip its check (a bad one passes).
  test("the ledger parser reads a 64-hex config sha or 'missing' and the dirs sha, and refuses anything else by name", () => {
    expect(() => parse({ echoDropConfigSha: "d".repeat(64) })).not.toThrow();
    expect(() => parse({ echoDropConfigSha: "missing" })).not.toThrow();
    expect(() => parse({ echoDropAssemblyDirsSha: "e".repeat(64) })).not.toThrow();
    for (const bad of ["", "MISSING", "d".repeat(63), "D".repeat(64), 3, null])
      expect(() => parse({ echoDropConfigSha: bad })).toThrow("bad echoDropConfigSha");
    for (const bad of ["", "missing", "e".repeat(63), "E".repeat(64), 3, null])
      expect(() => parse({ echoDropAssemblyDirsSha: bad })).toThrow("bad echoDropAssemblyDirsSha");
  });

  // S1. Red: allow the two path keys in the ledger again (GATED_BUILD_KEYS / the LEDGER_PATH_KEYS refusal): a machine path
  // would be committed to a public repo.
  test("a ledger entry carrying echoDropAssemblyDirs or echoDropConfigPath is refused by name", () => {
    expect(() => parse({ echoDropAssemblyDirs: ["/some/folder"] })).toThrow(
      /echoDropAssemblyDirs.*machine path/,
    );
    expect(() => parse({ echoDropConfigPath: "/gate/echo-mode.config.json" })).toThrow(
      /echoDropConfigPath.*machine path/,
    );
    // even a well-formed one, and even next to the sha that should replace it
    expect(() =>
      parse({ echoDropAssemblyDirs: ["/a"], echoDropAssemblyDirsSha: "e".repeat(64) }),
    ).toThrow(/machine path/);
  });

  // Red: skip the echoDropPool check in gatedBuildFault, or accept 0 / a fraction, or leave the key out of GATED_BUILD_KEYS.
  test("echoDropPool: the entries parser takes a positive integer; the .gated reader drops anything else", () => {
    expect(() => parse({ echoDropPool: 4 })).not.toThrow();
    for (const bad of [0, -1, 1.5, "4", null])
      expect(() => parse({ echoDropPool: bad })).toThrow("bad echoDropPool");
    const base = { version: "v", binarySha256: "a".repeat(64), lethalCommit: "b".repeat(40) };
    const read = (pool: unknown) =>
      parseGated(JSON.stringify({ ...base, echoDropPool: pool }), "x").echoDropPool;
    expect(read(4)).toBe(4);
    for (const bad of [0, 1.5, "4", null]) expect(read(bad)).toBeUndefined();
  });

  // The .gated READER (parseGated) drops a malformed field, never throws. Red: remove `isAbsolute(...)` from
  // echoDropAssemblyFields, or widen ECHO_CONFIG_SHA (so "none" or a short hex passes).
  test("the .gated reader drops a relative path and a bad sha256, and keeps a good pair (hex, or 'missing')", () => {
    const base = {
      version: "v",
      binarySha256: "a".repeat(64),
      lethalCommit: "b".repeat(40),
    };
    const read = (extra: Record<string, unknown>) =>
      parseGated(JSON.stringify({ ...base, ...extra }), "x");
    const bad = read({ echoDropConfigPath: "relative/echo.json", echoDropConfigSha: "none" });
    expect(bad.echoDropConfigPath).toBeUndefined();
    expect(bad.echoDropConfigSha).toBeUndefined();
    const short = read({ echoDropConfigSha: "d".repeat(63) });
    expect(short.echoDropConfigSha).toBeUndefined();
    const hex = read({ echoDropConfigPath: "/gate/echo.json", echoDropConfigSha: "d".repeat(64) });
    expect([hex.echoDropConfigPath, hex.echoDropConfigSha]).toEqual([
      "/gate/echo.json",
      "d".repeat(64),
    ]);
    const missing = read({ echoDropConfigPath: "/gate/echo.json", echoDropConfigSha: "missing" });
    expect([missing.echoDropConfigPath, missing.echoDropConfigSha]).toEqual([
      "/gate/echo.json",
      "missing",
    ]);
  });
});

describe("PR-680 r5b: the gate config entry and the folders' fingerprint", () => {
  test("the config entry is strict: absolute folders, a clean assembly and type name; anything else throws", () => {
    const ok = { assemblyDirs: ["/a/b"], probeType: { assembly: "A.B", type: "N.T" } };
    expect(parseEchoModeConfig(ok).assemblyDirs).toEqual(["/a/b"]);
    expect(() => parseEchoModeConfig({ ...ok, assemblyDirs: [] })).toThrow(/non-empty/);
    expect(() => parseEchoModeConfig({ ...ok, assemblyDirs: ["rel"] })).toThrow(/absolute/);
    expect(() => parseEchoModeConfig({ ...ok, probeType: { assembly: 'x")', type: "T" } })).toThrow(
      /assembly name/,
    );
    expect(() => parseEchoModeConfig({ ...ok, probeType: { assembly: "A", type: "T;{" } })).toThrow(
      /type name/,
    );
    expect(() => parseEchoModeConfig(undefined)).toThrow();
  });

  // Review M5. Red: allow '+' in the type name again: a nested type builds `Probe.<last part>()`, invalid AL.
  test("a nested probe type ('+') is refused at config parse with a named error", () => {
    const ok = { assemblyDirs: ["/a/b"], probeType: { assembly: "A.B", type: "N.T" } };
    expect(() =>
      parseEchoModeConfig({ ...ok, probeType: { assembly: "A.B", type: "N.Outer+Inner" } }),
    ).toThrow(/nested type/);
    expect(() =>
      parseEchoModeConfig({ ...ok, probeType: { assembly: "A.B", type: "N.Outer+Inner" } }),
    ).toThrow(/probeType\.type/);
    expect(parseEchoModeConfig(ok).probeType.type).toBe("N.T");
  });

  // Red: leave mtime out of the line, sort the lines no more, or sort the folders again (review m2: the order given is kept).
  test("the fingerprint sees a file added, removed, resized or rewritten; folders are realpaths in the ORDER GIVEN; one function", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-fp-"));
    roots.push(root);
    const a = join(root, "b-dir");
    const b = join(root, "a-dir");
    await mkdir(join(a, "sub"), { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(join(a, "sub", "x.dll"), "xx");
    await writeFile(join(b, "y.dll"), "yyyy");
    const base = await assemblyFingerprint([a, b]);
    expect(base.dirs).toEqual([await realpath(a), await realpath(b)]); // b-dir before a-dir: not sorted
    expect(base.files).toBe(2);
    const swapped = await assemblyFingerprint([b, a]);
    expect(swapped.dirs).toEqual([await realpath(b), await realpath(a)]); // the order given is kept
    expect(swapped.hash).toBe(base.hash); // the listing itself does not depend on it
    const hash = async () => (await assemblyFingerprint([a, b])).hash;
    await writeFile(join(b, "z.dll"), "z"); // added
    const added = await hash();
    expect(added).not.toBe(base.hash);
    await rm(join(b, "z.dll")); // removed again
    expect(await hash()).toBe(base.hash);
    await truncate(join(b, "y.dll"), 2); // resized
    const resized = await hash();
    expect(resized).not.toBe(base.hash);
    await writeFile(join(b, "y.dll"), "yy"); // rewritten, same size as now
    await utimes(join(b, "y.dll"), new Date(1_000_000), new Date(1_000_000));
    expect(await hash()).not.toBe(resized);
    // a folder that does not resolve throws by name, never an empty fingerprint
    await expect(assemblyFingerprint([join(root, "missing")])).rejects.toThrow(
      AssemblyFingerprintError,
    );
  });

  // Red (review 8b): drop the size from the line (a resize that restores mtime would go unseen) or the relative path
  // (a rename that keeps size and mtime would go unseen).
  test("the fingerprint sees a same-mtime resize and a same-size, same-mtime rename", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-fp2-"));
    roots.push(root);
    const f = join(root, "x.dll");
    const when = new Date(2_000_000_000);
    await writeFile(f, "xx");
    await utimes(f, when, when);
    const base = (await assemblyFingerprint([root])).hash;
    await writeFile(f, "xxxx"); // resized
    await utimes(f, when, when); // mtime restored
    const resized = (await assemblyFingerprint([root])).hash;
    expect(resized).not.toBe(base);
    await writeFile(f, "xx");
    await utimes(f, when, when);
    expect((await assemblyFingerprint([root])).hash).toBe(base); // back to the first bytes: the first hash
    await rename(f, join(root, "q.dll")); // same size, same mtime, another name
    expect((await stat(join(root, "q.dll"))).mtimeMs).toBe(when.getTime());
    expect((await assemblyFingerprint([root])).hash).not.toBe(base);
  });

  // Review m3(a), the choice made: a symlinked DIRECTORY inside a folder makes the fingerprint THROW (no walk, no cycle guard).
  // Red: follow it silently (skip it, as a non-file) and the listing would miss what it holds.
  test("a symlinked subdirectory throws by name; a symlink to a file is followed", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-fp3-"));
    roots.push(root);
    const other = await mkdtemp(join(tmpdir(), "pr680-fp3o-"));
    roots.push(other);
    await writeFile(join(root, "a.dll"), "aa");
    await writeFile(join(other, "b.dll"), "bb");
    await symlink(join(other, "b.dll"), join(root, "b-link.dll"));
    expect((await assemblyFingerprint([root])).files).toBe(2);
    await symlink(other, join(root, "sub-link"));
    await expect(assemblyFingerprint([root])).rejects.toThrow(/symlink to a directory/);
  });

  // The walk is R631's walker, which SKIPS a dangling link; the fingerprint must refuse it, never hash around it.
  // Red: drop the `skippedLinks` check and the dangling link is silently left out of the hash.
  test("a dangling link in a folder throws by name", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-fp4-"));
    roots.push(root);
    await writeFile(join(root, "a.dll"), "aa");
    await symlink(join(root, "gone.dll"), join(root, "dangling.dll"));
    await expect(assemblyFingerprint([root])).rejects.toThrow(
      /dangling\.dll is a link that cannot be read/,
    );
  });
});

describe("PR-680 r5b: the judge", () => {
  test("a carry in a key's own runs reads diverged for THAT key only, and prints its line", async () => {
    const n = await judged({
      sim: {
        carry: (i, e, name) =>
          i.run === "N" && name === "A_Reader1" && i.req === 4 ? "MUT-OTHER" : undefined,
      },
    });
    expect(verdicts(n.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "diverged",
      "echo-drop:sidecar+stop": "matches",
    });
    expect(n.facts.find((f) => f.verdict === "diverged")?.measured).toBe(true);
    expect(echoModeCarryLine("echo-drop:sidecar+timeout-stop")).toBe(
      "al-runner-v3-echo-mode-carry: echo-drop:sidecar+timeout-stop",
    );
    const p = await judged({
      sim: {
        carry: (i, e, name) =>
          i.run === "P" && name === "A_Reader1" && i.req === 4 ? "MUT-OTHER" : undefined,
      },
    });
    expect(verdicts(p.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "diverged",
    });
  });

  // Red: judge only the first requests of a daemon.
  test("a carry only in a P daemon's LAST request reads diverged for sidecar+stop only", async () => {
    const f = (
      await judged({
        sim: {
          carry: (i, _e, name) =>
            i.run === "P" && i.req === SMALL - 1 && name === "A_Reader1" ? "MUT-OTHER" : undefined,
        },
      })
    ).facts;
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "diverged",
    });
  });

  // Red: judge only the first reader of each entry, or skip the A_Reader1 round trip's successor.
  test("a carry only across the reader that called .NET (the entry AFTER A_Reader1's round trip) reads diverged", async () => {
    const f = (
      await judged({
        sim: {
          // e2's A_Reader1 only (the reader after the entry that called .NET), in the N runs
          carry: (i, entry, name) =>
            i.run === "N" && name === "A_Reader1" && isE2(i, entry) ? "MUT-OTHER" : undefined,
        },
      })
    ).facts;
    expect(verdicts(f)["echo-drop:sidecar+timeout-stop"]).toBe("diverged");
  });

  // Red: judge the echoed request's rows loosely, or skip the request after it.
  test("a carry only after the echoed request (the request that follows it) reads diverged", async () => {
    const f = (
      await judged({
        sim: {
          carry: (i, _e, name) =>
            i.run === "N" && i.req === 2 && name === "A_Reader1" ? "MUT-OTHER" : undefined,
        },
      })
    ).facts;
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "diverged",
      "echo-drop:sidecar+stop": "matches",
    });
  });

  test("an echo whose selector read is another resource reads diverged; an echo that did not read its own resource is a dead probe", async () => {
    const f = (
      await judged({
        sim: {
          echo: (i, _e, _own) =>
            i.run === "N" && i.echoed ? { selector: "MUT-OTHER" } : undefined,
        },
      })
    ).facts;
    expect(verdicts(f)["echo-drop:sidecar+timeout-stop"]).toBe("diverged");
    const d = (
      await judged({
        sim: {
          echo: (i, _e, _own) => (i.run === "P" && i.echoed ? { echo: "MUT-OTHER" } : undefined),
        },
      })
    ).facts;
    expect(verdicts(d)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
  });

  test("every one of PR-442's 13 other channels is judged, per key: e2 reading another value is a carry for THAT key only", async () => {
    for (const { key } of Object.values(ENTRY_CHANNELS)) {
      if (key === "selector") continue;
      const f = (
        await judged({
          sim: {
            channels: (i, e, name, _c, base) =>
              i.run === "P" && i.req === 1 && name === "A_Reader1" && isE2(i, e)
                ? { ...base, [key]: key === "workdate" ? "2031-01-01" : "7" }
                : base,
          },
        })
      ).facts;
      expect(verdicts(f)).toEqual({
        "echo-drop:sidecar+timeout-stop": "matches",
        "echo-drop:sidecar+stop": "diverged",
      });
    }
  });

  test("a reader that does not report a channel, or a first reader that is not the clean default, is a dead probe for its key", async () => {
    const omit = (
      await judged({
        sim: {
          channels: (i, _e, name, _c, base) =>
            i.run === "N" && name === "C_Reader2" ? { ...base, lib: "<omit>" } : base,
        },
      })
    ).facts;
    expect(verdicts(omit)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    const dirty = (
      await judged({
        sim: {
          channels: (i, _e, name, _c, base) =>
            i.run === "P" && i.req === 3 && name === "A_Reader1" ? { ...base, appSI: "7" } : base,
        },
      })
    ).facts;
    expect(verdicts(dirty)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
  });

  test("a control that reads the default (a live channel the writer did not move) is a dead probe: request judged at FULL strength", async () => {
    const f = (
      await judged({
        sim: {
          channels: (i, _e, _n, isCtrl, base) =>
            i.run === "N" && i.req === 4 && isCtrl ? { ...base, appSI: "0" } : base,
        },
      })
    ).facts;
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
  });

  test("R1399: a writer whose writes are gone is a dead probe for the whole key, never a match", async () => {
    const f = (await judged({ sim: { writerDead: (i) => i.run === "N" && i.req === 4 } })).facts;
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
  });

  test("workdate carries only when e2 reads the WRITTEN date, never merely another one", async () => {
    const other = (
      await judged({
        sim: {
          channels: (i, e, name, _c, base) =>
            i.run === "N" && name === "A_Reader1" && isE2(i, e)
              ? { ...base, workdate: "2030-12-31" }
              : base,
        },
      })
    ).facts;
    expect(verdicts(other)).toEqual(MATCH);
    const written = (
      await judged({
        sim: {
          channels: (i, e, name, _c, base) =>
            i.run === "N" && i.req === 4 && name === "A_Reader1" && isE2(i, e)
              ? { ...base, workdate: "2031-01-01" }
              : base,
        },
      })
    ).facts;
    expect(verdicts(written)).toEqual({
      "echo-drop:sidecar+timeout-stop": "diverged",
      "echo-drop:sidecar+stop": "matches",
    });
  });

  test("A_Reader1's dn must be its own resource and its asm must lie under a configured folder, else a dead probe for the key", async () => {
    const dn = (
      await judged({
        sim: {
          dotnet: (i, _e, own) => (i.run === "N" && i.req === 1 ? { dn: `${own}x` } : undefined),
        },
      })
    ).facts;
    expect(verdicts(dn)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    const asm = (
      await judged({
        sim: {
          dotnet: (i) =>
            i.run === "P" && i.req === 0 ? { asm: "/elsewhere/Probe.dll" } : undefined,
        },
      })
    ).facts;
    expect(verdicts(asm)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
  });

  test("a wrong or missing resourcesHash on any entry is unmeasurable (the key it covers), not a carry", async () => {
    const f = (
      await judged({
        sim: {
          hash: (i, e, right) =>
            i.run === "N" && i.req === 1 && e === "s1" ? "0".repeat(64) : right,
        },
      })
    ).facts;
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    const none = (
      await judged({
        sim: {
          hash: (i, e, right) =>
            i.run === "P" && i.req === 1 && e.endsWith("|echo") ? undefined : right,
        },
      })
    ).facts;
    expect(verdicts(none)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
  });

  test("a failed request, a missing warm-up answer and a run missing are unmeasurable for the key they cover", async () => {
    const failed = (await judged({ sim: { fail: (i) => i.run === "N" && i.req === 3 } })).facts;
    expect(verdicts(failed)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    const noWarmup = (
      await judged({
        sim: { warmup: (i) => (i.mode === "T-flag" ? { failed: "no answer" } : undefined) },
      })
    ).facts;
    expect(verdicts(noWarmup)).toEqual(ALL("unmeasurable"));
    const r = await probe();
    const cut: EchoModeJudgeInput = {
      ...r.input,
      runs: r.input.runs.filter((x) => !(x.run === "P" && x.replay && x.mode === "C-method")),
    };
    expect(verdicts(judgeEchoModeFacts(cut))).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
  });

  test("runs whose requests are out of order, repeated or short are unmeasurable, never judged", async () => {
    const r = await probe();
    const change = (
      f: (
        reqs: EchoModeJudgeInput["runs"][number]["requests"],
      ) => EchoModeJudgeInput["runs"][number]["requests"],
    ) => ({
      ...r.input,
      runs: r.input.runs.map((x) =>
        x.run === "P" && !x.replay && x.mode === "T-flag" ? { ...x, requests: f(x.requests) } : x,
      ),
    });
    for (const f of [
      (q: EchoModeJudgeInput["runs"][number]["requests"]) => [...q].reverse(),
      (q: EchoModeJudgeInput["runs"][number]["requests"]) => q.slice(0, -1),
      (q: EchoModeJudgeInput["runs"][number]["requests"]) => [...q, ...q.slice(0, 1)],
    ])
      expect(verdicts(judgeEchoModeFacts(change(f)))).toEqual({
        "echo-drop:sidecar+timeout-stop": "matches",
        "echo-drop:sidecar+stop": "unmeasurable",
      });
  });

  test("a P daemon's no-stop request is judged by N's table: a stop-shaped answer to it is unmeasurable", async () => {
    const f = (await judged({ sim: { carry: () => undefined, fail: () => false } })).facts;
    expect(verdicts(f)).toEqual(MATCH);
    const r = await probe();
    const wrong = {
      ...r.input,
      runs: r.input.runs.map((x) =>
        x.run === "P" && x.mode === "T-flag"
          ? { ...x, requests: x.requests.map((q) => (!q.stop ? { ...q, stop: true } : q)) }
          : x,
      ),
    };
    expect(verdicts(judgeEchoModeFacts(wrong))["echo-drop:sidecar+stop"]).toBe("unmeasurable");
  });
});

describe("PR-680 r5b: the helper's identity (es base) and the warm step", () => {
  // Red: judge an es only for its nonce.
  test("an es row missing, another es's nonce, or a base that is not the passed folder reads unmeasurable for BOTH keys", async () => {
    const cases: Sim[] = [
      { es: (i, e) => (i.run === "N" && i.req === 1 && e === "s3" ? "drop" : undefined) },
      {
        es: (i, e, _n, prev) =>
          i.run === "P" && i.req === 2 && e === "s1" ? { sidecar: prev ?? "SC:none" } : undefined,
      },
      { es: (i) => (i.run === "N" && i.req === 3 ? { sidecar: "REFUSED" } : undefined) },
      { es: (i) => (i.run === "P" && i.req === 3 ? { base: EMBEDDED_BASE } : undefined) },
      { es: (i) => (i.run === "N" && i.req === 0 ? { base: "/fake/other-folder" } : undefined) },
    ];
    for (const sim of cases) {
      const f = (await judged({ sim })).facts;
      expect(verdicts(f)).toEqual(ALL("unmeasurable"));
      expect(f.every((x) => !x.measured)).toBe(true);
    }
  });

  test("base is compared after realpath with a trailing separator ignored; a space in a path is the AL's | token", async () => {
    const f = (await judged({ sim: { es: () => ({ base: `${SIDECAR_DIR}/` }) } })).facts;
    expect(verdicts(f)).toEqual(MATCH);
    const spaced = await probe({
      sim: { es: () => ({ base: "/fake/with|space/dotnet-sidecar" }) },
    });
    const f2 = judgeEchoModeFacts({
      ...spaced.input,
      ctx: { ...spaced.input.ctx, sidecarDir: "/fake/with space/dotnet-sidecar" },
    });
    expect(verdicts(f2)).toEqual(MATCH);
  });

  test("the warm step: one daemon with no sidecar answers one es first, and the cache then holds an embedded build", async () => {
    const { trace, facts, input } = await judged();
    const [first] = trace.asks;
    expect(first).toHaveLength(1);
    expect(trace.starts[0]?.opts.sidecar).toBeUndefined();
    expect(input.warm.embeddedBase).toBe(EMBEDDED_BASE);
    expect(facts[0]?.detail).toContain(EMBEDDED_BASE);
  });

  test("a warm step that built nothing, or whose base equals the passed folder, or whose es is wrong, reads unmeasurable for both and starts no probe daemon", async () => {
    const none = await judged({ cache: { afterWarm: { ...GOOD_CACHE, embeddedDlls: [] } } });
    expect(verdicts(none.facts)).toEqual(ALL("unmeasurable"));
    expect(none.trace.starts).toHaveLength(1);
    const same = await judged({
      sim: {
        warm: (nonce) => ({
          rows: [
            {
              entry: "w0",
              name: `${ECHO_ES_CU}.Proof`,
              status: "fail",
              notRun: false,
              message: `MEASURED sidecar=${echoSidecarValue(nonce)} base=${SIDECAR_DIR} cwd=${CACHE}/x`,
            },
          ],
          hashes: {},
        }),
      },
    });
    expect(verdicts(same.facts)).toEqual(ALL("unmeasurable"));
    expect(same.facts[0]?.detail).toContain("cannot be told apart");
    const wrong = await judged({
      sim: {
        warm: () => ({
          rows: [
            {
              entry: "w0",
              name: `${ECHO_ES_CU}.Proof`,
              status: "fail",
              notRun: false,
              message: "MEASURED sidecar=REFUSED base=/x cwd=/y",
            },
          ],
          hashes: {},
        }),
      },
    });
    expect(verdicts(wrong.facts)).toEqual(ALL("unmeasurable"));
    const failed = await judged({ sim: { warm: () => ({ failed: "boom" }) } });
    expect(verdicts(failed.facts)).toEqual(ALL("unmeasurable"));
    expect(failed.trace.starts).toHaveLength(1);
  });

  // Red: judge only the warm cache (once), or only one of the three pieces, or one daemon's folder for every key.
  test("a daemon's OWN cache missing its compile cache, run/ or the copied build reads THAT key unmeasurable, never the other", async () => {
    const pieces: [string, EchoCacheState | null][] = [
      ["no compile cache", { ...GOOD_CACHE, top: ["dotnet-sidecar"] }],
      // R1581: the probe itself makes `artifacts/`, so it is no proof that the daemon used this cache
      ["only the service file", { ...GOOD_CACHE, top: ["dotnet-sidecar", "artifacts"] }],
      ["no run/", { ...GOOD_CACHE, hasRun: false }],
      ["no copied build", { ...GOOD_CACHE, embeddedDlls: [], embeddedShas: {} }],
      ["another sha256", { ...GOOD_CACHE, embeddedShas: { [EMBEDDED_DLL]: "b".repeat(64) } }],
      ["not listed", null],
    ];
    // daemon 0 is an N run (key echo-drop:sidecar+timeout-stop), daemon 1 a P run (key echo-drop:sidecar+stop)
    for (const [name, bad] of pieces) {
      const n = await judged({ cache: { daemon: (k) => (k === 0 ? bad : undefined) } });
      expect(verdicts(n.facts), name).toEqual({
        "echo-drop:sidecar+timeout-stop": "unmeasurable",
        "echo-drop:sidecar+stop": "matches",
      });
      expect(n.facts[0]?.evidence, name).toContain("its own cache listing");
      const p = await judged({ cache: { daemon: (k) => (k === 1 ? bad : undefined) } });
      expect(verdicts(p.facts), name).toEqual({
        "echo-drop:sidecar+timeout-stop": "matches",
        "echo-drop:sidecar+stop": "unmeasurable",
      });
    }
    expect(judgeDaemonCache(GOOD_CACHE, GOOD_CACHE.embeddedShas)).toBeUndefined();
    expect(judgeDaemonCache(undefined, GOOD_CACHE.embeddedShas)).toContain("not listed");
    expect(judgeDaemonCache(GOOD_CACHE, undefined)).toContain("no embedded build");
  });

  // Red: let the judge keep reading cwd (the AL has none: every es row would read cwd=none and fail).
  test("an es row with no cwd at all is judged on its nonce and base alone", async () => {
    const r = await judged();
    expect(verdicts(r.facts)).toEqual(MATCH);
    for (const a of r.trace.asks)
      for (const q of a) expect(JSON.stringify(q.body)).not.toContain("cwd");
    expect(r.facts[0]?.detail).not.toContain("cwd=");
  });

  // Red: start a daemon before its cache was prepared, or ignore the prepare fault.
  test("the warm build is put into each daemon's cache BEFORE it starts; a failed prepare reads that key unmeasurable and starts nothing", async () => {
    const { trace } = await probe();
    // every measured start comes after its own prepare (the daemons overlap, so only each one's own order is fixed)
    for (let k = 0; k < 12; k++) {
      const p = trace.events.indexOf(`prepare:${DAEMON_CACHE(k)}`);
      const s = trace.events.indexOf(`start:${DAEMON_CACHE(k)}`);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(s).toBeGreaterThan(p);
    }
    const failed = await judged({
      prepare: async (_w, dc) => (DAEMON_OF.exec(dc)?.[1] === "2" ? "copy refused" : undefined),
    });
    // d2 is the third run: replay 0, second mode, N: only the N key
    expect(verdicts(failed.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    expect(failed.facts[0]?.evidence).toContain("copy refused");
    expect(failed.trace.starts.some((s) => DAEMON_OF.exec(s.opts.cache)?.[1] === "2")).toBe(false);
  });

  // R1581. Red: drop the put before the warm step, or the one before a measured daemon.
  test("the service file is put into the warm cache and into each daemon's own cache before that daemon starts", async () => {
    const { trace } = await probe();
    for (const cache of [WARM_CACHE, ...Array.from({ length: 12 }, (_, k) => DAEMON_CACHE(k))]) {
      const put = trace.events.indexOf(`service:${cache}`);
      expect(put, cache).toBeGreaterThanOrEqual(0);
      expect(trace.events.indexOf(`start:${cache}`), cache).toBeGreaterThan(put);
    }
  });

  // R1581. Red: ignore the fault of either put.
  test("a service file fault: both keys unmeasurable by name and nothing started; on one daemon, that key only", async () => {
    const all = await judged({ service: () => "the service file of BC X cannot be read" });
    expect(verdicts(all.facts)).toEqual(ALL("unmeasurable"));
    for (const f of all.facts) {
      expect(f.measured).toBe(false);
      expect(f.detail).toContain("the service file of BC X cannot be read");
    }
    expect(all.trace.starts).toHaveLength(0);
    const one = await judged({
      service: (c) => (DAEMON_OF.exec(c)?.[1] === "2" ? "another sha256" : undefined),
    });
    expect(verdicts(one.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    expect(one.facts[0]?.evidence).toContain("another sha256");
  });

  // Red: let the pool run more than ECHO_MODE_POOL daemons (or one at a time): the counting fake sees the peak.
  test("never more than 4 measured daemons live at once, and 4 are reached", async () => {
    expect(ECHO_MODE_POOL).toBe(4);
    const r = await probe({ closeDelay: (k) => (11 - k) * 3 });
    expect(r.trace.maxLive).toBe(ECHO_MODE_POOL);
    expect(r.trace.live).toBe(0);
    expect(r.trace.starts).toHaveLength(13); // the warm step and the 12 measured daemons
  });

  // Red: start a daemon before its own prepare, or run its after-check before its own close (the daemons overlap).
  test("each daemon: its prepare before its own start, its after-check after its own close", async () => {
    const { trace } = await probe({ closeDelay: (k) => (11 - k) * 3 });
    for (let k = 0; k < 12; k++) {
      const at = (kind: string) => trace.events.indexOf(`${kind}:${DAEMON_CACHE(k)}`);
      expect(at("prepare")).toBeGreaterThanOrEqual(0);
      expect(at("start")).toBeGreaterThan(at("prepare"));
      expect(at("close")).toBeGreaterThan(at("start"));
      expect(at("inspect")).toBeGreaterThan(at("close"));
    }
    // the warm step stays alone and first: every measured prepare comes after the warm step's after-check
    const warmDone = trace.events.indexOf(`inspect:${WARM_CACHE}`);
    expect(warmDone).toBeGreaterThanOrEqual(0);
    expect(trace.events.findIndex((e) => e.startsWith("prepare:"))).toBeGreaterThan(warmDone);
  });

  // Red: store a daemon's run by finish order (push) instead of its index: the runs come out in another order and
  // a verdict that reads run k's cache or carry is read off the wrong daemon.
  test("results are keyed by daemon index whatever order the daemons finish in", async () => {
    const sim: Sim = {
      carry: (i, _e, name) =>
        i.replay && i.run === "P" && name === "A_Reader1" && i.req === 2 ? "MUT-OTHER" : undefined,
    };
    const bad = (k: number) => (k === 5 ? { ...GOOD_CACHE, hasRun: false } : undefined);
    const inOrder = await judged({ sim, cache: { daemon: bad } });
    const reversed = await judged({
      sim,
      cache: { daemon: bad },
      closeDelay: (k) => (11 - k) * 3,
    });
    // (the evidence text holds nonces, which depend on who asked first: compare fact, verdict and measured)
    const core = (f: typeof inOrder.facts) => f.map((x) => [x.fact, x.verdict, x.measured]);
    expect(core(reversed.facts)).toEqual(core(inOrder.facts));
    expect(verdicts(reversed.facts)["echo-drop:sidecar+stop"]).toBe("diverged");
    expect(reversed.input.runs.map((r) => `${r.replay ? 1 : 0}${r.mode}${r.run}`)).toEqual(
      inOrder.input.runs.map((r) => `${r.replay ? 1 : 0}${r.mode}${r.run}`),
    );
    // d5's cache fault lands on d5's own run (replay 0, third mode, P), not on whichever daemon finished last
    expect(reversed.input.runs[5]?.cache?.hasRun).toBe(false);
    expect(reversed.input.runs.filter((r) => r.cache?.hasRun === false)).toHaveLength(1);
  });

  /** Requests sent to the measured daemons (their warm-ups and the warm step not counted). */
  const sent = (t: Trace): number =>
    t.asks.slice(1).reduce((n, a) => n + Math.max(0, a.length - 1), 0);

  // Red: judge nothing until the end (the smoke ran 24 minutes to read a dead probe), or stop only the one daemon, or
  // leave daemons running or unclosed, or start daemons after the stop.
  test("fail fast: a refused reader in the first request stops the run, closes every live daemon and starts no more", async () => {
    const r = await judged({ sim: { refuse: () => true }, requests: 40 });
    expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
    expect(r.facts.every((f) => !f.measured)).toBe(true);
    expect(r.facts[0]?.detail).toContain("dead probe (fail fast)");
    // far fewer than the plan (12 daemons x 40): only the daemons already in flight sent their one request
    expect(sent(r.trace)).toBeLessThanOrEqual(ECHO_MODE_POOL);
    expect(r.trace.starts.length).toBeLessThanOrEqual(1 + ECHO_MODE_POOL); // the warm step, then at most the first pool
    expect(r.trace.closes).toBe(r.trace.starts.length);
    expect(r.trace.live).toBe(0);
    // the evidence is the first request's raw rows
    expect(r.facts[0]?.evidence).toContain('"notRun":true');
    expect(r.facts[0]?.evidence).toContain("GetDotNetType of an unassigned DotNet variable");
  });

  // Red: judge every daemon's first request instead of only the first to complete, or stop on any clean request.
  test("fail fast: a clean first request stops nothing; only the FIRST request to complete is judged", async () => {
    const clean = await judged();
    expect(verdicts(clean.facts)).toEqual(MATCH);
    expect(clean.trace.starts).toHaveLength(13);
    // a refusal only in the fourth daemon's requests: the first to complete (d0's) was clean, so the run goes on
    const late = await judged({ sim: { refuse: () => false } });
    expect(late.trace.starts).toHaveLength(13);
    const d3 = await judged({
      sim: { refuse: (i) => i.replay === false && i.run === "P" && i.mode === "C-method" },
    });
    expect(d3.trace.starts).toHaveLength(13);
    // the refusal did land (the P key reads it, judged at the end as before), it just was not the first request done
    expect(d3.facts.map((f) => f.detail).join(" ")).toContain("rows are not the expected ones");
    expect(d3.facts.map((f) => f.detail).join(" ")).not.toContain("fail fast");
  });

  // Red: look for the refusal only in daemon 0, or only after all daemons finish.
  test("fail fast: under the pool, a refusal in the first request to complete stops all the others", async () => {
    // d0 (replay 0, N) answers first; its request is refused
    const r = await judged({
      sim: { refuse: (i) => i.replay === false && i.run === "N" },
      closeDelay: (k) => (11 - k) * 3,
      requests: 40,
    });
    expect(r.facts[0]?.detail).toContain("dead probe (fail fast)");
    expect(r.trace.starts.length).toBeLessThanOrEqual(1 + ECHO_MODE_POOL);
    expect(r.trace.closes).toBe(r.trace.starts.length);
    expect(r.trace.live).toBe(0);
    expect(sent(r.trace)).toBeLessThanOrEqual(ECHO_MODE_POOL);
  });

  // Red: shape-check only the first request (it is never echoed, so a broken echo entry is read 31 minutes later), or
  // accept an echo row whose message is not MEASURED echo=, or leave daemons running after the stop.
  test("fail fast: a broken echo row in the first ECHOED request stops the run", async () => {
    const r = await judged({
      sim: { echoBroken: (i) => i.echoed },
      closeDelay: (k) => (11 - k) * 3,
      requests: 40,
    });
    expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
    expect(r.facts[0]?.detail).toContain("dead probe (fail fast)");
    expect(r.facts[0]?.detail).toContain("echo row");
    expect(r.facts[0]?.evidence).toContain("could not be found");
    // the echoed request is the second of a plan: at most 2 requests per daemon already in flight, against 12 x 40
    expect(sent(r.trace)).toBeLessThanOrEqual(2 * ECHO_MODE_POOL);
    expect(r.trace.starts.length).toBeLessThanOrEqual(1 + ECHO_MODE_POOL);
    expect(r.trace.closes).toBe(r.trace.starts.length);
    expect(r.trace.live).toBe(0);
  });

  // Red: stop on any echoed request (or on every request) instead of a broken one.
  test("fail fast: a clean first echoed request stops nothing", async () => {
    const r = await judged({ sim: { echoBroken: () => false } });
    expect(verdicts(r.facts)).toEqual(MATCH);
    expect(r.trace.starts).toHaveLength(13);
    expect(r.facts[0]?.detail).not.toContain("fail fast");
  });

  // Red: skip the check on the first daemon's warm-up (a dead daemon would be measured 12 times).
  test("fail fast: the first daemon's warm-up failing stops the run too", async () => {
    const r = await judged({
      sim: { warmup: () => ({ failed: "warm-up refused" }) },
      requests: 40,
    });
    expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
    expect(r.facts[0]?.detail).toContain("dead probe (fail fast)");
    expect(r.facts[0]?.detail).toContain("warm-up failed");
    expect(r.facts[0]?.evidence).toContain("warm-up refused");
    expect(sent(r.trace)).toBe(0);
    expect(r.trace.closes).toBe(r.trace.starts.length);
  });

  // Review M4. Red: judge the long cell against the repeating plan (a clean run would read unmeasurable), or probe it with it.
  test("a clean run: the long no-echo cell sends one echo only, and both keys still match", async () => {
    const r = await judged({ requests: 12 });
    expect(verdicts(r.facts)).toEqual(MATCH);
    const long = r.input.runs.filter(
      (x) => x.replay === LONG_NO_ECHO_CELL.replay && x.mode === LONG_NO_ECHO_CELL.mode,
    );
    expect(long).toHaveLength(2); // N and P
    for (const run of long)
      expect(run.requests.filter((q) => q.echoed).map((q) => q.index)).toEqual([1]);
    // another cell still repeats its echoes
    const other = r.input.runs.find((x) => x.replay && x.mode === "T-flag" && x.run === "N");
    expect(other?.requests.filter((q) => q.echoed).length).toBeGreaterThan(1);
  });

  // Red: skip the row-shape check, or take an echo row where the plan asked for none as fine.
  test("a long-cell daemon that answers an echo where none was planned reads unmeasurable", async () => {
    const r = await judged({
      requests: 12,
      sim: {
        extraEcho: (i) => !i.replay && i.mode === "T-flag" && i.run === "N" && i.req === 7,
      },
    });
    expect(verdicts(r.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "unmeasurable",
      "echo-drop:sidecar+stop": "matches",
    });
    expect(r.facts[0]?.detail).toContain("rows are not the expected ones");
  });

  // Red: judge every daemon against one shared plan, or accept any order of echoed steps.
  test("a mis-shaped plan (an echoed step in the long run) reads unmeasurable", async () => {
    const r = await probe({ requests: 12 });
    const runs = r.input.runs.map((x) =>
      x.replay === LONG_NO_ECHO_CELL.replay && x.mode === LONG_NO_ECHO_CELL.mode && x.run === "P"
        ? { ...x, requests: x.requests.map((q) => (q.index === 8 ? { ...q, echoed: true } : q)) }
        : x,
    );
    const f = judgeEchoModeFacts({ ...r.input, runs });
    expect(verdicts(f)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
    expect(f[1]?.detail).toContain("not the planned");
  });

  // Red: let one daemon's fault (a start that throws) reject the pool, or skip the daemons not yet started.
  test("a failing daemon leaves every other daemon measured and judged", async () => {
    const r = await judged({
      startThrows: (k) => k === 3,
      closeDelay: (k) => (11 - k) * 2,
    });
    // d3 is a P run: only its key is unmeasurable; the N key is judged on its 6 runs
    expect(verdicts(r.facts)).toEqual({
      "echo-drop:sidecar+timeout-stop": "matches",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
    expect(r.input.runs).toHaveLength(12);
    expect(r.trace.starts).toHaveLength(12); // the warm step and 11 measured daemons
    const prep = await judged({
      prepare: async (_w, dc) => {
        if (DAEMON_OF.exec(dc)?.[1] === "0") throw new Error("copy blew up");
        return undefined;
      },
    });
    expect(verdicts(prep.facts)["echo-drop:sidecar+stop"]).toBe("matches");
    expect(prep.input.runs).toHaveLength(12);
    expect(prep.trace.starts).toHaveLength(12);
  });

  // Red: skip the sha256 comparison, swallow a failed copy, or copy to another relative path.
  test("prepareDaemonCache copies the build folder to the same relative path and refuses a sha256 mismatch, a failed copy or no build", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-prep-"));
    roots.push(root);
    const warm = join(root, "warm");
    const rel = join("dotnet-sidecar", "key1", "AlDotNetSidecar.dll");
    await mkdir(join(warm, "dotnet-sidecar", "key1"), { recursive: true });
    await writeFile(join(warm, rel), "built helper bytes");
    await writeFile(join(warm, "dotnet-sidecar", "key1", "Other.dll"), "next to it");
    const sha = createHash("sha256").update("built helper bytes").digest("hex");
    const state: EchoCacheState = {
      embeddedDlls: [rel],
      embeddedShas: { [rel]: sha },
      hasRun: false,
      top: ["dotnet-sidecar"],
      listing: [],
    };
    const d0 = join(root, "d0");
    expect(await prepareDaemonCache(warm, d0, state)).toBeUndefined();
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(join(d0, rel), "utf8")).toBe("built helper bytes");
    expect(await readFile(join(d0, "dotnet-sidecar", "key1", "Other.dll"), "utf8")).toBe(
      "next to it",
    );
    // the warm build's recorded sha256 is not what is on disk
    const wrong = { ...state, embeddedShas: { [rel]: "b".repeat(64) } };
    expect(await prepareDaemonCache(warm, join(root, "d1"), wrong)).toContain("hashes to");
    // a build that is not in the warm cache: the copy fails
    const gone = {
      ...state,
      embeddedDlls: [join("dotnet-sidecar", "nokey", "AlDotNetSidecar.dll")],
    };
    expect(await prepareDaemonCache(warm, join(root, "d2"), gone)).toContain(
      "copying the warm build",
    );
    // nothing to copy
    expect(await prepareDaemonCache(warm, join(root, "d3"), undefined)).toContain(
      "no embedded build",
    );
    expect(
      await prepareDaemonCache(warm, join(root, "d4"), { ...state, embeddedDlls: [] }),
    ).toContain("no embedded build");
  });

  // Red: start the warm daemon from the real binary again (its dotnet-sidecar/ beside it is auto-loaded, PR-685), or
  // start a measured daemon from the copy.
  test("the warm daemon starts from the binary COPY, the 12 measured daemons from the real binary", async () => {
    const { trace, root } = await probe();
    expect(trace.starts[0]?.binary).toBe(join(root, "warm-bin", "al-runner"));
    expect(trace.starts[0]?.binary).not.toBe(BIN);
    for (const s of trace.starts.slice(1)) expect(s.binary).toBe(BIN);
    expect(trace.starts).toHaveLength(13);
  });

  // Red: ignore a sha256 mismatch or a stray entry beside the copy (both keys must read unmeasurable, no daemon started).
  test("a binary copy that does not hash like the real one, or has anything beside it, refuses both keys and starts nothing", async () => {
    for (const [fault, evidence] of [
      [
        "the warm step's binary copy does not hash like the real binary",
        "real X sha256 a; copy Y sha256 b",
      ],
      [
        "the warm step's binary folder holds al-runner, dotnet-sidecar, not just the copy",
        'listing of D: ["al-runner","dotnet-sidecar"]',
      ],
    ] as const) {
      const r = await judged({ warmBin: async () => ({ fault, evidence }) });
      expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
      expect(r.facts.every((f) => !f.measured)).toBe(true);
      expect(r.facts[0]?.evidence).toContain(evidence);
      expect(r.trace.starts).toHaveLength(0);
    }
  });

  // Red: skip the sha256 compare, the stray-entry check, or the exec bit (a copy that cannot run).
  test("prepareWarmBinary copies into a folder of its own with the exec bit, and refuses a failed copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-wb-"));
    roots.push(root);
    const real = join(root, "real");
    await mkdir(join(real, "dotnet-sidecar"), { recursive: true });
    await writeFile(join(real, "al-runner"), "#!/bin/sh\necho hi\n");
    await chmod(join(real, "al-runner"), 0o755);
    await writeFile(join(real, "dotnet-sidecar", "AlDotNetSidecar.dll"), "beside");
    const dir = join(root, "warm-bin");
    // a stale entry in the folder from an earlier run is removed, never read as "beside"
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "stale"), "x");
    const got = await prepareWarmBinary(join(real, "al-runner"), dir);
    expect("path" in got && got.path).toBe(join(dir, "al-runner"));
    const { readdir, readFile } = await import("node:fs/promises");
    expect(await readdir(dir)).toEqual(["al-runner"]); // nothing beside it: no dotnet-sidecar, no stale entry
    expect(await readFile(join(dir, "al-runner"), "utf8")).toBe("#!/bin/sh\necho hi\n");
    // exec bit kept (Windows has no POSIX exec bit, as in fetch-alc.test.ts; v3 refuses on Windows anyway)
    if (process.platform !== "win32")
      expect(((await stat(join(dir, "al-runner"))).mode & 0o111) !== 0).toBe(true);
    // the real binary is missing: the copy fails and says so
    const missing = await prepareWarmBinary(join(root, "nowhere", "al-runner"), join(root, "wb2"));
    expect("fault" in missing && missing.fault).toContain("could not be copied");
  });

  // Red: drop the sha256 compare (a bad copy is started), or the listing check (a dotnet-sidecar beside the copy is
  // auto-loaded and the warm step measures the wrong helper).
  test("prepareWarmBinary refuses a copy that does not hash like the binary, and a dotnet-sidecar beside the copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-wb2-"));
    roots.push(root);
    const bin = join(root, "al-runner");
    await writeFile(bin, "#!/bin/sh\necho hi\n");
    await chmod(bin, 0o755);
    const { copyFile: cf } = await import("node:fs/promises");
    const bad = await prepareWarmBinary(bin, join(root, "wb-bad"), async (_f, to) => {
      await writeFile(to, "#!/bin/sh\necho other\n");
    });
    expect("fault" in bad && bad.fault).toContain("does not hash like the real binary");
    expect("evidence" in bad && bad.evidence).toContain("sha256");
    const beside = await prepareWarmBinary(bin, join(root, "wb-beside"), async (f, to) => {
      await cf(f, to);
      await mkdir(join(root, "wb-beside", "dotnet-sidecar"), { recursive: true });
    });
    expect("fault" in beside && beside.fault).toContain("not just the copy");
    expect("evidence" in beside && beside.evidence).toContain("dotnet-sidecar");
  });

  test("no assembly folder configured, or a folder that cannot be fingerprinted: both keys unmeasurable and NO daemon is started", async () => {
    const none = await judged({ config: { ...CONFIG, assemblyDirs: [] } });
    expect(verdicts(none.facts)).toEqual(ALL("unmeasurable"));
    expect(none.facts[0]?.detail).toContain("no assembly folders configured");
    expect(none.trace.starts).toHaveLength(0);
    const bad = await judged({ fingerprintFails: true });
    expect(verdicts(bad.facts)).toEqual(ALL("unmeasurable"));
    expect(bad.trace.starts).toHaveLength(0);
    expect(none.facts.every((x) => !x.measured)).toBe(true);
  });

  // Red (review m3b): drop the second fingerprint after the last daemon, or compare no hash.
  test("folders that change (or cannot be listed) while the probe runs read BOTH keys unmeasurable", async () => {
    for (const after of ["changed", "throws"] as const) {
      const r = await judged({ fingerprintAfter: after });
      expect(verdicts(r.facts)).toEqual(ALL("unmeasurable"));
      expect(r.facts.every((x) => !x.measured)).toBe(true);
      expect(r.facts[0]?.detail).toMatch(/after the last daemon|changed during the probe/);
      expect(r.trace.starts).toHaveLength(13); // the daemons did run; the folders' reading voids them
    }
    expect(verdicts((await judged()).facts)).toEqual(MATCH); // an unchanged listing keeps the keys
  });

  // Red (review m2): sort the folders again in the probe; the daemons get the config's order.
  test("the probe passes the folders to every daemon in the config's ORDER", async () => {
    const { trace } = await probe({
      config: { ...CONFIG, assemblyDirs: ["/fake/zeta", "/fake/alpha"] },
    });
    for (const s of trace.starts)
      expect(s.opts.assemblyDirs).toEqual(["/fake/zeta", "/fake/alpha"]);
  });

  // Red (review 8a): treat a failed warm-up as "no warm-up needed" and judge the requests that were answered.
  test("a failed warm-up with answered requests reads unmeasurable, for the key that daemon belongs to", async () => {
    const r = await probe();
    for (const run of ["N", "P"] as const) {
      const input = {
        ...r.input,
        runs: r.input.runs.map((x) =>
          x.run === run && !x.replay && x.mode === "T-flag"
            ? { ...x, warmup: { failed: "no answer" } }
            : x,
        ),
      };
      expect(input.runs.some((x) => x.run === run && "failed" in x.warmup)).toBe(true);
      expect(
        input.runs.find((x) => x.run === run && "failed" in x.warmup)?.requests.length,
      ).toBeGreaterThan(0); // the requests WERE answered
      const key = run === "N" ? "echo-drop:sidecar+timeout-stop" : "echo-drop:sidecar+stop";
      expect(verdicts(judgeEchoModeFacts(input))[key]).toBe("unmeasurable");
    }
  });

  test("every es nonce differs across ALL requests of a probe (a stale value cannot pass by construction)", async () => {
    const { trace } = await probe();
    const seen = new Set<string>();
    let total = 0;
    for (const a of trace.asks)
      for (const x of a) {
        for (const e of x.body.entries as BodyEntry[])
          if (e.id === "s1" || e.id === "s3" || e.id === "w0") {
            total += 1;
            seen.add(e.resources[ENTRY_RESOURCE] ?? "");
          }
      }
    expect(seen.size).toBe(total);
    expect(total).toBe(1 + 12 * SMALL * 2);
  });
});

describe("PR-680 r5b: the output file", () => {
  test("the strict parse refuses what it cannot read; exactly the two facts once each", () => {
    const sha = "a".repeat(64);
    const one = (fact: string) => ({ fact, verdict: "matches", detail: "d", measured: true });
    const two = ECHO_MODE_FACTS.map(one);
    const ok = {
      binarySha256: sha,
      sidecarSha256: sha,
      assemblyDirs: ["/x"],
      assemblyHash: sha,
      assemblyFiles: 2,
      requests: 600,
      pool: 4,
      cacheListing: [],
      facts: two,
    };
    expect(parseEchoModeFile(JSON.stringify(ok)).facts[0]?.measured).toBe(true);
    expect(parseEchoModeFile(JSON.stringify(ok)).requests).toBe(600);
    // Red: read `pool` loosely (0, 1.5, "4" or absent would pass): it is provenance the record carries.
    expect(parseEchoModeFile(JSON.stringify(ok)).pool).toBe(4);
    for (const pool of [0, -1, 1.5, "4", null, undefined])
      expect(() => parseEchoModeFile(JSON.stringify({ ...ok, pool }))).toThrow("pool");
    for (const facts of [
      [],
      two.slice(1),
      [...two, two[0]],
      [two[0], two[0]],
      [...two, one("echo-drop:stop")],
    ])
      expect(() => parseEchoModeFile(JSON.stringify({ ...ok, facts }))).toThrow(
        /exactly the two|unknown fact/,
      );
    for (const bad of [
      { binarySha256: "x" },
      { sidecarSha256: undefined },
      { assemblyDirs: "no" },
      { assemblyHash: "x" },
      { assemblyFiles: -1 },
      { requests: 0 },
      { facts: "no" },
      { facts: [{ fact: "other" }] },
      { facts: [{ fact: "echo-drop:sidecar+timeout-stop", verdict: "maybe" }] },
    ])
      expect(() => parseEchoModeFile(JSON.stringify({ ...ok, ...bad }))).toThrow();
  });

  test("echoModeKeyFor names the exact set; {} and {stop} have no key", () => {
    expect(echoModeKeyFor({ sidecar: true, stop: false })).toBe("echo-drop:sidecar+timeout-stop");
    expect(echoModeKeyFor({ sidecar: true, stop: true })).toBe("echo-drop:sidecar+stop");
    expect(echoModeKeyFor({ sidecar: false, stop: true })).toBeUndefined();
    expect(echoModeKeyFor({ sidecar: false, stop: false })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The consumer: sendInFlight
// ---------------------------------------------------------------------------------------------------------------------

const C2 = ref2("C");
const REFS = [A, B, C2];
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const UNKEPT = "NotRun: out-of-scope: InStream method on an unassigned Variant";
const pass = (method: string): FakeRow => ({ method, status: "pass" });
const fail = (method: string): FakeRow => ({
  method,
  status: "fail",
  message: `killed by ${method}`,
});
const keptRow = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: KEPT,
});
const rowsWith =
  (over?: (m: string, cu: number) => FakeRow[] | undefined): RowsFn =>
  (m, cu) =>
    over?.(m, cu) ?? (cu === CU ? [pass("A"), pass("B")] : [pass("C")]);
const GOOD = (_e: string, correct: string): string => correct;
const SIDECAR_SHA = createHash("sha256").update("not a real dll").digest("hex");
const OTHER_SHA = createHash("sha256").update("another sidecar").digest("hex");
const BOTH = { "echo-drop:sidecar": "matches", "echo-drop:sidecar+stop": "matches" };

type Body = { stopAfterFirstFailure?: boolean; entries?: { id: string }[] };
const mutantBodies = (r: LanesRig): Body[] =>
  r.serve.bodies
    .map((b) => JSON.parse(b) as Body)
    .filter((b) => (b.entries ?? []).some((e) => /^M\d+\|/.test(e.id)));
const echoIds = (b: Body): string[] =>
  (b.entries ?? []).filter((e) => e.id.endsWith("|echo")).map((e) => e.id);

/** A folder with one assembly in it: the session's `--dotnet-assembly-dir`. */
async function assemblyDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "pr680-asm-"));
  roots.push(d);
  await writeFile(join(d, "Probe.dll"), "assembly bytes");
  return d;
}

async function rig(o: {
  rows?: RowsFn;
  stop?: boolean;
  sidecar?: boolean;
  facts?: Record<string, string>;
  sidecarSha?: string;
  sidecarBeside?: boolean;
  embeddedHelper?: boolean;
  /** The session's folders; default: one folder the record matches (with a passed sidecar). */
  dirs?: readonly string[];
  /** The record's folder list and hash; default: what the session's default folder fingerprints to. */
  recordDirs?: readonly string[];
  recordHash?: string;
  /** The record's request depth; `null`: absent. Default 600. */
  depth?: number | null;
}): Promise<LanesRig & { dir: string }> {
  const dir = await assemblyDir();
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    echoDropRecord: true,
    ...(o.stop === true ? { stopGroups: true } : {}),
    ...(o.sidecar === true ? { dotnetSidecar: true, assemblyDirs: o.dirs ?? [dir] } : {}),
    ...(o.sidecarBeside === true ? { sidecarBeside: true } : {}),
    ...(o.embeddedHelper === true ? { embeddedHelper: true } : {}),
    rows: o.rows ?? rowsWith(),
    serve: { hash: GOOD },
  });
  r.b.seams.echoDropFacts = o.facts ?? {};
  if (o.sidecarSha !== undefined) r.b.seams.echoDropSidecarSha = o.sidecarSha;
  const fp = await assemblyFingerprint([dir]);
  r.b.seams.echoDropAssemblyDirs = o.recordDirs ?? fp.dirs;
  r.b.seams.echoDropAssemblyHash = o.recordHash ?? fp.hash;
  if (o.depth !== null) r.b.seams.echoDropRequests = o.depth ?? 600;
  return Object.assign(r, { dir });
}
async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}
const prefetch = (r: LanesRig, mutants: readonly string[], refs = REFS) => {
  const plans = mutants.map((mutantId) => ({ mutantId, refs }));
  return r.b.prefetchMutants(plans, { batchPlans: plans });
};
const ran = async (o: Parameters<typeof rig>[0]) => {
  const r = await rig(o);
  await baseline(r);
  await prefetch(r, ["M0001", "M0002"]);
  return r;
};
const dropped = (r: LanesRig) => mutantBodies(r).every((b) => echoIds(b).length === 0);
const kept = (r: LanesRig) => mutantBodies(r).every((b) => echoIds(b).length >= 1);
const line = (r: LanesRig) => (r.b as unknown as { echoDropLine(): string }).echoDropLine();
const withSidecar = { sidecar: true, sidecarSha: SIDECAR_SHA } as const;

describe("PR-680 r5b: the consumer lifts only a PASSED sidecar's EXACT set key", () => {
  // Red: key the set on cfg.stopGroups instead of the body's own stop flag, or lift on any key.
  test("a passed sidecar lifts on echo-drop:sidecar (no stop) and on echo-drop:sidecar+stop (stop), each only on its own key", async () => {
    const on = await ran({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" } });
    expect(mutantBodies(on).length).toBeGreaterThanOrEqual(1);
    expect(dropped(on)).toBe(true);
    expect(on.b.entriesStats().echoDropsSidecar).toBeGreaterThanOrEqual(1);
    const off = await ran({ ...withSidecar, facts: { "echo-drop:sidecar+stop": "matches" } });
    expect(kept(off)).toBe(true);
    expect(off.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    const stop = { ...withSidecar, stop: true } as const;
    const onStop = await ran({ ...stop, facts: { "echo-drop:sidecar+stop": "matches" } });
    expect(dropped(onStop)).toBe(true);
    expect(mutantBodies(onStop).every((b) => b.stopAfterFirstFailure === true)).toBe(true);
    expect(onStop.b.entriesStats().echoDropsSidecarStop).toBeGreaterThanOrEqual(1);
    const offStop = await ran({ ...stop, facts: { "echo-drop:sidecar": "matches" } });
    expect(kept(offStop)).toBe(true);
    expect(offStop.b.entriesStats().echoKeptStop).toBeGreaterThanOrEqual(1);
    const diverged = await ran({ ...withSidecar, facts: { "echo-drop:sidecar": "diverged" } });
    expect(kept(diverged)).toBe(true);
  });

  // Red: return the answer whose first entries stand without its `stop` (B's skipped row then reads as a refusal).
  test("R1429: an entry that stands before a kept refusal keeps its stop skips: the skipped test runs alone, no error", async () => {
    const r = await rig({
      ...withSidecar,
      stop: true,
      facts: { "echo-drop:sidecar+stop": "matches" },
      rows: rowsWith((m, cu) =>
        cu !== CU
          ? undefined
          : m === "M0001"
            ? [fail("A"), pass("B")]
            : m === "M0002"
              ? [pass("A"), { method: "B", status: "error", notRun: true, message: KEPT }]
              : undefined,
      ),
    });
    await baseline(r);
    // M0002 is covered by B and C only, so A's row in the second send can be compared and its answer is read (R1604)
    const plans = [
      { mutantId: "M0001", refs: REFS },
      { mutantId: "M0002", refs: REFS.slice(1) },
    ];
    await r.b.prefetchMutants(plans, { batchPlans: plans });
    const s = r.b.entriesStats();
    expect([s.keptParts, s.keptPartEntries, s.daemons]).toEqual([1, 2, 1]);
    await r.b.activate("M0001");
    expect((await r.b.run(A, OPTS)).outcome).toBe("fail");
    expect((await r.b.run(B, OPTS)).outcome).toBe("pass");
  });

  // The kept refusal is in the first entry, so the whole answer is thrown away. In it M0002's B is skipped by the stop.
  // Red: return the thrown-away answer without its `stop` (B's skipped row then closes the daemon as a refusal); or
  // no close on that path (M0003's refusal beside the skipped row then leaves the daemon open).
  test("R1609: a test the stop skipped in a thrown-away answer closes no daemon; a refusal beside it does", async () => {
    for (const refusedToo of [false, true]) {
      const r = await rig({
        ...withSidecar,
        stop: true,
        facts: { "echo-drop:sidecar+stop": "matches" },
        rows: rowsWith((m, cu) =>
          cu !== CU
            ? undefined
            : m === "M0001"
              ? [pass("A"), keptRow("B")]
              : m === "M0002"
                ? [fail("A"), pass("B")]
                : m === "M0003" && refusedToo
                  ? [pass("A"), { ...keptRow("B"), message: UNKEPT }]
                  : undefined,
        ),
      });
      await baseline(r);
      const closes: [string, true | undefined][] = [];
      r.b.setDaemonCloseSink((c) => closes.push([c.reason, c.resent]));
      // M0001 is covered by B and C only, so A's row in the second send can be compared and its answer is read (R1604)
      const plans = [
        { mutantId: "M0001", refs: REFS.slice(1) },
        { mutantId: "M0002", refs: REFS },
        { mutantId: "M0003", refs: REFS },
      ];
      await r.b.prefetchMutants(plans, { batchPlans: plans });
      const s = r.b.entriesStats();
      // The refusal comes back in the second send, which closes its daemon too; what is left to send starts a third.
      expect([s.echoFallbacksKept, s.discardedUnkept, s.daemons]).toEqual(
        refusedToo ? [1, 1, 3] : [1, 0, 1],
      );
      expect(closes).toEqual(
        refusedToo
          ? [
              ["refusal", true],
              ["refusal", undefined],
            ]
          : [],
      );
      // Scripts read these two texts from the end line (R1609).
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      let notice: string | undefined;
      try {
        await r.b.close();
        notice = warn.mock.calls
          .map((c) => String(c[0]))
          .find((l) => l.includes("serve-entries (R635)"));
      } finally {
        warn.mockRestore();
      }
      expect(notice).toContain(`(R1609, discardedUnkept) ${refusedToo ? 1 : 0};`);
      expect(notice).toContain("(R1609, warmupsDiscardedUnkept) 0;");
    }
  });

  // Red: let a stop key (echo-drop:stop) or an empty-set key lift a session with no passed sidecar.
  test("the sets {} and {stop} never lift: the embedded helper, and a no-helper stop session, keep their echoes whatever the keys say", async () => {
    const all = { ...BOTH, "echo-drop:stop": "matches" };
    for (const stop of [false, true]) {
      const r = await ran({ stop, embeddedHelper: true, facts: all });
      expect(mutantBodies(r).length).toBeGreaterThanOrEqual(1);
      expect(kept(r)).toBe(true);
      expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    }
    // no helper at all (test / leg ED): {stop} has no key; the old key does not lift it
    const noStop = await ran({ stop: true, facts: all });
    expect(kept(noStop)).toBe(true);
    expect(noStop.b.entriesStats().echoKeptStop).toBeGreaterThanOrEqual(1);
    // and {} keeps PR-679's rule with no keys at all
    const plain = await ran({ facts: {} });
    expect(dropped(plain)).toBe(true);
    expect(plain.b.entriesStats().echoDropsPlain).toBeGreaterThanOrEqual(1);
  });

  // Red: drop the sha compare.
  test("a passed sidecar whose sha256 is not the record's keeps its echoes, whatever the keys say; so does a record with no sha", async () => {
    for (const sidecarSha of [OTHER_SHA, undefined])
      for (const stop of [false, true]) {
        const r = await ran({
          stop,
          sidecar: true,
          facts: BOTH,
          ...(sidecarSha !== undefined ? { sidecarSha } : {}),
        });
        expect(kept(r)).toBe(true);
        const s = r.b.entriesStats();
        expect(s.echoDropsSidecar + s.echoDropsSidecarStop).toBe(0);
        expect(s.echoKeptSidecar).toBeGreaterThanOrEqual(1);
        expect(s.echoKeptStop).toBe(0);
      }
  });

  // Red: drop the folder-list compare, or compare only the list.
  test("other assembly folders, none, a record with none, or a changed file in them keep the echoes; the status line names which check failed", async () => {
    const other = await assemblyDir();
    const base = { ...withSidecar, facts: BOTH } as const;
    // another folder than the record's
    const otherDir = await ran({ ...base, dirs: [other] });
    expect(kept(otherDir)).toBe(true);
    expect(otherDir.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    expect(line(otherDir)).toContain("assembly folders");
    expect(line(otherDir)).toContain("are not the record's");
    // an extra folder
    const extra = await rig({ ...base });
    const more = await ran({ ...base, dirs: [extra.dir, other] });
    expect(kept(more)).toBe(true);
    // no folders at all
    const none = await ran({ ...base, dirs: [] });
    expect(kept(none)).toBe(true);
    expect(line(none)).toContain("are not the record's");
    // the record has no folders / hash
    const noRecord = await ran({ ...base, recordDirs: [], recordHash: "" });
    expect(kept(noRecord)).toBe(true);
    // the same folder with a changed file: the list matches, the listing hash does not
    const changed = await rig({ ...base });
    await writeFile(join(changed.dir, "Probe.dll"), "another, longer assembly");
    await baseline(changed);
    await prefetch(changed, ["M0001", "M0002"]);
    expect(kept(changed)).toBe(true);
    expect(changed.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    expect(line(changed)).toContain("listing hash");
    // a passing session says it is on, with its depth
    const ok = await ran({ ...base });
    expect(line(ok)).toBe(
      "echo drop on for sidecar, sidecar+stop, for the first 600 requests of a daemon (PR-679, PR-680)",
    );
  });

  // Red: hash the sidecar once per session only, or read the daemon's own sha without comparing.
  test("a daemon whose passed sidecar no longer hashes to the record keeps its echoes (re-hashed at EACH daemon start)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pr680-sc-"));
    roots.push(dir);
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" } });
    await baseline(r);
    await prefetch(r, ["M0001"]); // the session's sha is read and the first daemon started on the right bytes
    expect(dropped(r)).toBe(true);
    // the file changes; the next daemon (a restart) reads it again
    const sidecarPath = (r.b as unknown as { sidecarPath: string }).sidecarPath;
    await writeFile(sidecarPath, "a different dll");
    // direct: the daemon-level check on a daemon started after the change
    const check = (d: { sidecarShaAtStart: string | undefined }) =>
      (r.b as unknown as { echoDaemonKeeps(d: unknown): string | undefined }).echoDaemonKeeps({
        ...d,
        warmupsSent: 0,
        server: { entriesRequests: 0 },
      });
    expect(check({ sidecarShaAtStart: SIDECAR_SHA })).toBeUndefined();
    expect(check({ sidecarShaAtStart: OTHER_SHA })).toBe("sidecar");
    expect(check({ sidecarShaAtStart: undefined })).toBe("sidecar");
    // end to end: a rig whose file already differs when its first daemon starts
    const late = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" } });
    await baseline(late);
    const p = (late.b as unknown as { sidecarPath: string }).sidecarPath;
    // the session sha is memoised from the original bytes by status(); the daemon reads the new ones
    await (late.b as unknown as { sessionSidecarSha(): Promise<unknown> }).sessionSidecarSha();
    await writeFile(p, "a different dll");
    await prefetch(late, ["M0001", "M0002"]);
    expect(kept(late)).toBe(true);
    expect(late.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // Red: drop the depth check, or count the warm-up as a request.
  test("a daemon past the requests the record measured keeps its echoes, counted as echoKeptDepth; no record depth keeps them all", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" }, depth: 1 });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await prefetch(r, ["M0002"]);
    await prefetch(r, ["M0003"]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    // the first request (the warm-up is not counted) dropped; the later ones keep
    expect(echoIds(bodies[0] ?? {})).toEqual([]);
    for (const b of bodies.slice(1)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    const s = r.b.entriesStats();
    expect(s.echoKeptDepth).toBeGreaterThanOrEqual(1);
    expect(s.echoDropsSidecar).toBe(1);
    // a deep cap drops every request; the counter stays 0
    const deep = await rig({
      ...withSidecar,
      facts: { "echo-drop:sidecar": "matches" },
      depth: 600,
    });
    await baseline(deep);
    await prefetch(deep, ["M0001"]);
    await prefetch(deep, ["M0002"]);
    expect(dropped(deep)).toBe(true);
    expect(deep.b.entriesStats().echoKeptDepth).toBe(0);
    // a record with no depth lifts nothing
    const absent = await ran({
      ...withSidecar,
      facts: { "echo-drop:sidecar": "matches" },
      depth: null,
    });
    expect(kept(absent)).toBe(true);
    expect(absent.b.entriesStats().echoKeptDepth).toBeGreaterThanOrEqual(1);
    // review m4: the status line names the missing depth as the failed check, never "first 0 requests"
    expect(line(absent)).toContain("no echoDropRequests");
    expect(line(absent)).not.toContain("first 0");
  });

  // Red: leave echoKeptDepth, or the groups, out of the serve-entries end notice.
  test("PR-736: the end notice prints the depth-kept requests and the groups sent", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" }, depth: 1 });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await prefetch(r, ["M0002"]);
    const s = r.b.entriesStats();
    expect(s.echoKeptDepth).toBeGreaterThanOrEqual(1);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let notice: string | undefined;
    try {
      await r.b.close();
      notice = warn.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("serve-entries (R635)"));
    } finally {
      warn.mockRestore();
    }
    expect(notice).toContain(`sidecar ${s.echoKeptSidecar}, daemon depth ${s.echoKeptDepth})`);
    expect(notice).toContain(`entry groups sent ${s.groupsSent} in ${s.groupRequests} request(s)`);
    expect(notice).toMatch(
      /checks \(PR-807, whole process: in the print workers \d+ ms, prints that waited for a worker to start \d+\);/,
    );
  });

  // Review S1. Red: count only the requests `sendInFlight` sends (the old `echoServed`), not every `runEntries` on the daemon.
  test("requests that do not go through sendInFlight (a carry walk, a window, a batch) count toward the depth", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" }, depth: 2 });
    await baseline(r);
    await prefetch(r, ["M0001"]); // its first request: depth 1 of 2, dropped
    expect(dropped(r)).toBe(true);
    const lane = (r.b as unknown as { lane: { daemons: Map<string, unknown> } }).lane;
    const daemons = [...lane.daemons.values()] as {
      baselineStop?: number;
      server: { runEntries(b: unknown, ms: number): Promise<unknown>; entriesRequests: number };
    }[];
    const mine = daemons.filter((d) => d.baselineStop === undefined);
    expect(mine).toHaveLength(1);
    const daemon = mine[0];
    if (daemon === undefined) throw new Error("no mutant daemon");
    const before = daemon.server.entriesRequests;
    const body = mutantBodies(r)[0];
    // two requests that did not come through sendInFlight (as the carry walk does): the daemon is at depth 3 of 2
    await daemon.server.runEntries(body, 30_000);
    await daemon.server.runEntries(body, 30_000);
    expect(daemon.server.entriesRequests).toBe(before + 2);
    const sent = mutantBodies(r).length;
    await prefetch(r, ["M0002"]);
    const later = mutantBodies(r).slice(sent);
    expect(later.length).toBeGreaterThanOrEqual(1);
    for (const b of later) expect(echoIds(b).length).toBeGreaterThanOrEqual(1); // keeps its echoes
    expect(r.b.entriesStats().echoKeptDepth).toBeGreaterThanOrEqual(1);
  });

  // Review M2. Red: subtract EVERY warm-up (the old `entriesRequests - warmupsSent`): a lazy mid-life warm-up is a request the
  // measured daemons did not have, so it must count, and the daemon reaches the cap one request sooner.
  test("only a daemon's FIRST warm-up is left out of its depth: a mid-life warm-up counts", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" }, depth: 4 });
    const depthOf = (d: unknown): number =>
      (r.b as unknown as { daemonDepth(d: unknown): number }).daemonDepth(d);
    const keeps = (d: unknown): string | undefined =>
      (r.b as unknown as { echoDaemonKeeps(d: unknown): string | undefined }).echoDaemonKeeps(d);
    const mk = (warmupsSent: number) => ({
      warmupsSent,
      sidecarShaAtStart: SIDECAR_SHA,
      server: { entriesRequests: 5 },
    });
    expect(depthOf(mk(0))).toBe(6);
    expect(depthOf(mk(1))).toBe(5); // the start warm-up is left out
    expect(depthOf(mk(2))).toBe(5); // a second one counts: it was 4 before the fix
    expect(keeps(mk(1))).toBe("depth");
    // 4 requests and a mid-life warm-up: 5th request at depth 5 > cap 4 (the first warm-up alone would leave depth 4)
    const four = (w: number) => ({ ...mk(w), server: { entriesRequests: 4 } });
    expect(keeps(four(1))).toBeUndefined(); // depth 4 of 4
    expect(keeps(four(2))).toBeUndefined(); // 5 requests incl. two warm-ups: depth 4 of 4, the second warm-up counts once
    expect(keeps({ ...four(2), server: { entriesRequests: 5 } })).toBe("depth");
  });

  // Review M1. Red: bump warmupsSent at the top of sendInFlight again: a warm-up that throws before runEntries lowers the depth.
  test("a warm-up refused before runEntries does not lower the depth; the request past the measured depth keeps its echoes", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" }, depth: 2 });
    await baseline(r);
    await prefetch(r, ["M0001"]); // request 1 of 2: dropped
    const b = r.b as unknown as {
      lane: { daemons: Map<string, unknown>; daemonFor(m: unknown): unknown };
      checkBound(l: unknown): Promise<void>;
      suitePerCodeunit: Map<number, unknown>;
      sendInFlight(...a: unknown[]): Promise<unknown>;
    };
    const daemons = [...b.lane.daemons.values()] as {
      baselineStop?: number;
      warmupsSent: number;
      server: { entriesRequests: number };
    }[];
    const daemon = daemons.find((d) => d.baselineStop === undefined);
    if (daemon === undefined) throw new Error("no mutant daemon");
    const mode = { testIsolation: "test", runSelectedOnly: false };
    const before = { warm: daemon.warmupsSent, runs: daemon.server.entriesRequests };
    const real = b.checkBound;
    let refused = 0;
    b.checkBound = async () => {
      refused += 1;
      throw new Error("refused before runEntries");
    };
    const cu = [...b.suitePerCodeunit.keys()][0];
    try {
      await b
        .sendInFlight(b.lane, [{ mutantId: "NONE", codeunits: [cu] }], "warmup", mode)
        .catch(() => undefined);
    } finally {
      b.checkBound = real;
    }
    // the warm-up really got as far as the bound check (not refused earlier for another reason)
    expect(refused).toBe(1);
    // nothing reached the process, so neither count moved
    expect(daemon.server.entriesRequests).toBe(before.runs);
    expect(daemon.warmupsSent).toBe(before.warm);
  });

  // Review M3. Red: hash the sidecar after server.start (the old order): a file replaced in between is hashed but not run.
  test("the passed sidecar is hashed BEFORE each daemon is spawned (call order, no timing)", async () => {
    const r = await rig({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" } });
    const events: string[] = [];
    const b = r.b as unknown as {
      hashSidecarFile(p: string): Promise<string>;
      serverSpawn: (...a: unknown[]) => unknown;
    };
    const realHash = b.hashSidecarFile.bind(r.b);
    const realSpawn = b.serverSpawn.bind(r.b);
    b.hashSidecarFile = async (p) => {
      events.push("hash");
      return realHash(p);
    };
    b.serverSpawn = (...a) => {
      events.push("spawn");
      return realSpawn(...a);
    };
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const spawns = events.filter((e) => e === "spawn").length;
    expect(spawns).toBeGreaterThanOrEqual(1);
    expect(events.filter((e) => e === "hash")).toHaveLength(spawns);
    for (let i = 0; i < events.length; i++)
      if (events[i] === "spawn") expect(events[i - 1]).toBe("hash");
  });

  // S1. Red: treat a missing dir list as "no restriction": a ledger-only record (keys, sha and listing hash, no paths)
  // would then drop echoes on any folders at all.
  test("a record with keys but NO dir list keeps its echoes", async () => {
    const r = await rig({ ...withSidecar, facts: BOTH });
    // the record as the ledger holds it: no folder list (only its sha), no seam standing in for one
    const seams = (r.b as unknown as { seams: Record<string, unknown> }).seams;
    seams.echoDropAssemblyDirs = undefined;
    (r.b as unknown as { echoDropRecordAssemblyDirs: unknown }).echoDropRecordAssemblyDirs =
      undefined;
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    expect(mutantBodies(r).length).toBeGreaterThanOrEqual(1);
    expect(kept(r)).toBe(true);
    expect(line(r)).toContain("no assembly folders");
    expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // Review m2. Red: sort the two lists before comparing them.
  test("the same folders in another ORDER keep their echoes; the record's own order lifts", async () => {
    const a = await assemblyDir();
    const b = await assemblyDir();
    const fp = await assemblyFingerprint([a, b]);
    const same = await ran({
      ...withSidecar,
      facts: BOTH,
      dirs: [a, b],
      recordDirs: fp.dirs,
      recordHash: fp.hash,
    });
    expect(dropped(same)).toBe(true);
    const other = await ran({
      ...withSidecar,
      facts: BOTH,
      dirs: [b, a],
      recordDirs: fp.dirs,
      recordHash: fp.hash,
    });
    expect(kept(other)).toBe(true);
    expect(line(other)).toContain("in that order");
    expect(other.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // PR-685: a session that only AUTO-LOADS the dotnet-sidecar/ beside its binary has no measured sha.
  // Red: let a beside-only session lift on the record's sha.
  test("PR-685: a session that only auto-loads the sidecar beside its binary keeps its echoes, whatever the keys say", async () => {
    for (const stop of [false, true]) {
      const r = await ran({ stop, sidecarBeside: true, facts: BOTH, sidecarSha: SIDECAR_SHA });
      expect(mutantBodies(r).length).toBeGreaterThanOrEqual(1);
      expect(kept(r)).toBe(true);
      const s = r.b.entriesStats();
      expect(s.echoDropsPlain + s.echoDropsStop + s.echoDropsSidecar + s.echoDropsSidecarStop).toBe(
        0,
      );
      expect(s.echoKeptSidecar).toBeGreaterThanOrEqual(1);
    }
  });

  test("the status line of a beside-only session names the sidecar beside the binary; the embedded helper's names it; a passed sidecar says it is on", async () => {
    const beside = await rig({ sidecarBeside: true, facts: BOTH, sidecarSha: SIDECAR_SHA });
    expect(line(beside)).toBe(
      "echo drop off (its al-runner binary has a dotnet-sidecar/ beside it, which al-runner loads whatever the config says; only a sidecar passed with --dotnet-sidecar was measured (PR-685, R1327, R1350)) (PR-680)",
    );
    const embedded = await rig({ embeddedHelper: true, facts: BOTH });
    expect(line(embedded)).toContain("embedded .NET helper");
    const passed = await ran({ ...withSidecar, facts: BOTH });
    expect(line(passed)).toContain("echo drop on for sidecar, sidecar+stop");
    const wrongSha = await ran({ sidecar: true, sidecarSha: OTHER_SHA, facts: BOTH });
    expect(line(wrongSha)).toContain("sha256");
  });

  // Review m2: a passed sidecar AND a dotnet-sidecar/ beside the binary: al-runner may load either.
  // Red: drop the beside check in echoSidecarShaMatches.
  test("a session with a passed sidecar AND one beside the binary lifts only when the beside file hashes to the record's sha too", async () => {
    const o = {
      ...withSidecar,
      sidecarBeside: true,
      facts: { "echo-drop:sidecar": "matches" },
    } as const;
    const both = await rig(o);
    both.b.seams.besideSidecarSha = SIDECAR_SHA;
    await baseline(both);
    await prefetch(both, ["M0001", "M0002"]);
    expect(dropped(both)).toBe(true);
    expect(both.b.entriesStats().echoDropsSidecar).toBeGreaterThanOrEqual(1);
    const differs = await rig(o);
    differs.b.seams.besideSidecarSha = OTHER_SHA;
    await baseline(differs);
    await prefetch(differs, ["M0001", "M0002"]);
    expect(kept(differs)).toBe(true);
    expect(differs.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    expect(differs.b.entriesStats().echoKeptStop).toBe(0);
    const unknown = await ran(o);
    expect(kept(unknown)).toBe(true);
  });

  test("the beside file is HASHED from the path status() read from .gated: same bytes lift, other bytes and a missing file keep", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pr680-beside-"));
    roots.push(dir);
    const same = join(dir, "same.dll");
    const diff = join(dir, "diff.dll");
    await writeFile(same, "not a real dll");
    await writeFile(diff, "some other dll");
    const o = {
      ...withSidecar,
      sidecarBeside: true,
      facts: { "echo-drop:sidecar": "matches" },
    } as const;
    const run = async (path: string) => {
      const r = await rig(o);
      (r.b as unknown as { besideSidecarPath: string }).besideSidecarPath = path;
      await baseline(r);
      await prefetch(r, ["M0001", "M0002"]);
      return r;
    };
    expect(dropped(await run(same))).toBe(true);
    expect(kept(await run(diff))).toBe(true);
    expect(kept(await run(join(dir, "missing.dll")))).toBe(true);
  });

  // Red: a stop session's no-stop request keyed on its own set alone.
  test("a stop session's request held for a baseline-red test carries no stop and needs BOTH keys", async () => {
    const redA = rowsWith((m, cu) =>
      cu === CU && (m === "NONE" || m === "STATIC") ? [fail("A"), pass("B")] : undefined,
    );
    const noStopBodies = async (o: Parameters<typeof rig>[0]) => {
      const r = await rig({ stop: true, rows: redA, ...o });
      await baseline(r);
      await prefetch(r, ["M0001"], [B, C2]);
      const bodies = mutantBodies(r);
      expect(bodies.length).toBeGreaterThanOrEqual(1);
      expect(bodies.every((b) => b.stopAfterFirstFailure === undefined)).toBe(true);
      return {
        r,
        dropped: bodies.every((b) => echoIds(b).length === 0),
        kept: bodies.every((b) => echoIds(b).length >= 1),
      };
    };
    const yes = await noStopBodies({ ...withSidecar, facts: BOTH });
    expect(yes.dropped).toBe(true);
    expect(yes.r.b.entriesStats().echoDropsSidecar).toBeGreaterThanOrEqual(1);
    for (const facts of [
      { "echo-drop:sidecar": "matches" },
      { "echo-drop:sidecar+stop": "matches" },
      {},
    ])
      expect((await noStopBodies({ ...withSidecar, facts })).kept).toBe(true);
    // PR-865: the new key never lifts it in a stop session: al-runner would end the timed-out GROUP only. Red: drop the
    // `stopGroups` condition of `echoTimeoutStopSet`, or that branch of `echoKeptReason` (counted as sidecar).
    const held = await noStopBodies({
      ...withSidecar,
      facts: { "echo-drop:sidecar+timeout-stop": "matches", "echo-drop:sidecar+stop": "matches" },
    });
    expect(held.kept).toBe(true);
    expect(mutantBodies(held.r).some((b) => "stopAfterTimeout" in b)).toBe(false);
    const counts = held.r.b.entriesStats();
    expect([counts.echoKeptStop >= 1, counts.echoKeptSidecar]).toEqual([true, 0]);
    // the same session with no red test sends the stop and needs the stop key only
    const green = await ran({
      ...withSidecar,
      stop: true,
      facts: { "echo-drop:sidecar+stop": "matches" },
    });
    expect(mutantBodies(green).every((b) => b.stopAfterFirstFailure === true)).toBe(true);
    expect(dropped(green)).toBe(true);
    // a session without stop groups needs the own key only
    expect(dropped(await ran({ ...withSidecar, facts: { "echo-drop:sidecar": "matches" } }))).toBe(
      true,
    );
  });

  // Red: count every not-lifted keep under the request's stop (review M3).
  test("an echo kept because the passed sidecar's sha256 or folders are not the record's counts under the SIDECAR reason, whatever the stop", async () => {
    for (const stop of [false, true]) {
      const r = await ran({ stop, sidecar: true, sidecarSha: OTHER_SHA, facts: BOTH });
      const s = r.b.entriesStats();
      expect([stop, s.echoKeptSidecar >= 1, s.echoKeptStop]).toEqual([stop, true, 0]);
      const o = await assemblyDir();
      const f = await ran({ stop, ...withSidecar, facts: BOTH, dirs: [o] });
      expect([
        stop,
        f.b.entriesStats().echoKeptSidecar >= 1,
        f.b.entriesStats().echoKeptStop,
      ]).toEqual([stop, true, 0]);
    }
  });

  // Red: drop the `daemon.keptRefusal` branch.
  test("a daemon holding a kept refusal keeps its next request's echoes, though every key is lifted", async () => {
    const r = await rig({
      ...withSidecar,
      stop: true,
      facts: BOTH,
      rows: rowsWith((m, cu) => (m === "M0001" && cu === CU2 ? [keptRow("C")] : undefined)),
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    for (const b of mutantBodies(r)) expect(echoIds(b)).toEqual([]);
    const before = mutantBodies(r).length;
    await prefetch(r, ["M0002"], REFS.slice(1)); // not A: its row is compared, so the answer is read (R1604)
    const next = mutantBodies(r).slice(before);
    expect(next.length).toBeGreaterThanOrEqual(1);
    for (const b of next) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptKeptRefusal).toBeGreaterThanOrEqual(1);
  });

  test("a final body whose stop flag differs from the set it was keyed on throws, and nothing is sent", async () => {
    const r = await rig({ facts: {} });
    await baseline(r);
    r.b.seams.entriesBodyTamper = (body) => {
      if ((body.entries as { id: string }[]).some((e) => /^M\d+\|/.test(e.id)))
        body.stopAfterFirstFailure = true;
    };
    await expect(prefetch(r, ["M0001"])).rejects.toThrow(AlRunnerV3EchoDropError);
    expect(mutantBodies(r)).toHaveLength(0);
  });

  test("re-encoded entries that differ from the echoed encoding's own throw, and nothing is sent", async () => {
    const r = await rig({ facts: {} });
    await baseline(r);
    r.b.seams.echoDropReencodeTamper = (es) => es.slice(1);
    await expect(prefetch(r, ["M0001"])).rejects.toThrow(AlRunnerV3EchoDropError);
    expect(mutantBodies(r)).toHaveLength(0);
  });

  test("the depth counter is wired like the other echoKept counters: in the stats and in the lane trace", async () => {
    const r = await rig({ facts: {} });
    expect(r.b.entriesStats().echoKeptDepth).toBe(0);
    const { readFile } = await import("node:fs/promises");
    const expected = await readFile(join(import.meta.dir, "v3-lane-trace.expected.json"), "utf8");
    expect(expected).toContain('"echoKeptDepth": 0');
    expect([...ENTRY_MODES]).toHaveLength(3);
  });
});
