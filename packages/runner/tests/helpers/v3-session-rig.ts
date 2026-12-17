// PR-907 (R1454): a WHOLE session (`runSession`) on the REAL AlRunnerV3Backend with a fake al-runner. The walk's other
// tests give the session a stub backend, and the backend's tests have no walk; faults between the two (which stored
// pair the walk uses, what it asks live, a stop inside a pack) show only here or in a live gate.
// The fake says what the test tells it: nothing here is evidence of what al-runner does.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import {
  AlRunnerV3Backend,
  type AlRunnerV3Config,
  singleInstanceCarryNoteOf,
} from "../../src/al-runner-v3-backend";
import type { EntryGroup } from "../../src/al-runner-v3-entries";
import type { RunEvent } from "../../src/events";
import { type SessionConfig, runSession } from "../../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../../src/report";
import { ResultsStore } from "../../src/store";
import { buildFakeAppWithEntries } from "./fake-app";
import {
  ECHO,
  type FakeRow,
  type Req,
  SELECTOR_ID,
  type ServeCtl,
  fakeAlc,
  fakeOneShot,
  fakeServe,
  resourceFile,
} from "./v3-lanes-rig";

/** The test codeunits of the base sequence: A, B, C, D, one test each, named so that the order by name is A to D. */
export interface TestCu {
  readonly id: number;
  readonly name: string;
  readonly tests: readonly string[];
}
export const CU_A: TestCu = { id: 79100, name: "A Tests", tests: ["A1"] };
export const CU_B: TestCu = { id: 79101, name: "B Tests", tests: ["B1"] };
export const CU_C: TestCu = { id: 79102, name: "C Tests", tests: ["C1"] };
export const CU_D: TestCu = { id: 79103, name: "D Tests", tests: ["D1"] };
export const ABCD: readonly TestCu[] = [CU_A, CU_B, CU_C, CU_D];

export const pass = (method: string): FakeRow => ({ method, status: "pass" });
export const fail = (method: string, message = "expected 1, got 2"): FakeRow => ({
  method,
  status: "fail",
  message,
});

/**
 * What the fake answers. A mutant is named `<procedure>#<n>`, n from 1 in manifest order (`P1#1`), never by its code, so
 * a test says which mutant it means. `run` counts the runs of this codeunit under this mutant, from 1; a codeunit that
 * runs per test counts one for each test. No answer (or `undefined`): every test of the codeunit passes.
 */
export interface SessionScript {
  readonly mutant?: (m: string, cu: TestCu, run: number) => readonly FakeRow[] | undefined;
  /** The unmutated runs in the serve daemons. `confirm`: the request holds a mutant too, so it is a kill's confirm, not a warm-up. */
  readonly none?: (cu: TestCu, confirm: boolean) => readonly FakeRow[] | undefined;
  /** The baseline (one-shot). `alone`: one test in its own process (per-test isolation), not the whole codeunit. */
  readonly baseline?: (cu: TestCu, alone: boolean) => readonly FakeRow[] | undefined;
  /** The carry walk's requests: `m` is the mutant's name or `NONE`, `kept` the codeunits that share the session. */
  readonly carry?: (
    m: string,
    cu: TestCu,
    kept: readonly TestCu[],
  ) => readonly FakeRow[] | undefined;
}

const lettersOf = (cus: readonly TestCu[]): string => cus.map((c) => c.name.slice(0, 1)).join("");

/** One request the backend asked for, in the order it asked. */
export interface LoggedRequest {
  readonly lane: number;
  /** `pairs`: kill pairs sent after a prefetch. `pair`: one kill's own live pair. `alone`: one test, or a tail pack. */
  readonly kind: "prefetch" | "pairs" | "pair" | "live" | "alone" | "carry";
  /** Its groups: the mutant's name (`NONE` for an unmutated one) and the codeunits' first letters (`P1#1:AB`). */
  readonly groups: readonly string[];
}

export interface SessionRig {
  readonly root: string;
  readonly store: ResultsStore;
  readonly b: AlRunnerV3Backend;
  readonly serve: ReturnType<typeof fakeServe>;
  readonly events: RunEvent[];
  readonly log: LoggedRequest[];
  /** Mutant code to name, filled at the deploy. */
  readonly names: ReadonlyMap<string, string>;
  /** Runs the session; may be called again with `resume` on a rig built with the same root and store. */
  run(extra?: Partial<SessionConfig>): Promise<SessionReport>;
}

export interface SessionRigOpts extends SessionScript {
  readonly cus?: readonly TestCu[];
  /** How many procedures `P1`.. the target holds (default 1). */
  readonly procedures?: number;
  /** The target codeunit is `SingleInstance` (the carry walk's trigger), and the build reads as carry-proven. */
  readonly singleInstance?: boolean;
  /** `--workers`; packing needs 2 or more. */
  readonly lanes?: number;
  readonly packEntries?: number;
  /** The stored kill pairs (R778). Default ON, as in production; `lanesRig` has them off. */
  readonly pairBatch?: boolean;
  readonly serve?: Partial<Omit<ServeCtl, "rows">>;
  readonly config?: Partial<AlRunnerV3Config>;
  readonly seams?: Partial<AlRunnerV3Backend["seams"]>;
  /** A second session on the same project and store (a resume). */
  readonly from?: { readonly root: string; readonly store: ResultsStore };
}

const roots: string[] = [];
const stores: ResultsStore[] = [];
/** `afterEach`: closes every store and removes every scratch root a rig made. */
export async function cleanSessionRigs(): Promise<void> {
  for (const s of stores.splice(0)) s.close();
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
}

const SELECTOR_IDS = { selectorId: SELECTOR_ID, controlId: ECHO, tableId: 79197 };
const TARGET_CU = 79000;
const targetAl = (
  procedures: number,
  singleInstance: boolean,
): string => `codeunit ${TARGET_CU} "Rig Logic"
{
${singleInstance ? "    SingleInstance = true;\n\n" : ""}${Array.from(
  { length: procedures },
  (_, i) => `    procedure P${i + 1}(Amount: Integer; Budget: Integer): Boolean
    begin
        exit((Amount > Budget) and (Budget > 0));
    end;
`,
).join("\n")}}
`;
const testAl = (cu: TestCu): string => `codeunit ${cu.id} "${cu.name}"
{
    Subtype = Test;
${cu.tests.map((t) => `\n    [Test]\n    procedure ${t}()\n    begin\n    end;\n`).join("")}}
`;

async function writeProject(root: string, o: SessionRigOpts): Promise<void> {
  for (const d of ["app", "tests", "deps"]) await mkdir(join(root, d), { recursive: true });
  await writeFile(
    join(root, "app", "app.json"),
    JSON.stringify({
      id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a94",
      name: "Rig Target",
      publisher: "LethAL",
      version: "1.0.0.0",
      runtime: "17.0",
      idRanges: [{ from: 79000, to: 79199 }],
    }),
  );
  await writeFile(
    join(root, "app", "Logic.Codeunit.al"),
    targetAl(o.procedures ?? 1, o.singleInstance === true),
  );
  await writeFile(
    join(root, "tests", "app.json"),
    JSON.stringify({
      id: "11111111-2222-3333-4444-555555555558",
      name: "Rig Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
    }),
  );
  for (const cu of o.cus ?? ABCD)
    await writeFile(join(root, "tests", `Tests${cu.id}.Codeunit.al`), testAl(cu));
  const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
  await writeFile(
    join(root, "deps", "Microsoft_System.app"),
    buildFakeAppWithEntries({
      "NavxManifest.xml": `<?xml version="1.0" encoding="utf-8"?><Package ${NS}><App Id="8874ed3a-0643-4247-9ced-7a7002f7135d" Name="X" Publisher="LethAL" Version="1.0.0.0" /></Package>`,
    }),
  );
}

/** The backend's private face that the rig reads or sets; named in one place, so a rename is one compile error away. */
interface Inside {
  pairBatch: boolean;
  singleInstanceCarryNote(
    covering: Parameters<typeof singleInstanceCarryNoteOf>[1],
    site: Parameters<typeof singleInstanceCarryNoteOf>[2],
  ): string | undefined;
  request(
    lane: { readonly index: number },
    groups: readonly EntryGroup[],
    phase: "prefetchMs" | "liveMs",
    alone?: unknown,
    /** R1471: a live request's purpose, passed through untouched. */
    purpose?: unknown,
  ): Promise<unknown>;
}

export async function v3SessionRig(o: SessionRigOpts = {}): Promise<SessionRig> {
  await initParser();
  const cus = o.cus ?? ABCD;
  const root = o.from?.root ?? (await mkdtemp(join(tmpdir(), "lethal-v3session-")));
  if (o.from === undefined) {
    roots.push(root);
    await writeProject(root, o);
  }
  const store = o.from?.store ?? new ResultsStore(":memory:");
  if (o.from === undefined) stores.push(store);

  const names = new Map<string, string>();
  const runs = new Map<string, number>();
  const log: LoggedRequest[] = [];
  const cuOf = (id: number): TestCu => {
    const cu = cus.find((c) => c.id === id);
    if (cu === undefined) throw new Error(`v3 session rig: no test codeunit ${id}`);
    return cu;
  };
  const rows = (mutant: string, id: number, _daemon: number, n: number): FakeRow[] => {
    const cu = cuOf(id);
    const all = cu.tests.map(pass);
    if (mutant === "STATIC") return [...(o.baseline?.(cu, n === -2) ?? all)];
    const key = `${mutant}|${id}`;
    const run = (runs.get(key) ?? 0) + 1;
    runs.set(key, run);
    const name = names.get(mutant);
    const confirm = serve.requests[n]?.mutants.some((m) => names.has(m)) === true;
    return [...((name === undefined ? o.none?.(cu, confirm) : o.mutant?.(name, cu, run)) ?? all)];
  };
  // A request without entries is the carry walk's: the mutant is in the resource file, and what it leaves out is in
  // `excludeTests`. It is logged as `carry`, with the codeunits it kept.
  const plain: NonNullable<ServeCtl["plain"]> = async (body, active) => {
    const code = await readFile(resourceFile(active), "utf8");
    const name = names.get(code) ?? "NONE";
    const out = ((body.excludeTests as string[] | undefined) ?? []).map((x) => x.toLowerCase());
    const kept = cus.filter((c) => !out.some((x) => `codeunit${c.id}.`.startsWith(x)));
    log.push({ lane: -1, kind: "carry", groups: [`${name}:${lettersOf(kept)}`] });
    const all = [
      { cu: ECHO, r: fail("Echo", `LETHAL-ECHO:${code}:true`) },
      ...kept.flatMap((c) =>
        (o.carry?.(name, c, kept) ?? c.tests.map(pass)).map((r) => ({ cu: c.id, r })),
      ),
    ];
    return [
      ...all.map(({ cu, r }) => ({
        type: "test",
        name: `Codeunit${cu}.${r.method}`,
        status: r.status,
        durationMs: 1,
        ...(r.message !== undefined ? { message: r.message } : {}),
      })),
      {
        type: "summary",
        cached: true,
        exitCode: 0,
        passed: all.filter(({ r }) => r.status === "pass").length,
        failed: all.filter(({ r }) => r.status === "fail").length,
        errors: 0,
        notRun: 0,
        total: all.length,
      },
    ];
  };
  const serve = fakeServe({
    rows,
    plain,
    honorExcludes: true,
    ...((o.lanes ?? 1) > 1 ? { pid: (d: number) => 4000 + d } : {}),
    ...o.serve,
  });
  const one = fakeOneShot(rows);
  const run = `instr-${crypto.randomUUID()}`;
  const b = new AlRunnerV3Backend(
    {
      alRunnerPath: "/fake/al-runner",
      environmentChoice: { value: "saas", source: "config" },
      instrumentedDir: join(root, `${run}-backend`),
      testDir: join(root, "tests"),
      packagesDir: join(root, "deps"),
      bcVersion: "28.0.46665.47126",
      selectorObjectId: SELECTOR_ID,
      alcPath: "/fake/alc",
      coverage: "none",
      transport: "serve-entries",
      isolation: "test",
      downloadDemoData: false,
      ...(o.packEntries !== undefined ? { packEntries: o.packEntries } : {}),
      ...o.config,
    },
    one.spawn,
    fakeAlc(),
    serve.spawn,
  );
  const inside = b as unknown as Inside;
  inside.pairBatch = o.pairBatch !== false;
  // `status()` would start the binary, read its gate record and run the contract probe. What it decides is set here.
  const build = { version: "al-runner 3.0.0-rig", binarySha256: "f".repeat(64) };
  b.status = async () => ({ ok: true, details: "v3 session rig" });
  b.runnerBuild = async () => build;
  const G = 2 ** 30;
  Object.assign(b.seams, {
    sleepRuleRetired: true,
    noEmbeddedHelper: true,
    rssReader: () => G,
    requestRssReader: () => G,
    anonReader: () => 0,
    lethalRss: () => G,
    availableBytes: () => 90 * G,
    memoryReader: () => ({ usedBytes: G, maxBytes: 64 * G, source: "rig/memory.max" }),
    classFilePath: () => "/fake/heavy.class",
    readTextFile: () => "other 1 30\n",
    ...o.seams,
  } satisfies Partial<AlRunnerV3Backend["seams"]>);

  // The mutants' names, read from each batch's own manifest before the backend sees it.
  const deploy = b.deploy.bind(b);
  b.deploy = async (dir: string) => {
    const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
      readonly mutants: readonly { readonly mutantId: string; readonly procedureName: string }[];
    };
    const seen = new Map<string, number>();
    for (const m of manifest.mutants) {
      const n = (seen.get(m.procedureName) ?? 0) + 1;
      seen.set(m.procedureName, n);
      names.set(m.mutantId, `${m.procedureName}#${n}`);
    }
    return deploy(dir);
  };
  if (o.singleInstance === true) {
    // The product reads the SingleInstance set from the coverage index, which `coverage: "none"` does not build; the
    // rule that reads the set is the product's own.
    b.setCarryWalkWhyOffForTest(undefined);
    const set = new Set([`codeunit:${TARGET_CU}`]);
    inside.singleInstanceCarryNote = (covering, site) =>
      singleInstanceCarryNoteOf(set, covering, site);
  }

  const request = inside.request.bind(b);
  inside.request = (lane, groups, phase, alone, purpose) => {
    const none = groups.some((g) => !names.has(g.mutantId));
    log.push({
      lane: lane.index,
      kind:
        phase === "prefetchMs"
          ? "prefetch"
          : alone !== undefined
            ? "alone"
            : none && groups.length > 1
              ? groups.some((g) => g.key !== undefined)
                ? "pairs"
                : "pair"
              : "live",
      groups: groups.map(
        (g) =>
          // A negative id is ONE test that runs as its own entry (R857): it is shown as `?`.
          `${names.get(g.mutantId) ?? "NONE"}:${g.codeunits.map((id) => (id < 0 ? "?" : lettersOf([cuOf(id)]))).join("")}`,
      ),
    });
    return request(lane, groups, phase, alone, purpose);
  };

  const events: RunEvent[] = [];
  return {
    root,
    store,
    b,
    serve,
    events,
    log,
    names,
    run: (extra = {}) =>
      runSession({
        backend: b,
        store,
        projectDir: join(root, "app"),
        testDir: join(root, "tests"),
        instrumentedDir: join(root, run),
        selectorIds: SELECTOR_IDS,
        emit: [(e) => events.push(e)],
        ...(o.lanes !== undefined ? { workers: o.lanes } : {}),
        ...extra,
      }),
  };
}

/** One line a mutant: its name, verdict, cause and killing test: `P1#1 killed A1`, `P1#2 error kill-not-reproduced`. */
export const tableOf = (r: SessionReport, rig: Pick<SessionRig, "names">): string[] =>
  r.mutants.map((m: MutantOutcome) =>
    [rig.names.get(m.mutantCode) ?? m.mutantCode, m.verdict, m.cause, m.killingTest]
      .filter((x) => x !== undefined)
      .join(" "),
  );

/** The log's requests of these kinds, as `prefetch P1#1:ABCD P1#2:ABCD`. */
export const requestsOf = (
  rig: Pick<SessionRig, "log">,
  ...kinds: readonly LoggedRequest["kind"][]
): string[] =>
  rig.log
    .filter((r) => kinds.length === 0 || kinds.includes(r.kind))
    .map((r) => `${r.kind} ${r.groups.join(" ")}`);

export type { Req };
