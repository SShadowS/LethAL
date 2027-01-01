/**
 * What a mark in a survivor's `failureNote` means for `--changed-tests` (R1553). Everywhere else the mark stands on the
 * mutant's own row. There an answer can have no row, and "lost" is said of an older kill, so the mark must go with it.
 */

/**
 * Every mark the al-runner v3 code writes, by its text and not by its constant: an import would close a circle of modules.
 * All of them start with `v3-` or `singleinstance-`; the other bracketed marks in the source are no doubt about a v3 survivor.
 * - `unsure`: a covering test may have passed for another reason than that it cannot see the mutant. No answer.
 * - `beside`: the answer stands, for the tests that ran; the note goes beside it.
 * - `none`: it says nothing against a survivor, or never stands on one.
 */
export const SURVIVOR_MARKS: Readonly<Record<string, "unsure" | "beside" | "none">> = {
  "v3-only-alone-tests": "unsure",
  "v3-refused-test-reached": "unsure",
  "v3-refused-reader-before-covering": "unsure",
  "v3-echo-only-cut": "unsure",
  "singleinstance-carry-unobservable": "unsure",
  "singleinstance-carry-walk-failed": "unsure",
  // Some test of a covering codeunit was refused; nothing says that it reaches the mutant.
  "v3-refused-test-nearby": "beside",
  "singleinstance-carry-walked": "none",
  "singleinstance-carry-killed": "none",
  "v3-codeunit-state-possible": "none", // on a kill
  "v3-sleep-noop": "none", // on an error
  "v3-no-test-in-table": "none", // on a `no-coverage`
};

/** The name of every mark in a text. */
export const marksIn = (text: string): string[] =>
  [...text.matchAll(/\[((?:v3|singleinstance)-[a-z0-9-]+)/g)].flatMap(([, name]) => name ?? []);

/**
 * R1588: why a `no-coverage` mutant is not known to be out of every test's reach; `undefined`: it is. Its note says that a
 * test which did not pass reaches it (R609), or that its coverage cannot be trusted (R298). Only R1427's note says that no
 * test reached it. Any other note counts as a doubt, also one that is written later.
 */
export const noCoverageDoubt = (note: string | undefined): string | undefined =>
  note === undefined || marksIn(note).includes("v3-no-test-in-table") ? undefined : note;

/** Leads the reason of an answer that a mark took away. */
export const UNSURE = "it survived, but LethAL marks it as possibly a false survivor: ";

/** Counts the refused tests of the whole suite, also those of a codeunit that no changed test is in (R1570). */
const REACHED = "v3-refused-test-reached";

export type SurvivorDoubt =
  /**
   * Why this survivor is no answer. `reached`: the note, when `REACHED` is the only mark against it. v3 runs each test
   * codeunit in a fresh entry, so a refused test spoils only what its own codeunit shows: the caller, who knows which
   * tests did not pass, may still answer.
   */
  | { readonly why: string; readonly reached?: string }
  /** What to say beside the answer. */
  | { readonly beside: string };

/** `undefined`: nothing in the note speaks against the survivor. A mark that is not in the table does. */
export function survivorDoubt(note: string | undefined): SurvivorDoubt | undefined {
  if (note === undefined) return undefined;
  const kindOf = (mark: string) => SURVIVOR_MARKS[mark] ?? "unsure";
  const marks = marksIn(note);
  const against = marks.filter((mark) => kindOf(mark) === "unsure");
  if (against.length > 0)
    return {
      why: `${UNSURE}${note}`,
      ...(against.every((mark) => mark === REACHED) ? { reached: note } : {}),
    };
  return marks.some((mark) => kindOf(mark) === "beside") ? { beside: note } : undefined;
}
