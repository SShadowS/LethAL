/**
 * R1427: what a reader is told about a table trigger mutant that did not run, because no baseline test has a line in its table
 * (`unreachedTables` in selection.ts decides that). One home for the note, its tag, and the summary made from the rows.
 */
import type { MutantOutcome } from "./report";

/** At the END of the note, so the note starts with what it says. Readers look for it anywhere (`appendNote`). */
export const V3_UNREACHED_TABLE_TAG = "[v3-no-test-in-table]";

interface Row {
  readonly verdict: {
    readonly outcome: string;
    readonly runnerRow?: string;
    readonly coverage?: { readonly entries: readonly unknown[] };
  };
}

/** The note of every such mutant of a batch. Never "no test reaches it": a test that did not pass may go on to the table. */
export function unreachedTableNote(baseline: readonly Row[]): string {
  const green = baseline.filter((b) => b.verdict.outcome === "pass");
  const rest = baseline.filter((b) => b.verdict.outcome !== "pass");
  const refused = rest.filter((b) => b.verdict.runnerRow === "runner-refused").length;
  const failed = rest.filter((b) => b.verdict.outcome === "fail").length;
  const other = rest.length - refused - failed;
  const empty = green.filter((b) => b.verdict.coverage?.entries.length === 0).length;
  const parts = [
    `no passing test reached this table in this run: al-runner's line coverage has no line in it for any of the ${green.length} passing test(s), ${empty} of which ran nothing of the app`,
    ...(rest.length > 0
      ? [
          `${rest.length} baseline test(s) did not pass (${refused} refused, ${failed} failed, ${other} other): none had reached this table when it stopped, and what it would run after that is not known`,
        ]
      : []),
    "Code that runs at install is not measured; a mutant is not active there",
  ];
  return `${parts.join(". ")}. ${V3_UNREACHED_TABLE_TAG}`;
}

/** Is `m` one of them? By its verdict too: `record()` can turn such a row into an `error`. */
export const isUnreachedTable = (m: Pick<MutantOutcome, "verdict" | "failureNote">): boolean =>
  m.verdict === "no-coverage" && (m.failureNote ?? "").includes(V3_UNREACHED_TABLE_TAG);

/** The table it stands in, for counting and for a reader: a file can declare several. */
export const unreachedTableOf = (m: Pick<MutantOutcome, "file" | "codeunitName">): string =>
  `${m.codeunitName} (${m.file})`;

/** The summary line, from the recorded rows; `undefined` when there is none. */
export function unreachedTableLine(
  mutants: readonly Pick<MutantOutcome, "verdict" | "failureNote" | "file" | "codeunitName">[],
): string | undefined {
  const rows = mutants.filter(isUnreachedTable);
  if (rows.length === 0) return undefined;
  // One note per batch: the batches' baselines can differ.
  const notes = [
    ...new Set(rows.map((m) => (m.failureNote ?? "").replace(V3_UNREACHED_TABLE_TAG, "").trim())),
  ];
  return (
    `TABLES NO PASSING TEST REACHED: ${rows.length} table trigger mutant(s) in ${new Set(rows.map(unreachedTableOf)).size} table(s) did not run and read no-coverage, ` +
    `so they are not in the score (R1427). ${notes.join(" | ")}`
  );
}
