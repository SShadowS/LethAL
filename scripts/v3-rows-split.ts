#!/usr/bin/env bun
/**
 * R1488: where the test rows of an al-runner-v3 run went, from its own files. Read-only: the store is
 * opened immutable, so not even a `-shm` file appears beside a store that must stay as it is.
 *   bun scripts/v3-rows-split.ts <events.ndjson> [store.sqlite]
 * Exit 0: the split stands. 1: bad arguments or a file that cannot be read. 2: refused, the accounting
 * is missing, incomplete or unbalanced, so nothing is priced. 3: the reads differ from the store's rows
 * by more than the known causes explain. Only the net difference is seen: a gap and an equal surplus cancel out.
 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { V3_ROWS_BUCKETS as BUCKETS } from "../packages/runner/src/al-runner-v3-rows-ledger";
import type { V3RequestTimed, V3RowsAccounting } from "../packages/runner/src/backend";

type Counts = Record<(typeof BUCKETS)[number], number>;

export class RowsSplitError extends Error {
  constructor(
    readonly exitCode: 1 | 2 | 3,
    message: string,
    /** What was worked out before the refusal, so an exit 3 still shows the figures it refuses. */
    readonly soFar: readonly string[] = [],
  ) {
    super(message);
    this.name = "RowsSplitError";
  }
}

/** SQLITE_OPEN_READONLY | SQLITE_OPEN_URI. Bun's `{ readonly: true }` takes a `file:` name literally. */
const READONLY_URI = 0x41;

/** Opens a store without touching its folder. Immutable skips the WAL, so a WAL with content is refused. */
export function openImmutable(path: string): Database {
  if (!existsSync(path)) throw new RowsSplitError(1, `${path} does not exist`);
  const real = realpathSync(path); // the WAL sits beside the real file, not beside a link to it
  const wal = `${real}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0)
    throw new RowsSplitError(1, `${wal} has content that an immutable read would miss`);
  return new Database(`${pathToFileURL(real).href}?immutable=1`, READONLY_URI);
}

function readAccounting(eventsPath: string): {
  accounting: V3RowsAccounting;
  wallMs: Map<string, number>;
} {
  const found: V3RowsAccounting[] = [];
  const wallMs = new Map<string, number>();
  for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
    // The other events are most of a file of hundreds of MB: only these two kinds are parsed.
    if (!line.includes('"serve-rows-accounting"') && !line.includes('"serve-request-timed"'))
      continue;
    const e = JSON.parse(line) as { type: string } & Partial<V3RequestTimed>;
    if (e.type === "serve-rows-accounting") found.push(e as unknown as V3RowsAccounting);
    else if (
      e.type === "serve-request-timed" &&
      e.kind !== undefined &&
      typeof e.wallMs === "number"
    ) {
      // A kill pair is timed as `live`; the accounting counts its rows apart, by this same purpose.
      const pair = e.purpose === "kill-pair" || e.purpose === "kill-pair-batch";
      const kind = pair ? "pair" : e.kind;
      wallMs.set(kind, (wallMs.get(kind) ?? 0) + e.wallMs);
    }
  }
  const [accounting] = found;
  if (accounting === undefined)
    throw new RowsSplitError(2, "no serve-rows-accounting event: an older build, or no v3 session");
  if (found.length > 1)
    throw new RowsSplitError(2, `${found.length} serve-rows-accounting events, one expected`);
  if (!accounting.complete)
    throw new RowsSplitError(2, "complete: false, the session did not end normally");
  // Summed here too: a bucket this build does not know, or one the event lacks, would pass by the event's own flag.
  const bad = accounting.lines
    .filter((l) => !l.balanced || BUCKETS.reduce((n, b) => n + l[b], 0) !== l.answered)
    .map((l) => `${l.kind}/${l.source}`);
  if (!accounting.balanced || bad.length > 0)
    throw new RowsSplitError(2, `unbalanced: ${bad.join(", ") || "the event's own flag"}`);
  return { accounting, wallMs };
}

export function rowsSplit(eventsPath: string, storePath?: string): string[] {
  const { accounting, wallMs } = readAccounting(eventsPath);
  const total = accounting.lines.reduce((n, l) => n + l.answered, 0);
  if (total === 0) throw new RowsSplitError(2, "no rows answered, nothing to split");
  const out = [
    `rows answered ${total}, by kind/source (lane-s: an ESTIMATE, the kind's request wall x the bucket's share of its rows)`,
  ];
  const sum = Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Counts;
  for (const l of accounting.lines) {
    // Only daemon requests are timed: not a one-shot process, and not a window request.
    const wall = l.source === "daemon" ? wallMs.get(l.kind) : undefined;
    const rows = l.answered - l.window;
    const parts = BUCKETS.filter((b) => l[b] > 0).map((b) =>
      wall === undefined || b === "window"
        ? `${b} ${l[b]}`
        : `${b} ${l[b]} (~${((wall / 1000) * (l[b] / rows)).toFixed(0)} lane-s)`,
    );
    const time =
      wall === undefined
        ? "request wall not recorded"
        : `request wall ${(wall / 1000).toFixed(0)} s`;
    out.push(`  ${l.kind}/${l.source}: answered ${l.answered}, ${time}: ${parts.join(", ")}`);
    for (const b of BUCKETS) sum[b] += l[b];
  }
  const read = sum.readMutant + sum.readConfirm + sum.readRepro;
  const unread = BUCKETS.filter((b) => !b.startsWith("read") && sum[b] > 0);
  out.push(
    `read ${read} of ${total} (${((100 * read) / total).toFixed(1)} %); not read: ${unread.map((b) => `${b} ${sum[b]}`).join(", ") || "none"}`,
  );
  if (storePath !== undefined) compareWithStore(storePath, sum, out);
  return out;
}

/** The reads against the store: mutant rows carry a mutant code, confirmation rows do not. */
function compareWithStore(storePath: string, sum: Counts, out: string[]): void {
  const db = openImmutable(storePath);
  try {
    const count = (sql: string): number => (db.query(sql).get() as { n: number }).n;
    const runs = count("select count(*) n from runs");
    if (runs !== 1) throw new RowsSplitError(1, `the store holds ${runs} runs, one expected`);
    if (
      count(
        "select count(*) n from runs where backend = 'al-runner-v3' and finished_at is not null",
      ) !== 1
    )
      throw new RowsSplitError(1, "the store's run is not a finished al-runner-v3 run");
    const rows = "select count(*) n from test_results where mutant_row_id is not null and";
    const mutantRows = count(`${rows} mutant_code is not null`);
    const confirmRows = count(`${rows} mutant_code is null`);
    out.push(
      `store: mutant rows ${mutantRows} (read under a mutant ${sum.readMutant}, as a reproduction ${sum.readRepro}), confirmation rows ${confirmRows} (read as a confirmation ${sum.readConfirm})`,
    );
    if (sum.readConfirm !== confirmRows)
      throw new RowsSplitError(
        3,
        `read as a confirmation ${sum.readConfirm}, stored ${confirmRows}: no known cause explains a difference`,
        out,
      );
    // A mutant this run measured to an end without a normal verdict may have had rows read and not stored.
    const causes = db
      .query(
        `select verdict, count(*) n, sum(max(0, coalesce(json_array_length(covering_tests), 0) - coalesce(s.stored, 0))) c
         from mutants m
         left join (select mutant_row_id id, count(*) stored from test_results where mutant_code is not null group by 1) s on s.id = m.id
         where verdict in ('error', 'timeout-killed') and coalesce(carried, 0) = 0 group by verdict`,
      )
      .all() as { verdict: string; n: number; c: number }[];
    for (const c of causes)
      out.push(`  cause ${c.verdict}: ${c.n} mutants, up to ${c.c} covering reads not stored`);
    const bound = causes.reduce((n, c) => n + c.c, 0);
    // A kill's reproduction is stored with its mutant code too, as a second row of the killing test.
    const underMutant = sum.readMutant + sum.readRepro;
    const extra = underMutant - mutantRows;
    if (extra < 0 || extra > bound)
      throw new RowsSplitError(
        3,
        `read under a mutant ${underMutant} (reproductions included), stored ${mutantRows}: the causes do not explain a difference of ${extra} (at most ${bound})`,
        out,
      );
    if (extra > 0)
      out.push(`read but not stored: ${extra}, within the causes above (at most ${bound})`);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [events, store, ...rest] = process.argv.slice(2);
  if (events === undefined || rest.length > 0) {
    console.error("usage: bun scripts/v3-rows-split.ts <events.ndjson> [store.sqlite]");
    process.exit(1);
  }
  try {
    console.log(rowsSplit(events, store).join("\n"));
  } catch (e) {
    if (!(e instanceof RowsSplitError)) throw e;
    if (e.soFar.length > 0) console.log(e.soFar.join("\n"));
    console.error(`REFUSED: ${e.message}`);
    process.exit(e.exitCode);
  }
}
