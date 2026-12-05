/**
 * PR-680 (R1327 step 3 prerequisite): leg EM's facts. PR-679 drops a mutant request's group echo entries on plain serve
 * requests only. This probe measures the two paths it kept them on: a daemon with the .NET sidecar, and a request with
 * stop groups (PR-256), and both together. Question: with the sidecar loaded, with stop groups, and with both, does every
 * entry's selector read its own resource, in a request and in the next request on the same daemon?
 *
 * GATE-ONLY, like leg SC: the update gate runs it on a pass, with the build's own sidecar beside the binary, never in leg C
 * (PR-442's probe, its AL, `entryRequestBody` and `ENTRY_EXPECTED_ROWS` are untouched, so leg C and the itest figures do not
 * move). The record keeps a key only when it reads `matches` and was measured to its end (`measured: true`).
 *
 * The layout is PR-442's in this probe's OWN copy (ids 50810-50829): e1 whole codeunit with resource `MUT-A`, e2 cut through
 * `A_Reader1` with `MUT-B`, in the modes T-flag, T-plain, C-method. Each run has its own fresh daemon, which answers two
 * requests (N), or four (P: stop, stop, no stop, stop). Requests 2 to 4 use FRESH resources, and every request is
 * judged at full strength (PR-442's per-run rule on all 14 channels, and the selector).
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AlRunnerServer,
  AlRunnerServerRequestError,
  type ServerSpawnFn,
  defaultServerSpawn,
} from "./al-runner-server";
import {
  ENTRY_CHANNELS,
  ENTRY_MODES,
  ENTRY_RESOURCE,
  ENTRY_SENT,
  ENTRY_TARGET_AL,
  ENTRY_TESTS_AL,
  type EntryMode,
  STOP_SKIP_TEXT,
  type V3ContractVerdict,
  type V3ProbeEnv,
  isCleanDefault,
  parseReaderMessage,
} from "./al-runner-v3-contract";
import { resourcesDigest } from "./al-runner-v3-entries";
import { ECHO_MODE_FACTS, type EchoModeFact } from "./al-runner-v3-pins";
import { v3MutantDaemonEnv } from "./al-runner-v3-seed";
import { absToolPath } from "./publisher";

export type EchoKind = "plain" | "sidecar";
/** N: PR-442's request (no stop). P: the same request with PR-256's flags, one stop group an entry. */
export type EchoRunKind = "N" | "P";

/** The reader codeunit's id as a row names it. */
export const ECHO_MODE_CU = "Codeunit50820";
/** The `es` entry's codeunit (sidecar kind only): one test, `Proof`. */
export const ECHO_ES_CU = "Codeunit50829";
/** What the `es` test reports for a sidecar call that was refused at run time. */
export const ECHO_REFUSED = "REFUSED";
/** The default of the resource file: what a reader reads when no resource was sent. */
export const ECHO_NONE = "NONE";
/** f(nonce): what an `es` entry's test fails with when the sidecar answered its own resource. */
export const echoSidecarValue = (nonce: string): string => `SC:${nonce}`;
/**
 * The ids of the two `es` entries of a sidecar-kind request, in request order: s1 first, s3 last, the readers ADJACENT in
 * between (review B1: an es between two readers is exactly the extra entry an echo is, and would hide the case under test).
 * The "between" proof is one request's s3 and the next request's s1 on the same daemon.
 */
export const ECHO_ES_IDS = ["s1", "s3"] as const;
/** A fresh nonce for one `es` entry: random, never reused. */
export const freshEchoNonce = (): string => `N${randomUUID().replaceAll("-", "")}`;

/** The wall-clock cap of one request of the probe (the same value as leg C's probes). */
const REQUEST_DEADLINE_MS = 120_000;
const TEST_TIMEOUT_S = 3;

// ---------------------------------------------------------------------------------------------------------------------
// The probe's invented AL. Ids 50810-50819 (the target) and 50820-50829 (the tests): free in this repo's fixtures and the
// other probes (PR-442 50450-50469, PR-342/452 50780-50799, PR-676 50800-50809). The READERS are PR-442's own AL
// (`ENTRY_TARGET_AL`, `ENTRY_TESTS_AL`), unchanged except for a mechanical rename (below): the same state, temp buffer,
// events, subscribers and Lib channels, and readers that report every channel. They ALWAYS fail with `MEASURED` and their
// values, so a row's message carries them. Renamed ids 50450-50457 -> 50810-50817, 50460-50461 -> 50820-50821; the es
// codeunits take the free ids 50818 (target) and 50829 (tests).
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

/** The reader target (selector and app-side state) and the reader tests, the same in BOTH kinds. */
const SELECTOR_AL = renameEntryAl(ENTRY_TARGET_AL);
const READERS_AL = renameEntryAl(ENTRY_TESTS_AL);

/**
 * The sidecar kind's extra target code, used ONLY by the `es` entry's own codeunit (never by a reader). `Proof` reads the
 * entry's resource (a fresh nonce) and makes one .NET call, `System.AppContext.SetData/GetData`, which a daemon with no
 * sidecar refuses (leg SC measured that on this family). It returns `SC:<nonce>`, or `REFUSED` when the call throws.
 * AppContext is a process-wide channel, but the value is judged by the `es` row alone and every `es` has its own nonce,
 * so a stale value cannot pass.
 */
const SIDECAR_AL = `dotnet
{
    assembly("mscorlib")
    {
        type("System.AppContext"; "P680 AppContext") { }
        type("System.Object"; "P680 Object") { }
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
`;

/** The es entry's codeunit (sidecar kind only): one test that fails with the sidecar's value for its own resource. */
const ES_TESTS_AL = `
codeunit 50829 "P680 Sidecar Entry Tests"
{
    Subtype = Test;

    [Test]
    procedure Proof()
    var
        Sidecar: Codeunit "P680 Sidecar";
    begin
        Error('MEASURED sidecar=%1', Sidecar.Proof());
    end;
}
`;

const GUID_BASE = "5b6a2c1e-4f3d-4e8a-9c21-680000000";
const appJsons = (kind: EchoKind): { target: string; tests: string } => {
  const n = kind === "plain" ? ["01", "02"] : ["03", "04"];
  const label = kind === "plain" ? "Plain" : "Sidecar";
  const targetId = `${GUID_BASE}0${n[0]}`;
  return {
    target: JSON.stringify({
      id: targetId,
      name: `PR680 Echo Mode ${label} Target`,
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 50810, to: 50819 }],
      resourceFolders: ["Res"],
      target: "OnPrem",
      runtime: "17.0",
      platform: "28.0.0.0",
      application: null,
    }),
    tests: JSON.stringify({
      id: `${GUID_BASE}0${n[1]}`,
      name: `PR680 Echo Mode ${label} Tests`,
      publisher: "LethAL",
      version: "1.0.0.0",
      dependencies: [
        {
          id: targetId,
          name: `PR680 Echo Mode ${label} Target`,
          publisher: "LethAL",
          version: "1.0.0.0",
        },
      ],
      idRanges: [{ from: 50820, to: 50829 }],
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

/**
 * The resource each entry is sent in request `index` of a daemon (0 to 3). Request 0 is PR-442's (MUT-Z, MUT-A, MUT-B);
 * the others use FRESH resources, never one an earlier request used (review S2: a swap would let a reader that kept the
 * previous request's value pass by luck). Indexes 2 and 3 exist only in P runs.
 */
export const ECHO_REQUEST_RESOURCES: readonly Readonly<Record<string, string>>[] = [
  { e0: ENTRY_SENT.e0 ?? "", e1: ENTRY_SENT.e1 ?? "", e2: ENTRY_SENT.e2 ?? "" },
  { e0: "MUT-Y", e1: "MUT-C", e2: "MUT-D" },
  { e0: "MUT-X", e1: "MUT-E", e2: "MUT-F" },
  { e0: "MUT-W", e1: "MUT-G", e2: "MUT-H" },
];
export function echoModeResources(index: number): Readonly<Record<string, string>> {
  const r = ECHO_REQUEST_RESOURCES[index];
  if (r === undefined) throw new Error(`echo-mode probe: no request ${index}`);
  return r;
}

/**
 * The requests one daemon answers, in order. `stop`: the request carries PR-256's flags. N runs: two requests. P runs:
 * two with the stop, a THIRD on the same daemon WITHOUT it (N's shape, review S4, judged by N's table), then a FOURTH
 * with the stop again (review S-new: production's order is stop, held no-stop, stop, and a stopped request that follows
 * a no-stop one was never measured).
 */
export function echoModeRequestPlan(run: EchoRunKind): readonly { index: number; stop: boolean }[] {
  return run === "N"
    ? [
        { index: 0, stop: false },
        { index: 1, stop: false },
      ]
    : [
        { index: 0, stop: true },
        { index: 1, stop: true },
        { index: 2, stop: false },
        { index: 3, stop: true },
      ];
}

/**
 * One request body (PR-442's three shapes, in this probe's own code). `run` P adds PR-256's flags: `stopAfterFirstFailure`
 * and one `stopGroup` an entry. Returns the body and the resource text sent for each of its entries.
 *
 * The sidecar kind carries two `es` entries (ids s1, s3), each with its own nonce as its resource: s1 before the readers
 * and s3 after them, the readers ADJACENT (e1, e2; C-method e0, e1, e2). The plain kind sends NONE: a refused .NET row
 * among the readers would give them ADR-083's ran-after shape, so `nonces` on the plain kind, or a sidecar kind without
 * exactly two, is refused here and nothing is built. `index`: which request of the daemon (its resources, see
 * `ECHO_REQUEST_RESOURCES`); `run` is the SHAPE of this request (P: the stop flags), not of the daemon.
 */
export function echoModeBody(
  mode: EntryMode,
  run: EchoRunKind,
  roots: readonly string[],
  index: number,
  kind: EchoKind,
  nonces: readonly string[] = [],
  cu: string = ECHO_MODE_CU,
): { readonly body: Record<string, unknown>; readonly sent: Readonly<Record<string, string>> } {
  if (kind === "plain" && nonces.length > 0)
    throw new Error("echo-mode probe: a plain-kind request must not carry an es entry");
  if (kind === "sidecar" && nonces.length !== ECHO_ES_IDS.length)
    throw new Error(
      `echo-mode probe: a sidecar-kind request carries ${ECHO_ES_IDS.length} es entries, got ${nonces.length} nonce(s)`,
    );
  const res = echoModeResources(index);
  const text = (id: string): string =>
    res[id] ?? nonces[ECHO_ES_IDS.findIndex((x) => x === id)] ?? "";
  const es = (id: string) =>
    withStop({ id, resources: { [ENTRY_RESOURCE]: text(id) }, test: `${ECHO_ES_CU}.` });
  /** Puts the es entries around the reader entries (none for the plain kind). */
  const around = <T>(readers: readonly T[], s: (id: string) => T): T[] => {
    if (kind === "plain") return [...readers];
    return [s("s1"), ...readers, s("s3")];
  };
  const sentOf = (ids: readonly string[]) =>
    Object.fromEntries(
      [...(kind === "sidecar" ? ECHO_ES_IDS : []), ...ids].map((id) => [id, text(id)] as const),
    );
  const withStop = <T extends { id: string }>(e: T): T & { stopGroup?: string } =>
    run === "P" ? { ...e, stopGroup: e.id } : e;
  const cut = [`${cu}.B_Writer`, `${cu}.C_Reader2`];
  const base = {
    command: "runTests",
    sourcePaths: [...roots],
    ...(run === "P" ? { stopAfterFirstFailure: true } : {}),
  };
  const entry = (id: string, test: string, excludeTests?: readonly string[]) =>
    withStop({
      id,
      resources: { [ENTRY_RESOURCE]: text(id) },
      test,
      ...(excludeTests !== undefined ? { excludeTests } : {}),
    });
  if (mode === "T-flag" || mode === "T-plain")
    return {
      body: {
        ...base,
        testIsolation: "test",
        ...(mode === "T-flag" ? { runSelectedOnly: true } : {}),
        entries: around([entry("e1", `${cu}.`), entry("e2", `${cu}.`, cut)], es),
      },
      sent: sentOf(["e1", "e2"]),
    };
  return {
    body: {
      ...base,
      testIsolation: "codeunit",
      runSelectedOnly: true,
      entries: around(
        [entry("e0", `${cu}.`), entry("e1", `${cu}.B_Writer`), entry("e2", `${cu}.A_Reader1`)],
        es,
      ),
    },
    sent: sentOf(["e0", "e1", "e2"]),
  };
}

/** The request of one `es` entry alone, sent to a PLAIN daemon: it must read REFUSED. `nonce`: its resource. */
export function echoModeRefusedBody(
  roots: readonly string[],
  nonce: string,
): Record<string, unknown> {
  return {
    command: "runTests",
    sourcePaths: [...roots],
    testIsolation: "test",
    runSelectedOnly: true,
    entries: [{ id: "r0", resources: { [ENTRY_RESOURCE]: nonce }, test: `${ECHO_ES_CU}.` }],
  };
}

/**
 * `pass`/`fail`: ran with that status; `skip`: skipped by the stop (error, notRun, PR-256's pinned text); `es`: an `es`
 * entry's one test, which fails with the sidecar's value (judged by its own row only).
 */
export type EchoRowKind = "pass" | "fail" | "skip" | "es";
export type EchoExpectedRow = readonly [entry: string, name: string, kind: EchoRowKind];

/**
 * The rows a request must stream, in order. N is PR-442's shape; P is the stop shape: in T-flag and T-plain `A_Reader1` of
 * e1 fails (the stop), `B_Writer` and `C_Reader2` are skipped, then e2 runs; in C-method the stop fires in e0's first
 * reader and e1 (`B_Writer` alone) passes. The sidecar kind adds one failed `es` row first and one last (the readers
 * adjacent); each is its own stop group, so it stops only itself.
 */
export function echoModeExpectedRows(
  mode: EntryMode,
  kind: EchoKind,
  run: EchoRunKind,
): readonly EchoExpectedRow[] {
  const second: EchoRowKind = run === "P" ? "skip" : "pass";
  const third: EchoRowKind = run === "P" ? "skip" : "fail";
  const plain: readonly EchoExpectedRow[] =
    mode === "C-method"
      ? [
          ["e0", "A_Reader1", "fail"],
          ["e0", "B_Writer", second],
          ["e0", "C_Reader2", third],
          ["e1", "B_Writer", "pass"],
          ["e2", "A_Reader1", "fail"],
        ]
      : [
          ["e1", "A_Reader1", "fail"],
          ["e1", "B_Writer", second],
          ["e1", "C_Reader2", third],
          ["e2", "A_Reader1", "fail"],
        ];
  if (kind === "plain") return plain;
  return [["s1", "Proof", "es"], ...plain, ["s3", "Proof", "es"]];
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

export interface EchoModeRequest {
  /** Which request of its daemon this was (0, 1, 2), as `echoModeRequestPlan` built it. */
  readonly index: number;
  /** True when it carried the stop flags (P runs, requests 0 and 1). Its rows are judged by the shape it HAD. */
  readonly stop: boolean;
  /** The resource text LethAL sent for each entry of the request. */
  readonly sent: Readonly<Record<string, string>>;
  readonly answer: EchoModeAnswer;
}
/** One run: one fresh daemon and its requests in order (N: 2; P: 2 with the stop, then 1 without, fresh resources each). */
export interface EchoModeRun {
  readonly kind: EchoKind;
  readonly replay: boolean;
  readonly mode: EntryMode;
  readonly run: EchoRunKind;
  readonly requests: readonly EchoModeRequest[];
}

/** `key=value` pairs of a reader message: PR-442's own parsing. */
const readerValues = parseReaderMessage;

interface RunVerdict {
  readonly carry: string[];
  readonly dead: string[];
  readonly missing: string[];
  readonly seen: string[];
}

/** The runs of one (kind, run), over both replay settings and the three modes, judged as the note says. */
function judgeRuns(runs: readonly EchoModeRun[], kind: EchoKind, run: EchoRunKind): RunVerdict {
  const v: RunVerdict = { carry: [], dead: [], missing: [], seen: [] };
  for (const replay of [false, true])
    for (const mode of ENTRY_MODES) {
      const label = `${kind} ${run} replay=${replay ? 1 : 0} ${mode}`;
      const r = runs.find(
        (x) => x.kind === kind && x.run === run && x.replay === replay && x.mode === mode,
      );
      if (r === undefined) {
        v.missing.push(`${label}: no run`);
        continue;
      }
      // Review M1: the requests must be the ones the plan built, in order. A run whose requests are reordered, repeated or
      // short could pair a request with the wrong state of its daemon, so it is `unmeasurable`, never judged.
      const plan = echoModeRequestPlan(run);
      const asBuilt = r.requests.map((q) => `${q.index}${q.stop ? "s" : ""}`).join(",");
      const planned = plan.map((q) => `${q.index}${q.stop ? "s" : ""}`).join(",");
      if (asBuilt !== planned) {
        v.missing.push(
          `${label}: the requests are [${asBuilt}], not the planned [${planned}] (index, s = with the stop)`,
        );
        continue;
      }
      for (const req of r.requests)
        judgeRequest(v, `${label} request ${req.index + 1}${req.stop ? "" : " (no stop)"}`, r, req);
    }
  return v;
}

function judgeRequest(v: RunVerdict, label: string, r: EchoModeRun, req: EchoModeRequest): void {
  if ("failed" in req.answer) {
    v.missing.push(`${label}: ${req.answer.failed.slice(0, 200)}`);
    return;
  }
  const { rows, hashes } = req.answer;
  // The rows follow the shape the request HAD: a P run's third request carries no stop and reads N's table.
  const shape: EchoRunKind = req.stop ? "P" : "N";
  const want = echoModeExpectedRows(r.mode, r.kind, shape);
  const name = (n: string) => n.replace(`${ECHO_MODE_CU}.`, "").replace(`${ECHO_ES_CU}.`, "");
  const got = rows.map((x) => `${x.entry}:${name(x.name)}=${x.status}${x.notRun ? "/notRun" : ""}`);
  const wanted = want.map(
    ([e, n, k]) => `${e}:${n}=${k === "pass" ? "pass" : k === "skip" ? "error/notRun" : "fail"}`,
  );
  if (got.length !== wanted.length || got.some((g, i) => g !== wanted[i])) {
    const first = rows.find((x) => x.status === "error") ?? rows[0];
    v.dead.push(
      `${label}: rows are not the expected ones (got ${got.join(" ") || "none"}; expected ${wanted.join(" ")})${first?.message !== undefined ? `; first message: ${first.message.slice(0, 200)}` : ""}`,
    );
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
  // Each es row is judged by ITSELF: exactly f(its own nonce). Another es's nonce, REFUSED or NONE never passes.
  for (const [i, [entry, , k]] of want.entries()) {
    const row = rows[i];
    if (row === undefined || k !== "es") continue;
    const own = req.sent[entry];
    const value = readerValues(row.message).sidecar;
    v.seen.push(`${label}: ${entry} sidecar=${value}`);
    if (own === undefined || value !== echoSidecarValue(own))
      v.dead.push(
        `${label}: es ${entry} reads sidecar=${value ?? "none"}, not ${own === undefined ? "?" : echoSidecarValue(own)} (f of its own nonce): the sidecar was not live in the daemon`,
      );
  }
  for (const [i, [entry, n, k]] of want.entries()) {
    const row = rows[i];
    if (row === undefined || k !== "fail" || !(n === "A_Reader1" || n === "C_Reader2")) continue;
    const own = req.sent[entry];
    const read = readerValues(row.message);
    const [sel, fresh] = [read.selector, read.fresh];
    v.seen.push(`${label}: ${entry}:${n} selector=${sel} fresh=${fresh} (sent ${own})`);
    if (sel === undefined || fresh === undefined || own === undefined)
      v.dead.push(`${label}: ${entry}:${n} does not report selector and fresh`);
    else if (sel !== own || fresh !== own)
      v.carry.push(`${label} ${entry}:${n} selector=${sel} fresh=${fresh}, sent ${own}`);
  }
  judgeChannels(v, label, rows, want, shape);
}

/**
 * PR-442's other 13 channels, judged as `judgeEntryFacts` does, on the readers' full report: the first reader (`def`), the
 * third non-es row (`ctrl`, the first entry's last reader after the writer; only in N runs, where the writer ran) and the
 * last row (`e2`). A channel carries when e2 reads other than the first reader's value (workdate: when e2 reads the
 * control's WRITTEN value). A missing field is a dead probe. Every request is judged at FULL strength (review S3), the
 * PR-442 rule per run: the first reader's value is the clean default, and (live channels, shapes with a writer) the
 * control reads another value. A daemon whose second request starts dirty is therefore a dead probe, not a pass.
 * `run`: the SHAPE of the request (P has no control: its writer row is skipped).
 */
function judgeChannels(
  v: RunVerdict,
  label: string,
  rows: readonly EchoModeRow[],
  want: readonly EchoExpectedRow[],
  run: EchoRunKind,
): void {
  const readers = rows.filter((_, i) => want[i]?.[2] !== "es");
  const [first, , third] = readers;
  const last = readers[readers.length - 1];
  if (first === undefined || last === undefined) return;
  const def = parseReaderMessage(first.message);
  const e2 = parseReaderMessage(last.message);
  const ctrl = run === "N" ? parseReaderMessage(third?.message) : {};
  for (const { key, live } of Object.values(ENTRY_CHANNELS)) {
    if (key === "selector") continue; // judged above, against each entry's own resource
    const [d, e, c] = [def[key], e2[key], ctrl[key]];
    v.seen.push(`${label}: e2 ${key}=${e} (default ${d}), control ${c}`);
    if (d === undefined || e === undefined || (run === "N" && c === undefined)) {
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
    else if (run === "N" && live && c === d)
      v.dead.push(`${label}: the control reads the default ${d} for ${key}`);
  }
}

const verdictText = (v: RunVerdict): string => v.seen.join("; ");

export interface EchoModeFactEntry {
  readonly fact: EchoModeFact;
  readonly verdict: V3ContractVerdict;
  /** What was read, or why it could not be. */
  readonly detail: string;
  /** True only after this key's last check ran. A key written to the record needs it, with `matches`. */
  readonly measured: boolean;
}

/** The plain daemon's es-alone answers, with login replay off and on (undefined: not run). */
export interface EchoModeRefused {
  readonly off: EchoModeAnswer | undefined;
  readonly on: EchoModeAnswer | undefined;
}

/** Which runs a key covers. The plain N runs are the control of every key. */
const COVERS: Readonly<Record<EchoModeFact, { kind: EchoKind; run: EchoRunKind }>> = {
  "echo-drop:sidecar": { kind: "sidecar", run: "N" },
  "echo-drop:stop": { kind: "plain", run: "P" },
  "echo-drop:sidecar+stop": { kind: "sidecar", run: "P" },
};

/**
 * The plain-daemon request with one `es` entry alone must read REFUSED: the row fails with `sidecar=REFUSED`. A daemon
 * that answers the .NET call with no sidecar (`sidecar=SC:<nonce>`) would make every `es` value worthless.
 */
export function judgeRefusedCheck(
  answer: EchoModeAnswer | undefined,
): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  if (answer === undefined)
    return { ok: false, why: "the plain daemon's es-alone request was not run" };
  if ("failed" in answer)
    return {
      ok: false,
      why: `the plain daemon's es-alone request: ${answer.failed.slice(0, 200)}`,
    };
  const [row] = answer.rows;
  if (answer.rows.length !== 1 || row === undefined)
    return { ok: false, why: `the plain daemon answered ${answer.rows.length} rows, not 1` };
  const value = readerValues(row.message).sidecar;
  if (row.status === "fail" && !row.notRun && value === ECHO_REFUSED) return { ok: true };
  if (value?.startsWith("SC:") === true)
    return {
      ok: false,
      why: "a plain daemon answered the es .NET call, so its value would not prove the sidecar was live",
    };
  return {
    ok: false,
    why: `the plain daemon's es row is ${row.status}${row.notRun ? "/notRun" : ""} (${row.message?.slice(0, 160)}), not a fail with sidecar=${ECHO_REFUSED}`,
  };
}

/**
 * The three verdicts. A key `matches` only when, in every run it covers (both replay settings, all three modes, every
 * request of each daemon, in the planned order): the rows are the expected ones (the stop text on skipped rows); every reader that ran, the
 * stopping one included, reads `selector = fresh =` its own entry's resource; every entry's `resourcesHash` is the digest of
 * what was sent; in a sidecar run each of the two `es` rows read exactly f(its own nonce), judged by that row alone; the
 * plain es-alone request read REFUSED; and the plain N control matches.
 * - a broken control or a plain daemon that answered the sidecar call: every key `unmeasurable`, `measured: false`;
 * - a reader that read another entry's value: that key `diverged`;
 * - no answer, wrong rows, a bad hash, a sidecar that did not run: `unmeasurable`.
 */
export function judgeEchoModeFacts(
  runs: readonly EchoModeRun[],
  refused: EchoModeRefused,
): EchoModeFactEntry[] {
  // The plain es-alone request runs with login replay off AND on; both must read REFUSED.
  const [off, on] = [judgeRefusedCheck(refused.off), judgeRefusedCheck(refused.on)];
  const refusedCheck = !off.ok
    ? { ok: false as const, why: `replay off: ${off.why}` }
    : !on.ok
      ? { ok: false as const, why: `replay on: ${on.why}` }
      : off;
  const control = judgeRuns(runs, "plain", "N");
  const controlOk =
    control.carry.length === 0 && control.dead.length === 0 && control.missing.length === 0;
  return ECHO_MODE_FACTS.map((fact): EchoModeFactEntry => {
    if (!refusedCheck.ok)
      return { fact, verdict: "unmeasurable", detail: refusedCheck.why, measured: false };
    if (!controlOk)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `the plain N control does not match (carry: ${control.carry.join("; ") || "none"}; dead: ${control.dead.join("; ") || "none"}; no answer: ${control.missing.join("; ") || "none"})`,
        measured: false,
      };
    const { kind, run } = COVERS[fact];
    const v = judgeRuns(runs, kind, run);
    if (v.carry.length > 0)
      return {
        fact,
        verdict: "diverged",
        detail: `carry: ${v.carry.join(", ")}: ${verdictText(v)}`,
        measured: true,
      };
    if (v.missing.length > 0)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `no answer: ${v.missing.join("; ")}`,
        measured: true,
      };
    if (v.dead.length > 0)
      return {
        fact,
        verdict: "unmeasurable",
        detail: `dead probe: ${v.dead.join("; ")}`,
        measured: true,
      };
    return { fact, verdict: "matches", detail: verdictText(v), measured: true };
  });
}

/** The line a `diverged` key prints. */
export const echoModeCarryLine = (fact: EchoModeFact): string =>
  `al-runner-v3-echo-mode-carry: ${fact}`;

// ---------------------------------------------------------------------------------------------------------------------
// The run loop: one fresh daemon per (kind, replay, mode, run)
// ---------------------------------------------------------------------------------------------------------------------

/** A started daemon. `close` is called once, whatever `ask` did. */
export interface EchoModeDaemon {
  ask(body: Record<string, unknown>): Promise<EchoModeAnswer>;
  close(): Promise<void>;
}
/** The sidecar a sidecar-kind daemon is STARTED with (review S1): `--dotnet-sidecar <path>`, and no assembly folder. */
export interface EchoSidecar {
  readonly path: string;
}
export interface EchoModeDeps {
  /**
   * Starts a daemon of `binary` (login replay as asked). Throws when it never gets ready. Default: the real daemon.
   * `sidecar`: passed for the sidecar kind only, never for the plain kind.
   */
  readonly startDaemon?: (
    binary: string,
    replay: boolean,
    sidecar?: EchoSidecar,
  ) => Promise<EchoModeDaemon>;
  /** The sidecar the sidecar kind starts with. Required unless `startDaemon` is given (a fake). */
  readonly sidecar?: EchoSidecar;
  /** A fresh nonce for one es entry. Default: random (`freshEchoNonce`). Tests only. */
  readonly nonce?: () => string;
}

/**
 * The serve argv of a probe daemon. The sidecar kind passes the sidecar the way production does (the backend's serve
 * start: `--dotnet-sidecar <dll>`, then one `--dotnet-assembly-dir` per configured probing path). The probe has no probing
 * paths, as a production session with none, so it passes ZERO assembly dirs (review m1). It never relies on al-runner
 * finding a `dotnet-sidecar/` folder beside its binary. The plain kind passes neither.
 */
export function echoModeServeArgs(bcVersion: string, sidecar?: EchoSidecar): string[] {
  return [
    "--bc-version",
    bcVersion,
    "--no-download",
    "--environment",
    "onprem",
    ...(sidecar !== undefined ? ["--dotnet-sidecar", resolve(sidecar.path)] : []),
  ];
}

function realDaemon(env: V3ProbeEnv, root: string): NonNullable<EchoModeDeps["startDaemon"]> {
  const cache = env.cacheDir !== undefined ? { ALRUNNER_CACHE: resolve(env.cacheDir) } : undefined;
  return async (binary, replay, sidecar) => {
    const spawn: ServerSpawnFn = (argv) =>
      (env.serveSpawn ?? defaultServerSpawn)(argv, {
        cwd: root,
        env: v3MutantDaemonEnv(cache, replay),
      });
    const server = new AlRunnerServer(absToolPath(binary), spawn, [], "serve");
    try {
      await server.start(
        REQUEST_DEADLINE_MS,
        [env.packagesDir],
        TEST_TIMEOUT_S,
        echoModeServeArgs(env.bcVersion, sidecar),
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

async function writeApps(dir: string, kind: EchoKind): Promise<{ app: string; tests: string }> {
  const app = join(dir, "app");
  const tests = join(dir, "tests");
  const json = appJsons(kind);
  await mkdir(join(app, "src"), { recursive: true });
  await mkdir(join(app, "Res"), { recursive: true });
  await mkdir(join(tests, "src"), { recursive: true });
  await writeFile(join(app, "app.json"), json.target);
  await writeFile(
    join(app, "src", "Probe.al"),
    kind === "sidecar" ? `${SELECTOR_AL}\n${SIDECAR_AL}` : SELECTOR_AL,
  );
  await writeFile(join(app, "Res", ENTRY_RESOURCE), ECHO_NONE);
  await writeFile(join(tests, "app.json"), json.tests);
  await writeFile(
    join(tests, "src", "ProbeTests.al"),
    kind === "sidecar" ? `${READERS_AL}${ES_TESTS_AL}` : READERS_AL,
  );
  return { app, tests };
}

/**
 * Every run of the probe: 2 kinds x 2 replay x 3 modes x 2 runs = 24 fresh daemons. An N daemon answers two requests; a P
 * daemon four (stop, stop, no stop, stop), each with FRESH resources (`echoModeRequestPlan`). Then two more
 * plain daemons (login replay off and on) that each run one `es` entry alone. `env`'s binary is the build WITH its sidecar,
 * started with `deps.sidecar` as production does; `plainBinary` is a copy with no sidecar beside it, started with none.
 * Never throws: a run with no answer is `{ failed }`.
 */
export async function runEchoModeProbe(
  env: V3ProbeEnv,
  root: string,
  plainBinary: string,
  deps: EchoModeDeps = {},
): Promise<{ readonly runs: EchoModeRun[]; readonly refused: EchoModeRefused }> {
  if (deps.startDaemon === undefined && deps.sidecar === undefined)
    throw new Error(
      "echo-mode probe: the sidecar kind needs the sidecar to start with (deps.sidecar)",
    );
  const start = deps.startDaemon ?? realDaemon(env, root);
  const nonce = deps.nonce ?? freshEchoNonce;
  const dir = join(root, "echo-mode");
  const apps: Partial<Record<EchoKind, { app: string; tests: string }>> = {};
  const runs: EchoModeRun[] = [];
  try {
    apps.plain = await writeApps(join(dir, "plain"), "plain");
    apps.sidecar = await writeApps(join(dir, "sidecar"), "sidecar");
  } catch (err) {
    const failed = { failed: String(err) };
    for (const kind of ["plain", "sidecar"] as const)
      for (const replay of [false, true])
        for (const mode of ENTRY_MODES)
          for (const run of ["N", "P"] as const)
            runs.push({
              kind,
              replay,
              mode,
              run,
              requests: echoModeRequestPlan(run).map((q) => ({ ...q, sent: {}, answer: failed })),
            });
    return { runs, refused: { off: failed, on: failed } };
  }
  for (const kind of ["plain", "sidecar"] as const) {
    const mine = apps[kind];
    if (mine === undefined) continue;
    for (const replay of [false, true])
      for (const mode of ENTRY_MODES)
        for (const run of ["N", "P"] as const) {
          const requests: EchoModeRequest[] = [];
          let daemon: EchoModeDaemon | undefined;
          let broken: string | undefined;
          try {
            daemon =
              kind === "sidecar"
                ? await start(env.alRunnerPath, replay, deps.sidecar)
                : await start(plainBinary, replay);
          } catch (err) {
            broken = String(err);
          }
          try {
            for (const { index, stop } of echoModeRequestPlan(run)) {
              // Fresh nonces for this request's es entries: never reused across requests, runs or daemons.
              const { body, sent } = echoModeBody(
                mode,
                stop ? "P" : "N",
                [mine.app, mine.tests],
                index,
                kind,
                kind === "sidecar" ? ECHO_ES_IDS.map(() => nonce()) : [],
              );
              if (daemon === undefined || broken !== undefined) {
                requests.push({ index, stop, sent, answer: { failed: broken ?? "no daemon" } });
                continue;
              }
              const answer = await daemon.ask(body);
              // a request that failed may still be running: the daemon answers no more requests.
              if ("failed" in answer) broken = answer.failed;
              requests.push({ index, stop, sent, answer });
            }
          } finally {
            await daemon?.close().catch(() => undefined);
          }
          runs.push({ kind, replay, mode, run, requests });
        }
  }
  // The plain daemon, on the sidecar kind's apps: one es entry alone must read REFUSED, with login replay off AND on.
  const side = apps.sidecar;
  const refused: { off: EchoModeAnswer; on: EchoModeAnswer } = {
    off: { failed: "not run" },
    on: { failed: "not run" },
  };
  if (side !== undefined)
    for (const [replay, slot] of [
      [false, "off"],
      [true, "on"],
    ] as const) {
      let daemon: EchoModeDaemon | undefined;
      try {
        daemon = await start(plainBinary, replay);
        refused[slot] = await daemon.ask(echoModeRefusedBody([side.app, side.tests], nonce()));
      } catch (err) {
        refused[slot] = { failed: String(err) };
      } finally {
        await daemon?.close().catch(() => undefined);
      }
    }
  return { runs, refused };
}

// ---------------------------------------------------------------------------------------------------------------------
// The output file the script writes and the update gate reads
// ---------------------------------------------------------------------------------------------------------------------

export interface EchoModeFile {
  /** The sha256 of the binary this reading was measured on. */
  readonly binarySha256: string;
  /** The sha256 of the sidecar file beside it that the sidecar runs used. */
  readonly sidecarSha256: string;
  readonly facts: readonly EchoModeFactEntry[];
}

/** Strict parse of the script's output; anything else throws (never a plausible empty default). */
export function parseEchoModeFile(text: string): EchoModeFile {
  const raw: unknown = JSON.parse(text);
  const o = (raw ?? {}) as Record<string, unknown>;
  if (typeof o.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.binarySha256))
    throw new Error("leg EM output has no binarySha256");
  if (typeof o.sidecarSha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.sidecarSha256))
    throw new Error("leg EM output has no sidecarSha256");
  if (!Array.isArray(o.facts)) throw new Error("leg EM output has no facts");
  const facts = o.facts.map((x: unknown): EchoModeFactEntry => {
    const f = (x ?? {}) as Record<string, unknown>;
    const fact = ECHO_MODE_FACTS.find((k) => k === f.fact);
    if (fact === undefined)
      throw new Error(`leg EM output names an unknown fact ${String(f.fact)}`);
    if (f.verdict !== "matches" && f.verdict !== "diverged" && f.verdict !== "unmeasurable")
      throw new Error(`leg EM output reads ${fact} ${String(f.verdict)}`);
    return {
      fact,
      verdict: f.verdict,
      detail: typeof f.detail === "string" ? f.detail : "",
      measured: f.measured === true,
    };
  });
  // Review M2: exactly the three facts, once each: a missing, repeated or extra entry is a file that cannot be trusted.
  const names = facts.map((f) => f.fact).sort();
  const wanted = [...ECHO_MODE_FACTS].sort();
  if (names.length !== wanted.length || names.some((n, i) => n !== wanted[i]))
    throw new Error(
      `leg EM output names [${names.join(", ")}], not exactly the three facts [${wanted.join(", ")}], once each`,
    );
  return { binarySha256: o.binarySha256, sidecarSha256: o.sidecarSha256, facts };
}
