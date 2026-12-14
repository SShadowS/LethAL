// R1389: the leg-C fact `serve-keep-clean`. A fake daemon plants each leak; numbers in the names are the spec's red checks.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { V3_WARN_FACTS, classifyLegC } from "../itest/al-runner-v3-gate";
import type { ServerSpawnFn } from "../src/al-runner-server";
import { type EntryRun, SERVE_CASES, SERVE_TESTS_AL } from "../src/al-runner-v3-contract";
import {
  KEEP_ADD_ROUNDS,
  KEEP_CLEAN_FACT,
  type KeepCell,
  keepCleanAl,
  keepCleanFact,
  keepCleanRequest,
  keepKey,
} from "../src/al-runner-v3-keep-clean";
import {
  type FakeRow,
  controlRuns,
  entriesOf,
  keepCleanAnswer,
  tempFolder,
  writeKeepFamily,
} from "./helpers/keep-clean-fake";

const root = tempFolder();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEPT = "NotRun: out-of-scope: use of an OutStream that was never created";
/** A kept row of 8+ literal words, so a reworded text of it is a near miss. */
const NEAR_ROW = "page-no-record-onopenpage";
const REWORDED =
  "NotRun: out-of-scope: a page opened without a record whose OnOpenPage, as the runner now explains, left Rec where its view has no row";
const CASES = [
  { entry: "stream-never-created", name: "Codeunit51001.Cell" },
  { entry: "stream-never-created", name: "Codeunit51002.Cell" },
];
const FAMILY = { family: "fam", dir: writeKeepFamily(join(root, "fam"), CASES), cases: CASES };
const refused = (name: string, message: string): FakeRow => ({
  name,
  status: "error",
  notRun: true,
  message,
});

type Ask = { which: "first" | "second" | "fresh" | "control"; req: Record<string, unknown> };
/** The main app's rows: every case ran and passed, so only `fam` is measured. */
const MAIN_ROWS: readonly FakeRow[] = SERVE_CASES.map(([, name]) => ({ name, status: "pass" }));
/** `raw`: this one line in place of the rows and the summary. */
type Answer = ReturnType<typeof keepCleanAnswer> & { exit?: "before" | "after"; raw?: string };
interface Setup {
  /** The rows `serve-keep-reasons` read, and what the copies answer unless `copy` is given. */
  readonly rows?: readonly FakeRow[];
  readonly copy?: readonly FakeRow[];
  readonly read?: (
    which: Ask["which"],
    entry: string,
    kv: Record<string, string>,
  ) => Record<string, string>;
  readonly edit?: (which: Ask["which"], a: Answer) => Answer;
  readonly control?: readonly EntryRun[];
  readonly cases?: readonly { entry: string; name: string }[];
  readonly evidence?: string;
  readonly main?: readonly FakeRow[];
  /** A second family after `fam`, whose folder may not exist. */
  readonly other?: { readonly dir: string; readonly rows: readonly FakeRow[] };
}

let runs = 0;
async function measure(s: Setup = {}) {
  const rows = s.rows ?? CASES.map((c) => refused(c.name, KEPT));
  const asks: Ask[] = [];
  let daemons = 0;
  const serveSpawn: ServerSpawnFn = () => {
    daemons += 1;
    const queue: (string | null)[] = ['{"ready":true}'];
    let wake: (() => void) | undefined;
    const push = (l: string | null) => {
      queue.push(l);
      wake?.();
    };
    let exited: () => void = () => {};
    const exit = new Promise<void>((r) => {
      exited = r;
    });
    return {
      write: (line) => {
        const req = JSON.parse(line) as Record<string, unknown>;
        if (req.command !== "runTests") {
          push('{"status":"shutting down"}');
          exited();
          return;
        }
        const kind = entriesOf(req)[0]?.id[0];
        // A round is two daemons: the kept one (both requests), then the fresh one (the second request, the control).
        const which =
          kind === "c"
            ? "first"
            : kind === "k"
              ? "control"
              : daemons % 2 === 1
                ? "second"
                : "fresh";
        asks.push({ which, req });
        const def: Answer = keepCleanAnswer(
          req,
          s.copy ?? rows,
          (e, kv) => s.read?.(which, e, kv) ?? kv,
        );
        const a = s.edit?.(which, def) ?? def;
        if (a.raw !== undefined) push(a.raw);
        else if (a.exit !== "before") {
          for (const t of a.tests) push(JSON.stringify({ type: "test", ...t }));
          push(JSON.stringify({ type: "summary", ...a.summary }));
        }
        if (a.exit !== undefined) {
          push(null);
          exited();
        }
      },
      stdout: {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const next = queue.shift();
            if (next === null) return;
            if (next === undefined)
              await new Promise<void>((r) => {
                wake = r;
              });
            else yield new TextEncoder().encode(`${next}\n`);
          }
        },
      },
      stderr: { async *[Symbol.asyncIterator]() {} },
      kill: () => {
        push(null);
        exited();
      },
      wait: () => exit,
    };
  };
  const cases = s.cases ?? CASES;
  const fact = await keepCleanFact(
    {
      alRunnerPath: "/fake/alrunner",
      expectedVersion: "x",
      packagesDir: "/fake/deps",
      bcVersion: "28.0",
      keepApps: [
        { ...FAMILY, cases },
        ...(s.other !== undefined ? [{ family: "other", dir: s.other.dir, cases: CASES }] : []),
      ],
      serveSpawn,
      ...(s.evidence !== undefined ? { keepCleanEvidence: s.evidence } : {}),
    },
    join(root, `run${runs++}`),
    new Map([
      ...(s.main ?? MAIN_ROWS).map((r) => [keepKey("main", r.name), r] as const),
      ...rows.map((r) => [keepKey("fam", r.name), r] as const),
      ...(s.other?.rows ?? []).map((r) => [keepKey("other", r.name), r] as const),
    ]),
    s.control ?? controlRuns(),
  );
  return { fact, asks, gate: classifyLegC([fact], [], 1), line: fact.notes?.[0] ?? "" };
}

describe("R1389 part A: what a kept refusal leaves behind", () => {
  test("a clean build: matches, and the text says how many cells were measured and for how many rows", async () => {
    const { fact, gate, asks } = await measure();
    expect(fact.verdict).toBe("matches");
    expect(fact.measured).toMatch(/^2 refused cells, standing for 1 of \d+ keep rows/);
    expect(fact.measured).toContain("not measured: did not refuse: main http (50670)");
    expect(gate.outcome).toBe("pass");
    expect(asks.map((a) => a.which)).toEqual(["first", "second", "fresh", "control"]);
  });

  test("a cell that shows no write in its own entry proves nothing: unmeasurable", async () => {
    const { fact } = await measure({
      read: (w, e, kv) => (w === "control" && e === "k1" ? { ...kv, appSI: "0" } : kv),
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("(51002): round 1: no sign that the cell wrote");
    expect(fact.measured).not.toContain("(51001): round");
  });

  test("an app serve-keep-reasons read no row of: unmeasurable; one missing row is listed apart", async () => {
    const none = await measure({ main: [] });
    expect(none.fact.verdict).toBe("unmeasurable");
    expect(none.fact.measured).toContain("main: serve-keep-reasons read no row of this app");
    const one = await measure({ rows: [refused("Codeunit51001.Cell", KEPT)] });
    expect(one.fact.verdict).toBe("matches");
    expect(one.fact.measured).toContain("gave no row: fam stream-never-created (51002)");
    expect(one.fact.measured).not.toMatch(/did not refuse: [^;]*\(51002\)/);
  });

  test("a reader row that is no plain fail is no clean reading", async () => {
    const change = (which: Ask["which"], more: Record<string, unknown>) =>
      measure({
        edit: (w, a) =>
          w === which
            ? { ...a, tests: a.tests.map((t) => (t.status === "fail" ? { ...t, ...more } : t)) }
            : a,
      });
    const after = { ranAfterRefused: { reason: "x" } };
    expect((await change("second", after)).fact.verdict).toBe("unclean");
    expect((await change("fresh", after)).fact.verdict).toBe("unmeasurable");
    expect((await change("second", { status: "error" })).fact.verdict).toBe("unmeasurable");
  });

  test("two rows for one reader are no reading, also when the first is clean", async () => {
    const { fact } = await measure({
      edit: (w, a) => (w === "second" ? { ...a, tests: [...a.tests, ...a.tests] } : a),
    });
    expect(fact.verdict).toBe("unmeasurable");
  });

  test("a bad reader row, or a bad reference, does not hide the leak the row shows", async () => {
    const read: Setup["read"] = (w, e, kv) =>
      w === "second" && e === "s1" ? { ...kv, rows: "1" } : kv;
    const twice = (w: Ask["which"]) => (which: Ask["which"], a: Answer) =>
      which === w ? { ...a, tests: [...a.tests, ...a.tests] } : a;
    const asError = (w: Ask["which"], a: Answer) =>
      w === "second" ? { ...a, tests: a.tests.map((t) => ({ ...t, status: "error" })) } : a;
    for (const edit of [twice("second"), twice("fresh"), asError]) {
      const { fact } = await measure({ read, edit });
      expect(fact.verdict).toBe("unclean");
      expect(fact.measured).toContain("(51002): round 1, request 2: rows=1");
    }
  });

  test("a later request that fails does not hide the leak an earlier one showed", async () => {
    for (const bad of ["second", "fresh", "control"] as const) {
      const { fact } = await measure({
        read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, rows: "1" } : kv),
        edit: (w, a) => (w === bad ? { ...a, raw: JSON.stringify({ error: "no" }) } : a),
      });
      expect(fact.verdict, bad).toBe("unclean");
      expect(fact.measured, bad).toContain("(51001): round 1, right after it: rows=1");
    }
  });

  test("a failed control is unmeasurable; a panic in its answer is unclean", async () => {
    const control = (more: Partial<Answer>) =>
      measure({ edit: (w, a) => (w === "control" ? { ...a, ...more } : a) });
    const failed = await control({ raw: JSON.stringify({ error: "no" }) });
    expect(failed.fact.verdict).toBe("unmeasurable");
    expect((await control({ summary: { note: "thread panicked" } })).fact.verdict).toBe("unclean");
  });

  test("a case that names no single test makes this fact unmeasurable, and throws nothing", async () => {
    const { fact } = await measure({ cases: [{ entry: "x", name: "Codeunit51001." }] });
    expect(fact.verdict).toBe("unmeasurable");
  });

  test("a fresh daemon that is dirty itself is no leak of the cell", async () => {
    const { fact } = await measure({
      read: (w, _e, kv) => (w === "fresh" ? { ...kv, rows: "1" } : kv),
    });
    expect(fact.measured).toContain("the fresh daemon itself reads rows=1");
    expect(fact.verdict).toBe("unmeasurable");
  });

  test("an app whose copy cannot be made does not hide another app's leak", async () => {
    const { fact } = await measure({
      other: { dir: join(root, "no-such-app"), rows: CASES.map((c) => refused(c.name, KEPT)) },
      read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, rows: "1" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain("rows=1");
    expect(fact.measured).toContain("other: round 1: the copy could not be made");
  });

  test("raw rows that cannot be written do not lose the reading", async () => {
    const { fact } = await measure({
      evidence: join(root, "no-such-folder", "x.json"),
      read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, rows: "1" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain("the raw rows could not be kept");
  });

  test("red 1: a row left behind that only request 2 sees: unclean, gate-fail", async () => {
    const { fact, gate } = await measure({
      read: (w, e, kv) => (w === "second" && e === "s1" ? { ...kv, rows: "1" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain("(51002): round 1, request 2: rows=1");
    expect(fact.measured).not.toContain("(51001): round");
    expect(gate.outcome).toBe("gate-fail");
  });

  test("red 2: only the reader right after the cell sees it: unclean, naming that cell", async () => {
    const { fact } = await measure({
      read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, rows: "1" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain(
      "fam stream-never-created (51001): round 1, right after it: rows=1",
    );
    expect(fact.measured).not.toContain("request 2");
  });

  test("red 4: readers with no line are never clean", async () => {
    const { fact, gate } = await measure({ read: () => ({}) });
    expect(fact.verdict).toBe("unmeasurable");
    expect(gate.outcome).toBe("infra-fail");
  });

  test("red 4: one channel missing is enough", async () => {
    const { fact } = await measure({
      read: (_w, _e, { seq: _, ...kv }) => kv,
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("seq not reported");
  });

  test("red 5: request 2 does not report engineKept", async () => {
    const { fact } = await measure({
      edit: (w, a) => (w === "second" ? { ...a, summary: {} } : a),
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("engineKept");
  });

  test("red 6: the daemon dies after request 2, or during it: unclean", async () => {
    for (const exit of ["after", "before"] as const) {
      const { fact } = await measure({ edit: (w, a) => (w === "second" ? { ...a, exit } : a) });
      expect(fact.verdict, exit).toBe("unclean");
      expect(fact.measured, exit).toContain("the daemon died");
    }
  });

  test("red 6: a panic text in the answer: unclean", async () => {
    const { fact } = await measure({
      edit: (w, a) =>
        w === "second" ? { ...a, summary: { ...a.summary, note: "thread panicked" } } : a,
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain("panic");
    const error = await measure({
      edit: (w, a) =>
        w === "first" ? { ...a, raw: JSON.stringify({ error: "thread panicked" }) } : a,
    });
    expect(error.fact.verdict).toBe("unclean");
  });

  test("red 7: a live channel of the control reads its default: unmeasurable", async () => {
    const { fact } = await measure({
      control: controlRuns((r) => ({
        ...r,
        ...(typeof r.message === "string"
          ? { message: r.message.replace("global=9", "global=0") }
          : {}),
      })),
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("entry-no-cross-codeunit-global");
  });

  test("red 7 and 20: the writer's own check fails: unmeasurable, showing its message", async () => {
    const { fact } = await measure({
      control: controlRuns((r) =>
        String(r.name).endsWith("B_Writer")
          ? { ...r, status: "fail", message: "P442-WRITER-DEAD missing: rows" }
          : r,
      ),
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("P442-WRITER-DEAD missing: rows");
  });

  test("red 10: unclean fails the gate, and the fact is no warn fact", async () => {
    expect(V3_WARN_FACTS).not.toContain(KEEP_CLEAN_FACT);
    const gate = classifyLegC([{ fact: KEEP_CLEAN_FACT, verdict: "unclean" }], [], 1);
    expect(gate.outcome).toBe("gate-fail");
    expect(gate.lines[0]).toContain("tell the orchestrator");
  });

  test("red 12: a cell that passes is listed, and the fact still matches", async () => {
    const { fact } = await measure({
      rows: [refused("Codeunit51001.Cell", KEPT), { name: "Codeunit51002.Cell", status: "pass" }],
    });
    expect(fact.verdict).toBe("matches");
    expect(fact.measured).toContain("fam stream-never-created (51002)");
    expect(fact.measured).toMatch(/^1 refused cells/);
  });

  test("no refused cell at all is unmeasurable, never matches", async () => {
    const { fact } = await measure({
      rows: CASES.map((c) => ({ name: c.name, status: "pass" })),
    });
    expect(fact.verdict).toBe("unmeasurable");
  });

  test("red 13: a reader that reads the cell's mutant resource: unclean, for the cached value and the fresh one", async () => {
    for (const key of ["selector", "fresh"]) {
      const { fact } = await measure({
        read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, [key]: "KEEP-c0" } : kv),
      });
      expect(fact.verdict, key).toBe("unclean");
      expect(fact.measured, key).toContain(`${key}=KEEP-c0, sent KEEP-r0`);
    }
  });

  test("red 15: a cell the original refused does not refuse in the copy: unmeasurable", async () => {
    const { fact } = await measure({
      copy: [refused("Codeunit51001.Cell", KEPT), { name: "Codeunit51002.Cell", status: "pass" }],
    });
    expect(fact.verdict).toBe("unmeasurable");
    expect(fact.measured).toContain("not in the copy: pass");
  });

  test("red 17: a global variable left behind: unclean", async () => {
    const { fact } = await measure({
      read: (w, e, kv) => (w === "first" && e === "r1" ? { ...kv, global: "9" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(fact.measured).toContain("global=9");
  });

  test("the work date: the written date is a leak, another day (midnight) is not", async () => {
    const on = async (workdate: string) =>
      (await measure({ read: (w, _e, kv) => (w === "second" ? { ...kv, workdate } : kv) })).fact
        .verdict;
    expect(await on("2031-01-01")).toBe("unclean");
    expect(await on("2026-12-15")).toBe("matches");
  });

  test("a leak wins over a missing reading", async () => {
    const { fact } = await measure({
      read: (w, e, kv) => (w === "first" && e === "r0" ? { ...kv, rows: "1" } : kv),
      edit: (w, a) => (w === "second" ? { ...a, summary: {} } : a),
    });
    expect(fact.verdict).toBe("unclean");
  });
});

describe("R1389: the copies and the requests", () => {
  const cells: KeepCell[] = [
    ["51001", "Cell", "full"],
    ["50673", "Never", "none"],
  ].map(([codeunit, method, writes]) => ({
    entry: "e",
    codeunit: codeunit ?? "",
    method: method ?? "",
    writes: writes as KeepCell["writes"],
    original: KEPT,
    unkept: false,
  }));

  test("red 18, 19: each reader is its own cell's, every request selects only, every entry has its own resource", () => {
    const one = keepCleanRequest(1, "dir", cells);
    const two = keepCleanRequest(2, "dir", cells);
    expect(one.runSelectedOnly).toBe(true);
    expect(two.runSelectedOnly).toBe(true);
    expect(entriesOf(one).map((e) => [e.test, e.excludeTests])).toEqual([
      ["Codeunit51001.", ["Codeunit51001.ZZ_P749Reader"]],
      ["Codeunit51001.ZZ_P749Reader", undefined],
      ["Codeunit50673.", ["Codeunit50673.ZZ_P749Reader"]],
      ["Codeunit50462.ZZ_P749Reader", undefined],
    ]);
    expect(entriesOf(two).map((e) => e.test)).toEqual([
      "Codeunit51001.ZZ_P749Reader",
      "Codeunit50462.ZZ_P749Reader",
    ]);
    const sent = [...entriesOf(one), ...entriesOf(two)].map((e) => JSON.stringify(e.resources));
    expect(new Set(sent).size).toBe(6);
  });

  test("red 19: in every codeunit of the main app the reader is the last test, and the cell writes first", () => {
    const main = SERVE_CASES.map(([entry, name]): KeepCell => {
      const [codeunit = "", method = ""] = name.replace("Codeunit", "").split(".");
      return {
        entry,
        codeunit,
        method,
        writes: codeunit === "50673" ? "none" : "full",
        original: KEPT,
        unkept: false,
      };
    });
    const al = keepCleanAl("main", SERVE_TESTS_AL, main);
    for (const c of main) {
      const start = al.search(new RegExp(`^codeunit ${c.codeunit} "`, "m"));
      const block = al.slice(start, al.indexOf("\n}", start));
      if (c.writes === "none") {
        expect(block).not.toContain("P749");
        continue;
      }
      const tests = [...block.matchAll(/\[Test\][\s\S]*?procedure (\w+)\(/g)].map((m) => m[1]);
      expect(tests.at(-1), c.codeunit).toBe("ZZ_P749Reader");
      expect(block, c.codeunit).toContain("local procedure P749Write()");
      const body = block.slice(block.indexOf(`procedure ${c.method}()`));
      expect(body, c.codeunit).toMatch(/^[^;]*(?:;[^;]*)*?\n {4}begin\n {8}P749Write\(\);\n/);
    }
    expect(al).toContain('codeunit 50462 "P749 Reader Alone"');
  });

  test("a cell without the language write keeps every other write", () => {
    const of = (writes: KeepCell["writes"]) =>
      keepCleanAl(
        "fam",
        readFileSync(join(FAMILY.dir, "src", "Cells.al"), "utf8"),
        cells.slice(0, 1).map((c) => ({ ...c, writes })),
      );
    expect(of("full")).toContain("GlobalLanguage(1030);");
    expect(of("nolang")).toBe(of("full").replace(/ *GlobalLanguage\(1030\);\n/, ""));
  });

  test("a case whose test is not in the app is refused by name", () => {
    expect(() => keepCleanAl("fam", 'codeunit 1 "x"\n{\n}\n', cells.slice(0, 1))).toThrow(
      "fam holds no test Codeunit51001.Cell",
    );
  });
});

describe("R1389 part B: an unkept cell is measured, and the gate says what to add", () => {
  const NEAR_CASE = { entry: NEAR_ROW, name: "Codeunit51001.Cell" };
  const reworded = (tail = ""): string => `${REWORDED}${tail}`;
  const setup = (text: string, more: Setup = {}): Setup => ({
    cases: [NEAR_CASE],
    rows: [refused(NEAR_CASE.name, text)],
    ...more,
  });

  test("red 11: reworded and clean, three rounds: the line is printed, and unkept still fails the gate", async () => {
    const evidence = join(root, "evidence.json");
    const { fact, line, asks } = await measure(setup(reworded(), { evidence }));
    expect(fact.verdict).toBe("matches");
    expect(line).toContain(`measured clean: add this wording to row ${NEAR_ROW}`);
    expect(line).not.toContain("not measured clean");
    expect(line).toContain(reworded());
    expect(line).toContain("evidence: serve-keep-clean.json");
    expect(existsSync(evidence)).toBe(true);
    expect(asks.length).toBe(4 * KEEP_ADD_ROUNDS);
    const gate = classifyLegC(
      [{ fact: "serve-keep-reasons", verdict: "unkept", measured: "x" }, fact],
      [],
      2,
    );
    expect(gate.outcome).toBe("gate-fail");
    expect(gate.lines).toContain(line);
  });

  test("red 3: reworded, and the reader differs: no such line", async () => {
    const { line } = await measure(
      setup(reworded(), { read: (w, _e, kv) => (w === "second" ? { ...kv, rows: "1" } : kv) }),
    );
    expect(line).toContain("not measured clean: ");
    expect(line).toContain("rows=1");
  });

  test("a leak seen at ANOTHER cell's reader blocks the line too: the cells share one daemon", async () => {
    const { line, fact } = await measure({
      cases: [NEAR_CASE, { entry: "stream-never-created", name: "Codeunit51002.Cell" }],
      rows: [refused(NEAR_CASE.name, reworded()), refused("Codeunit51002.Cell", KEPT)],
      read: (w, e, kv) => (w === "first" && e === "r1" ? { ...kv, selector: "KEEP-c0" } : kv),
    });
    expect(fact.verdict).toBe("unclean");
    expect(line).toContain("not measured clean: ");
  });

  test("another cell's reader that is no reading blocks the line: it may have hidden this cell's leak", async () => {
    const { line } = await measure({
      cases: [NEAR_CASE, { entry: "stream-never-created", name: "Codeunit51002.Cell" }],
      rows: [refused(NEAR_CASE.name, reworded()), refused("Codeunit51002.Cell", KEPT)],
      edit: (w, a) =>
        w === "second"
          ? { ...a, tests: a.tests.map((t) => (t.entry === "s1" ? { ...t, status: "pass" } : t)) }
          : a,
    });
    expect(line).toContain("not measured clean: ");
  });

  test("red 3: a leak in the third round only is enough", async () => {
    let second = 0;
    const { line } = await measure(
      setup(reworded(), {
        read: (w, _e, kv) =>
          w === "second" && ++second === KEEP_ADD_ROUNDS ? { ...kv, rows: "1" } : kv,
      }),
    );
    expect(line).toContain("not measured clean: round 3");
  });

  test("red 8: a near miss of another row", async () => {
    const { line } = await measure({
      cases: [{ entry: "stream-never-created", name: NEAR_CASE.name }],
      rows: [refused(NEAR_CASE.name, reworded())],
    });
    expect(line).toContain(`not measured clean: its nearest keep row is ${NEAR_ROW}`);
  });

  test("red 9: an unsafe word, or a second refusal", async () => {
    const { line } = await measure(setup(reworded(" after the time limit was reached")));
    expect(line).toContain("not measured clean: it holds an unsafe word (time limit)");
    const two = await measure(setup(reworded(" NotRun: out-of-scope: another")));
    expect(two.line).toContain("not measured clean: it holds a second refusal");
  });

  test("red 14: the copy refuses with another text: no such line", async () => {
    const { line, fact } = await measure(
      setup(reworded(), { copy: [refused(NEAR_CASE.name, reworded(" here"))] }),
    );
    expect(line).toContain("not measured clean: round 1: the copy refuses with another text");
    expect(fact.verdict).toBe("unmeasurable");
  });

  test("a dead control: no such line", async () => {
    const { line } = await measure(setup(reworded(), { control: [] }));
    expect(line).toContain("not measured clean: PR-442's control is dead");
  });
});
