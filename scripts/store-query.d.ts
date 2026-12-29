/**
 * Read-only queries over a LethAL results store (`lethal.sqlite`).
 *
 *   bun scripts/store-query.ts <lethal.sqlite> runs
 *   bun scripts/store-query.ts <lethal.sqlite> [--run latest|<id>] verdicts
 *   bun scripts/store-query.ts <lethal.sqlite> [--run latest|<id>] tests
 *
 * The database is opened `readonly`: `ResultsStore`'s constructor runs the schema and migrations,
 * which WRITE, so it is deliberately not used here.
 *
 * "LATEST RUN" (the default for `--run`) is defined once, in `latestRunId`: the highest `runs.id`
 * whose `finished_at` is set. `id` is AUTOINCREMENT, so highest is newest, and requiring
 * `finished_at` is the same rule `ResultsStore.priorSurvivorKeys` uses for "the latest finished
 * run" (store.ts), minus its per-project filter, since this tool sees the whole file. A newer
 * UNFINISHED run (crashed or still running) is not "latest"; it is named on stderr, and
 * `--run <id>` reads it.
 *
 *   runs      every run: id, start, finish, backend, coverage mode, mutant count, project
 *   verdicts  the run's mutant counts by verdict, then one line per mutant
 *   tests     the run's test results by test, with outcome counts
 */
import { Database } from "bun:sqlite";
export declare class StoreQueryError extends Error {
    constructor(message: string);
}
export declare function openReadonly(path: string): Database;
/** The ONE definition of "latest run": highest id with `finished_at` set. Throws when none. */
export declare function latestRunId(db: Database): {
    id: number;
    newerUnfinished: number[];
};
export declare function resolveRun(db: Database, run: string): number;
export declare function runsReport(db: Database): string;
export declare function verdictsReport(db: Database, runId: number): string;
export declare function testsReport(db: Database, runId: number): string;
//# sourceMappingURL=store-query.d.ts.map