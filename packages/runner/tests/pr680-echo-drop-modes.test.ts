// PR-680 (R1327 step 3 prerequisite): the echo-mode probe's judge and run loop (fake daemons that answer from the expected
// row tables), and the backend's consumer (the lane rig's fake serve daemon). Spec:
// docs/superpowers/specs/2026-12-05-pr680-echo-drop-modes.md. Call counters and request bodies only, never time.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerV3EchoDropError } from "../src/al-runner-v3-backend";
import {
  ENTRY_CHANNELS,
  type ENTRY_MODES,
  ENTRY_RESOURCE,
  ENTRY_SENT,
  ENTRY_TARGET_AL,
  ENTRY_TESTS_AL,
} from "../src/al-runner-v3-contract";
import {
  ECHO_ES_CU,
  ECHO_ES_IDS,
  ECHO_ID_MAP,
  ECHO_MODE_CU,
  ECHO_NAME_FROM,
  ECHO_NAME_TO,
  ECHO_REFUSED,
  type EchoKind,
  type EchoModeAnswer,
  type EchoModeDaemon,
  type EchoRunKind,
  echoModeBody,
  echoModeCarryLine,
  echoModeExpectedRows,
  echoModeRefusedBody,
  echoSidecarValue,
  judgeEchoModeFacts,
  judgeRefusedCheck,
  parseEchoModeFile,
  renameEntryAl,
  runEchoModeProbe,
} from "../src/al-runner-v3-echo-mode";
import { resourcesDigest } from "../src/al-runner-v3-entries";
import { ECHO_MODE_FACTS, echoModeKeyFor } from "../src/al-runner-v3-pins";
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
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

// ---------------------------------------------------------------------------------------------------------------------
// The probe: a fake daemon that answers every request from the expected row tables
// ---------------------------------------------------------------------------------------------------------------------

const SIDECAR_BIN = "/fake/sidecar/al-runner";
const PLAIN_BIN = "/fake/plain/al-runner";
const SKIP_TEXT = `NotRun: out-of-scope: the test ${ECHO_MODE_CU}.A_Reader1 failed before it, and stopAfterFirstFailure (--stop-after-first-failure) so it was not run`;

interface Info {
  readonly kind: EchoKind;
  readonly run: EchoRunKind;
  readonly mode: string;
  readonly replay: boolean;
  /** 0: the request, 1: the same request with e1 and e2 swapped. */
  readonly req: number;
}
interface Sim {
  /** A selector value other than the entry's own for a reader (a carry), or undefined for its own. */
  carry?: (i: Info, entry: string) => string | undefined;
  /** The value an es row reports instead of f(its own nonce); `drop` leaves the row out. */
  es?: (
    i: Info,
    entry: string,
    nonce: string,
    prev: string | undefined,
  ) => string | "drop" | undefined;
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
  /** Rows of the plain N runs replaced (a broken control). */
  breakControl?: boolean;
  /** What the plain es-alone request answers: default `sidecar=REFUSED`. */
  refused?: (nonce: string) => EchoModeAnswer;
}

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

interface Trace {
  starts: string[];
  closes: number;
  asks: { binary: string; body: Record<string, unknown> }[][];
}

function fakeDaemons(sim: Sim, trace: Trace) {
  const esNonce = (body: Record<string, unknown>, id: string): string =>
    (body.entries as { id: string; resources: Record<string, string> }[]).find((e) => e.id === id)
      ?.resources[ENTRY_RESOURCE] ?? "";
  return async (binary: string, replay: boolean): Promise<EchoModeDaemon> => {
    trace.starts.push(`${binary} replay=${replay ? 1 : 0}`);
    const mine: { binary: string; body: Record<string, unknown> }[] = [];
    trace.asks.push(mine);
    return {
      close: async () => {
        trace.closes += 1;
      },
      ask: async (body): Promise<EchoModeAnswer> => {
        mine.push({ binary, body });
        const entries = body.entries as { id: string; resources: Record<string, string> }[];
        const hashes = Object.fromEntries(
          entries.map((e) => [e.id, resourcesDigest(e.resources)] as const),
        );
        if (entries[0]?.id === "r0") {
          const nonce = esNonce(body, "r0");
          return (
            sim.refused?.(nonce) ?? {
              rows: [
                {
                  entry: "r0",
                  name: `${ECHO_ES_CU}.Proof`,
                  status: "fail",
                  notRun: false,
                  message: `MEASURED sidecar=${ECHO_REFUSED}`,
                },
              ],
              hashes,
            }
          );
        }
        const kind: EchoKind = binary === SIDECAR_BIN ? "sidecar" : "plain";
        const run: EchoRunKind = body.stopAfterFirstFailure === true ? "P" : "N";
        const mode =
          body.testIsolation === "codeunit"
            ? "C-method"
            : body.runSelectedOnly === true
              ? "T-flag"
              : "T-plain";
        const info: Info = { kind, run, mode, replay: false, req: mine.length - 1 };
        const rows = [] as {
          entry: string;
          name: string;
          status: string;
          notRun: boolean;
          message: string | undefined;
        }[];
        let prevEs: string | undefined;
        for (const [entry, n, k] of echoModeExpectedRows(
          mode as (typeof ENTRY_MODES)[number],
          kind,
          run,
        )) {
          const own = esNonce(body, entry);
          if (k === "es") {
            const v = sim.es?.(info, entry, own, prevEs);
            prevEs = echoSidecarValue(own);
            if (v === "drop") continue;
            rows.push({
              entry,
              name: `${ECHO_ES_CU}.${n}`,
              status: "fail",
              notRun: false,
              message: `MEASURED sidecar=${v ?? echoSidecarValue(own)}`,
            });
            continue;
          }
          const name = `${ECHO_MODE_CU}.${n}`;
          if (k === "pass")
            rows.push({ entry, name, status: "pass", notRun: false, message: undefined });
          else if (k === "skip")
            rows.push({ entry, name, status: "error", notRun: true, message: SKIP_TEXT });
          else {
            const s = sim.carry?.(info, entry) ?? own;
            // PR-442's readers report every channel: defaults, but the control (the first entry's last reader after
            // the writer, N runs only) reads what the writer set.
            const isCtrl =
              run === "N" && n === "C_Reader2" && entry === (mode === "C-method" ? "e0" : "e1");
            const base: Record<string, string> = {
              ...DEFAULTS,
              ...(isCtrl ? WRITTEN : {}),
              selector: s,
              fresh: s,
            };
            const got = sim.channels?.(info, entry, n, isCtrl, base) ?? base;
            rows.push({
              entry,
              name,
              status: "fail",
              notRun: false,
              message: `MEASURED ${Object.entries(got)
                .filter(([, x]) => x !== "<omit>")
                .map(([k, x]) => `${k}=${x}`)
                .join(" ")}`,
            });
          }
        }
        const broken =
          sim.breakControl === true && kind === "plain" && run === "N" ? rows.slice(1) : rows;
        return {
          rows: broken,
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

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function probe(sim: Sim = {}, nonceFn?: () => string) {
  const root = await mkdtemp(join(tmpdir(), "pr680-"));
  roots.push(root);
  const trace: Trace = { starts: [], closes: 0, asks: [] };
  let n = 0;
  const out = await runEchoModeProbe(
    { alRunnerPath: SIDECAR_BIN, expectedVersion: "", packagesDir: "/p", bcVersion: "28" },
    root,
    PLAIN_BIN,
    { startDaemon: fakeDaemons(sim, trace), nonce: nonceFn ?? (() => `NONCE${n++}`) },
  );
  return { ...out, trace, root };
}

const verdicts = (f: ReturnType<typeof judgeEchoModeFacts>): Record<string, string> =>
  Object.fromEntries(f.map((x) => [x.fact, x.verdict]));
const MATCH = {
  "echo-drop:sidecar": "matches",
  "echo-drop:stop": "matches",
  "echo-drop:sidecar+stop": "matches",
};
const ALL = (v: string) => Object.fromEntries(ECHO_MODE_FACTS.map((k) => [k, v]));

describe("PR-680: the probe's requests and expected rows", () => {
  test("a clean probe matches on every key, each measured to its end", async () => {
    const { runs, refused } = await probe();
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual(MATCH);
    expect(f.every((x) => x.measured)).toBe(true);
  });

  test("one FRESH daemon per (kind, replay, mode, run): 24 starts and closes, plus the es-alone plain daemon", async () => {
    const { trace, runs } = await probe();
    expect(runs).toHaveLength(24);
    expect(trace.starts).toHaveLength(25);
    expect(trace.closes).toBe(25);
    // 12 daemons per kind, each answering exactly TWO requests; the last daemon, the plain es-alone one, answers one
    expect(trace.asks.slice(0, 24).map((a) => a.length)).toEqual(Array(24).fill(2));
    expect(trace.asks[24]?.length).toBe(1);
    expect(trace.starts.slice(0, 12).every((s) => s.startsWith(PLAIN_BIN))).toBe(true);
    expect(trace.starts.slice(12, 24).every((s) => s.startsWith(SIDECAR_BIN))).toBe(true);
    expect(trace.starts[24]?.startsWith(PLAIN_BIN)).toBe(true);
    // each daemon's second request is the same request with e1's and e2's resources swapped
    for (const a of trace.asks.slice(0, 24)) {
      const [first, second] = a.map(
        (x) => x.body.entries as { id: string; resources: Record<string, string> }[],
      );
      const res = (es: typeof first, id: string) =>
        es?.find((e) => e.id === id)?.resources[ENTRY_RESOURCE];
      expect(res(first, "e1")).toBe(ENTRY_SENT.e1);
      expect(res(second, "e1")).toBe(ENTRY_SENT.e2);
      expect(res(first, "e2")).toBe(ENTRY_SENT.e2);
      expect(res(second, "e2")).toBe(ENTRY_SENT.e1);
    }
  });

  test("the plain kind's requests carry no es entry; the sidecar kind's carry three, around the readers, each its own stop group in P", async () => {
    const { trace } = await probe();
    const ids = (a: { body: Record<string, unknown> }) =>
      (a.body.entries as { id: string }[]).map((e) => e.id);
    for (const a of trace.asks.slice(0, 12).flat())
      expect(ids(a).some((i) => (ECHO_ES_IDS as readonly string[]).includes(i))).toBe(false);
    for (const a of trace.asks.slice(12, 24).flat()) {
      const got = ids(a).join(",");
      expect(["s1,e1,s2,e2,s3", "s1,e0,e1,s2,e2,s3"]).toContain(got);
      if (a.body.stopAfterFirstFailure === true)
        for (const e of a.body.entries as { id: string; stopGroup?: string }[])
          expect(e.stopGroup).toBe(e.id);
      else
        for (const e of a.body.entries as { stopGroup?: string }[])
          expect(e.stopGroup).toBeUndefined();
    }
  });

  test("a plain-kind request with an es is refused by the builder; so is a sidecar-kind request without three", () => {
    expect(() => echoModeBody("T-flag", "N", ["/r"], false, "plain", ["n1", "n2", "n3"])).toThrow(
      /plain-kind request must not carry an es entry/,
    );
    expect(() => echoModeBody("T-flag", "N", ["/r"], false, "sidecar", ["n1", "n2"])).toThrow(
      /carries 3 es entries/,
    );
    expect(() => echoModeBody("T-flag", "N", ["/r"], false, "sidecar")).toThrow();
    const plain = echoModeBody("C-method", "P", ["/r"], false, "plain");
    expect((plain.body.entries as { id: string }[]).map((e) => e.id)).toEqual(["e0", "e1", "e2"]);
    expect(Object.keys(plain.sent)).toEqual(["e0", "e1", "e2"]);
  });

  test("every es nonce differs across ALL requests of a probe (a stale AppContext value cannot pass by construction)", async () => {
    const { trace } = await probe(undefined, undefined);
    const nonces = trace.asks
      .flat()
      .flatMap((a) =>
        (a.body.entries as { id: string; resources: Record<string, string> }[])
          .filter((e) => (ECHO_ES_IDS as readonly string[]).includes(e.id) || e.id === "r0")
          .map((e) => e.resources[ENTRY_RESOURCE]),
      );
    // 12 sidecar daemons x 2 requests x 3 es, plus the es-alone request
    expect(nonces).toHaveLength(73);
    expect(new Set(nonces).size).toBe(73);
    // and with the real generator, too
    const real = await probe(
      undefined,
      (() => {
        let i = 0;
        return () => `N${(i++).toString(16).padStart(8, "0")}`;
      })(),
    );
    expect(real.runs).toHaveLength(24);
  });

  test("the readers' AL is the same in BOTH kinds, with no sidecar code in it; the es codeunit exists only in the sidecar kind", async () => {
    const { root } = await probe();
    const read = (k: string) =>
      readFile(join(root, "echo-mode", k, "tests", "src", "ProbeTests.al"), "utf8");
    const [plain, side] = [await read("plain"), await read("sidecar")];
    expect(side.startsWith(plain)).toBe(true);
    expect(plain).not.toMatch(/AppContext|sidecar=|Sidecar|A0_/);
    expect(side.slice(plain.length)).toContain('codeunit 50829 "P680 Sidecar Entry Tests"');
    expect(plain).not.toContain("50829");
  });

  // Red: map one id outside the range, rename one more word, or leave one PR-442 id in.
  test("the readers are PR-442's AL moved by a mechanical rename: ids into 50810-50829, P442 to P680, nothing else", () => {
    const sources = [ENTRY_TARGET_AL, ENTRY_TESTS_AL];
    const back = Object.fromEntries(Object.entries(ECHO_ID_MAP).map(([a, b]) => [b, a]));
    expect(Object.keys(back)).toHaveLength(Object.keys(ECHO_ID_MAP).length); // the map is one to one
    for (const src of sources) {
      const out = renameEntryAl(src);
      // (a) every id in the source maps into the range
      const ids = src.match(/\b504[56]\d\b/g) ?? [];
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        const to = Number(ECHO_ID_MAP[id]);
        expect(to).toBeGreaterThanOrEqual(50810);
        expect(to).toBeLessThanOrEqual(50829);
      }
      // (b) mapping them back gives the source, character for character
      const undone = out
        .replace(/\b508[12]\d\b/g, (id) => back[id] ?? `UNMAPPED${id}`)
        .replaceAll(ECHO_NAME_TO, ECHO_NAME_FROM);
      expect(undone).toBe(src);
      // (c) no PR-442 id or name is left
      expect(out).not.toMatch(/\b504[56]\d\b/);
      expect(out).not.toContain(ECHO_NAME_FROM);
      // the length changes only by the name prefix, which has the same length
      expect(out.length).toBe(src.length);
    }
  });

  test("an id of PR-442's range that the table does not name is refused", () => {
    expect(() => renameEntryAl('codeunit 50469 "P442 New"')).toThrow(/no mapping/);
  });

  test("the written apps use unique object ids, all in 50810-50829, es codeunits included", async () => {
    const { root } = await probe();
    for (const [kind, extra] of [
      ["plain", 0],
      ["sidecar", 2],
    ] as const) {
      const files = [
        await readFile(join(root, "echo-mode", kind, "app", "src", "Probe.al"), "utf8"),
        await readFile(join(root, "echo-mode", kind, "tests", "src", "ProbeTests.al"), "utf8"),
      ].join("\n");
      const ids = [...files.matchAll(/^(?:codeunit|table) (\d+) /gm)].map((m) => Number(m[1]));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(10 + extra); // PR-442's ten objects (+ the sidecar target and the es codeunit)
      for (const id of ids) {
        expect(id).toBeGreaterThanOrEqual(50810);
        expect(id).toBeLessThanOrEqual(50829);
      }
    }
  });

  test("the expected rows: PR-442's per mode, plus three es rows in the sidecar kind, and the stop shape in P", () => {
    const show = (m: (typeof ENTRY_MODES)[number], k: EchoKind, r: EchoRunKind) =>
      echoModeExpectedRows(m, k, r)
        .map(([e, n, kk]) => `${e}.${n}=${kk}`)
        .join(" ");
    expect(show("T-flag", "plain", "N")).toBe(
      "e1.A_Reader1=fail e1.B_Writer=pass e1.C_Reader2=fail e2.A_Reader1=fail",
    );
    expect(show("T-plain", "sidecar", "N")).toBe(
      "s1.Proof=es e1.A_Reader1=fail e1.B_Writer=pass e1.C_Reader2=fail s2.Proof=es e2.A_Reader1=fail s3.Proof=es",
    );
    expect(show("C-method", "plain", "P")).toBe(
      "e0.A_Reader1=fail e0.B_Writer=skip e0.C_Reader2=skip e1.B_Writer=pass e2.A_Reader1=fail",
    );
    expect(show("C-method", "sidecar", "P")).toBe(
      "s1.Proof=es e0.A_Reader1=fail e0.B_Writer=skip e0.C_Reader2=skip e1.B_Writer=pass s2.Proof=es e2.A_Reader1=fail s3.Proof=es",
    );
  });
});

describe("PR-680: the judge", () => {
  // Red: make a carry read matches (accept any selector value) or skip the swapped request.
  test("a carry on a key's own runs reads diverged for THAT key only, and prints its line", async () => {
    const cases: [string, EchoKind, EchoRunKind][] = [
      ["echo-drop:sidecar", "sidecar", "N"],
      ["echo-drop:stop", "plain", "P"],
      ["echo-drop:sidecar+stop", "sidecar", "P"],
    ];
    for (const [key, kind, run] of cases) {
      const { runs, refused } = await probe({
        carry: (i, entry) =>
          i.kind === kind && i.run === run && entry === "e2" ? ENTRY_SENT.e1 : undefined,
      });
      const f = judgeEchoModeFacts(runs, refused);
      expect(verdicts(f)).toEqual({ ...MATCH, [key]: "diverged" });
      const bad = f.find((x) => x.fact === key);
      expect(bad?.detail).toContain("carry:");
      expect(bad?.measured).toBe(true);
      expect(echoModeCarryLine(bad?.fact ?? "echo-drop:stop")).toBe(
        `al-runner-v3-echo-mode-carry: ${key}`,
      );
    }
  });

  // Red: skip a channel in judgeChannels, or judge only the selector.
  const OTHER = ENTRY_CHANNELS["entry-no-cross-selector-cache"].key;
  const channelKeys = Object.values(ENTRY_CHANNELS)
    .map((c) => c.key)
    .filter((k) => k !== OTHER);
  const KEYS_OF_RUN: [string, EchoKind, EchoRunKind][] = [
    ["echo-drop:sidecar", "sidecar", "N"],
    ["echo-drop:stop", "plain", "P"],
    ["echo-drop:sidecar+stop", "sidecar", "P"],
  ];

  test("every one of PR-442's 13 other channels is judged, per key: e2 reading another value is a carry for THAT key only", async () => {
    expect(channelKeys).toHaveLength(13);
    for (const [factKey, kind, run] of KEYS_OF_RUN)
      for (const ch of channelKeys) {
        // C-method has a writer in e1 in the P runs too; the other modes' P runs have none, but e2's reader can still
        // be made to read a foreign value, which must be a carry
        const { runs, refused } = await probe({
          channels: (i, entry, _n, _c, base) =>
            i.kind === kind && i.run === run && entry === "e2" && i.mode === "T-flag"
              ? { ...base, [ch]: ch === "workdate" ? "2031-01-01" : "99" }
              : base,
        });
        const f = judgeEchoModeFacts(runs, refused);
        const bad = f.find((x) => x.fact === factKey);
        expect(`${factKey} ${ch} ${bad?.verdict}`).toBe(`${factKey} ${ch} diverged`);
        expect(bad?.detail).toContain(`${ch}: e2 reads`);
        for (const other of f.filter((x) => x.fact !== factKey))
          expect(`${other.fact} ${ch} ${other.verdict}`).toBe(`${other.fact} ${ch} matches`);
      }
  });

  test("a reader that does not report a channel is a dead probe for the keys it covers; a plain-control one breaks every key", async () => {
    for (const [factKey, kind, run] of KEYS_OF_RUN) {
      const { runs, refused } = await probe({
        channels: (i, entry, _n, _c, base) =>
          i.kind === kind && i.run === run && entry === "e2" ? { ...base, lib: "<omit>" } : base,
      });
      const bad = judgeEchoModeFacts(runs, refused).find((x) => x.fact === factKey);
      expect(bad?.verdict).toBe("unmeasurable");
      expect(bad?.detail).toContain("the readers do not report lib");
    }
    const { runs, refused } = await probe({
      channels: (i, _e, _n, _c, base) =>
        i.kind === "plain" && i.run === "N" ? { ...base, seq: "<omit>" } : base,
    });
    expect(verdicts(judgeEchoModeFacts(runs, refused))).toEqual(ALL("unmeasurable"));
  });

  test("a control that reads the default (a live channel the writer did not move) breaks the control, so every key", async () => {
    const { runs, refused } = await probe({
      channels: (i, _e, _n, isCtrl, base) =>
        i.kind === "plain" && i.run === "N" && isCtrl ? { ...base, appSI: "0" } : base,
    });
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual(ALL("unmeasurable"));
    expect(f[0]?.detail).toContain("the control reads the default 0 for appSI");
  });

  test("a first reader that is not the clean default (a dirty daemon) is a dead probe, not a pass", async () => {
    const { runs, refused } = await probe({
      channels: (i, entry, _n, _c, base) =>
        i.kind === "plain" && i.run === "P" && i.req === 0 && entry === "e1"
          ? { ...base, global: "5" }
          : base,
    });
    // e2 reads 0, the first reader 5: a carry or a dead probe, never matches
    expect(verdicts(judgeEchoModeFacts(runs, refused))["echo-drop:stop"]).not.toBe("matches");
  });

  test("workdate carries only when e2 reads the WRITTEN date, never merely another one", async () => {
    const run = async (value: string) => {
      const { runs, refused } = await probe({
        channels: (i, entry, _n, _c, base) =>
          i.kind === "sidecar" && i.run === "N" && entry === "e2"
            ? { ...base, workdate: value }
            : base,
      });
      return verdicts(judgeEchoModeFacts(runs, refused))["echo-drop:sidecar"];
    };
    expect(await run("2030-12-31")).toBe("matches"); // midnight: another date, no carry
    expect(await run("2031-01-01")).toBe("diverged");
  });

  test("a carry only in the SECOND (swapped) request reads diverged", async () => {
    const { runs, refused } = await probe({
      // e1's reader still reads what the first request set: MUT-A, while it was sent MUT-B
      carry: (i, entry) =>
        i.kind === "plain" && i.run === "P" && i.req === 1 && entry === "e1"
          ? ENTRY_SENT.e1
          : undefined,
    });
    expect(verdicts(judgeEchoModeFacts(runs, refused))).toEqual({
      ...MATCH,
      "echo-drop:stop": "diverged",
    });
  });

  test("a carry in the plain N control breaks the control: every key unmeasurable, none measured", async () => {
    const { runs, refused } = await probe({
      carry: (i, entry) =>
        i.kind === "plain" && i.run === "N" && entry === "e2" ? "MUT-Q" : undefined,
    });
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual(ALL("unmeasurable"));
    expect(f.some((x) => x.measured)).toBe(false);
  });

  test("a broken control (wrong rows in the plain N runs) reads every key unmeasurable", async () => {
    const { runs, refused } = await probe({ breakControl: true });
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual(ALL("unmeasurable"));
    expect(f[0]?.detail).toContain("control");
  });

  // Red: judge an es by any row that carries a sidecar value, or by the readers.
  test("an es that reads another es's nonce is unmeasurable for the sidecar keys; the plain key stands", async () => {
    const { runs, refused } = await probe({
      es: (i, entry, _n, prev) => (i.kind === "sidecar" && entry === "s2" ? prev : undefined),
    });
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual({
      ...MATCH,
      "echo-drop:sidecar": "unmeasurable",
      "echo-drop:sidecar+stop": "unmeasurable",
    });
    expect(f.find((x) => x.fact === "echo-drop:sidecar")?.detail).toContain("es s2");
  });

  test("an es that reads NONE or REFUSED (the sidecar not live) is unmeasurable", async () => {
    for (const v of ["NONE", "REFUSED"]) {
      const { runs, refused } = await probe({
        es: (i, entry) => (i.kind === "sidecar" && entry === "s3" ? v : undefined),
      });
      expect(verdicts(judgeEchoModeFacts(runs, refused))["echo-drop:sidecar"]).toBe("unmeasurable");
    }
  });

  test("one of the three es rows missing is unmeasurable (wrong rows), for the sidecar keys only", async () => {
    for (const gone of ["s1", "s2", "s3"]) {
      const { runs, refused } = await probe({
        es: (i, entry) => (i.kind === "sidecar" && entry === gone ? "drop" : undefined),
      });
      expect(verdicts(judgeEchoModeFacts(runs, refused))).toEqual({
        ...MATCH,
        "echo-drop:sidecar": "unmeasurable",
        "echo-drop:sidecar+stop": "unmeasurable",
      });
    }
  });

  test("a plain daemon that ANSWERS the es call makes every key unmeasurable and unmeasured", async () => {
    const { runs, refused } = await probe({
      refused: (nonce) => ({
        rows: [
          {
            entry: "r0",
            name: `${ECHO_ES_CU}.Proof`,
            status: "fail",
            notRun: false,
            message: `MEASURED sidecar=${echoSidecarValue(nonce)}`,
          },
        ],
        hashes: {},
      }),
    });
    const f = judgeEchoModeFacts(runs, refused);
    expect(verdicts(f)).toEqual(ALL("unmeasurable"));
    expect(f.some((x) => x.measured)).toBe(false);
    expect(f[0]?.detail).toContain("answered the es .NET call");
  });

  test("the es-alone request: REFUSED passes; no answer, no run, other rows or other text do not", () => {
    const row = (message: string, status = "fail", notRun = false) => ({
      rows: [{ entry: "r0", name: "x", status, notRun, message }],
      hashes: {},
    });
    expect(judgeRefusedCheck(row("MEASURED sidecar=REFUSED")).ok).toBe(true);
    expect(judgeRefusedCheck(undefined).ok).toBe(false);
    expect(judgeRefusedCheck({ failed: "deadline" }).ok).toBe(false);
    expect(judgeRefusedCheck({ rows: [], hashes: {} }).ok).toBe(false);
    expect(judgeRefusedCheck(row("MEASURED sidecar=NONE")).ok).toBe(false);
    expect(judgeRefusedCheck(row("MEASURED sidecar=REFUSED", "error", true)).ok).toBe(false);
    expect(judgeRefusedCheck(row("")).ok).toBe(false);
  });

  test("a wrong or missing resourcesHash on any entry is unmeasurable (the key it covers), not a carry", async () => {
    for (const bad of ["00", undefined]) {
      const { runs, refused } = await probe({
        hash: (i, entry, right) =>
          i.kind === "plain" && i.run === "P" && entry === "e2"
            ? bad === undefined
              ? undefined
              : `${bad}${right}`
            : right,
      });
      expect(verdicts(judgeEchoModeFacts(runs, refused))).toEqual({
        ...MATCH,
        "echo-drop:stop": "unmeasurable",
      });
    }
  });

  test("a run with no answer is unmeasurable for its key and measured: true is not set by a missing run's key... only after its checks", async () => {
    const { runs, refused } = await probe();
    const cut = runs.filter((r) => !(r.kind === "plain" && r.run === "P" && r.mode === "T-flag"));
    const f = judgeEchoModeFacts(cut, refused);
    expect(verdicts(f)).toEqual({ ...MATCH, "echo-drop:stop": "unmeasurable" });
    const withFailed = runs.map((r) =>
      r.kind === "sidecar" && r.run === "N" && r.replay
        ? { ...r, requests: r.requests.map((q) => ({ ...q, answer: { failed: "deadline" } })) }
        : r,
    );
    expect(verdicts(judgeEchoModeFacts(withFailed, refused))["echo-drop:sidecar"]).toBe(
      "unmeasurable",
    );
  });

  test("echoModeKeyFor names the exact set; the empty set has no key", () => {
    expect(echoModeKeyFor({ sidecar: false, stop: false })).toBeUndefined();
    expect(echoModeKeyFor({ sidecar: true, stop: false })).toBe("echo-drop:sidecar");
    expect(echoModeKeyFor({ sidecar: false, stop: true })).toBe("echo-drop:stop");
    expect(echoModeKeyFor({ sidecar: true, stop: true })).toBe("echo-drop:sidecar+stop");
  });

  test("the output file's strict parse refuses what it cannot read", () => {
    const sha = "a".repeat(64);
    const ok = {
      binarySha256: sha,
      sidecarSha256: sha,
      facts: [{ fact: "echo-drop:stop", verdict: "matches", detail: "d", measured: true }],
    };
    expect(parseEchoModeFile(JSON.stringify(ok)).facts[0]?.measured).toBe(true);
    expect(() => parseEchoModeFile(JSON.stringify({ ...ok, binarySha256: "x" }))).toThrow();
    expect(() => parseEchoModeFile(JSON.stringify({ ...ok, sidecarSha256: undefined }))).toThrow();
    expect(() => parseEchoModeFile(JSON.stringify({ ...ok, facts: "no" }))).toThrow();
    expect(() =>
      parseEchoModeFile(JSON.stringify({ ...ok, facts: [{ fact: "other" }] })),
    ).toThrow();
    expect(() =>
      parseEchoModeFile(
        JSON.stringify({ ...ok, facts: [{ fact: "echo-drop:stop", verdict: "maybe" }] }),
      ),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The consumer: sendInFlight
// ---------------------------------------------------------------------------------------------------------------------

const C2 = ref2("C");
const REFS = [A, B, C2];
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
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

type Body = { stopAfterFirstFailure?: boolean; entries?: { id: string }[] };
const mutantBodies = (r: LanesRig): Body[] =>
  r.serve.bodies
    .map((b) => JSON.parse(b) as Body)
    .filter((b) => (b.entries ?? []).some((e) => /^M\d+\|/.test(e.id)));
const echoIds = (b: Body): string[] =>
  (b.entries ?? []).filter((e) => e.id.endsWith("|echo")).map((e) => e.id);

async function rig(o: {
  rows?: RowsFn;
  stop?: boolean;
  sidecar?: boolean;
  facts?: Record<string, string>;
  sidecarSha?: string;
}): Promise<LanesRig> {
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    echoDropRecord: true,
    ...(o.stop === true ? { stopGroups: true } : {}),
    ...(o.sidecar === true ? { dotnetSidecar: true } : {}),
    rows: o.rows ?? rowsWith(),
    serve: { hash: GOOD },
  });
  r.b.seams.echoDropFacts = o.facts ?? {};
  if (o.sidecarSha !== undefined) r.b.seams.echoDropSidecarSha = o.sidecarSha;
  return r;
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

describe("PR-680: the consumer lifts only the EXACT set's key", () => {
  // Red: key the stop set on cfg.stopGroups instead of the body's own stop flag, or lift on any key.
  test("a stop session lifts on echo-drop:stop; a subset or superset key (sidecar, sidecar+stop) does not", async () => {
    const on = await ran({ stop: true, facts: { "echo-drop:stop": "matches" } });
    expect(mutantBodies(on).length).toBeGreaterThanOrEqual(1);
    expect(mutantBodies(on).every((b) => b.stopAfterFirstFailure === true)).toBe(true);
    expect(dropped(on)).toBe(true);
    const s = on.b.entriesStats();
    expect(s.echoDropsStop).toBeGreaterThanOrEqual(1);
    expect([s.echoKeptStop, s.echoDropsPlain, s.echoDropsSidecar, s.echoDropsSidecarStop]).toEqual([
      0, 0, 0, 0,
    ]);

    const other = await ran({
      stop: true,
      facts: { "echo-drop:sidecar": "matches", "echo-drop:sidecar+stop": "matches" },
    });
    expect(kept(other)).toBe(true);
    expect(other.b.entriesStats().echoKeptStop).toBeGreaterThanOrEqual(1);
    expect(other.b.entriesStats().echoDropsStop).toBe(0);
    // a key that does not read matches does not lift either
    const diverged = await ran({ stop: true, facts: { "echo-drop:stop": "diverged" } });
    expect(kept(diverged)).toBe(true);
  });

  test("a sidecar session (no stop) lifts on echo-drop:sidecar only", async () => {
    const on = await ran({
      sidecar: true,
      sidecarSha: SIDECAR_SHA,
      facts: { "echo-drop:sidecar": "matches" },
    });
    expect(dropped(on)).toBe(true);
    expect(on.b.entriesStats().echoDropsSidecar).toBeGreaterThanOrEqual(1);
    const off = await ran({
      sidecar: true,
      sidecarSha: SIDECAR_SHA,
      facts: { "echo-drop:stop": "matches", "echo-drop:sidecar+stop": "matches" },
    });
    expect(kept(off)).toBe(true);
    expect(off.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  test("a sidecar AND stop session lifts on echo-drop:sidecar+stop only", async () => {
    const o = { stop: true, sidecar: true, sidecarSha: SIDECAR_SHA };
    const on = await ran({ ...o, facts: { "echo-drop:sidecar+stop": "matches" } });
    expect(dropped(on)).toBe(true);
    expect(mutantBodies(on).every((b) => b.stopAfterFirstFailure === true)).toBe(true);
    expect(on.b.entriesStats().echoDropsSidecarStop).toBeGreaterThanOrEqual(1);
    const off = await ran({
      ...o,
      facts: { "echo-drop:sidecar": "matches", "echo-drop:stop": "matches" },
    });
    expect(kept(off)).toBe(true);
    expect(off.b.entriesStats().echoKeptStop).toBeGreaterThanOrEqual(1);
  });

  // Red: drop the sha compare in echoSetLifted.
  test("any sidecar whose sha256 is not the record's keeps its echoes, whatever the keys say; so does a record with no sha", async () => {
    const all = {
      "echo-drop:sidecar": "matches",
      "echo-drop:sidecar+stop": "matches",
      "echo-drop:stop": "matches",
    };
    const other = createHash("sha256").update("another sidecar").digest("hex");
    for (const sidecarSha of [other, undefined]) {
      for (const stop of [false, true]) {
        const r = await ran({
          stop,
          sidecar: true,
          facts: all,
          ...(sidecarSha !== undefined ? { sidecarSha } : {}),
        });
        expect(kept(r)).toBe(true);
        const s = r.b.entriesStats();
        expect(s.echoDropsSidecar + s.echoDropsSidecarStop).toBe(0);
        expect(s.echoKeptSidecar + s.echoKeptStop).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("a session with no sidecar still follows PR-679's rule for the empty set, with no keys at all", async () => {
    const r = await ran({ facts: {} });
    expect(dropped(r)).toBe(true);
    expect(r.b.entriesStats().echoDropsPlain).toBeGreaterThanOrEqual(1);
  });

  // Red: key the request on cfg.stopGroups (the old rule) instead of the body that really goes out.
  test("a stop session's request held for a baseline-red test carries no stop and is keyed on its REAL set (empty)", async () => {
    const redA = rowsWith((m, cu) =>
      cu === CU && (m === "NONE" || m === "STATIC") ? [fail("A"), pass("B")] : undefined,
    );
    const r = await rig({ stop: true, rows: redA, facts: {} });
    await baseline(r);
    await prefetch(r, ["M0001"], [B, C2]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) {
      expect(b.stopAfterFirstFailure).toBeUndefined();
      expect(echoIds(b)).toEqual([]);
    }
    const s = r.b.entriesStats();
    expect(s.echoDropsPlain).toBeGreaterThanOrEqual(1);
    expect([s.echoDropsStop, s.echoKeptStop]).toEqual([0, 0]);
    // the same session with no red test sends the stop, and with no stop key keeps its echoes
    const green = await ran({ stop: true, facts: {} });
    expect(mutantBodies(green).every((b) => b.stopAfterFirstFailure === true)).toBe(true);
    expect(kept(green)).toBe(true);
  });

  // Red: drop the `daemon.keptRefusal` branch.
  test("a daemon holding a kept refusal keeps its next request's echoes, though every key is lifted", async () => {
    const facts = { "echo-drop:stop": "matches" };
    const r = await rig({
      stop: true,
      facts,
      rows: rowsWith((m, cu) => (m === "M0001" && cu === CU2 ? [keptRow("C")] : undefined)),
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    for (const b of mutantBodies(r)) expect(echoIds(b)).toEqual([]);
    const before = mutantBodies(r).length;
    await prefetch(r, ["M0002"]);
    const next = mutantBodies(r).slice(before);
    expect(next.length).toBeGreaterThanOrEqual(1);
    for (const b of next) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptKeptRefusal).toBeGreaterThanOrEqual(1);
  });

  test("a final body whose stop flag differs from the set it was keyed on throws, and nothing is sent", async () => {
    const r = await rig({ facts: {} });
    await baseline(r);
    // only the mutant request is bent (the daemon's warm-up is not a drop)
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
});
