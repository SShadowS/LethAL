#!/usr/bin/env bun
/**
 * PR-617: the regression sweep. Re-run every generated family that has a stored BC join on al-runner `current`, and
 * compare each cell with BOTH the stored BC answer and the al-runner answer recorded when it was measured.
 *
 *   bash scripts/heavy-slot.sh --wait --peak 1 other \
 *     bun scripts/family-sweep.ts --out <dir> [--coord /coord/handoff] [--bin <al-runner>] [--family <name> ...]
 *
 * Run it again on every `current` move. For each family in SWEEP_JOINS it:
 *  1. reads the stored `joined.tsv` (id, cell, class, depends, v3 answer, BC answer);
 *  2. checks each stored id still names the same cell (`type method state`); a cell that changed since is reported
 *     as `cell changed` and not compared;
 *  3. runs the family on al-runner (`refusal-family.ts --family X --json`), joins the new answers with the stored BC
 *     answers through `joinCells` (the same classes `--join` gives), and
 *  4. sorts each cell with `classifyMove`.
 * Output: `<out>/moves.tsv` (every cell that moved), `<out>/summary.tsv` (per family: before vs now), and per family
 * `<out>/<family>/{v3.json,joined.now.tsv,run.log}`. A family whose run or join fails is named in the summary, never
 * dropped. PR-417's culture rule: a cell that depends on locale or time zone carries `locale`/`tz` in moves.tsv; such a
 * cell's BC answer is Linux BC data, filed upstream only if Windows BC agrees.
 *
 * PR-618: `--baseline <dir>` takes `before` from another sweep's `<dir>/<family>/joined.now.tsv` instead of the stored
 * join, so a candidate build is compared with the pin per cell (`al-runner-v3-update.ts` runs the pin, then the
 * candidate against it, and logs `sweepReportLines`). BC's answer is the stored one in both runs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BASE_ID,
  type Cell,
  type CellResult,
  FAMILIES,
  type Family,
  NOT_RUN,
  READ_TEST,
  SET_TEST,
  joinCells,
  parseBcTsv,
} from "./refusal-family.ts";

/**
 * Each family's stored BC join, relative to the coord handoff root: the measurement the family was filed on (its
 * `bcMeasured` task), or for PR-531's families measured on LethAL's own path, that path's default-mode join.
 * Families with no BC answer anywhere are not listed (`unsweptFamilies` names them).
 */
export const SWEEP_JOINS: readonly { readonly family: string; readonly join: string }[] = [
  {
    family: "untouched-handle",
    join: "PR-531/lethal-path/untouched-handle/joined.current.client.tsv",
  },
  {
    family: "permission-denial",
    join: "PR-531/lethal-path/permission-denial/joined.current.client.tsv",
  },
  { family: "no-client", join: "PR-531/lethal-path/no-client/joined.current.client.tsv" },
  { family: "get-url", join: "PR-531/lethal-path/get-url/joined.current.client.tsv" },
  {
    family: "table-connection",
    join: "PR-531/lethal-path/table-connection/joined.current.client.tsv",
  },
  {
    family: "pubapp-flowfield",
    join: "PR-531/lethal-path/pubapp-flowfield/joined.current.client.tsv",
  },
  { family: "format-evaluate", join: "PR-63/joined.tsv" },
  { family: "t9-refusals", join: "PR-531/lethal-path/t9-refusals/joined.current.client.tsv" },
  { family: "record-filters", join: "PR-83/joined.tsv" },
  { family: "dates-formulas", join: "PR-86/joined.tsv" },
  { family: "json-text", join: "PR-87/joined.tsv" },
  { family: "t10-refusals", join: "PR-531/lethal-path/t10-refusals/joined.current.client.tsv" },
  { family: "t12-refusals", join: "PR-531/lethal-path/t12-refusals/joined.current.client.tsv" },
  { family: "x2-refusals", join: "PR-531/lethal-path/x2-refusals/joined.current.client.tsv" },
  { family: "x3-refusals", join: "PR-531/lethal-path/x3-refusals/joined.current.client.tsv" },
  { family: "y2-xml", join: "PR-531/lethal-path/y2-xml/joined.current.client.tsv" },
  { family: "format-region", join: "PR-373/joined.tsv" },
  { family: "fieldref-convert", join: "PR-374/fieldref-convert/joined.tsv" },
  { family: "language-region", join: "PR-374/language-region/joined.tsv" },
  { family: "zip-blob", join: "PR-375/joined.tsv" },
  { family: "errors-temp", join: "PR-487/joined.tsv" },
  { family: "numbers-text", join: "PR-488/joined.tsv" },
  { family: "io-streams", join: "PR-489/joined.tsv" },
  { family: "errors-temp-2", join: "PR-500/errors-temp-2/joined.tsv" },
  { family: "io-streams-2", join: "PR-500/io-streams-2/joined.tsv" },
  { family: "queries", join: "PR-523/queries/joined.tsv" },
  { family: "report-items", join: "PR-523/report-items/joined.tsv" },
  { family: "events-binding", join: "PR-524/events-binding/joined.tsv" },
  { family: "interfaces-collections", join: "PR-524/interfaces-collections/joined.tsv" },
  { family: "transactions", join: "PR-526/transactions/joined.tsv" },
  { family: "record-ops", join: "PR-527/record-ops/joined.tsv" },
  { family: "value-semantics", join: "PR-529/value-semantics/joined.tsv" },
  { family: "test-framework", join: "PR-530/test-framework/joined.v3.tsv" },
  { family: "followups-1130", join: "PR-548/followups/joined.tsv" },
  // PR-638: all 142 cells (PR-608's 127 BC rows plus the 15 NodeXPath ones)
  { family: "xml-dom", join: "PR-638/joined-xml-dom.tsv" },
  { family: "hash-guid-recordid", join: "PR-609/joined.tsv" },
  { family: "enums-options", join: "PR-610/joined.tsv" },
  { family: "captions-languages", join: "PR-611/joined.tsv" },
  { family: "code-keys", join: "PR-612/joined.tsv" },
  { family: "date-keys", join: "PR-616/joined.tsv" },
  { family: "record-views", join: "PR-637/joined.tsv" },
  { family: "isolated-storage", join: "PR-638/joined-isolated-storage.tsv" },
  { family: "array-len", join: "PR-638/joined-array-len.tsv" },
  // PR-652: BC route A (LethAL's own per-method path on bc2), the one the result counts
  { family: "notices-write-tx", join: "PR-652/joined-routeA.tsv" },
  // PR-654: BC route B (bcdev_test_run on bc2): route A's non-GUI session refuses every page, so B measures the Pg group
  { family: "log-page-xmltext", join: "PR-654/joined-routeB.tsv" },
  // PR-655: BC route A, the one the result counts (route B agrees on every Mod cell)
  { family: "module-env", join: "PR-655/joined-routeA.tsv" },
  // PR-660: BC route B, the only route that runs the Px cells; route A equals it on every other cell
  { family: "assumptions-9625", join: "PR-660/joined-routeB.tsv" },
  // PR-687: bcdev_test_run on bc1 (67 of 67 equal)
  { family: "flowfields", join: "PR-687/joined.tsv" },
  // PR-690: bcdev_test_run on bc1 (79 of 79 equal)
  { family: "field-validation", join: "PR-690/joined.tsv" },
];

/** The families SWEEP_JOINS does not list (no stored BC answer): named in the summary so a gap is never silent. */
export function unsweptFamilies(): string[] {
  const listed = new Set(SWEEP_JOINS.map((j) => j.family));
  return Object.keys(FAMILIES).filter((n) => !listed.has(n));
}

export interface StoredRow {
  readonly id: number;
  readonly desc: string;
  readonly cls: string;
  readonly v3: string;
  readonly bc: string;
}

/** A stored `joined.tsv` (joinTsv's shape: id, cell, class, depends, v3, bc). A malformed line throws by number. */
export function parseStoredJoin(text: string): StoredRow[] {
  return text.split(/\r?\n/).flatMap((line, i) => {
    if (line.trim() === "") return [];
    const f = line.split("\t");
    const id = Number(f[0]);
    if (f.length !== 6 || !Number.isInteger(id) || id <= BASE_ID)
      throw new Error(`family-sweep: stored join line ${i + 1} is not id/cell/class/depends/v3/bc`);
    return [{ id, desc: f[1] ?? "", cls: f[2] ?? "", v3: f[4] ?? "", bc: f[5] ?? "" }];
  });
}

export const cellDesc = (c: Pick<Cell, "type" | "method" | "state">): string =>
  `${c.type} ${c.method} ${c.state}`.trim();

/** `say`'s inverse: `pass`, or `<outcome>: <JSON string>`. */
export function parseSay(s: string): { outcome: string; message: string } {
  if (s === "pass") return { outcome: "pass", message: "" };
  const at = s.indexOf(": ");
  if (at < 0) throw new Error(`family-sweep: cannot read the answer ${s.slice(0, 80)}`);
  return { outcome: s.slice(0, at), message: JSON.parse(s.slice(at + 2)) as string };
}

const tab = (m: string): string => m.replace(/[\t\r\n]+/g, " ");
const SETTER_FAIL = `${SET_TEST} did not pass: `;
const SETTER_NOT_RUN = `${SET_TEST} not run: `;

/** The stored BC column back as BC tsv lines for `parseBcTsv`; a two-test cell gets its setter row back. */
export function bcTsvLine(row: StoredRow, cell: Cell): string[] {
  const a = parseSay(row.bc);
  if (cell.reader === undefined) return [`${row.id}\t${a.outcome}\t${tab(a.message)}`];
  for (const [prefix, outcome] of [
    [SETTER_FAIL, "fail"],
    [SETTER_NOT_RUN, NOT_RUN],
  ] as const)
    if (a.message.startsWith(prefix))
      return [
        `${row.id}.${SET_TEST}\t${outcome}\t${tab(a.message.slice(prefix.length))}`,
        `${row.id}.${READ_TEST}\tpass\t`,
      ];
  return [
    `${row.id}.${SET_TEST}\tpass\t`,
    `${row.id}.${READ_TEST}\t${a.outcome}\t${tab(a.message)}`,
  ];
}

export type Move =
  | "fixed"
  | "regressed"
  | "newly refused"
  | "newly answered"
  | "changed, still wrong"
  | "refusal changed"
  | "unchanged"
  | "no BC answer";

const NO_ANSWER: ReadonlySet<string> = new Set(["v3 refused", "v3 not run"]);
const NO_BC: ReadonlySet<string> = new Set(["bc not run", "bc codeunit failed"]);

/**
 * One cell's move, from the stored join's class and al-runner answer to the new ones (BC's answer is the same on both
 * sides). "fixed": now equal, was not. "regressed": was equal, now answers differently. "newly refused": now refused or
 * not run, was answered. "newly answered": was refused, now answers but differs (were it equal, it is "fixed").
 * "changed, still wrong": differs before and after, with a different answer. A cell with no BC answer is not judged:
 * it is "no BC answer" only when al-runner's answer moved, else "unchanged".
 */
export function classifyMove(
  before: { readonly cls: string; readonly v3: string },
  now: { readonly cls: string; readonly v3: string },
): Move {
  if (NO_BC.has(before.cls) || NO_BC.has(now.cls))
    return before.v3 === now.v3 ? "unchanged" : "no BC answer";
  const [wasEqual, isEqual] = [before.cls === "equal", now.cls === "equal"];
  const [wasRefused, isRefused] = [NO_ANSWER.has(before.cls), NO_ANSWER.has(now.cls)];
  if (isEqual) return wasEqual ? "unchanged" : "fixed";
  if (isRefused)
    return wasRefused ? (before.v3 === now.v3 ? "unchanged" : "refusal changed") : "newly refused";
  if (wasEqual) return "regressed";
  if (wasRefused) return "newly answered";
  return before.v3 === now.v3 ? "unchanged" : "changed, still wrong";
}

export interface SweepRow {
  readonly id: number;
  readonly desc: string;
  readonly move: Move | "cell changed";
  readonly depends: string;
  readonly before: { readonly cls: string; readonly v3: string };
  readonly now?: { readonly cls: string; readonly v3: string };
  readonly bc: string;
}

/**
 * The pure part: a family's stored rows against its new al-runner results. A stored id outside the family, or whose cell
 * description no longer matches, is `cell changed` (not compared); every other stored cell is joined and classified.
 */
export function sweepFamily(
  family: Family,
  stored: readonly StoredRow[],
  results: readonly CellResult[],
): SweepRow[] {
  const cellAt = (id: number): Cell | undefined => family.cells[id - BASE_ID - 1];
  const same = stored.filter((r) => {
    const c = cellAt(r.id);
    return c !== undefined && cellDesc(c) === r.desc;
  });
  const sameIds = new Set(same.map((r) => r.id));
  const bc = parseBcTsv(
    same
      .flatMap((r) => {
        const c = cellAt(r.id);
        return c === undefined ? [] : bcTsvLine(r, c);
      })
      .join("\n"),
  );
  const joined = new Map(
    joinCells(
      results,
      bc,
      same.map((r) => r.id - BASE_ID - 1),
    ).map((j) => [j.id, j]),
  );
  return stored.map((r) => {
    const before = { cls: r.cls, v3: r.v3 };
    const j = joined.get(r.id);
    if (!sameIds.has(r.id) || j === undefined)
      return { id: r.id, desc: r.desc, move: "cell changed", depends: "", before, bc: r.bc };
    const now = { cls: j.cls, v3: j.v3 };
    return {
      id: r.id,
      desc: r.desc,
      move: classifyMove(before, now),
      depends: cellAt(r.id)?.depends ?? "",
      before,
      now,
      bc: r.bc,
    };
  });
}

/** Per family: equal before and now, and the count of each move. */
export function sweepCounts(rows: readonly SweepRow[]): {
  equalBefore: number;
  equalNow: number;
  moves: Record<string, number>;
} {
  const moves: Record<string, number> = {};
  for (const r of rows) moves[r.move] = (moves[r.move] ?? 0) + 1;
  return {
    equalBefore: rows.filter((r) => r.before.cls === "equal").length,
    equalNow: rows.filter((r) => r.now?.cls === "equal").length,
    moves,
  };
}

const SUMMARY_MOVES = [
  "fixed",
  "regressed",
  "newly refused",
  "newly answered",
  "changed, still wrong",
  "refusal changed",
  "no BC answer",
  "cell changed",
] as const;

/** R1602: a line of `sweepReportLines` (or the update's own "not run" line) that a person must read: every one but the counts. */
export const isLoudSweepLine = (line: string): boolean =>
  /^(?:REGRESSION \(|ANSWERED WRONGLY \(|FAMILY SWEEP FAILED)/.test(line);

/**
 * PR-618: the update's lines for a candidate swept against the pin (`--baseline`), from that run's summary.tsv and
 * moves.tsv. One count line; then a loud REGRESSION line naming each regressed cell (equal to BC on the pin, not on the
 * candidate), and a loud FAILED line per family that did not run. Report only: nothing here decides an update.
 * R1602: an ANSWERED WRONGLY line names each cell that the pin refused or did not run and the candidate answers, not
 * as BC does. For a verdict that is worse than a refusal, which leaves the test out and names it.
 */
export function sweepReportLines(
  summaryTsv: string,
  movesTsv: string,
  movesPath: string,
): string[] {
  const rows = (t: string) =>
    t
      .split(/\r?\n/)
      .slice(1)
      .filter((l) => l.trim() !== "")
      .map((l) => l.split("\t"));
  const fams = rows(summaryTsv).filter((f) => !(f[0] ?? "").startsWith("("));
  if (fams.length === 0)
    return [`FAMILY SWEEP FAILED: no family in the summary (moves: ${movesPath})`];
  const col = (name: string) => 5 + SUMMARY_MOVES.indexOf(name as (typeof SUMMARY_MOVES)[number]);
  const sum = (i: number) => fams.reduce((n, f) => n + (Number(f[i]) || 0), 0);
  const failed = fams.filter((f) => (f[13] ?? "") !== "");
  const moves = rows(movesTsv);
  const regressed = moves.filter((m) => m[3] === "regressed");
  const wrong = moves.filter((m) => m[3] === "newly answered");
  // A refused cell that now equals BC is "fixed", so the answered cells are those and the wrong ones.
  const right = moves.filter((m) => m[3] === "fixed" && NO_ANSWER.has(m[5] ?? ""));
  const named = (cells: readonly string[][]): string => {
    const byFamily = new Map<string, string[]>();
    for (const m of cells)
      byFamily.set(m[0] ?? "", [...(byFamily.get(m[0] ?? "") ?? []), m[1] ?? ""]);
    return [...byFamily].map(([f, ids]) => `${f} ${ids.join(",")}`).join("; ");
  };
  return [
    `family sweep, candidate against the pin: ${fams.length - failed.length} of ${fams.length} families, ${sum(2)} cells; equal to BC ${sum(3)} on the pin, ${sum(4)} on the candidate; fixed ${sum(col("fixed"))}, regressed ${sum(col("regressed"))}, newly refused ${sum(col("newly refused"))}, newly answered ${right.length + wrong.length}, of them wrong ${wrong.length} (moves: ${movesPath})`,
    ...(regressed.length > 0
      ? [
          `REGRESSION (family sweep): ${regressed.length} cell(s) equal to BC on the pin differ on the candidate: ${named(regressed)}. File it under the standing yes (moves: ${movesPath})`,
        ]
      : []),
    ...(wrong.length > 0
      ? [
          `ANSWERED WRONGLY (family sweep): ${wrong.length} cell(s) the pin refused or did not run are answered by the candidate, not as BC does: ${named(wrong)}. Compare the columns "v3 now" and "bc" of each. It is NOT a wrong answer when they differ only in the server's name or port, in how a line break is written, or in a last space (R1602): do not file those (moves: ${movesPath})`,
        ]
      : []),
    ...failed.map((f) => `FAMILY SWEEP FAILED for ${f[0]}: ${(f[13] ?? "").slice(0, 200)}`),
  ];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (k: string): string | undefined => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const out = opt("--out");
  if (out === undefined)
    throw new Error(
      "usage: family-sweep.ts --out <dir> [--coord <handoff root>] [--bin <al-runner>] [--baseline <sweep dir>] [--family <name> ...]",
    );
  const coord = opt("--coord") ?? "/coord/handoff";
  const bin = opt("--bin");
  const baseline = opt("--baseline");
  const only = args.flatMap((a, i) => (a === "--family" ? [args[i + 1] ?? ""] : []));
  for (const n of only)
    if (!SWEEP_JOINS.some((j) => j.family === n))
      throw new Error(`family-sweep: ${n} is not in SWEEP_JOINS`);
  const header = [
    "family",
    "join",
    "cells",
    "equal before",
    "equal now",
    ...SUMMARY_MOVES,
    "error",
  ];
  const summary: string[] = [header.join("\t")];
  const moved: string[] = [
    [
      "family",
      "id",
      "cell",
      "move",
      "depends",
      "class before",
      "class now",
      "v3 before",
      "v3 now",
      "bc",
    ].join("\t"),
  ];
  for (const { family: name, join: storedRel } of SWEEP_JOINS) {
    if (only.length > 0 && !only.includes(name)) continue;
    const rel =
      baseline !== undefined ? join(baseline, name, "joined.now.tsv") : join(coord, storedRel);
    const family = FAMILIES[name];
    const fail = (why: string) =>
      summary.push([name, rel, ...header.slice(2, -1).map(() => ""), why].join("\t"));
    if (family === undefined) {
      fail("not a listed family");
      continue;
    }
    const dir = join(out, name);
    mkdirSync(dir, { recursive: true });
    let stored: StoredRow[];
    try {
      stored = parseStoredJoin(readFileSync(rel, "utf8"));
    } catch (e) {
      fail(`stored join unreadable: ${(e as Error).message}`);
      continue;
    }
    const run = Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "refusal-family.ts"),
        "--family",
        name,
        "--out",
        join(dir, "app"),
        "--json",
        join(dir, "v3.json"),
        ...(bin !== undefined ? ["--bin", bin] : []),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    writeFileSync(join(dir, "run.log"), `${run.stdout.toString()}\n${run.stderr.toString()}`);
    let rows: SweepRow[];
    try {
      const results = JSON.parse(readFileSync(join(dir, "v3.json"), "utf8")) as CellResult[];
      rows = sweepFamily(family, stored, results);
    } catch (e) {
      fail(`run or join failed (exit ${run.exitCode}): ${(e as Error).message}`);
      continue;
    }
    // a `cell changed` row was not compared, so it is left out: a later `--baseline` run must not read it as an answer
    writeFileSync(
      join(dir, "joined.now.tsv"),
      `${rows
        .flatMap((r) =>
          r.now === undefined
            ? []
            : [[r.id, r.desc, r.now.cls, r.depends, r.now.v3, r.bc].join("\t")],
        )
        .join("\n")}\n`,
    );
    const c = sweepCounts(rows);
    summary.push(
      [
        name,
        rel,
        rows.length,
        c.equalBefore,
        c.equalNow,
        ...SUMMARY_MOVES.map((m) => c.moves[m] ?? 0),
        "",
      ].join("\t"),
    );
    for (const r of rows)
      if (r.move !== "unchanged")
        moved.push(
          [
            name,
            r.id,
            r.desc,
            r.move,
            r.depends,
            r.before.cls,
            r.now?.cls ?? "",
            r.before.v3,
            r.now?.v3 ?? "",
            r.bc,
          ]
            .map((v) => tab(String(v)))
            .join("\t"),
        );
    console.log(
      `${name}: ${rows.length} cells, equal ${c.equalBefore} -> ${c.equalNow}, ${JSON.stringify(c.moves)}`,
    );
  }
  if (only.length === 0)
    summary.push(["(no stored BC join)", unsweptFamilies().join(", ")].join("\t"));
  writeFileSync(join(out, "summary.tsv"), `${summary.join("\n")}\n`);
  writeFileSync(join(out, "moves.tsv"), `${moved.join("\n")}\n`);
  console.log(`summary: ${join(out, "summary.tsv")}; moved cells: ${join(out, "moves.tsv")}`);
}
