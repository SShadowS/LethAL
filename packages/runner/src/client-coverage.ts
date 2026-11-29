/**
 * PR-511 (479b), round 1: the pure parts of client-session coverage. No server, no store.
 * Spec: docs/superpowers/specs/2026-11-28-pr479b-client-coverage.md (amendments 1 and 2).
 *
 * - `parseClientCoverageChunks`: turns the `GetCodeCoverage` downloads into per-test rows, or refuses by name.
 * - `targetRowsOnly`, `checkWitness`: the join's guards (amendment 1 item 5).
 * - `codeunitsWithOnRunCode`, `assertNoOnRunCode`: the static OnRun refusal (amendment 2 item 8).
 */
import { type ALSyntaxNode, normalizeAlName, parseAL, visit, wrapRoot } from "@lethal/engine";
import type { FencedCoverageRow } from "./run-mutant-transport";

export type ClientCoverageReason =
  | "client-coverage-chunk-unknown"
  | "client-coverage-chunk-count"
  | "client-coverage-incomplete"
  | "client-coverage-row-shape"
  | "client-coverage-no-witness"
  | "client-coverage-empty";

export class ClientCoverageError extends Error {
  constructor(
    readonly reason: ClientCoverageReason,
    message: string,
  ) {
    super(`${reason}: ${message}`);
    this.name = "ClientCoverageError";
  }
}

export interface CoverageChunk {
  readonly info: string;
  readonly text: string;
}

/** The AL object type names the coverage text uses, as BC object type numbers. */
const TYPE_NUMBERS: ReadonlyMap<string, number> = new Map([
  ["table", 1],
  ["report", 3],
  ["codeunit", 5],
  ["xmlport", 6],
  ["page", 8],
  ["query", 9],
  ["tableextension", 15],
  ["reportextension", 22],
]);
const CODEUNIT_TYPE = 5;
const DONE = "Done.";

const isCount = (s: string): boolean => /^\d+$/.test(s);

function parseRow(row: string, where: string): FencedCoverageRow {
  const cols = row.split(",");
  const [type, id, line, , hits] = cols;
  const objectType = TYPE_NUMBERS.get((type ?? "").trim().toLowerCase());
  if (cols.length !== 5 || objectType === undefined)
    throw new ClientCoverageError(
      "client-coverage-row-shape",
      `${where}: row ${JSON.stringify(row)} needs exactly 5 columns and a known object type`,
    );
  if (!isCount(id ?? "") || !isCount(line ?? "") || !isCount(hits ?? ""))
    throw new ClientCoverageError(
      "client-coverage-row-shape",
      `${where}: row ${JSON.stringify(row)} has a non-integer id, line or hits`,
    );
  return { objectType, objectId: Number(id), lineNo: Number(line), hits: Number(hits) };
}

/**
 * Parses the ordered `GetCodeCoverage` chunks into rows per test method (keyed by the declared method name).
 * Only rows with hits > 0 are kept, after every row has passed the shape check.
 */
export function parseClientCoverageChunks(
  chunks: readonly CoverageChunk[],
  declared: { readonly codeunitId: number; readonly methods: readonly string[] },
  ran: readonly string[],
): Map<string, FencedCoverageRow[]> {
  const last = chunks[chunks.length - 1];
  const doneCount = chunks.filter((c) => c.info === DONE).length;
  if (last === undefined || last.info !== DONE || doneCount !== 1 || last.text !== "")
    throw new ClientCoverageError(
      "client-coverage-incomplete",
      "the download must end in exactly one empty 'Done.' chunk",
    );
  const byName = new Map(declared.methods.map((m) => [normalizeAlName(m), m]));
  const out = new Map<string, FencedCoverageRow[]>();
  const seen = new Map<string, number>();
  for (const c of chunks.slice(0, -1)) {
    const comma = c.info.indexOf(",");
    const method = comma < 0 ? undefined : byName.get(normalizeAlName(c.info.slice(comma + 1)));
    if (
      comma < 0 ||
      c.info.slice(0, comma).trim() !== String(declared.codeunitId) ||
      method === undefined
    )
      throw new ClientCoverageError(
        "client-coverage-chunk-unknown",
        `chunk info ${JSON.stringify(c.info)} does not name a declared method of codeunit ${declared.codeunitId}`,
      );
    seen.set(method, (seen.get(method) ?? 0) + 1);
    const rows = c.text === "" ? [] : c.text.split("\r\n");
    out.set(
      method,
      rows.map((r) => parseRow(r, c.info)).filter((r) => r.hits > 0),
    );
  }
  for (const m of ran) {
    const declaredName = byName.get(normalizeAlName(m));
    if (declaredName === undefined)
      throw new ClientCoverageError(
        "client-coverage-chunk-unknown",
        `ran method ${m} is not declared in codeunit ${declared.codeunitId}`,
      );
    if (seen.get(declaredName) !== 1)
      throw new ClientCoverageError(
        "client-coverage-chunk-count",
        `ran method ${m} has ${seen.get(declaredName) ?? 0} chunks, not 1`,
      );
  }
  if (chunks.length - 1 !== ran.length)
    throw new ClientCoverageError(
      "client-coverage-incomplete",
      `${chunks.length - 1} chunk(s) for ${ran.length} method(s) run`,
    );
  return out;
}

/** Amendment 2 item 5: keeps only rows of target objects. The test codeunit's rows go. */
export function targetRowsOnly(
  perTest: ReadonlyMap<string, readonly FencedCoverageRow[]>,
  isTarget: (objectType: number, objectId: number) => boolean,
): Map<string, FencedCoverageRow[]> {
  return new Map(
    [...perTest].map(([m, rows]) => [m, rows.filter((r) => isTarget(r.objectType, r.objectId))]),
  );
}

export interface MethodBody {
  readonly objectId: number;
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Amendment 1 item 5: (a) each green test's rows hold a line inside its own body in the test codeunit;
 * (b) some target row exists when any test is green. `perTestAll` is the parser's output (test codeunit
 * rows still in); `perTestTarget` is `targetRowsOnly` of it.
 */
export function checkWitness(
  perTestAll: ReadonlyMap<string, readonly FencedCoverageRow[]>,
  perTestTarget: ReadonlyMap<string, readonly FencedCoverageRow[]>,
  bodies: ReadonlyMap<string, MethodBody>,
  green: readonly string[],
): void {
  for (const m of green) {
    const body = bodies.get(m);
    if (body === undefined)
      throw new ClientCoverageError(
        "client-coverage-no-witness",
        `no body range for green test ${m}`,
      );
    const witnessed = (perTestAll.get(m) ?? []).some(
      (r) =>
        r.objectType === CODEUNIT_TYPE &&
        r.objectId === body.objectId &&
        r.lineNo >= body.startLine &&
        r.lineNo <= body.endLine,
    );
    if (!witnessed)
      throw new ClientCoverageError(
        "client-coverage-no-witness",
        `green test ${m} has no coverage row inside its own body`,
      );
  }
  if (green.length > 0 && ![...perTestTarget.values()].some((rows) => rows.length > 0))
    throw new ClientCoverageError(
      "client-coverage-empty",
      "no test reached any target object, though some tests are green",
    );
}

// ---- The OnRun static refusal (amendment 2 item 8) ----

export class ClientCoverageOnRunUnseenError extends Error {
  readonly reason = "client-coverage-onrun-unseen";
  constructor(readonly codeunits: readonly string[]) {
    super(
      `client-coverage-onrun-unseen: the OnRun trigger of test codeunit(s) ${codeunits.join(", ")} holds code, and client coverage cannot attribute it. Run without client coverage (--backend bcdev-client, coverage off).`,
    );
    this.name = "ClientCoverageOnRunUnseenError";
  }
}

const NOT_STATEMENT = new Set([
  "begin_keyword",
  "end_keyword",
  "comment",
  "multiline_comment",
  "pragma",
]);

/**
 * The selected codeunits (by id) whose `OnRun` trigger holds at least one statement.
 * Reads the parsed AST. The runner's `TestAppModel` keeps no statements, so this takes the test app's files.
 */
export function codeunitsWithOnRunCode(
  files: ReadonlyArray<{ path: string; text: string }>,
  selectedCodeunitIds: ReadonlySet<number>,
): string[] {
  const found: string[] = [];
  for (const f of files) {
    visit(wrapRoot(parseAL(f.text)), (cu: ALSyntaxNode) => {
      if (cu.rawKind !== "codeunit_declaration") return;
      const id = Number(cu.namedChildren.find((c) => c.rawKind === "integer")?.text);
      if (!selectedCodeunitIds.has(id)) return;
      let hasCode = false;
      visit(cu, (t) => {
        if (t.rawKind !== "trigger_declaration") return;
        const name = t.namedChildren.find((c) => c.fieldName === "name")?.text ?? "";
        if (normalizeAlName(name) !== "onrun") return;
        const block = t.namedChildren.find((c) => c.rawKind === "code_block");
        if (block?.namedChildren.some((c) => !NOT_STATEMENT.has(c.rawKind)) === true)
          hasCode = true;
      });
      if (hasCode) found.push(`${id} (${f.path})`);
    });
  }
  return found;
}

/** Throws `ClientCoverageOnRunUnseenError` when any selected codeunit's OnRun holds code. */
export function assertNoOnRunCode(
  files: ReadonlyArray<{ path: string; text: string }>,
  selectedCodeunitIds: ReadonlySet<number>,
): void {
  const found = codeunitsWithOnRunCode(files, selectedCodeunitIds);
  if (found.length > 0) throw new ClientCoverageOnRunUnseenError(found);
}
