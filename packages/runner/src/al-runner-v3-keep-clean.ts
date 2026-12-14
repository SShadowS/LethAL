/**
 * PR-749 (R1389): `serve-keep-clean`, a GATE-ONLY leg-C fact. `serve-keep-reasons` compares only the TEXT of each kept
 * refusal; this one measures that the refused test leaves nothing behind that a later entry or request can see. Each
 * cell of `serve-keep-reasons` runs again in a COPY of its app, where it first calls PR-442's writer, and a reader in
 * the same codeunit then reads every channel: right after the cell, and in the next request of the same daemon. Both
 * must equal a fresh daemon's answer and the clean default.
 *
 * It also measures a refusal no keep entry accepts (`unkept`), three rounds, and says whether a person may add the new
 * wording (`keepAddLine`). Nothing reads that line at run time, and the gate still fails on `unkept` (R1000).
 *
 * Limits: only the channels the reader reads; no `dotnet-*` row (leg C has no .NET helper); no row without a cell.
 * Spec: docs/superpowers/specs/2026-12-13-pr749-keep-refusals-measured-at-the-gate.md.
 *
 * The contract module imports this one and the other way round: use its values inside functions only.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { V3_REFUSAL_PREFIX } from "./al-runner-rows";
import {
  AlRunnerServer,
  AlRunnerServerRequestError,
  type ServerSpawnFn,
  type ServerTestLine,
  V3_SERVE_SAFE_REFUSALS,
  V3_TAIL_UNSAFE_WORDS,
  defaultServerSpawn,
  keepNearMiss,
} from "./al-runner-server";
import {
  ENTRY_CHANNELS,
  ENTRY_DEAD_PREFIX,
  ENTRY_RESOURCE,
  ENTRY_TARGET_AL,
  ENTRY_TESTS_AL,
  type EntryRun,
  SERVE_CASES,
  SERVE_TESTS_AL,
  type V3Fact,
  type V3ProbeEnv,
  asLiveRow,
  isCleanDefault,
  judgeEntryFacts,
  parseReaderMessage,
} from "./al-runner-v3-contract";
import { v3MutantDaemonEnv } from "./al-runner-v3-seed";
import { absToolPath } from "./publisher";

export const KEEP_CLEAN_FACT = "serve-keep-clean";
/** The name of the main request's app in this fact (`SERVE_TESTS_AL`); the others carry their family's name. */
export const KEEP_MAIN_APP = "main";
/** Rounds for an app with an unkept cell; an app with none runs one. */
export const KEEP_ADD_ROUNDS = 3;

const READER = "ZZ_P749Reader";
const READER_ALONE_CU = "50462";
const TEST_TIMEOUT_S = 3;
const DEADLINE_MS = 120_000;

/**
 * Which writes a cell makes before its refusal. `nolang`: its refusal text names the session language, so the language
 * write alone is dropped (measured on edge-c45721d7d). `none`: its body never runs. Any other cell writes all; one whose
 * text then differs from the original's reads `unmeasurable`, and a person adds it here.
 */
export type KeepWrites = "full" | "nolang" | "none";
const KEEP_WRITES: Readonly<Record<string, KeepWrites>> = {
  "main/50673": "none",
  "t9-refusals/51008": "nolang",
  "c6-refusals/51003": "nolang",
};

/** One cell whose original was REFUSED in this gate run, kept or not. */
export interface KeepCell {
  readonly entry: string;
  readonly codeunit: string;
  readonly method: string;
  readonly writes: KeepWrites;
  /** The text `serve-keep-reasons` read for it in this gate run. */
  readonly original: string;
  readonly unkept: boolean;
}
export interface KeepCleanApp {
  readonly app: string;
  readonly cells: readonly KeepCell[];
  /** Cells that were not refused: listed, never counted as clean. */
  readonly notRefused: readonly string[];
}
export interface KeepRow {
  readonly entry: string;
  readonly name: string;
  readonly status: string;
  readonly notRun?: boolean;
  readonly message?: string;
}
/** One round: the kept daemon's two requests and a fresh daemon's answer to the second one. */
export interface KeepRound {
  readonly app: string;
  readonly first: readonly KeepRow[];
  readonly second: readonly KeepRow[];
  readonly fresh: readonly KeepRow[];
  readonly engineKept: boolean;
  /** Why the kept daemon counts as dead (it exited, or its stdout ended), or a panic in its answer. */
  readonly broken?: string;
  /** Why the round gave no full answer, other than a death. */
  readonly failed?: string;
}

const cellTest = (c: KeepCell): string => `Codeunit${c.codeunit}.${c.method}`;
/** A cell whose OnRun raises has no test that runs, so its reader sits in a codeunit of its own. */
const readerTest = (c: KeepCell): string =>
  `Codeunit${c.writes === "none" ? READER_ALONE_CU : c.codeunit}.${READER}`;
export const keepSent = (entryId: string): string => `KEEP-${entryId}`;

/**
 * The two request bodies. 1: each cell (its whole codeunit, for a cell that needs an earlier test), then its reader.
 * 2: the readers alone. `runSelectedOnly` on both: without it an excluded test still RUNS (R1094), so the reader would
 * run between the refusal and the reading and could clear the leak. Each entry carries its own resource value.
 */
export function keepCleanRequest(
  which: 1 | 2,
  dir: string,
  cells: readonly KeepCell[],
): Record<string, unknown> {
  const entry = (id: string, test: string, exclude?: string) => ({
    id,
    resources: { [ENTRY_RESOURCE]: keepSent(id) },
    test,
    ...(exclude !== undefined ? { excludeTests: [exclude] } : {}),
  });
  return {
    command: "runTests",
    sourcePaths: [dir],
    testIsolation: "test",
    runSelectedOnly: true,
    entries: cells.flatMap((c, i) =>
      which === 1
        ? [
            entry(`c${i}`, `Codeunit${c.codeunit}.`, `Codeunit${c.codeunit}.${READER}`),
            entry(`r${i}`, readerTest(c)),
          ]
        : [entry(`s${i}`, readerTest(c))],
    ),
  };
}

const cut = (from: string, to: string): string => {
  const i = ENTRY_TESTS_AL.indexOf(from);
  const j = ENTRY_TESTS_AL.indexOf(to, i);
  if (i < 0 || j < 0) throw new Error(`${KEEP_CLEAN_FACT}: ENTRY_TESTS_AL holds no "${from}"`);
  return ENTRY_TESTS_AL.slice(i, j);
};
/** PR-442's variables under names no cell uses. */
const renamed = (al: string): string =>
  al.replace(/\bGlobalInt\b/g, "P749Global").replace(/\bLib\./g, "P749Lib.");

/** The reader (the codeunit's LAST test, so leaving it out is a tail cut, R1388) and PR-442's writer. */
function kitAl(writes: KeepWrites): string {
  const writer = renamed(
    cut("procedure B_Writer()", "    [Test]\n    procedure C_Reader2"),
  ).replace("procedure B_Writer()", "local procedure P749Write()");
  const report = renamed(
    ENTRY_TESTS_AL.slice(
      ENTRY_TESTS_AL.indexOf("local procedure Report()"),
      ENTRY_TESTS_AL.lastIndexOf("}"),
    ),
  ).replace("procedure Report()", "procedure P749Report()");
  const write = writes === "nolang" ? writer.replace(/ *GlobalLanguage\(1030\);\n/, "") : writer;
  return `
    var
        P749Global: Integer;
        P749Lib: Codeunit "P442 Lib";

    ${writes === "none" ? "" : write}${report}
    [Test]
    procedure ${READER}()
    begin
        P749Report();
    end;
`;
}

/** The copy's AL: the app's own, each cell's codeunit with the writer called first and the reader last, and PR-442's target. */
export function keepCleanAl(app: string, al: string, cells: readonly KeepCell[]): string {
  let out = al;
  for (const c of cells) {
    if (c.writes === "none") continue;
    const start = out.search(new RegExp(`^codeunit ${c.codeunit} "`, "m"));
    const end = out.indexOf("\n}", start);
    const at = out.indexOf(`procedure ${c.method}()`, start);
    const body = out.indexOf("\n    begin\n", at);
    if (start < 0 || end < 0 || at < 0 || at > end || body < 0 || body > end)
      throw new Error(`${KEEP_CLEAN_FACT}: ${app} holds no test ${cellTest(c)}`);
    const first = body + "\n    begin\n".length;
    out = `${out.slice(0, first)}        P749Write();\n${out.slice(first, end)}\n${kitAl(c.writes)}${out.slice(end + 1)}`;
  }
  if (cells.some((c) => c.writes === "none"))
    out += `\ncodeunit ${READER_ALONE_CU} "P749 Reader Alone"\n{\n    Subtype = Test;\n${kitAl("none")}}\n`;
  return `${out}\n${ENTRY_TARGET_AL}\n${cut('codeunit 50461 "P442 Test SI"', 'codeunit 50460 "')}`;
}

/** What `serve-keep-reasons` read, by app and test name: the cells, and which were refused. */
export type KeepOriginals = ReadonlyMap<string, ServerTestLine>;
export const keepKey = (app: string, test: string): string => `${app}|${test}`;

const isKept = (text: string): boolean =>
  Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(text));

/** The apps and their refused cells, from the rows `serve-keep-reasons` read in this gate run. */
export function keepCleanApps(
  families: NonNullable<V3ProbeEnv["keepApps"]>,
  originals: KeepOriginals,
): KeepCleanApp[] {
  return [
    { app: KEEP_MAIN_APP, cases: SERVE_CASES.map(([entry, name]) => ({ entry, name })) },
    ...families.map((f) => ({ app: f.family, cases: f.cases })),
  ].map(({ app, cases }) => {
    const cells: KeepCell[] = [];
    const notRefused: string[] = [];
    for (const { entry, name } of cases) {
      const m = /^Codeunit(\d+)\.(\w+)$/.exec(name);
      const [, codeunit, method] = m ?? [];
      if (codeunit === undefined || method === undefined)
        throw new Error(`${KEEP_CLEAN_FACT}: ${app} has a case named ${name}`);
      const r = originals.get(keepKey(app, name));
      if (r?.notRun !== true || r.status !== "error" || r.message === undefined) {
        notRefused.push(`${app} ${entry} (${codeunit})`);
        continue;
      }
      cells.push({
        entry,
        codeunit,
        method,
        writes: KEEP_WRITES[`${app}/${codeunit}`] ?? "full",
        original: r.message,
        unkept: !isKept(r.message),
      });
    }
    return { app, cells, notRefused };
  });
}

/** `text`: the copy's refusal text is not the original's (condition B4); `other`: any other missing reading. */
interface Finding {
  readonly app: string;
  /** Absent: it concerns every cell of the app. */
  readonly codeunit?: string;
  readonly kind: "unclean" | "text" | "other";
  readonly what: string;
}

/** One reader's values against the fresh daemon's and the clean default; `undefined` when equal. */
function readerFindings(
  c: KeepCell,
  where: string,
  id: string,
  rows: readonly KeepRow[],
  fresh: readonly KeepRow[],
  freshId: string,
): Omit<Finding, "app" | "codeunit">[] {
  const of = (rs: readonly KeepRow[], e: string) =>
    parseReaderMessage(rs.find((r) => r.entry === e && r.name === readerTest(c))?.message);
  const got = of(rows, id);
  const want = of(fresh, freshId);
  const out: Omit<Finding, "app" | "codeunit">[] = [];
  for (const key of ["selector", "fresh"]) {
    const v = got[key];
    if (v === undefined) out.push({ kind: "other", what: `${where}: ${key} not reported` });
    else if (v !== keepSent(id))
      out.push({ kind: "unclean", what: `${where}: ${key}=${v}, sent ${keepSent(id)}` });
  }
  for (const { key } of Object.values(ENTRY_CHANNELS)) {
    if (key === "selector") continue;
    const [v, w] = [got[key], want[key]];
    if (v === undefined || w === undefined)
      out.push({ kind: "other", what: `${where}: ${key} not reported` });
    // workdate: carried only when it reads the WRITTEN date, so midnight gives no false alarm (PR-442's rule).
    else if (key === "workdate" ? !isCleanDefault(key, v) : v !== w || !isCleanDefault(key, v))
      out.push({ kind: "unclean", what: `${where}: ${key}=${v}, a fresh daemon reads ${w}` });
  }
  return out;
}

/** Why PR-442's control proves nothing on this build, with the writer's own message; `undefined` when it is live. */
export function keepControlProblem(runs: readonly EntryRun[]): string | undefined {
  const dead = judgeEntryFacts(runs).filter(
    (f) =>
      f.verdict === "unmeasurable" ||
      (f.verdict === "diverged" && f.measured.startsWith(ENTRY_DEAD_PREFIX)),
  );
  if (dead.length === 0) return undefined;
  const writer = runs
    .flatMap((r) => ("rows" in r.answer ? r.answer.rows : []))
    .find((r) => r.name.endsWith(".B_Writer") && r.status !== "pass");
  return `PR-442's control is dead: ${dead.map((f) => f.fact).join(", ")}${writer?.message !== undefined ? ` (the writer: ${writer.message})` : ""}`;
}

function findingsOf(apps: readonly KeepCleanApp[], rounds: readonly KeepRound[]): Finding[] {
  const out: Finding[] = [];
  for (const a of apps) {
    if (a.cells.length === 0) continue;
    const mine = rounds.filter((r) => r.app === a.app);
    if (mine.length === 0) out.push({ app: a.app, kind: "other", what: "no round was run" });
    mine.forEach((r, n) => {
      const at = `round ${n + 1}`;
      if (r.broken !== undefined)
        out.push({ app: a.app, kind: "unclean", what: `${at}: ${r.broken}` });
      if (r.failed !== undefined) {
        out.push({ app: a.app, kind: "other", what: `${at}: ${r.failed}` });
        return;
      }
      if (r.broken !== undefined) return;
      if (!r.engineKept)
        out.push({
          app: a.app,
          kind: "other",
          what: `${at}: request 2 does not report engineKept, so it may have run on a new engine`,
        });
      a.cells.forEach((c, i) => {
        const add = (f: Omit<Finding, "app" | "codeunit">) =>
          out.push({ app: a.app, codeunit: c.codeunit, ...f });
        const raw = r.first.find((x) => x.entry === `c${i}` && x.name === cellTest(c));
        const row = raw === undefined ? undefined : asLiveRow(raw);
        if (row?.notRun !== true || row.status !== "error")
          add({
            kind: "other",
            what: `${at}: refused in the original app, but not in the copy: ${row === undefined ? "no row" : `${row.status} ${row.message ?? ""}`}`,
          });
        else if (row.message !== c.original)
          add({
            kind: "text",
            what: `${at}: the copy refuses with another text than the original (if the writes cause it, add the cell to KEEP_WRITES): ${row.message}`,
          });
        for (const f of [
          ...readerFindings(c, `${at}, right after it`, `r${i}`, r.first, r.fresh, `s${i}`),
          ...readerFindings(c, `${at}, request 2`, `s${i}`, r.second, r.fresh, `s${i}`),
        ])
          add(f);
      });
    });
  }
  return out;
}

/**
 * Part B: for one unkept cell, whether its new wording may be added to its row. All four must hold: the near miss is the
 * cell's OWN row; the text holds no second refusal marker and no unsafe word; every round was clean; the copy refused
 * with exactly the original's text.
 */
function keepAddLine(
  app: string,
  c: KeepCell,
  findings: readonly Finding[],
  control: string | undefined,
  evidence: string,
): string {
  const near = keepNearMiss(c.original)?.entry;
  const unsafe = V3_TAIL_UNSAFE_WORDS.filter((w) => c.original.toLowerCase().includes(w));
  const mine = findings.filter((f) => f.app === app && (f.codeunit ?? c.codeunit) === c.codeunit);
  const measured = mine.filter((f) => f.kind !== "text");
  const otherText = mine.find((f) => f.kind === "text");
  const why: string[] = [];
  if (near !== c.entry)
    why.push(`its nearest keep row is ${near ?? "none"}, not its own (${c.entry})`);
  if (c.original.split(V3_REFUSAL_PREFIX).length > 2) why.push("it holds a second refusal");
  if (unsafe.length > 0) why.push(`it holds an unsafe word (${unsafe.join(", ")})`);
  if (control !== undefined) why.push(control);
  if (measured.length > 0) why.push(measured.map((f) => f.what).join("; "));
  if (otherText !== undefined) why.push(otherText.what);
  const head = `${KEEP_CLEAN_FACT}: ${app} ${cellTest(c)}`;
  return why.length === 0
    ? `${head}: measured clean: add this wording to row ${c.entry} (this exact text only; another variant needs its own cell): ${c.original} | evidence ${evidence}`
    : `${head}: not measured clean: ${why.join("; ")} | the text: ${c.original} | evidence ${evidence}`;
}

/** The fact. `unclean` wins over `unmeasurable`: a leaked row can also make the next cell's writer fail. */
export function judgeKeepClean(
  apps: readonly KeepCleanApp[],
  rounds: readonly KeepRound[],
  control: string | undefined,
  evidence = "not kept",
): V3Fact {
  const findings = findingsOf(apps, rounds);
  const cells = apps.flatMap((a) => a.cells.map((c) => ({ app: a.app, c })));
  const name = (f: Finding): string => {
    const c = cells.find((x) => x.app === f.app && x.c.codeunit === f.codeunit)?.c;
    return `${f.app}${c === undefined ? "" : ` ${c.entry} (${c.codeunit})`}: ${f.what}`;
  };
  const unclean = findings.filter((f) => f.kind === "unclean").map(name);
  const missing = findings.filter((f) => f.kind !== "unclean").map(name);
  if (control !== undefined) missing.push(control);
  if (cells.length === 0) missing.push("no cell was refused, so nothing was measured");
  const rows = Object.entries(V3_SERVE_SAFE_REFUSALS);
  const covered = rows.filter(([, re]) => cells.some(({ c }) => re.test(c.original))).length;
  const withWrites = (w: KeepWrites) =>
    cells.filter(({ c }) => c.writes === w).map(({ app, c }) => `${app} ${c.entry}`);
  const notRefused = apps.flatMap((a) => a.notRefused);
  const scope = [
    `${cells.length} refused cells, standing for ${covered} of ${rows.length} keep rows (the other rows are not measured)`,
    ...(withWrites("nolang").length > 0
      ? [`without the language write: ${withWrites("nolang").join(", ")}`]
      : []),
    ...(withWrites("none").length > 0
      ? [`no state written: ${withWrites("none").join(", ")}`]
      : []),
    ...(notRefused.length > 0 ? [`not measured: did not refuse: ${notRefused.join(", ")}`] : []),
  ].join("; ");
  const notes = cells
    .filter(({ c }) => c.unkept)
    .map(({ app, c }) => keepAddLine(app, c, findings, control, evidence));
  return {
    fact: KEEP_CLEAN_FACT,
    kind: "capability",
    verdict: unclean.length > 0 ? "unclean" : missing.length > 0 ? "unmeasurable" : "matches",
    expected:
      "after each refused cell of serve-keep-reasons, a reader in the next entry and one in the next request of the same daemon read what a fresh daemon reads, on every channel of PR-442; the daemon stays alive and its engine kept",
    measured: [...unclean, ...missing, scope].join("; "),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

type Asked = { readonly rows: KeepRow[]; readonly engineKept: boolean; readonly panic: boolean };

/** One round of one app: the kept daemon's two requests, then a fresh daemon's. Never throws. */
async function runRound(
  env: V3ProbeEnv,
  root: string,
  app: string,
  dir: string,
  packages: readonly string[],
  cells: readonly KeepCell[],
): Promise<KeepRound> {
  const cache = env.cacheDir !== undefined ? { ALRUNNER_CACHE: resolve(env.cacheDir) } : undefined;
  const empty = { app, first: [], second: [], fresh: [], engineKept: false };
  const withDaemon = async <T>(
    use: (ask: (which: 1 | 2) => Promise<Asked>, exited: () => Promise<boolean>) => Promise<T>,
  ): Promise<T> => {
    let gone: Promise<unknown> | undefined;
    const spawn: ServerSpawnFn = (argv) => {
      const p = (env.serveSpawn ?? defaultServerSpawn)(argv, {
        cwd: root,
        env: v3MutantDaemonEnv(cache),
      });
      gone = p.wait?.().catch(() => undefined);
      return p;
    };
    const server = new AlRunnerServer(absToolPath(env.alRunnerPath), spawn, [], "serve");
    try {
      // serve-keep-reasons' arguments, so a refusal reads as it does there; the environment is a mutant daemon's.
      await server.start(
        DEADLINE_MS,
        [...packages],
        TEST_TIMEOUT_S,
        env.environment !== undefined ? ["--environment", env.environment] : [],
      );
      return await use(
        async (which) => {
          const a = await server.runEntries(
            keepCleanRequest(which, dir, cells),
            env.serveDeadlineMs ?? DEADLINE_MS,
          );
          if (a.tests.length === 0)
            throw new Error(`request ${which} gave no row: ${JSON.stringify(a.summary)}`);
          const timings = a.summary.timings as { engineKept?: unknown } | undefined;
          return {
            rows: a.tests.map((t) => ({ ...t }) as unknown as KeepRow),
            engineKept: timings?.engineKept === true,
            panic: /panic/i.test(JSON.stringify([a.tests, a.entrySummaries, a.summary])),
          };
        },
        async () =>
          gone !== undefined &&
          (await Promise.race([gone.then(() => true), Bun.sleep(100).then(() => false)])),
      );
    } finally {
      await server.close();
    }
  };
  let kept: { one: Asked; two: Asked; dead: boolean };
  try {
    kept = await withDaemon(async (ask, exited) => {
      const one = await ask(1);
      const two = await ask(2);
      return { one, two, dead: await exited() };
    });
  } catch (err) {
    return err instanceof AlRunnerServerRequestError && err.kind === "eof"
      ? { ...empty, broken: `the daemon died: ${err.message}` }
      : { ...empty, failed: String(err) };
  }
  const { one, two, dead } = kept;
  const broken = dead
    ? "the daemon died after request 2"
    : one.panic || two.panic
      ? "a panic text in the daemon's answer"
      : undefined;
  const answer = {
    ...empty,
    first: one.rows,
    second: two.rows,
    engineKept: two.engineKept,
    ...(broken !== undefined ? { broken } : {}),
  };
  try {
    return { ...answer, fresh: (await withDaemon((ask) => ask(2))).rows };
  } catch (err) {
    return { ...answer, failed: `the fresh daemon: ${String(err)}` };
  }
}

/** PR-749: the fact, from the rows `serve-keep-reasons` read and PR-442's control runs of the same gate run. */
export async function keepCleanFact(
  env: V3ProbeEnv,
  root: string,
  originals: KeepOriginals,
  control: readonly EntryRun[],
): Promise<V3Fact> {
  const families = env.keepApps ?? [];
  const rounds: KeepRound[] = [];
  let apps: KeepCleanApp[] = [];
  try {
    apps = keepCleanApps(families, originals);
    for (const a of apps) {
      if (a.cells.length === 0) continue;
      const family = families.find((f) => f.family === a.app);
      const dir = join(root, KEEP_CLEAN_FACT, a.app);
      const al =
        family === undefined
          ? SERVE_TESTS_AL
          : await readFile(join(family.dir, "src", "Cells.al"), "utf8");
      const json =
        family === undefined
          ? {
              id: "7a1c0e52-5b8e-4d3a-9f60-2c7b8e1d0749",
              name: "LethAL PR749 Keep Clean",
              publisher: "LethAL",
              version: "1.0.0.0",
              platform: "28.0.0.0",
              runtime: "17.0",
              idRanges: [{ from: 50650, to: 50699 }],
            }
          : (JSON.parse(await readFile(join(family.dir, "app.json"), "utf8")) as {
              idRanges: unknown[];
            });
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "Res"), { recursive: true });
      await writeFile(join(dir, "src", "Cells.al"), keepCleanAl(a.app, al, a.cells));
      await writeFile(join(dir, "Res", ENTRY_RESOURCE), "NONE");
      await writeFile(
        join(dir, "app.json"),
        JSON.stringify({
          ...json,
          idRanges: [...json.idRanges, { from: 50450, to: 50469 }],
          resourceFolders: ["Res"],
        }),
      );
      const packages = family?.localDeps === true ? [env.packagesDir] : [];
      const n = a.cells.some((c) => c.unkept) ? KEEP_ADD_ROUNDS : 1;
      for (let i = 0; i < n; i++)
        rounds.push(await runRound(env, root, a.app, dir, packages, a.cells));
    }
  } catch (err) {
    return {
      fact: KEEP_CLEAN_FACT,
      kind: "capability",
      verdict: "unmeasurable",
      expected: "the copies of serve-keep-reasons' apps run",
      measured: String(err),
    };
  }
  const problem = keepControlProblem(control);
  const fact = judgeKeepClean(apps, rounds, problem, env.keepCleanEvidence);
  if (env.keepCleanEvidence !== undefined && (fact.verdict !== "matches" || fact.notes))
    await writeFile(
      env.keepCleanEvidence,
      JSON.stringify({ apps, rounds, problem, fact }, null, 1),
    );
  return fact;
}
