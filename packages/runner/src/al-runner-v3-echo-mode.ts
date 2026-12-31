/**
 * PR-680 (R1327 step 3 prerequisite), r5b: leg EM's facts. PR-679 drops a mutant request's group echo entries on plain
 * serve requests only. Since PR-688 no v3 session drops them unless its helper is a PASSED sidecar. This probe measures
 * exactly DO's shape: a daemon started with `--dotnet-sidecar <the gated build's own sidecar dll>` and one
 * `--dotnet-assembly-dir` per configured folder, with and without stop groups. Question: does every entry's selector read
 * its own resource, request after request, also after an entry that called .NET and loaded from the folders?
 *
 * Two keys: `echo-drop:sidecar+timeout-stop` (runs without the stop) and `echo-drop:sidecar+stop` (runs with PR-256's flags).
 * PR-865 (R1413): production sends `stopAfterTimeout` on every no-stop request WITHOUT echoes, so the N runs do too (their
 * echoed requests go without it), and one more request on each N daemon times out (`echoModeTimeoutBody`). There is
 * no plain kind: al-runner builds and starts an embedded .NET helper whenever .NET 8 is reachable (R1351), so a daemon
 * with no sidecar cannot be had. The embedded helper is a never-lifting state, and the probe PROVES the passed sidecar
 * answered: each `es` entry reports the helper's own `AppContext.BaseDirectory` and working folder.
 *
 * GATE-ONLY, like leg SC: the update gate runs it on a pass, never in leg C (PR-442's probe, its AL, `entryRequestBody`
 * and `ENTRY_EXPECTED_ROWS` are untouched, so leg C and the itest figures do not move). The record keeps a key only when it
 * reads `matches` and was measured to its end (`measured: true`).
 *
 * The layout is PR-442's in this probe's OWN copy (ids 50810-50829): e1 whole codeunit with its resource, e2 cut through
 * `A_Reader1`, in the modes T-flag, T-plain, C-method. 2 replay x 3 modes x 2 runs = 12 daemons, plus one warm-step daemon.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { SELECTOR_RESOURCE_NAME } from "@lethal/schemata";
import { V3_TIMEOUT_MESSAGE } from "./al-runner-rows";
import {
  AlRunnerServer,
  AlRunnerServerRequestError,
  type ServerSpawnFn,
  defaultServerSpawn,
} from "./al-runner-server";
import { type AssemblyFingerprint, assemblyFingerprint } from "./al-runner-v3-assembly-fingerprint";
import {
  ENTRY_CHANNELS,
  ENTRY_MODES,
  ENTRY_RESOURCE,
  ENTRY_TARGET_AL,
  ENTRY_TESTS_AL,
  type EntryMode,
  STOP_SKIP_TEXT,
  type V3ContractVerdict,
  type V3ProbeEnv,
  isCleanDefault,
  parseReaderMessage,
} from "./al-runner-v3-contract";
import {
  type EntryGroup,
  type IsolatedSelection,
  type SentEntry,
  V3_TIMEOUT_SKIP_TEXT,
  encodeGroups,
  resourcesDigest,
} from "./al-runner-v3-entries";
import { ECHO_MODE_FACTS, type EchoModeFact } from "./al-runner-v3-pins";
import { v3MutantDaemonEnv } from "./al-runner-v3-seed";
import { absToolPath } from "./publisher";
import { walkFiles } from "./walk";

/** N: no stop. P: PR-256's flags (`stopAfterFirstFailure`, one `stopGroup` an entry). */
export type EchoRunKind = "N" | "P";

/**
 * How many requests each probe daemon serves after its warm-up. DO's daemons serve about 33 on average (do1); 600 is the
 * depth the record claims, and the consumer keeps its echoes past it (`echoKeptDepth`). One exported constant: tests pass a
 * small `requests` instead.
 */
export const ECHO_MODE_REQUESTS = 600;

/**
 * How many of the 12 measured daemons run at once (after the warm step, which stays alone and first). Why 4 (ruling
 * 2026-12-05): a daemon needs 3:39-5:22 for its 600 requests (about 0.4 s each), so 12 in sequence take about 49 minutes.
 * Each daemon has its OWN cache folder, so they share nothing a verdict depends on. The pool size is recorded as
 * provenance (`echoDropPool`); the consumer does not read it.
 */
export const ECHO_MODE_POOL = 4;

/** The reader codeunit's id and its name as a row names it. */
export const ECHO_READER_ID = 50820;
export const ECHO_MODE_CU = `Codeunit${ECHO_READER_ID}`;
/** The echo codeunit: the backend's echo (`emitSelectorEcho`) as this probe has it, reading the probe's selector. */
export const ECHO_ECHO_ID = 50828;
/** The `es` entry's codeunit: one test, `Proof`. */
export const ECHO_ES_CU = "Codeunit50829";
/** What the `es` test reports for a .NET call that was refused at run time. */
export const ECHO_REFUSED = "REFUSED";
/** PR-865: the timeout request's codeunits: one with a read only, one that hangs between two reads. */
export const ECHO_READ_CU = "Codeunit50825";
export const ECHO_HANG_CU = "Codeunit50826";
/** The default of the resource file: what a reader reads when no resource was sent. */
export const ECHO_NONE = "NONE";
/** f(nonce): what an `es` entry's test fails with when the helper answered its own resource. */
export const echoSidecarValue = (nonce: string): string => `SC:${nonce}`;
/** The ids of the two `es` entries of a request: s1 first, s3 last, the readers ADJACENT in between. */
export const ECHO_ES_IDS = ["s1", "s3"] as const;
/** A fresh nonce for one `es` entry: random, never reused. */
export const freshEchoNonce = (): string => `N${randomUUID().replaceAll("-", "")}`;
/** The AL puts `|` where a path has a space (a reader value is a run of non-space characters). */
const decodePath = (v: string): string => v.replaceAll("|", " ");

/** The wall-clock cap of one request of the probe (the same value as leg C's probes). */
const REQUEST_DEADLINE_MS = 120_000;
const TEST_TIMEOUT_S = 3;

// ---------------------------------------------------------------------------------------------------------------------
// The gate config entry
// ---------------------------------------------------------------------------------------------------------------------

/** The type `A_Reader1` loads from the configured folders: an assembly name and a type name. */
export interface EchoProbeType {
  readonly assembly: string;
  readonly type: string;
}
/**
 * The update gate's echo-mode entry: the assembly folders a daemon is started with (DO passes its own), and the probe
 * type that must resolve from them. The repo names no machine path: this lives in the gate's own folder.
 */
export interface EchoModeConfig {
  readonly assemblyDirs: readonly string[];
  readonly probeType: EchoProbeType;
}

/** Strict parse of the gate config entry; anything else throws (an empty folder list included: never a default). */
export function parseEchoModeConfig(raw: unknown): EchoModeConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const dirs = o.assemblyDirs;
  if (!Array.isArray(dirs) || dirs.length === 0)
    throw new Error('echo-mode config: "assemblyDirs" must be a non-empty list of folders');
  for (const d of dirs)
    if (typeof d !== "string" || !isAbsolute(d))
      throw new Error(
        `echo-mode config: "assemblyDirs" entry ${JSON.stringify(d)} is not an absolute path`,
      );
  const p = (o.probeType ?? {}) as Record<string, unknown>;
  // The names go into generated AL: only the characters of an assembly or type name.
  if (typeof p.assembly !== "string" || !/^[\w.-]+$/.test(p.assembly))
    throw new Error('echo-mode config: "probeType.assembly" is not an assembly name');
  if (typeof p.type === "string" && p.type.includes("+"))
    throw new Error(
      `echo-mode config: "probeType.type" ${JSON.stringify(p.type)} names a nested type ('+'): the probe constructs the type with its last dotted name, which is not valid AL for a nested type. Name a top-level type with a public no-arg constructor`,
    );
  if (typeof p.type !== "string" || !/^[\w.]+$/.test(p.type))
    throw new Error('echo-mode config: "probeType.type" is not a type name');
  return { assemblyDirs: dirs as string[], probeType: { assembly: p.assembly, type: p.type } };
}

// ---------------------------------------------------------------------------------------------------------------------
// The probe's invented AL. Ids 50810-50819 (the target) and 50820-50829 (the tests): free in this repo's fixtures and the
// other probes (PR-442 50450-50469, PR-342/452 50780-50799, PR-676 50800-50809). The READERS are PR-442's own AL
// (`ENTRY_TARGET_AL`, `ENTRY_TESTS_AL`), moved by a mechanical rename (below), plus ONE pinned addition in `A_Reader1`.
// ---------------------------------------------------------------------------------------------------------------------

/** PR-442's object ids, and where the probe moves each. Every id the two sources use is a key here (a test pins it). */
export const ECHO_ID_MAP: Readonly<Record<string, string>> = {
  "50450": "50810",
  "50451": "50811",
  "50452": "50812",
  "50453": "50813",
  "50454": "50814",
  "50455": "50815",
  "50456": "50816",
  "50457": "50817",
  "50460": "50820",
  "50461": "50821",
};
/** PR-442's name prefix, and the probe's. */
export const ECHO_NAME_FROM = "P442";
export const ECHO_NAME_TO = "P680";

/**
 * PR-442's AL with its ids and its name prefix moved, and nothing else. Throws on an id in PR-442's range (50450-50469)
 * that the table does not name, so a new object in PR-442's source cannot slip through unmoved.
 */
export function renameEntryAl(source: string): string {
  return source
    .replace(/\b504[56]\d\b/g, (id) => {
      const to = ECHO_ID_MAP[id];
      if (to === undefined) throw new Error(`echo-mode probe: PR-442's id ${id} has no mapping`);
      return to;
    })
    .replaceAll(ECHO_NAME_FROM, ECHO_NAME_TO);
}

/** The renamed target (selector and app-side state) and the renamed readers, before the probe's own addition. */
export const RENAMED_SELECTOR_AL = renameEntryAl(ENTRY_TARGET_AL);
export const RENAMED_READERS_AL = renameEntryAl(ENTRY_TESTS_AL);

/** Replaces `from` with `to` once; throws when `from` is not in `source` exactly once (the pinned addition cannot drift). */
function replaceOnce(source: string, from: string, to: string): string {
  const at = source.indexOf(from);
  if (at < 0 || source.indexOf(from, at + 1) >= 0)
    throw new Error(
      `echo-mode probe: the renamed readers do not hold ${JSON.stringify(from.slice(0, 60))} exactly once`,
    );
  return source.slice(0, at) + to + source.slice(at + from.length);
}

/**
 * The ONE addition to the readers (r5 adversary S1): DO's mutant entries load the selector AND call .NET, then the next entry
 * reads the selector. `A_Reader1` reads the selector, then round-trips its own resource through `System.AppContext` and
 * resolves the probe type from the configured folders, and reports `dn=` (the round-tripped value) and `asm=` (the probe
 * type's `Assembly.Location`) at the end of its message. It touches no selector state. Pinned by its own test.
 */
export function readersWithDotnetCall(renamed: string = RENAMED_READERS_AL): string {
  let s = renamed;
  s = replaceOnce(
    s,
    `        GlobalInt: Integer;
        Lib: Codeunit "P680 Lib";
`,
    `        GlobalInt: Integer;
        Lib: Codeunit "P680 Lib";
        Extra: Text;
`,
  );
  s = replaceOnce(
    s,
    `    procedure A_Reader1()
    begin
        Report();
    end;
`,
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
  );
  return replaceOnce(s, "Error(Part1 + Part2);", "Error(Part1 + Part2 + Extra);");
}

/**
 * The probe's extra target code: the `es` codeunit (50818) and the `Dn` codeunit (50819). `Proof` reads the entry's resource
 * (a fresh nonce) and makes one .NET call, `System.AppContext.SetData/GetData`; `Base` reads the helper process's own
 * `AppContext.BaseDirectory`. There is NO cwd read: al-runner's policy refuses every AL route to the cwd or the
 * environment (Directory, File, Path.GetFullPath, Environment, AppDomain, Process; AppContext is allowed), so the probe
 * proves that its cache setting reached a daemon by that daemon's OWN cache folder instead (`judgeDaemonCache`).
 * `Dn.Round` is `A_Reader1`'s round trip and `Dn.ProbeAsm`
 * CONSTRUCTS the configured probe type (a type that must load from the folders) with its no-arg constructor, then reads
 * `GetType().Assembly.Location` from the instance. It never uses `GetDotNetType`: al-runner refuses that on an unassigned
 * DotNet variable ("not pinned"). The constructor is the type's short name; a configured type with no public no-arg
 * constructor is the config's problem (the reader is refused and the run stops fast as a dead probe). A space
 * in a path becomes `|` (a reader value is a run of non-space characters).
 */
export function probeTargetAl(probe: EchoProbeType): string {
  return `dotnet
{
    assembly("mscorlib")
    {
        type("System.AppContext"; "P680 AppContext") { }
        type("System.Object"; "P680 Object") { }
        type("System.Type"; "P680 Type") { }
        type("System.Reflection.Assembly"; "P680 Assembly") { }
    }
    assembly("${probe.assembly}")
    {
        type("${probe.type}"; "P680 Probe") { }
    }
}

codeunit 50818 "P680 Sidecar"
{
    procedure Proof(): Text
    var
        Value: Text;
        V: Text;
    begin
        Value := NavApp.GetResourceAsText('${ENTRY_RESOURCE}', TextEncoding::UTF8);
        if TryRoundTrip('SC:' + Value, V) then
            exit(V);
        exit('${ECHO_REFUSED}');
    end;

    procedure Base(): Text
    var
        Context: DotNet "P680 AppContext";
    begin
        exit(ConvertStr(Context.BaseDirectory, ' ', '|'));
    end;

    [TryFunction]
    local procedure TryRoundTrip(Value: Text; var V: Text)
    var
        Context: DotNet "P680 AppContext";
        Data: DotNet "P680 Object";
    begin
        Context.SetData('LETHAL_P680', Value);
        Data := Context.GetData('LETHAL_P680');
        if IsNull(Data) then
            V := '${ECHO_NONE}'
        else
            V := Data.ToString();
    end;
}

codeunit 50819 "P680 Dn"
{
    procedure Round(Value: Text): Text
    var
        Context: DotNet "P680 AppContext";
        Data: DotNet "P680 Object";
    begin
        Context.SetData('LETHAL_P680_DN', Value);
        Data := Context.GetData('LETHAL_P680_DN');
        if IsNull(Data) then
            exit('${ECHO_NONE}');
        exit(Data.ToString());
    end;

    procedure ProbeAsm(): Text
    var
        Probe: DotNet "P680 Probe";
        T: DotNet "P680 Type";
        A: DotNet "P680 Assembly";
    begin
        Probe := Probe.${probe.type.split(".").pop() ?? probe.type}();
        T := Probe.GetType();
        A := T.Assembly;
        exit(ConvertStr(A.Location, ' ', '|'));
    end;
}
`;
}

/**
 * The echo codeunit, in the TARGET app next to the selector, as production writes its own (the backend's `stage()` puts
 * `emitSelectorEcho` in the instrumented target). It reads the entry's resource, so the resource must belong to the app
 * that holds it: the resource folder is the TARGET's, and a copy in the tests app finds no such resource (smoke 3acd66932).
 * Same shape as `emitSelectorEcho` (one test, an error); the message is the probe's `MEASURED echo=%1 selector=%2`.
 */
const ECHO_TARGET_AL = `
codeunit ${ECHO_ECHO_ID} "P680 Echo Tests"
{
    Subtype = Test;

    [Test]
    procedure Echo()
    var
        Selector: Codeunit "P680 Selector";
        Written: Text;
        Seen: Text;
    begin
        Written := NavApp.GetResourceAsText('${ENTRY_RESOURCE}', TextEncoding::UTF8);
        Seen := Selector.Current();
        Error('MEASURED echo=%1 selector=%2', Written, Seen);
    end;
}
`;

/** The es entry's codeunit, in the tests app (the echo codeunit is in the target app: `ECHO_TARGET_AL`). */
const ES_TESTS_AL = `
codeunit 50829 "P680 Sidecar Entry Tests"
{
    Subtype = Test;

    [Test]
    procedure Proof()
    var
        Sidecar: Codeunit "P680 Sidecar";
    begin
        Error('MEASURED sidecar=%1 base=%2', Sidecar.Proof(), Sidecar.Base());
    end;
}
`;

/** PR-865: the timeout request's two codeunits. `B_Hang` loops without end; al-runner's time limit stops it. */
const TIMEOUT_TESTS_AL = `
codeunit 50825 "P680 Read Tests"
{
    Subtype = Test;

    [Test]
    procedure A_Read()
    var
        Selector: Codeunit "P680 Selector";
    begin
        Error('MEASURED selector=%1 fresh=%2', Selector.Current(), Selector.Fresh());
    end;
}

codeunit 50826 "P680 Hang Tests"
{
    Subtype = Test;

    [Test]
    procedure A_Read()
    var
        Selector: Codeunit "P680 Selector";
    begin
        Error('MEASURED selector=%1 fresh=%2', Selector.Current(), Selector.Fresh());
    end;

    [Test]
    procedure B_Hang()
    var
        I: Integer;
    begin
        repeat
            I := 1 - I;
        until I > 1;
    end;

    [Test]
    procedure C_Read()
    var
        Selector: Codeunit "P680 Selector";
    begin
        Error('MEASURED selector=%1 fresh=%2', Selector.Current(), Selector.Fresh());
    end;
}
`;

const GUID_BASE = "5b6a2c1e-4f3d-4e8a-9c21-680000000";
const appJsons = (): { target: string; tests: string } => {
  const targetId = `${GUID_BASE}003`;
  return {
    target: JSON.stringify({
      id: targetId,
      name: "PR680 Echo Mode Target",
      publisher: "LethAL",
      version: "1.0.0.0",
      // 50828 is the echo codeunit, which lives in the target next to the selector (as production's does)
      idRanges: [
        { from: 50810, to: 50819 },
        { from: 50828, to: 50828 },
      ],
      resourceFolders: ["Res"],
      target: "OnPrem",
      runtime: "17.0",
      platform: "28.0.0.0",
      application: null,
    }),
    tests: JSON.stringify({
      id: `${GUID_BASE}004`,
      name: "PR680 Echo Mode Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      dependencies: [
        { id: targetId, name: "PR680 Echo Mode Target", publisher: "LethAL", version: "1.0.0.0" },
      ],
      idRanges: [
        { from: 50820, to: 50827 },
        { from: 50829, to: 50829 },
      ],
      target: "OnPrem",
      runtime: "17.0",
      platform: "28.0.0.0",
      application: null,
    }),
  };
};

// ---------------------------------------------------------------------------------------------------------------------
// The requests and the expected rows
// ---------------------------------------------------------------------------------------------------------------------

/** One planned request of a daemon: which, whether it carries the stop, whether it carries its group echo entries. */
export interface EchoPlanStep {
  readonly index: number;
  readonly stop: boolean;
  readonly echoed: boolean;
}

/** The planned shapes, in order. N: no-echo, ECHOED, no-echo. P: stop, stop ECHOED, stop, no-stop, stop. */
const BASE_PLAN: Readonly<Record<EchoRunKind, readonly { stop: boolean; echoed: boolean }[]>> = {
  N: [
    { stop: false, echoed: false },
    { stop: false, echoed: true },
    { stop: false, echoed: false },
  ],
  P: [
    { stop: true, echoed: false },
    { stop: true, echoed: true },
    { stop: true, echoed: false },
    { stop: false, echoed: false },
    { stop: true, echoed: false },
  ],
};

/**
 * The requests one daemon answers after its warm-up, in order: the planned shapes first, then the plan repeated with fresh
 * resources up to `total` (default `ECHO_MODE_REQUESTS`). Throws when `total` is shorter than the plan.
 */
export function echoModeRequestPlan(
  run: EchoRunKind,
  total: number = ECHO_MODE_REQUESTS,
  /**
   * `longNoEcho` (review M4): the first plan cycle is unchanged (so request 2 is still ECHOED), then NO request carries an
   * echo for the rest of the daemon's requests (stop and no-stop shapes of P are kept).
   */
  opts: { readonly longNoEcho?: boolean } = {},
): readonly EchoPlanStep[] {
  const base = BASE_PLAN[run];
  if (!Number.isInteger(total) || total < base.length)
    throw new Error(
      `echo-mode probe: ${total} requests are fewer than the ${base.length} the plan needs`,
    );
  return Array.from({ length: total }, (_, index) => {
    const step = base[index % base.length];
    if (step === undefined) throw new Error("echo-mode probe: empty plan");
    return {
      index,
      ...step,
      ...(opts.longNoEcho === true && index >= base.length ? { echoed: false } : {}),
    };
  });
}

/**
 * Review M4 (orchestrator ruling): ONE cell of the 12, the production default (login replay off, `runSelectedOnly` with
 * test isolation `test`), runs its daemons (N and P) with a plan whose echo is asked once, at request 2, and never again for
 * the rest of the daemon's requests: production drops its echoes for ~600 requests, which the repeating plan never
 * measured. Every other cell keeps the repeating plan.
 */
export const LONG_NO_ECHO_CELL = { replay: false, mode: "T-flag" } as const;

/** The plan of the daemon of cell (`replay`, `mode`) and run kind `run`: the ONE function the probe and the judge both use. */
export function echoModePlanFor(
  run: EchoRunKind,
  replay: boolean,
  mode: EntryMode,
  total: number = ECHO_MODE_REQUESTS,
): readonly EchoPlanStep[] {
  const long = replay === LONG_NO_ECHO_CELL.replay && mode === LONG_NO_ECHO_CELL.mode;
  return echoModeRequestPlan(run, total, { longNoEcho: long });
}

/** The resources of the first planned requests (PR-442's Z/A/B first), per run. */
const FIRST_RESOURCES: Readonly<
  Record<EchoRunKind, readonly (readonly [string, string, string])[]>
> = {
  N: [
    ["MUT-Z", "MUT-A", "MUT-B"],
    ["MUT-V", "MUT-I", "MUT-J"],
    ["MUT-Y", "MUT-C", "MUT-D"],
  ],
  P: [
    ["MUT-Z", "MUT-A", "MUT-B"],
    ["MUT-U", "MUT-K", "MUT-L"],
    ["MUT-Y", "MUT-C", "MUT-D"],
    ["MUT-X", "MUT-E", "MUT-F"],
    ["MUT-W", "MUT-G", "MUT-H"],
  ],
};

/**
 * The resource each entry is sent in request `index` of a run's daemon. The first ones are named; every later one is
 * generated (`MUT-R<index>-<n>`), so no name is ever used twice on a daemon, however deep.
 */
export function echoModeResources(
  run: EchoRunKind,
  index: number,
): Readonly<Record<"e0" | "e1" | "e2", string>> {
  const named = FIRST_RESOURCES[run][index];
  const [e0, e1, e2] = named ?? [`MUT-R${index}-0`, `MUT-R${index}-1`, `MUT-R${index}-2`];
  return { e0, e1, e2 };
}

/** Which entry ids a request holds: the readers' ids, and each group's echo id when the request carries echoes. */
export interface EchoLayout {
  readonly ids: Readonly<{ e0?: string; e1: string; e2: string }>;
  readonly echoIds?: Readonly<{ e0?: string; e1?: string; e2?: string }>;
}

export interface EchoModeBodyOut {
  readonly body: Record<string, unknown>;
  /** The resource text sent for each entry id (the es entries and the echoes included). */
  readonly sent: Readonly<Record<string, string>>;
  readonly layout: EchoLayout;
}

/** The request fields every request of a mode shares (and the warm-up too). */
function modeBase(mode: EntryMode, roots: readonly string[]): Record<string, unknown> {
  return {
    command: "runTests",
    sourcePaths: [...roots],
    testIsolation: mode === "C-method" ? "codeunit" : "test",
    ...(mode === "T-plain" ? {} : { runSelectedOnly: true }),
  };
}

/** The cut e2 carries in the T modes: PR-442's `excludeTests`. */
const CUT = [`${ECHO_MODE_CU}.B_Writer`, `${ECHO_MODE_CU}.C_Reader2`];
/** C-method's two single-test entries, as the backend's isolated calls: call 1 is B_Writer, call 2 is A_Reader1. */
const ISOLATED: Readonly<Record<number, IsolatedSelection>> = {
  1: { codeunit: ECHO_READER_ID, test: `${ECHO_MODE_CU}.B_Writer` },
  2: { codeunit: ECHO_READER_ID, test: `${ECHO_MODE_CU}.A_Reader1` },
};

/** The body of a SentEntry the way the backend's `sendInFlight` builds it (stop group an entry in a stop request). */
const bodyEntry = (e: SentEntry, stop: boolean): Record<string, unknown> => ({
  id: e.id,
  resources: e.resources,
  test: e.test,
  ...(e.excludeTests !== undefined ? { excludeTests: e.excludeTests } : {}),
  ...(stop ? { stopGroup: e.id } : {}),
});

/**
 * One request body. The reader and echo entries come from the BACKEND's own encoder (`encodeGroups`, the `<key>|echo` entry
 * before each group, calling the probe's selector codeunit as the backend's echo calls the session's); a test pins them to
 * it. `stop`: PR-256's flags and one `stopGroup` an entry. `echoed`: with the group echo entries. `nonces`: exactly two,
 * one per `es` entry (s1 before the readers, s3 after; the readers stay adjacent). `timeoutStop` (PR-865): the request
 * carries `stopAfterTimeout`, as the backend's no-stop requests without echoes do.
 */
export function echoModeBody(
  mode: EntryMode,
  stop: boolean,
  echoed: boolean,
  roots: readonly string[],
  res: Readonly<Record<"e0" | "e1" | "e2", string>>,
  nonces: readonly string[],
  timeoutStop = false,
): EchoModeBodyOut {
  if (nonces.length !== ECHO_ES_IDS.length)
    throw new Error(
      `echo-mode probe: a request carries ${ECHO_ES_IDS.length} es entries, got ${nonces.length} nonce(s)`,
    );
  const c = mode === "C-method";
  const labels = c ? (["e0", "e1", "e2"] as const) : (["e1", "e2"] as const);
  const groups: EntryGroup[] = labels.map((l) => ({
    mutantId: res[l],
    codeunits: [c && l === "e1" ? 1 : c && l === "e2" ? 2 : ECHO_READER_ID],
  }));
  const encoded = encodeGroups(
    groups,
    ECHO_ECHO_ID,
    (call) => ISOLATED[call],
    (_cu, g) => (!c && g.mutantId === res.e2 ? CUT : undefined),
    echoed,
  );
  const readerId = (l: "e0" | "e1" | "e2"): string => {
    const e = encoded.find((x) => !x.echo && x.mutantId === res[l]);
    if (e === undefined) throw new Error(`echo-mode probe: no entry for ${l}`);
    return e.id;
  };
  const es = (id: (typeof ECHO_ES_IDS)[number], nonce: string): Record<string, unknown> => ({
    id,
    resources: { [ENTRY_RESOURCE]: nonce },
    test: `${ECHO_ES_CU}.`,
    ...(stop ? { stopGroup: id } : {}),
  });
  const [n1, n3] = nonces as readonly [string, string];
  const entries = [es("s1", n1), ...encoded.map((e) => bodyEntry(e, stop)), es("s3", n3)];
  const sent: Record<string, string> = { s1: n1, s3: n3 };
  for (const e of encoded) sent[e.id] = String(e.resources[SELECTOR_RESOURCE_NAME]);
  const ids = { ...(c ? { e0: readerId("e0") } : {}), e1: readerId("e1"), e2: readerId("e2") };
  const echoIds = Object.fromEntries(labels.map((l) => [l, `${res[l]}|echo`] as const));
  return {
    body: {
      ...modeBase(mode, roots),
      ...(stop ? { stopAfterFirstFailure: true } : {}),
      ...(timeoutStop ? { stopAfterTimeout: true } : {}),
      entries,
    },
    sent,
    layout: { ids, ...(echoed ? { echoIds } : {}) },
  };
}

/**
 * PR-865: the request that times out, the last one of each N daemon: a read (t1), a hang between two reads (t2), a read
 * (t3), each entry with a resource of its own that the daemon never saw, with `stopAfterTimeout` and no echoes.
 */
export function echoModeTimeoutBody(
  mode: EntryMode,
  roots: readonly string[],
): { readonly body: Record<string, unknown>; readonly sent: Readonly<Record<string, string>> } {
  const sent = { t1: "MUT-T1", t2: "MUT-T2", t3: "MUT-T3" };
  const cu = { t1: ECHO_READ_CU, t2: ECHO_HANG_CU, t3: ECHO_READ_CU };
  return {
    body: {
      ...modeBase(mode, roots),
      stopAfterTimeout: true,
      entries: (["t1", "t2", "t3"] as const).map((id) => ({
        id,
        resources: { [ENTRY_RESOURCE]: sent[id] },
        test: `${cu[id]}.`,
      })),
    },
    sent,
  };
}

/**
 * The warm-up request of a daemon, built as the backend builds its own (`sendInFlight`'s warm-up kind): one group `NONE`
 * over the reader codeunit, WITH its echo entry, in the daemon's mode. Judged only for an answer.
 */
export function echoModeWarmupBody(
  mode: EntryMode,
  roots: readonly string[],
): Record<string, unknown> {
  const encoded = encodeGroups([{ mutantId: "NONE", codeunits: [ECHO_READER_ID] }], ECHO_ECHO_ID);
  return { ...modeBase(mode, roots), entries: encoded.map((e) => bodyEntry(e, false)) };
}

/** The warm step's request: one `es` entry alone, on a daemon that is NOT given the sidecar. */
export function echoModeWarmStepBody(
  roots: readonly string[],
  nonce: string,
): Record<string, unknown> {
  return {
    command: "runTests",
    sourcePaths: [...roots],
    testIsolation: "test",
    runSelectedOnly: true,
    entries: [{ id: "w0", resources: { [ENTRY_RESOURCE]: nonce }, test: `${ECHO_ES_CU}.` }],
  };
}

/**
 * `pass`/`fail`: ran with that status; `skip`: skipped by the stop (error, notRun, PR-256's pinned text); `es`: an `es`
 * entry's one test, which fails with the helper's value (judged by its own row only); `echo`: a group's echo test, which
 * fails with the selector's read.
 */
export type EchoRowKind = "pass" | "fail" | "skip" | "es" | "echo";
export type EchoExpectedRow = readonly [entry: string, name: string, kind: EchoRowKind];

/**
 * The rows a request must stream, in order, written in contract code. N is PR-442's shape; with the stop, in T-flag and
 * T-plain `A_Reader1` of e1 fails (the stop), `B_Writer` and `C_Reader2` are skipped, then e2 runs; in C-method the stop
 * fires in e0's first reader and e1 (`B_Writer` alone) passes. One failed `es` row first and one last (the readers
 * adjacent); each `es` and each echo is its own stop group, so it stops only itself. An echoed request has its group's echo
 * row before each group's reader rows.
 */
export function echoModeExpectedRows(
  mode: EntryMode,
  stop: boolean,
  layout: EchoLayout,
): readonly EchoExpectedRow[] {
  const second: EchoRowKind = stop ? "skip" : "pass";
  const third: EchoRowKind = stop ? "skip" : "fail";
  const { ids, echoIds } = layout;
  const echo = (l: "e0" | "e1" | "e2"): EchoExpectedRow[] => {
    const id = echoIds?.[l];
    return id === undefined ? [] : [[id, "Echo", "echo"]];
  };
  const body: EchoExpectedRow[] =
    mode === "C-method"
      ? [
          ...echo("e0"),
          [ids.e0 ?? "?", "A_Reader1", "fail"],
          [ids.e0 ?? "?", "B_Writer", second],
          [ids.e0 ?? "?", "C_Reader2", third],
          ...echo("e1"),
          [ids.e1, "B_Writer", "pass"],
          ...echo("e2"),
          [ids.e2, "A_Reader1", "fail"],
        ]
      : [
          ...echo("e1"),
          [ids.e1, "A_Reader1", "fail"],
          [ids.e1, "B_Writer", second],
          [ids.e1, "C_Reader2", third],
          ...echo("e2"),
          [ids.e2, "A_Reader1", "fail"],
        ];
  return [["s1", "Proof", "es"], ...body, ["s3", "Proof", "es"]];
}

// ---------------------------------------------------------------------------------------------------------------------
// The answers, and the judge
// ---------------------------------------------------------------------------------------------------------------------

export interface EchoModeRow {
  readonly entry: string;
  readonly name: string;
  readonly status: string;
  readonly notRun: boolean;
  readonly message: string | undefined;
}
export type EchoModeAnswer =
  | {
      readonly rows: readonly EchoModeRow[];
      /** Each answered entry's `resourcesHash` (undefined: the summary had none). */
      readonly hashes: Readonly<Record<string, string | undefined>>;
    }
  | { readonly failed: string };

export interface EchoModeRequest extends EchoPlanStep {
  /** The resource text LethAL sent for each entry of the request. */
  readonly sent: Readonly<Record<string, string>>;
  readonly layout: EchoLayout;
  readonly answer: EchoModeAnswer;
}
/** One run: one fresh daemon, its warm-up and its requests in order. */
export interface EchoModeRun {
  readonly replay: boolean;
  readonly mode: EntryMode;
  readonly run: EchoRunKind;
  /** The answer to the backend's real warm-up request (judged only for an answer). */
  readonly warmup: EchoModeAnswer;
  readonly requests: readonly EchoModeRequest[];
  /** PR-865: an N run's last request, the one that times out (not one of `requests`, so not in the recorded depth). */
  readonly timeout?: {
    readonly sent: Readonly<Record<string, string>>;
    readonly answer: EchoModeAnswer;
  };
  /** What this daemon's OWN cache folder held after it closed (undefined: it could not be listed). */
  readonly cache?: EchoCacheState;
  /** Set when the warm build could not be put into this daemon's cache (or did not match): the daemon never started. */
  readonly prepareFault?: string;
}

/** What the judge needs to know about the machine the probe ran on. */
export interface EchoJudgeContext {
  /** The folder the passed sidecar sits in. */
  readonly sidecarDir: string;
  /** The probe's own cache folder (`ALRUNNER_CACHE`). */
  readonly cacheDir: string;
  /** The configured assembly folders. */
  readonly assemblyDirs: readonly string[];
  /** The requests per daemon the plan has (`ECHO_MODE_REQUESTS` unless a test passes less). */
  readonly requests: number;
  /** `realpath`, or the path itself when it does not resolve. Injected by tests. */
  readonly realpath: (p: string) => string;
}

/** The default `realpath`: the resolved path, or the path itself when it does not exist. */
export const safeRealpath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const trimSep = (p: string): string => p.replace(/[\\/]+$/, "");
/** Both sides after realpath, a trailing separator ignored. */
const samePath = (a: string, b: string, rp: (p: string) => string): boolean =>
  trimSep(rp(a)) === trimSep(rp(b));
const underPath = (child: string, dir: string, rp: (p: string) => string): boolean => {
  const c = trimSep(rp(child));
  const d = trimSep(rp(dir));
  return c === d || c.startsWith(d + sep) || c.startsWith(`${d}/`);
};

/** `key=value` pairs of a reader message: PR-442's own parsing. */
const readerValues = parseReaderMessage;

interface RunVerdict {
  readonly carry: string[];
  readonly dead: string[];
  readonly missing: string[];
  /** Faults of the helper's own identity (an `es` row): they break BOTH keys. */
  readonly es: string[];
  /** A daemon's own cache folder lacked the copied build, `run/` or a compile cache entry (or the copy failed). */
  readonly cache: string[];
  /** The first few readings, for the record (bounded). */
  readonly seen: string[];
  /** How many requests were judged. */
  judged: number;
  /** The raw material behind the FIRST entry of each list above (what the failing check read). */
  readonly evid: { carry?: string; dead?: string; missing?: string; es?: string; cache?: string };
}

/** The most characters an `evidence` text holds (the marker comes after them). */
export const EVIDENCE_CAP = 4000;

/** Cut `text` to `EVIDENCE_CAP` with a visible marker naming how much was cut. */
export function capEvidence(text: string, cap: number = EVIDENCE_CAP): string {
  return text.length <= cap ? text : `${text.slice(0, cap)}...(cut, ${text.length - cap} chars)`;
}

/** An answer as the server gave it: the `failed` text, or each row (and the entry hashes) as JSON. */
export function evidenceOfAnswer(answer: EchoModeAnswer | undefined): string {
  if (answer === undefined) return "no answer object (the request was not made)";
  if ("failed" in answer) return `failed: ${answer.failed}`;
  return `rows: ${JSON.stringify(
    answer.rows.map((r) => ({
      entry: r.entry,
      name: r.name,
      status: r.status,
      notRun: r.notRun,
      message: r.message,
    })),
  )}; hashes: ${JSON.stringify(answer.hashes)}`;
}
const SEEN_CAP = 36;
const note = (v: RunVerdict, text: string): void => {
  if (v.seen.length < SEEN_CAP) v.seen.push(text);
};

const newVerdict = (): RunVerdict => ({
  carry: [],
  dead: [],
  missing: [],
  es: [],
  cache: [],
  seen: [],
  judged: 0,
  evid: {},
});

/** The runs of one run kind, over both replay settings and the three modes, judged as the note says. */
function judgeRuns(
  runs: readonly EchoModeRun[],
  run: EchoRunKind,
  ctx: EchoJudgeContext,
  warmShas: Readonly<Record<string, string>> | undefined,
): RunVerdict {
  const v = newVerdict();
  for (const replay of [false, true])
    for (const mode of ENTRY_MODES) {
      const label = `${run} replay=${replay ? 1 : 0} ${mode}`;
      // each daemon is judged against ITS OWN plan (the long no-echo cell has another one)
      const planned = echoModePlanFor(run, replay, mode, ctx.requests)
        .map((q) => `${q.index}${q.stop ? "s" : ""}${q.echoed ? "e" : ""}`)
        .join(",");
      const r = runs.find((x) => x.run === run && x.replay === replay && x.mode === mode);
      if (r === undefined) {
        v.missing.push(`${label}: no run`);
        v.evid.missing ??= `${label}: the probe's input holds no such run (${runs.length} runs: ${runs.map((x) => `${x.run}${x.replay ? 1 : 0}${x.mode}`).join(",")})`;
        continue;
      }
      // The daemon's own cache folder: the copy that was put there, then what it holds after the daemon closed.
      const cacheFault =
        r.prepareFault !== undefined
          ? `its cache could not be prepared: ${r.prepareFault}`
          : judgeDaemonCache(r.cache, warmShas);
      if (cacheFault !== undefined) {
        v.cache.push(`${label}: ${cacheFault}`);
        v.evid.cache ??= `${label}: ${cacheFault}; its own cache listing: ${r.cache === undefined ? "not listed" : JSON.stringify(r.cache.listing)}`;
      }
      if (r.prepareFault !== undefined) continue; // no daemon ran: nothing else to judge
      if ("failed" in r.warmup) {
        v.missing.push(
          `${label}: the warm-up request got no answer: ${r.warmup.failed.slice(0, 200)}`,
        );
        v.evid.missing ??= `${label} warm-up ${evidenceOfAnswer(r.warmup)}`;
        continue;
      }
      // The requests must be the ones the plan built, in order (index, s = with the stop, e = with echoes).
      const asBuilt = r.requests
        .map((q) => `${q.index}${q.stop ? "s" : ""}${q.echoed ? "e" : ""}`)
        .join(",");
      if (asBuilt !== planned) {
        v.missing.push(
          `${label}: the requests are [${asBuilt.slice(0, 120)}], not the planned [${planned.slice(0, 120)}] (index, s = with the stop, e = with echoes)`,
        );
        v.evid.missing ??= `${label}: as built [${asBuilt}] vs planned [${planned}]`;
        continue;
      }
      for (const req of r.requests) {
        const before = [v.carry.length, v.dead.length, v.missing.length, v.es.length];
        judgeRequest(v, `${label} request ${req.index + 1}`, r, req, ctx);
        // The first request that pushed a fault into a list is the raw material for that list.
        const raw = (): string =>
          `${label} request ${req.index + 1} ${evidenceOfAnswer(req.answer)}`;
        if (v.carry.length > (before[0] ?? 0)) v.evid.carry ??= raw();
        if (v.dead.length > (before[1] ?? 0)) v.evid.dead ??= raw();
        if (v.missing.length > (before[2] ?? 0)) v.evid.missing ??= raw();
        if (v.es.length > (before[3] ?? 0)) v.evid.es ??= raw();
      }
      if (run === "N") {
        const before = [v.carry.length, v.dead.length, v.missing.length];
        judgeTimeoutRequest(v, `${label} timeout request`, r.timeout);
        const raw = `${label} timeout request ${evidenceOfAnswer(r.timeout?.answer)}`;
        if (v.carry.length > (before[0] ?? 0)) v.evid.carry ??= raw;
        if (v.dead.length > (before[1] ?? 0)) v.evid.dead ??= raw;
        if (v.missing.length > (before[2] ?? 0)) v.evid.missing ??= raw;
      }
    }
  return v;
}

/**
 * PR-865: the rows and hashes the backend's `readTimeoutStop` relies on: the reads before the timeout show their own
 * resource, the hang is a timeout row, every row after it is al-runner's exact skip text naming the hang, and the two
 * entries that ran have the right hash. The skipped entry may have none.
 */
function judgeTimeoutRequest(v: RunVerdict, label: string, req: EchoModeRun["timeout"]): void {
  if (req === undefined || "failed" in req.answer) {
    v.missing.push(`${label}: ${req === undefined ? "not asked" : evidenceOfAnswer(req.answer)}`);
    return;
  }
  v.judged += 1;
  const { rows, hashes } = req.answer;
  const kind = (r: EchoModeRow): string =>
    r.status === "fail" && !r.notRun
      ? "read"
      : r.status !== "error" || !r.notRun
        ? r.status
        : V3_TIMEOUT_MESSAGE.test(r.message ?? "")
          ? "timeout"
          : V3_TIMEOUT_SKIP_TEXT.exec(r.message ?? "")?.[1] === `${ECHO_HANG_CU}.B_Hang`
            ? "skip"
            : "refused";
  const got = rows.map((r) => `${r.entry}:${r.name}=${kind(r)}`).join(" ");
  const want = [
    `t1:${ECHO_READ_CU}.A_Read=read`,
    `t2:${ECHO_HANG_CU}.A_Read=read`,
    `t2:${ECHO_HANG_CU}.B_Hang=timeout`,
    `t2:${ECHO_HANG_CU}.C_Read=skip`,
    `t3:${ECHO_READ_CU}.A_Read=skip`,
  ].join(" ");
  if (got !== want) {
    v.dead.push(
      `${label}: rows are not the expected ones (got ${got || "none"}; expected ${want})`,
    );
    return;
  }
  for (const [id, text] of Object.entries(req.sent)) {
    const digest = resourcesDigest({ [ENTRY_RESOURCE]: text });
    const have = hashes[id];
    if (have !== digest && !(id === "t3" && have === undefined))
      v.dead.push(`${label}: entry ${id} reports resourcesHash ${have ?? "none"}, not ${digest}`);
  }
  for (const r of rows.filter((x) => kind(x) === "read")) {
    const own = req.sent[r.entry];
    const read = readerValues(r.message);
    if (read.selector === undefined || read.fresh === undefined)
      v.dead.push(`${label}: ${r.entry} does not report selector and fresh`);
    else if (read.selector !== own || read.fresh !== own)
      v.carry.push(
        `${label} ${r.entry}: selector=${read.selector} fresh=${read.fresh}, sent ${own}`,
      );
  }
}

/**
 * The rows of an answered request against the expected ones (entry, test name, status, notRun): a refusal (a NotRun row
 * where a reader should have run), a wrong status or a wrong count is a fault text; the expected shape is `undefined`.
 */
function rowShapeFault(label: string, r: EchoModeRun, req: EchoModeRequest): string | undefined {
  if ("failed" in req.answer) return `${label}: ${req.answer.failed.slice(0, 200)}`;
  const { rows } = req.answer;
  const want = echoModeExpectedRows(r.mode, req.stop, req.layout);
  const name = (n: string) => n.replace(/^Codeunit\d+\./, "");
  const got = rows.map((x) => `${x.entry}:${name(x.name)}=${x.status}${x.notRun ? "/notRun" : ""}`);
  const wanted = want.map(
    ([e, n, k]) => `${e}:${n}=${k === "pass" ? "pass" : k === "skip" ? "error/notRun" : "fail"}`,
  );
  if (got.length === wanted.length && got.every((g, i) => g === wanted[i])) return undefined;
  const first = rows.find((x) => x.status === "error") ?? rows[0];
  return `${label}: rows are not the expected ones (got ${got.join(" ").slice(0, 400) || "none"}; expected ${wanted.join(" ").slice(0, 400)})${first?.message !== undefined ? `; first message: ${first.message.slice(0, 200)}` : ""}`;
}

/** An echo row whose message is not the probe's `MEASURED echo=...` (the echo test was refused or could not run). */
function echoRowFault(label: string, r: EchoModeRun, req: EchoModeRequest): string | undefined {
  if ("failed" in req.answer) return undefined; // rowShapeFault reports it
  const { rows } = req.answer;
  const want = echoModeExpectedRows(r.mode, req.stop, req.layout);
  for (const [i, [entry, , k]] of want.entries()) {
    if (k !== "echo") continue;
    const msg = rows[i]?.message ?? "";
    if (!msg.startsWith("MEASURED echo="))
      return `${label}: the echo row ${entry} does not report echo and selector (message: ${msg.slice(0, 200) || "none"})`;
  }
  return undefined;
}

function judgeRequest(
  v: RunVerdict,
  label: string,
  r: EchoModeRun,
  req: EchoModeRequest,
  ctx: EchoJudgeContext,
): void {
  if ("failed" in req.answer) {
    v.missing.push(`${label}: ${req.answer.failed.slice(0, 200)}`);
    return;
  }
  v.judged += 1;
  const { rows, hashes } = req.answer;
  const want = echoModeExpectedRows(r.mode, req.stop, req.layout);
  // An es row that is not there at all is the helper's identity missing: it breaks both keys.
  for (const [e, , k] of want)
    if (k === "es" && !rows.some((x) => x.entry === e))
      v.es.push(`${label}: the es row ${e} is missing`);
  const shape = rowShapeFault(label, r, req);
  if (shape !== undefined) {
    v.dead.push(shape);
    return;
  }
  // A skipped row carries PR-256's pinned text, naming the earlier failed test of its entry.
  for (const [i, [, n, k]] of want.entries()) {
    const row = rows[i];
    if (k !== "skip" || row === undefined) continue;
    const m = STOP_SKIP_TEXT.exec(row.message ?? "");
    if (m === null || `Codeunit${m[1]}.${m[2]}` !== `${ECHO_MODE_CU}.A_Reader1`)
      v.dead.push(
        `${label}: ${row.entry}:${n} is not skipped with the stop text naming ${ECHO_MODE_CU}.A_Reader1 (${row.message?.slice(0, 120)})`,
      );
  }
  // Every entry sent holds LethAL's digest of what was sent, or al-runner did not get the resources it was told.
  for (const [entry, text] of Object.entries(req.sent)) {
    const digest = resourcesDigest({ [ENTRY_RESOURCE]: text });
    const have = hashes[entry];
    if (have !== digest)
      v.dead.push(
        `${label}: entry ${entry} reports resourcesHash ${have ?? "none"}, not ${digest}`,
      );
  }
  // Each es row: exactly f(its own nonce); base is the PASSED sidecar's folder.
  const rp = ctx.realpath;
  for (const [i, [entry, , k]] of want.entries()) {
    const row = rows[i];
    if (row === undefined || k !== "es") continue;
    const own = req.sent[entry];
    const val = readerValues(row.message);
    const [value, base] = [val.sidecar, val.base];
    note(v, `${label}: ${entry} sidecar=${value} base=${base}`);
    if (own === undefined || value !== echoSidecarValue(own))
      v.es.push(
        `${label}: es ${entry} reads sidecar=${value ?? "none"}, not ${own === undefined ? "?" : echoSidecarValue(own)} (f of its own nonce): the sidecar was not live in the daemon`,
      );
    if (base === undefined || !samePath(decodePath(base), ctx.sidecarDir, rp))
      v.es.push(
        `${label}: es ${entry} reads base=${base ?? "none"}, not the passed sidecar's folder ${ctx.sidecarDir}: the passed sidecar did not answer`,
      );
    // No cwd check: al-runner's policy refuses every AL route to the cwd. That the cache setting reached THIS daemon is
    // proved by its own cache folder after it closes (`judgeDaemonCache`).
  }
  // An echo reads its own resource and the selector's read of it; another value is a carry.
  for (const [i, [entry, , k]] of want.entries()) {
    const row = rows[i];
    if (row === undefined || k !== "echo") continue;
    const own = req.sent[entry];
    const read = readerValues(row.message);
    if (own === undefined || read.echo === undefined || read.selector === undefined)
      v.dead.push(`${label}: ${entry} echo does not report echo and selector`);
    else if (read.echo !== own)
      v.dead.push(`${label}: ${entry} echo read ${read.echo}, sent ${own}`);
    else if (read.selector !== own)
      v.carry.push(`${label} ${entry} echo: selector=${read.selector}, sent ${own}`);
  }
  for (const [i, [entry, n, k]] of want.entries()) {
    const row = rows[i];
    if (row === undefined || k !== "fail" || !(n === "A_Reader1" || n === "C_Reader2")) continue;
    const own = req.sent[entry];
    const read = readerValues(row.message);
    const [sel, fresh] = [read.selector, read.fresh];
    if (sel === undefined || fresh === undefined || own === undefined)
      v.dead.push(`${label}: ${entry}:${n} does not report selector and fresh`);
    else if (sel !== own || fresh !== own)
      v.carry.push(`${label} ${entry}:${n} selector=${sel} fresh=${fresh}, sent ${own}`);
    // A_Reader1's own .NET call: the round trip returns its resource, the probe type loads from a configured folder.
    if (n === "A_Reader1" && own !== undefined) {
      const [dn, asm] = [read.dn, read.asm];
      note(v, `${label}: ${entry}:${n} dn=${dn} asm=${asm}`);
      if (dn !== own)
        v.dead.push(
          `${label}: ${entry}:${n} reads dn=${dn ?? "none"}, not its own resource ${own}`,
        );
      if (asm === undefined || !ctx.assemblyDirs.some((d) => underPath(decodePath(asm), d, rp)))
        v.dead.push(
          `${label}: ${entry}:${n} reads asm=${asm ?? "none"}, not under any configured assembly folder`,
        );
    }
  }
  judgeChannels(v, label, rows, want, req.stop);
}

/**
 * PR-442's other 13 channels, judged as `judgeEntryFacts` does, on the readers' full report: the first reader (`def`), the
 * third reader row (`ctrl`, the first entry's last reader after the writer; only without the stop, where the writer ran) and
 * the last reader row (`e2`). A channel carries when e2 reads other than the first reader's value (workdate: when e2 reads
 * the control's WRITTEN value). A missing field is a dead probe. Every request is judged at FULL strength: the first reader's
 * value is the clean default, and (live channels, shapes with a writer) the control reads another value. The es and echo
 * rows are not readers.
 */
function judgeChannels(
  v: RunVerdict,
  label: string,
  rows: readonly EchoModeRow[],
  want: readonly EchoExpectedRow[],
  stop: boolean,
): void {
  const readers = rows.filter((_, i) => {
    const k = want[i]?.[2];
    return k !== "es" && k !== "echo";
  });
  const [first, , third] = readers;
  const last = readers[readers.length - 1];
  if (first === undefined || last === undefined) return;
  const def = parseReaderMessage(first.message);
  const e2 = parseReaderMessage(last.message);
  const ctrl = stop ? {} : parseReaderMessage(third?.message);
  for (const { key, live } of Object.values(ENTRY_CHANNELS)) {
    if (key === "selector") continue; // judged above, against each entry's own resource
    const [d, e, c] = [def[key], e2[key], ctrl[key]];
    if (d === undefined || e === undefined || (!stop && c === undefined)) {
      v.dead.push(`${label}: the readers do not report ${key}`);
      continue;
    }
    if (!isCleanDefault(key, d)) {
      v.dead.push(`${label}: the first reader's ${key}=${d} is not the clean default`);
      continue;
    }
    // workdate: a carry only when e2 reads the WRITTEN value, never merely another date (midnight).
    const written = key === "workdate" ? (c ?? "2031-01-01") : undefined;
    if (written !== undefined ? e === written : e !== d)
      v.carry.push(`${label} ${key}: e2 reads ${e}, the first reader read ${d}`);
    else if (!stop && live && c === d)
      v.dead.push(`${label}: the control reads the default ${d} for ${key}`);
  }
}

export interface EchoModeFactEntry {
  readonly fact: EchoModeFact;
  readonly verdict: V3ContractVerdict;
  /** What was read, or why it could not be. */
  readonly detail: string;
  /** True only after this key's last check ran. A key written to the record needs it, with `matches`. */
  readonly measured: boolean;
  /**
   * Diagnosis, never record: the raw material the failing check read (an `unmeasurable` key), or the first diverging
   * request's rows (a `diverged` key), capped by `capEvidence`. The update gate prints it and copies none of it.
   */
  readonly evidence?: string;
}

/** Which runs a key covers. */
const COVERS: Readonly<Record<EchoModeFact, EchoRunKind>> = {
  "echo-drop:sidecar+timeout-stop": "N",
  "echo-drop:sidecar+stop": "P",
};

/** What the warm step found (undefined fault: it counted). `embeddedBase` is recorded, never predicted. */
export interface EchoWarmResult {
  readonly fault?: string;
  readonly embeddedBase?: string;
  /** sha256 of each embedded dll the warm step built (by its path in the cache): what every daemon's copy must equal. */
  readonly embeddedShas?: Readonly<Record<string, string>>;
  /** The raw answer (and cache listing) the fault was judged from. */
  readonly evidence?: string;
}
/** What the probe's cache held after the last daemon closed. */
export interface EchoCacheState {
  /** Paths (relative to the cache) of every `AlDotNetSidecar.dll` under `dotnet-sidecar/`. */
  readonly embeddedDlls: readonly string[];
  /** Whether `dotnet-sidecar/run/` exists. */
  readonly hasRun: boolean;
  /** sha256 of each of those dlls, by the same relative path. */
  readonly embeddedShas?: Readonly<Record<string, string>>;
  /** The cache's top-level entries. */
  readonly top: readonly string[];
  /** A bounded listing, for the record. */
  readonly listing: readonly string[];
}

/**
 * One measured daemon's OWN cache folder after it closed. This is the positive proof that the cache setting reached THAT
 * daemon (the AL cannot read the cwd, so nothing else can show it). It must hold: a compile cache entry, `dotnet-sidecar/run/`,
 * and every embedded build the warm step made, still present with the same sha256 (the copy the probe put there).
 * LIMIT: production shares one cache across a session's daemons; the probe gives each daemon its own, seeded with a copy of
 * the warm build and the BC build's service file (R1581: under `artifacts/`, which therefore proves nothing), because al-runner's policy refuses every AL route to the cwd. The echo question is asked inside one
 * daemon (orchestrator ruling 2026-12-05). Returns the first thing missing, or `undefined`.
 */
export function judgeDaemonCache(
  cache: EchoCacheState | undefined,
  warmShas: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (cache === undefined) return "the daemon's own cache folder was not listed after it closed";
  // R1581: `artifacts/` is there before the daemon starts (the service file), so it proves nothing either.
  if (!cache.top.some((t) => t !== "dotnet-sidecar" && t !== "artifacts"))
    return "the daemon's own cache holds no compile cache entry (nothing but dotnet-sidecar/ and artifacts/)";
  if (!cache.hasRun) return "the daemon's own cache has no dotnet-sidecar/run/";
  const want = Object.entries(warmShas ?? {});
  if (want.length === 0) return "the warm step recorded no embedded build to compare with";
  for (const [rel, sha] of want) {
    const have = cache.embeddedShas?.[rel];
    if (have === undefined)
      return `the daemon's own cache no longer holds the copied embedded build ${rel}`;
    if (have !== sha)
      return `the daemon's own cache holds ${rel} with sha256 ${have}, not the warm build's ${sha}`;
  }
  return undefined;
}

/**
 * The warm step's binary: a COPY of `binary` (exec bit kept) in `dir`, a folder of its own. Why: al-runner loads a
 * `dotnet-sidecar/` folder BESIDE its binary with no flag (PR-685), so the real binary, which has one, answers the warm
 * step with that helper and never builds its embedded one (R1351's diagnostics used this same copy shape). The copy must
 * hash like the real binary, and `dir` must hold that copy and NOTHING else (no `dotnet-sidecar`). The 12 measured
 * daemons keep production's shape: the real binary, its beside folder, `--dotnet-sidecar`.
 */
export async function prepareWarmBinary(
  binary: string,
  dir: string,
  /** Injectable only so the tests can make a bad copy or a stray entry; production is `copyFile`. */
  copy1: (from: string, to: string) => Promise<void> = copyFile,
): Promise<{ readonly path: string } | { readonly fault: string; readonly evidence: string }> {
  const copy = join(dir, basename(binary));
  try {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await copy1(binary, copy);
    await chmod(copy, (await stat(binary)).mode & 0o777);
    const [want, have] = [
      createHash("sha256")
        .update(await readFile(binary))
        .digest("hex"),
      createHash("sha256")
        .update(await readFile(copy))
        .digest("hex"),
    ];
    if (want !== have)
      return {
        fault: "the warm step's binary copy does not hash like the real binary",
        evidence: `real ${binary} sha256 ${want}; copy ${copy} sha256 ${have}`,
      };
    const listing = (await readdir(dir)).sort();
    if (listing.length !== 1 || listing[0] !== basename(binary))
      return {
        fault: `the warm step's binary folder holds ${listing.join(", ")}, not just the copy`,
        evidence: `listing of ${dir}: ${JSON.stringify(listing)}`,
      };
    return { path: copy };
  } catch (err) {
    return {
      fault: `the warm step's binary could not be copied: ${String(err).slice(0, 200)}`,
      evidence: `copying ${binary} into ${dir} threw: ${String(err)}`,
    };
  }
}

/**
 * Before a measured daemon starts: copy the warm step's built embedded helper folder(s) (`dotnet-sidecar/<key>/`, the
 * folder holding each `AlDotNetSidecar.dll`) into the daemon's own cache at the same relative path, and check each copied
 * dll hashes to the warm build's. Returns the fault text, or `undefined`. Never throws for a bad copy.
 */
export async function prepareDaemonCache(
  warmCache: string,
  daemonCache: string,
  warmState: EchoCacheState | undefined,
): Promise<string | undefined> {
  const shas = warmState?.embeddedShas;
  if (warmState === undefined || shas === undefined || warmState.embeddedDlls.length === 0)
    return "the warm step's cache holds no embedded build to copy";
  try {
    await mkdir(daemonCache, { recursive: true });
    for (const rel of warmState.embeddedDlls) {
      const folder = dirname(rel);
      await cp(join(warmCache, folder), join(daemonCache, folder), { recursive: true });
      const want = shas[rel];
      const have = createHash("sha256")
        .update(await readFile(join(daemonCache, rel)))
        .digest("hex");
      if (want === undefined || have !== want)
        return `the copied ${rel} hashes to ${have}, not the warm build's ${want ?? "(none)"}`;
    }
  } catch (err) {
    return `copying the warm build into ${daemonCache} failed: ${String(err)}`;
  }
  return undefined;
}

/** The warm step's answer judged: the embedded helper answered (its own nonce, a `base` that is NOT the passed folder) and built a dll. */
export function judgeWarmStep(
  answer: EchoModeAnswer | undefined,
  nonce: string,
  ctx: EchoJudgeContext,
  cacheAfter: EchoCacheState | undefined,
): EchoWarmResult {
  const raw = capEvidence(`warm step ${evidenceOfAnswer(answer)}`);
  if (answer === undefined) return { fault: "the warm step was not run", evidence: raw };
  if ("failed" in answer)
    return { fault: `the warm step got no answer: ${answer.failed.slice(0, 200)}`, evidence: raw };
  const [row] = answer.rows;
  if (answer.rows.length !== 1 || row === undefined)
    return { fault: `the warm step answered ${answer.rows.length} rows, not 1`, evidence: raw };
  const val = readerValues(row.message);
  if (val.sidecar !== echoSidecarValue(nonce))
    return {
      fault: `the warm step's es reads sidecar=${val.sidecar ?? "none"}, not ${echoSidecarValue(nonce)}: the embedded helper did not answer, so the two helpers cannot be told apart`,
      evidence: raw,
    };
  if (val.base === undefined) return { fault: "the warm step's es reports no base", evidence: raw };
  const base = decodePath(val.base);
  if (samePath(base, ctx.sidecarDir, ctx.realpath))
    return {
      fault: `the warm step's base is the passed sidecar's folder (${base}): the two helpers cannot be told apart by base`,
      embeddedBase: base,
      evidence: raw,
    };
  if (cacheAfter === undefined || cacheAfter.embeddedDlls.length === 0)
    return {
      fault:
        "the warm step built no AlDotNetSidecar.dll under dotnet-sidecar/ in the probe's cache",
      embeddedBase: base,
      evidence: capEvidence(
        `${raw}; cache after the warm step: ${cacheAfter === undefined ? "not listed" : JSON.stringify(cacheAfter.listing)}`,
      ),
    };
  return {
    embeddedBase: base,
    ...(cacheAfter.embeddedShas ? { embeddedShas: cacheAfter.embeddedShas } : {}),
  };
}

/** What the judge is given: the runs, and the precondition facts around them. */
export interface EchoModeJudgeInput {
  /** Set when the probe could not start (no folders, a folder that does not resolve): both keys unmeasurable. */
  readonly precondition?: string;
  /** The raw material behind `precondition` (an error text, the folders). Absent: the precondition text itself. */
  readonly preconditionEvidence?: string;
  readonly runs: readonly EchoModeRun[];
  readonly warm: EchoWarmResult;
  readonly cache: EchoCacheState | undefined;
  readonly ctx: EchoJudgeContext;
}

const verdictText = (v: RunVerdict, input: EchoModeJudgeInput): string =>
  `${v.judged} requests judged; embedded helper's base ${input.warm.embeddedBase ?? "?"}; ${v.seen.join("; ")}`;

/**
 * The two verdicts. A key `matches` only when the precondition holds (the warm step counted; every `es` row read
 * `SC:<its own nonce>` and a `base` equal to the passed sidecar's folder) and, in every run the key covers (both replay settings, all three modes, every request of each
 * daemon, in the planned order): the warm-up answered; the rows are the expected ones (the stop text on skipped rows, the
 * echoed request's echo rows included); every reader that ran, the stopping one included, and every echo reads `selector =
 * fresh =` its own entry's resource; `A_Reader1`'s `dn` is its own resource and its `asm` lies under a configured folder;
 * every entry's `resourcesHash` is the digest of what was sent; and the clean default and PR-442's positive control hold.
 * - a failed precondition or any `es` fault: BOTH keys `unmeasurable`, `measured: false`;
 * - a reader that read another entry's value: that key `diverged`;
 * - no answer, wrong rows, a bad hash, a request out of plan: `unmeasurable`.
 */
export function judgeEchoModeFacts(input: EchoModeJudgeInput): EchoModeFactEntry[] {
  // Every refusal passes the raw thing it judged (review: an unmeasurable key must say what it read).
  const refuse = (detail: string, evidence: string): EchoModeFactEntry[] =>
    ECHO_MODE_FACTS.map((fact) => ({
      fact,
      verdict: "unmeasurable",
      detail,
      measured: false,
      evidence: capEvidence(evidence),
    }));
  if (input.precondition !== undefined)
    return refuse(input.precondition, input.preconditionEvidence ?? input.precondition);
  if (input.warm.fault !== undefined)
    return refuse(`precondition: ${input.warm.fault}`, input.warm.evidence ?? input.warm.fault);
  const byRun = {
    N: judgeRuns(input.runs, "N", input.ctx, input.warm.embeddedShas),
    P: judgeRuns(input.runs, "P", input.ctx, input.warm.embeddedShas),
  };
  const es = [...byRun.N.es, ...byRun.P.es];
  if (es.length > 0)
    return refuse(
      `precondition: the passed sidecar did not answer every es entry: ${es.slice(0, 6).join("; ")}`,
      `${es.slice(0, 6).join("; ")}; first raw: ${byRun.N.evid.es ?? byRun.P.evid.es ?? "(none)"}`,
    );
  return ECHO_MODE_FACTS.map((fact): EchoModeFactEntry => {
    const v = byRun[COVERS[fact]];
    if (v.carry.length > 0)
      return {
        fact,
        verdict: "diverged",
        detail: `carry: ${v.carry.slice(0, 8).join(", ")} (${v.carry.length} in all): ${verdictText(v, input)}`,
        measured: true,
        evidence: capEvidence(v.evid.carry ?? "(no raw rows kept)"),
      };
    if (v.missing.length > 0)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `no answer: ${v.missing.slice(0, 8).join("; ")} (${v.missing.length} in all)`,
        measured: true,
        evidence: capEvidence(v.evid.missing ?? "(no raw material kept)"),
      };
    if (v.cache.length > 0)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `daemon cache: ${v.cache.slice(0, 4).join("; ")} (${v.cache.length} in all)`,
        measured: true,
        evidence: capEvidence(v.evid.cache ?? "(no raw material kept)"),
      };
    if (v.dead.length > 0)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `dead probe: ${v.dead.slice(0, 8).join("; ")} (${v.dead.length} in all)`,
        measured: true,
        evidence: capEvidence(v.evid.dead ?? "(no raw material kept)"),
      };
    return { fact, verdict: "matches", detail: verdictText(v, input), measured: true };
  });
}

/** The line a `diverged` key prints. */
export const echoModeCarryLine = (fact: EchoModeFact): string =>
  `al-runner-v3-echo-mode-carry: ${fact}`;

// ---------------------------------------------------------------------------------------------------------------------
// The run loop: one fresh daemon per (replay, mode, run), after the warm step
// ---------------------------------------------------------------------------------------------------------------------

/** A started daemon. `close` is called once, whatever `ask` did. */
export interface EchoModeDaemon {
  ask(body: Record<string, unknown>): Promise<EchoModeAnswer>;
  close(): Promise<void>;
}
/** The sidecar a daemon is STARTED with (production's `--dotnet-sidecar <dll>`). */
export interface EchoSidecar {
  readonly path: string;
}
/** What a daemon is started with: the passed sidecar and the folders (absent on the warm step), and the probe's cache. */
export interface EchoDaemonOpts {
  readonly sidecar?: EchoSidecar;
  readonly assemblyDirs: readonly string[];
  readonly cache: string;
}
export interface EchoModeDeps {
  /** Starts a daemon of `binary` (login replay as asked). Throws when it never gets ready. Default: the real daemon. */
  readonly startDaemon?: (
    binary: string,
    replay: boolean,
    opts: EchoDaemonOpts,
  ) => Promise<EchoModeDaemon>;
  /** The sidecar every probe daemon (not the warm step's) starts with. Required. */
  readonly sidecar: EchoSidecar;
  /** The gate config entry: the folders and the probe type. */
  readonly config: EchoModeConfig;
  /** A fresh nonce for one es entry. Default: random (`freshEchoNonce`). Tests only. */
  readonly nonce?: () => string;
  /** Requests per daemon after the warm-up. Default `ECHO_MODE_REQUESTS`. Tests pass a small number. */
  readonly requests?: number;
  /** The fingerprint of the folders. Default `assemblyFingerprint`. */
  readonly fingerprint?: (dirs: readonly string[]) => Promise<AssemblyFingerprint>;
  /** The probe's cache ROOT (`warm/` and `d<k>/` go under it). Default: a fresh folder under `root`. */
  readonly cacheDir?: string;
  /**
   * Before the warm daemon starts: a COPY of the binary in a folder of its own with nothing beside it (see
   * `prepareWarmBinary`). Default `prepareWarmBinary`. Tests only.
   */
  readonly prepareWarmBinary?: (
    binary: string,
    dir: string,
  ) => Promise<{ readonly path: string } | { readonly fault: string; readonly evidence: string }>;
  /**
   * Before each measured daemon starts: put the warm step's built embedded helper into the daemon's own cache folder and
   * check the copy. Returns the fault text, or `undefined`. Default `prepareDaemonCache`. Tests only.
   */
  readonly prepareDaemonCache?: (
    warmCache: string,
    daemonCache: string,
    warmState: EchoCacheState | undefined,
  ) => Promise<string | undefined>;
  /**
   * R1581: puts the service file of the BC build into a cache before a daemon starts on it (`putServiceFile`). Returns the
   * fault text, or `undefined`. Required: a probe without it would be refused every .NET call by al-runner.
   */
  readonly putServiceFile: (cache: string) => Promise<string | undefined>;
  /** Lists the cache. Default: the real one (`inspectCache`). */
  readonly inspectCache?: (cache: string) => Promise<EchoCacheState>;
  /** `realpath` for the judge. Default `safeRealpath`. */
  readonly realpath?: (p: string) => string;
}

/**
 * The serve argv of a probe daemon, as production's backend starts one: `--dotnet-sidecar <dll>`, then one
 * `--dotnet-assembly-dir` per configured folder. The warm step's daemon passes neither. It never relies on al-runner finding
 * a `dotnet-sidecar/` folder beside its binary.
 */
export function echoModeServeArgs(
  bcVersion: string,
  sidecar?: EchoSidecar,
  assemblyDirs: readonly string[] = [],
): string[] {
  return [
    "--bc-version",
    bcVersion,
    "--no-download",
    "--environment",
    "onprem",
    // Review S2: the folders go with or without a sidecar (the warm daemon passes them and NO sidecar).
    ...(sidecar !== undefined ? ["--dotnet-sidecar", resolve(sidecar.path)] : []),
    ...assemblyDirs.flatMap((d) => ["--dotnet-assembly-dir", d]),
  ];
}

function realDaemon(env: V3ProbeEnv, root: string): NonNullable<EchoModeDeps["startDaemon"]> {
  return async (binary, replay, opts) => {
    await mkdir(opts.cache, { recursive: true });
    const spawn: ServerSpawnFn = (argv) =>
      (env.serveSpawn ?? defaultServerSpawn)(argv, {
        cwd: root,
        env: v3MutantDaemonEnv({ ALRUNNER_CACHE: resolve(opts.cache) }, replay),
      });
    const server = new AlRunnerServer(absToolPath(binary), spawn, [], "serve");
    try {
      await server.start(
        REQUEST_DEADLINE_MS,
        [env.packagesDir],
        TEST_TIMEOUT_S,
        echoModeServeArgs(env.bcVersion, opts.sidecar, opts.assemblyDirs),
      );
    } catch (err) {
      await server.close().catch(() => undefined);
      throw err;
    }
    return {
      close: () => server.close(),
      ask: async (body) => {
        try {
          const a = await server.runEntries(body, env.serveDeadlineMs ?? REQUEST_DEADLINE_MS);
          return {
            rows: a.tests.map((t) => ({
              entry: String(t.entry),
              name: String(t.name),
              status: String(t.status),
              notRun: t.notRun === true,
              message: typeof t.message === "string" ? t.message : undefined,
            })),
            hashes: Object.fromEntries(
              a.entrySummaries.map(
                (s) =>
                  [
                    String(s.entry),
                    typeof s.resourcesHash === "string" ? s.resourcesHash : undefined,
                  ] as const,
              ),
            ),
          };
        } catch (err) {
          return {
            failed:
              err instanceof AlRunnerServerRequestError
                ? `${err.kind}: ${err.message}`
                : String(err),
          };
        }
      },
    };
  };
}

/** The real cache listing: the embedded builds, `dotnet-sidecar/run/`, the top level and a bounded listing. */
export async function inspectCache(cache: string): Promise<EchoCacheState> {
  const top = existsSync(cache) ? await readdir(cache) : [];
  const sc = join(cache, "dotnet-sidecar");
  const embeddedDlls: string[] = [];
  const embeddedShas: Record<string, string> = {};
  const listing: string[] = top.map((t) => t);
  if (existsSync(sc)) {
    // R631's one walker: files only; a link is never descended, and is listed as itself.
    const walked = await walkFiles(sc, { links: "skip" });
    for (const rel of walked.files) {
      listing.push(join("dotnet-sidecar", rel));
      if (rel.endsWith("AlDotNetSidecar.dll")) {
        const at = join("dotnet-sidecar", rel);
        embeddedDlls.push(at);
        embeddedShas[at] = createHash("sha256")
          .update(await readFile(join(cache, at)))
          .digest("hex");
      }
    }
    for (const rel of walked.skippedLinks)
      listing.push(`${join("dotnet-sidecar", rel)} (link, not walked)`);
  }
  return {
    embeddedDlls,
    embeddedShas,
    hasRun: existsSync(join(sc, "run")),
    top,
    listing: listing.slice(0, 300),
  };
}

async function writeApps(
  dir: string,
  probe: EchoProbeType,
): Promise<{ app: string; tests: string }> {
  const app = join(dir, "app");
  const tests = join(dir, "tests");
  const json = appJsons();
  await mkdir(join(app, "src"), { recursive: true });
  await mkdir(join(app, "Res"), { recursive: true });
  await mkdir(join(tests, "src"), { recursive: true });
  await writeFile(join(app, "app.json"), json.target);
  await writeFile(
    join(app, "src", "Probe.al"),
    `${RENAMED_SELECTOR_AL}\n${probeTargetAl(probe)}${ECHO_TARGET_AL}`,
  );
  await writeFile(join(app, "Res", ENTRY_RESOURCE), ECHO_NONE);
  await writeFile(join(tests, "app.json"), json.tests);
  await writeFile(
    join(tests, "src", "ProbeTests.al"),
    `${readersWithDotnetCall()}${ES_TESTS_AL}${TIMEOUT_TESTS_AL}`,
  );
  return { app, tests };
}

export interface EchoProbeResult {
  readonly input: EchoModeJudgeInput;
  /** The folders' fingerprint the runs were measured under (undefined when the probe could not start). */
  readonly fingerprint: AssemblyFingerprint | undefined;
  /** The requests per daemon. */
  readonly requests: number;
}

/**
 * Every run of the probe. No folder configured: no daemon is started and the result carries the reason. Otherwise: the
 * folders' fingerprint; a cache ROOT; the warm step (one daemon of the same binary WITHOUT the sidecar answers one es
 * request, so al-runner builds its embedded helper into `<root>/warm`); then 2 replay x 3 modes x 2 runs = 12 fresh
 * daemons, each with its OWN cache `<root>/d<k>` that already holds a copy of the warm build (copied and sha-checked
 * before it starts), the backend's real warm-up request and then `requests` requests (`echoModeRequestPlan`, fresh
 * resources, never one used before on that daemon). After each daemon closes, its own folder is listed. Never throws: a
 * run with no answer is `{ failed }`.
 * LIMIT: production shares ONE cache across a session's daemons; the probe gives each daemon its own, because al-runner's
 * policy refuses every AL route to the cwd, so only a per-daemon folder can show the cache setting reached that daemon.
 * The echo question is asked inside one daemon (orchestrator ruling 2026-12-05).
 */
export async function runEchoModeProbe(
  env: V3ProbeEnv,
  root: string,
  deps: EchoModeDeps,
): Promise<EchoProbeResult> {
  const requests = deps.requests ?? ECHO_MODE_REQUESTS;
  const rp = deps.realpath ?? safeRealpath;
  const dirsIn = deps.config.assemblyDirs;
  const stub = (precondition: string, evidence?: string): EchoProbeResult => ({
    input: {
      precondition,
      ...(evidence !== undefined ? { preconditionEvidence: evidence } : {}),
      runs: [],
      warm: {},
      cache: undefined,
      ctx: { sidecarDir: "", cacheDir: "", assemblyDirs: [], requests, realpath: rp },
    },
    fingerprint: undefined,
    requests,
  });
  if (dirsIn.length === 0)
    return stub(
      "no assembly folders configured: nothing was measured",
      `config assemblyDirs: ${JSON.stringify(dirsIn)}`,
    );
  let fingerprint: AssemblyFingerprint;
  try {
    fingerprint = await (deps.fingerprint ?? assemblyFingerprint)(dirsIn);
  } catch (err) {
    return stub(
      `the assembly folders cannot be fingerprinted: ${String(err).slice(0, 300)}`,
      `fingerprint of ${JSON.stringify(dirsIn)} threw: ${String(err)}`,
    );
  }
  const start = deps.startDaemon ?? realDaemon(env, root);
  const nonce = deps.nonce ?? freshEchoNonce;
  // The probe's cache ROOT (a caller that names one made it): `warm/` for the warm step, `d<k>/` for measured daemon k.
  const cacheRoot = deps.cacheDir ?? (await mkdtemp(join(root, "cache-")));
  const warmCache = join(cacheRoot, "warm");
  const ctx: EchoJudgeContext = {
    sidecarDir: resolve(deps.sidecar.path, ".."),
    cacheDir: cacheRoot,
    assemblyDirs: fingerprint.dirs,
    requests,
    realpath: rp,
  };
  let apps: { app: string; tests: string };
  try {
    apps = await writeApps(join(root, "echo-mode"), deps.config.probeType);
  } catch (err) {
    return {
      ...stub(
        `the probe apps could not be written: ${String(err).slice(0, 300)}`,
        `writing the probe apps threw: ${String(err)}`,
      ),
      fingerprint,
    };
  }
  const roots = [apps.app, apps.tests];
  const inspect = deps.inspectCache ?? inspectCache;
  // The warm step runs a COPY of the binary in a folder of its own: the real binary has a `dotnet-sidecar/` beside it, and
  // al-runner loads that without any flag (PR-685), so the embedded helper would never be built (smoke, c75f4f4bb).
  const warmBin = await (deps.prepareWarmBinary ?? prepareWarmBinary)(
    env.alRunnerPath,
    join(root, "warm-bin"),
  );
  if ("fault" in warmBin) return { ...stub(warmBin.fault, warmBin.evidence), fingerprint };
  // R1581: no service file, no daemon: both keys read unmeasurable, by name.
  const serviceFault = await deps.putServiceFile(warmCache);
  if (serviceFault !== undefined) return { ...stub(serviceFault), fingerprint };
  // The warm step: the copy, the same folders (review S2: the probe app may need them to compile), NO sidecar, its own cache.
  let warmAnswer: EchoModeAnswer | undefined;
  const warmNonce = nonce();
  let warmDaemon: EchoModeDaemon | undefined;
  try {
    warmDaemon = await start(warmBin.path, false, {
      assemblyDirs: fingerprint.dirs,
      cache: warmCache,
    });
    warmAnswer = await warmDaemon.ask(echoModeWarmStepBody(roots, warmNonce));
  } catch (err) {
    warmAnswer = { failed: String(err) };
  } finally {
    await warmDaemon?.close().catch(() => undefined);
  }
  const afterWarm = await inspect(warmCache).catch(() => undefined);
  const warm = judgeWarmStep(warmAnswer, warmNonce, ctx, afterWarm);
  const prepare = deps.prepareDaemonCache ?? prepareDaemonCache;
  // The 12 measured daemons in their fixed order; daemon k keeps its index whatever order they finish in.
  const specs: { k: number; replay: boolean; mode: EntryMode; run: EchoRunKind }[] = [];
  for (const replay of [false, true])
    for (const mode of ENTRY_MODES)
      for (const run of ["N", "P"] as const) specs.push({ k: specs.length, replay, mode, run });
  // FAIL FAST (ruling 2026-12-05): the first measured daemon's warm-up to complete, and the first measured request to
  // complete in ANY daemon, are judged at once. A refusal there means the probe is dead: stop the whole run (every live
  // daemon closes at its next step, no daemon starts after it) and read both keys unmeasurable. A clean one changes nothing.
  let failFast: { detail: string; evidence: string } | undefined;
  let warmupChecked = false;
  let requestChecked = false;
  let echoChecked = false;
  /** One measured daemon, start to after-check. Never throws: every fault is in the run it returns. */
  const measure = async (spec: (typeof specs)[number]): Promise<EchoModeRun> => {
    const { k, replay, mode, run } = spec;
    const reqs: EchoModeRequest[] = [];
    let timeout: EchoModeRun["timeout"];
    let daemon: EchoModeDaemon | undefined;
    let broken: string | undefined;
    let warmup: EchoModeAnswer = { failed: "no daemon" };
    // This daemon's OWN cache (`<root>/d<k>`), holding a copy of the warm step's built embedded helper.
    const daemonCache = join(cacheRoot, `d${k}`);
    let prepareFault: string | undefined;
    try {
      prepareFault =
        (await prepare(warmCache, daemonCache, afterWarm)) ??
        (await deps.putServiceFile(daemonCache));
    } catch (err) {
      prepareFault = `preparing ${daemonCache} threw: ${String(err)}`;
    }
    if (prepareFault !== undefined)
      return {
        replay,
        mode,
        run,
        warmup: { failed: "no daemon" },
        requests: [],
        prepareFault,
      };
    // The run was stopped while this daemon was being prepared: start nothing.
    if (failFast !== undefined)
      return { replay, mode, run, warmup: { failed: "run stopped (fail fast)" }, requests: [] };
    try {
      daemon = await start(env.alRunnerPath, replay, {
        sidecar: deps.sidecar,
        assemblyDirs: fingerprint.dirs,
        cache: daemonCache,
      });
    } catch (err) {
      broken = String(err);
    }
    try {
      if (daemon !== undefined && broken === undefined) {
        warmup = await daemon.ask(echoModeWarmupBody(mode, roots));
        if ("failed" in warmup) broken = warmup.failed;
      } else warmup = { failed: broken ?? "no daemon" };
      // A daemon that started is the one whose warm-up counts (a start that threw is not a warm-up failure).
      if (daemon !== undefined && !warmupChecked) {
        warmupChecked = true;
        if ("failed" in warmup)
          failFast ??= {
            detail: `dead probe (fail fast): the first daemon's warm-up failed: ${warmup.failed.slice(0, 200)}`,
            evidence: `d${k} warm-up ${evidenceOfAnswer(warmup)}`,
          };
      }
      for (const step of echoModePlanFor(run, replay, mode, requests)) {
        if (failFast !== undefined) break;
        // Fresh nonces for this request's es entries: never reused across requests, runs or daemons.
        const made = echoModeBody(
          mode,
          step.stop,
          step.echoed,
          roots,
          echoModeResources(run, step.index),
          ECHO_ES_IDS.map(() => nonce()),
          run === "N" && !step.echoed,
        );
        if (daemon === undefined || broken !== undefined) {
          reqs.push({
            ...step,
            sent: made.sent,
            layout: made.layout,
            answer: { failed: broken ?? "no daemon" },
          });
          continue;
        }
        const answer = await daemon.ask(made.body);
        // a request that failed may still be running: the daemon answers no more requests.
        if ("failed" in answer) broken = answer.failed;
        const sentReq: EchoModeRequest = { ...step, sent: made.sent, layout: made.layout, answer };
        reqs.push(sentReq);
        // The first request to complete, and the first ECHOED request to complete, are each shape-checked at once.
        const firstAny = !requestChecked;
        const firstEcho = step.echoed && !echoChecked;
        if (firstAny || firstEcho) {
          requestChecked = true;
          if (step.echoed) echoChecked = true;
          const probeRun: EchoModeRun = { replay, mode, run, warmup, requests: [] };
          const label = `${run} replay=${replay ? 1 : 0} ${mode} request ${step.index + 1}`;
          // A refusal is a failed answer or rows that are not the expected ones (a NotRun reader, a wrong status or count),
          // and, in an echoed request, an echo row that does not report `MEASURED echo=` (its test did not get to run).
          const refused =
            rowShapeFault(label, probeRun, sentReq) ??
            (firstEcho ? echoRowFault(label, probeRun, sentReq) : undefined);
          if (refused !== undefined)
            failFast ??= {
              detail: `dead probe (fail fast): ${refused}`,
              evidence: `d${k} ${label} ${evidenceOfAnswer(answer)}`,
            };
        }
      }
      // PR-865: last, because production closes its daemon after a timeout: nothing is ever asked after it.
      if (run === "N" && failFast === undefined) {
        const made = echoModeTimeoutBody(mode, roots);
        const answer: EchoModeAnswer =
          daemon === undefined || broken !== undefined
            ? { failed: broken ?? "no daemon" }
            : await daemon.ask(made.body);
        timeout = { sent: made.sent, answer };
      }
    } finally {
      await daemon?.close().catch(() => undefined);
    }
    // What this daemon's own folder holds now: the positive proof that the cache setting reached THIS daemon.
    const daemonState = await inspect(daemonCache).catch(() => undefined);
    return {
      replay,
      mode,
      run,
      warmup,
      requests: reqs,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(daemonState !== undefined ? { cache: daemonState } : {}),
    };
  };
  // A bounded pool (ECHO_MODE_POOL): each daemon has its own cache, so none shares what a verdict depends on. A daemon that
  // faults is only its own run; the others are still measured and judged. Results go by index, not by finish order.
  const slots: (EchoModeRun | undefined)[] = specs.map(() => undefined);
  if (warm.fault === undefined) {
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next;
        next += 1;
        const spec = specs[i];
        if (spec === undefined || failFast !== undefined) return;
        try {
          slots[i] = await measure(spec);
        } catch (err) {
          slots[i] = {
            replay: spec.replay,
            mode: spec.mode,
            run: spec.run,
            warmup: { failed: "no daemon" },
            requests: [],
            prepareFault: `the daemon's measurement threw: ${String(err)}`,
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ECHO_MODE_POOL, specs.length) }, worker));
  }
  if (failFast !== undefined) return { ...stub(failFast.detail, failFast.evidence), fingerprint };
  const runs: EchoModeRun[] = slots.filter((r): r is EchoModeRun => r !== undefined);
  // Review m3(b): the folders must read the same after the last daemon closed; a change during the run voids both keys.
  let after: AssemblyFingerprint | undefined;
  let afterWhy: string | undefined;
  let afterRaw = "";
  try {
    after = await (deps.fingerprint ?? assemblyFingerprint)(dirsIn);
  } catch (err) {
    afterWhy = `the assembly folders cannot be fingerprinted after the last daemon: ${String(err).slice(0, 300)}`;
    afterRaw = `the second fingerprint threw: ${String(err)}`;
  }
  if (
    after !== undefined &&
    (after.hash !== fingerprint.hash || after.files !== fingerprint.files)
  ) {
    afterWhy = `the assembly folders changed during the probe (listing hash ${fingerprint.hash} before, ${after.hash} after)`;
    afterRaw = `before: ${JSON.stringify(fingerprint)}; after: ${JSON.stringify(after)}`;
  }
  if (afterWhy !== undefined) return { ...stub(afterWhy, afterRaw), fingerprint };
  return { input: { runs, warm, cache: afterWarm, ctx }, fingerprint, requests };
}

// ---------------------------------------------------------------------------------------------------------------------
// The output file the script writes and the update gate reads
// ---------------------------------------------------------------------------------------------------------------------

export interface EchoModeFile {
  /** The sha256 of the binary this reading was measured on. */
  readonly binarySha256: string;
  /** The sha256 of the passed sidecar file the daemons used. */
  readonly sidecarSha256: string;
  /** The assembly folders (each after realpath, in the order the daemons were given them), their listing hash and file count. */
  readonly assemblyDirs: readonly string[];
  readonly assemblyHash: string;
  readonly assemblyFiles: number;
  /** The requests per daemon the facts were measured over. */
  readonly requests: number;
  /** How many measured daemons ran at once (`ECHO_MODE_POOL`): provenance, recorded, never read by the consumer. */
  readonly pool: number;
  /** The cache's listing after the last daemon (recorded). */
  readonly cacheListing: readonly string[];
  readonly facts: readonly EchoModeFactEntry[];
}

const SHA = /^[0-9a-f]{64}$/;

/** Strict parse of the script's output; anything else throws (never a plausible empty default). */
export function parseEchoModeFile(text: string): EchoModeFile {
  const raw: unknown = JSON.parse(text);
  const o = (raw ?? {}) as Record<string, unknown>;
  if (typeof o.binarySha256 !== "string" || !SHA.test(o.binarySha256))
    throw new Error("leg EM output has no binarySha256");
  if (typeof o.sidecarSha256 !== "string" || !SHA.test(o.sidecarSha256))
    throw new Error("leg EM output has no sidecarSha256");
  // An empty list is the "no folders configured" output (both keys unmeasurable); the gate refuses it by name anyway.
  if (
    !Array.isArray(o.assemblyDirs) ||
    o.assemblyDirs.some((d) => typeof d !== "string" || d === "")
  )
    throw new Error("leg EM output has no assemblyDirs");
  if (typeof o.assemblyHash !== "string" || !SHA.test(o.assemblyHash))
    throw new Error("leg EM output has no assemblyHash");
  if (!Number.isInteger(o.assemblyFiles) || (o.assemblyFiles as number) < 0)
    throw new Error("leg EM output has no assemblyFiles");
  if (!Number.isInteger(o.requests) || (o.requests as number) < 1)
    throw new Error("leg EM output has no requests");
  if (!Number.isInteger(o.pool) || (o.pool as number) < 1)
    throw new Error("leg EM output has no pool (a positive integer)");
  if (!Array.isArray(o.facts)) throw new Error("leg EM output has no facts");
  const facts = o.facts.map((x: unknown): EchoModeFactEntry => {
    const f = (x ?? {}) as Record<string, unknown>;
    const fact = ECHO_MODE_FACTS.find((k) => k === f.fact);
    if (fact === undefined)
      throw new Error(`leg EM output names an unknown fact ${String(f.fact)}`);
    if (f.verdict !== "matches" && f.verdict !== "diverged" && f.verdict !== "unmeasurable")
      throw new Error(`leg EM output reads ${fact} ${String(f.verdict)}`);
    // `evidence` is optional diagnosis; present, it is a string (anything else is a file that cannot be trusted).
    if (f.evidence !== undefined && typeof f.evidence !== "string")
      throw new Error(`leg EM output has a non-string evidence for ${fact}`);
    return {
      fact,
      verdict: f.verdict,
      detail: typeof f.detail === "string" ? f.detail : "",
      measured: f.measured === true,
      ...(typeof f.evidence === "string" ? { evidence: f.evidence } : {}),
    };
  });
  // Exactly the two facts, once each: a missing, repeated or extra entry is a file that cannot be trusted.
  const names = facts.map((f) => f.fact).sort();
  const wanted = [...ECHO_MODE_FACTS].sort();
  if (names.length !== wanted.length || names.some((n, i) => n !== wanted[i]))
    throw new Error(
      `leg EM output names [${names.join(", ")}], not exactly the two facts [${wanted.join(", ")}], once each`,
    );
  return {
    binarySha256: o.binarySha256,
    sidecarSha256: o.sidecarSha256,
    assemblyDirs: o.assemblyDirs as string[],
    assemblyHash: o.assemblyHash,
    assemblyFiles: o.assemblyFiles as number,
    requests: o.requests as number,
    pool: o.pool as number,
    cacheListing: Array.isArray(o.cacheListing) ? o.cacheListing.map(String) : [],
    facts,
  };
}
