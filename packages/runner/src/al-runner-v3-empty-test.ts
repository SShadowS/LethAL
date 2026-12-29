/**
 * PR-892 (R1434): when a green test's MISSING coverage entry may read as "this test ran nothing". al-runner leaves the
 * entry out when no statement ran in the test's window, and a lost answer looks the same, so both the answer and the
 * source must prove it. The pure parts; the read of the test file is the backend's. No IO here.
 */
import { type ALSyntaxNode, memberArms, parseAL, wrapRoot } from "@lethal/engine";
import { v3BaselineCoverage } from "./al-runner-rows";
import type { ServerCoverageFile } from "./al-runner-server";
import type { V3CoverageRead, V3PerTestCoverage } from "./al-runner-v3-sleep";
import { SPLIT_PROCEDURES, codeunitsOf, unquote } from "./discovery";

/** Whether an answer's totals (`coverage`) equal the sums over its per-test entries, or the first place they do not. */
export type CoverageSums = "agree" | { readonly differs: string };

/**
 * Taken on the answer as al-runner sent it: a batch's split rebuilds each codeunit's totals from the entries, so later
 * the two always agree. A list without any statement proves nothing: a full list has the unhit ones too, and of a `"hit"`
 * one it cannot be told from a lost list (R1537: `needsFullList`).
 */
export function coverageSums(
  totals: readonly ServerCoverageFile[],
  entries: readonly V3PerTestCoverage[],
): CoverageSums {
  if (!totals.some((f) => (f.statements ?? []).length > 0))
    return { differs: "the answer's totals list no statement" };
  const left = new Map<string, Map<number | undefined, number>>();
  const add = (files: readonly ServerCoverageFile[], sign: 1 | -1) => {
    for (const f of files) {
      for (const s of f.statements ?? []) {
        if (s.hits === undefined || s.hits === 0) continue;
        const lines = left.get(f.file) ?? new Map<number | undefined, number>();
        left.set(f.file, lines);
        lines.set(s.line, (lines.get(s.line) ?? 0) + sign * s.hits);
      }
    }
  };
  add(totals, 1);
  for (const e of entries) add(e.coverage, -1);
  for (const [file, lines] of left)
    for (const [line, n] of lines)
      if (n !== 0)
        return {
          differs: `${file} line ${line} has ${Math.abs(n)} hit(s) ${n > 0 ? "that no test's entry holds" : "more in the tests' entries than in the totals"}`,
        };
  return "agree";
}

interface RowLike {
  readonly codeunit: number;
  readonly name: string;
}

/**
 * Why the ANSWER does not prove that `row` ran nothing; `undefined` when it does. A codeunit's first row is never proven: the
 * lines of the login and of `OnRun` stand in its entry, and only al-runner's own sums would say that there were none.
 */
export function missingEntryUnproven<R extends RowLike>(
  row: R,
  rows: readonly R[],
  doc: V3CoverageRead,
): string | undefined {
  const damage = entryDamage(row, rows, doc);
  if (damage !== undefined || doc.kind === "unavailable") return damage;
  if (rows.find((r) => r.codeunit === row.codeunit) === row)
    return "it is the first test of its codeunit in the request, so its entry would also hold the lines of code that ran before it (login code, OnRun)";
  if (doc.sums === "agree") return undefined;
  return `the hits of all tests and the sum over the tests' entries differ: ${doc.sums.differs}`;
}

/**
 * R1537: whether the answer `doc` to a `coverage: "hit"` request must be asked again with the full list. Only an EMPTY list
 * can say more in full, and only where it is all that keeps a green test's missing entry from reading as "ran nothing".
 */
export function needsFullList(
  rows: readonly (RowLike & Parameters<typeof v3BaselineCoverage>[0])[],
  doc: V3CoverageRead,
): boolean {
  if (doc.kind === "unavailable") return false;
  if (doc.coverage.some((f) => (f.statements ?? []).length > 0)) return false;
  const proven = { ...doc, sums: "agree" } as const;
  return rows.some(
    (r) =>
      v3BaselineCoverage(r) === "required" && missingEntryUnproven(r, rows, proven) === undefined,
  );
}

/**
 * Why `row`, which has no single entry in `doc`, is not simply missing one: the answer itself is not as al-runner makes it,
 * so a statement in the test would not help. `rows` are the answer's rows in run order.
 */
export function entryDamage<R extends RowLike>(
  row: R,
  rows: readonly R[],
  doc: V3CoverageRead,
): string | undefined {
  if (doc.kind === "unavailable") return doc.why;
  const names = new Set<string>();
  for (const e of doc.perTestCoverage) {
    if (names.has(e.test)) return `the answer has two entries for ${e.test}`;
    names.add(e.test);
    if (rows.filter((r) => r.name === e.test).length !== 1)
      return `the answer has an entry for ${e.test}, which is not exactly one of its tests`;
  }
  return names.has(row.name)
    ? "the answer has an entry for it that LethAL could not use"
    : undefined;
}

/** The nodes of a body that runs nothing. An allowlist: a node nobody thought of, an `#if` too, is not proven. */
const EMPTY_BODY_NODES: ReadonlySet<string> = new Set([
  "begin_keyword",
  "end_keyword",
  "code_block",
  "statement_block",
  "empty_statement",
  ";",
  "comment",
  "multiline_comment",
  "pragma",
  "preproc_region",
  "preproc_endregion",
]);

const runsNothing = (n: ALSyntaxNode): boolean =>
  EMPTY_BODY_NODES.has(n.rawKind) && n.children.every(runsNothing);

/** Every procedure below `n`, the ones in an `#if` arm and the ones with a split header too. */
function proceduresOf(n: ALSyntaxNode, out: ALSyntaxNode[] = []): ALSyntaxNode[] {
  for (const c of n.children) {
    if (c.rawKind === "procedure" || SPLIT_PROCEDURES.has(c.rawKind)) out.push(c);
    else if (c.rawKind !== "code_block") proceduresOf(c, out);
  }
  return out;
}

/**
 * Why the SOURCE does not prove that the test's body holds no statement; `undefined` when it does. `ref.line` is the
 * line of the test's name, as discovery gives it for the compiled test.
 */
export function bodyUnproven(
  source: string,
  ref: { readonly codeunitId: number; readonly method: string; readonly line: number },
): string | undefined {
  const root = wrapRoot(parseAL(source));
  if (root.hasError) return "its file does not parse cleanly";
  const wanted = ref.method.toLowerCase();
  const named = codeunitsOf(root)
    .filter((cu) =>
      cu.children.some((c) => c.fieldName === "object_id" && Number(c.text) === ref.codeunitId),
    )
    .flatMap((cu) => proceduresOf(cu))
    .filter((p) =>
      memberArms(p).some((arm) => {
        const name = arm.find((c) => c.fieldName === "name");
        return name === undefined || unquote(name.text).toLowerCase() === wanted;
      }),
    );
  const [procedure] = named;
  if (procedure === undefined || named.length !== 1)
    return `its file holds ${named.length} procedures that can be it`;
  if (procedure.rawKind !== "procedure") return "an #if splits its header";
  const name = procedure.childForFieldName("name");
  if (name === null || name.startPosition.row + 1 !== ref.line)
    return `its name is not on line ${ref.line} of its file`;
  const bodies = procedure.children.filter((c) => c.rawKind === "code_block");
  const [body] = bodies;
  if (body === undefined || bodies.length !== 1) return "its body could not be read";
  return runsNothing(body) ? undefined : "its body holds a statement or an #if";
}

/**
 * The refusal of a green test without a usable entry. `exitHelps`: its body holds no statement and the answer is only
 * missing its entry (no `entryDamage`), so a statement in it gets it one.
 */
export function missingEntryRefusal(testName: string, why: string, exitHelps: boolean): string {
  return `al-runner-v3: coverage is on and v3's answer has no per-test coverage for ${testName}: ${why}. LethAL cannot tell a lost answer from a test that ran nothing, so it stops rather than read it as "covered nothing" (R586 §6, R1434).${
    exitHelps
      ? " Its body holds no statement. Put one in it (`exit;` is enough), and al-runner gives it an entry."
      : ""
  }`;
}
