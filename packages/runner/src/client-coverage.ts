/**
 * PR-511 (479b), round 1: the pure parts of client-session coverage. No server, no store.
 * Spec: docs/superpowers/specs/2026-11-28-pr479b-client-coverage.md (amendments 1 to 3).
 *
 * - `parseClientCoverageChunks`: turns the `GetCodeCoverage` downloads into per-test rows, or refuses by name.
 *   It cannot prove a download whole: a cut between two rows, or inside a row's last field, is not seen, and the rows after it are lost (R1256).
 * - `targetRowsOnly`, `testMethodBodies`, `checkWitness`, `checkRunCoverageNotEmpty`: the join's guards.
 * - `assertNoOnRunCode`: the static OnRun refusal (amendment 2 item 8, 3 item 9).
 * - `assertNoUnmeasuredRoutes`: the static route refusal (amendment 3 item 3).
 */
import {
  type ALSyntaxNode,
  argumentList,
  attributeRun,
  normalizeAlName,
  parseAL,
  visit,
  wrapRoot,
} from "@lethal/engine";
import type { CoverageMap } from "./backend";
import { fileLineMapEntries, objectIdentityOf } from "./line-map";
import type { FencedCoverageRow } from "./run-mutant-transport";

export type ClientCoverageReason =
  | "client-coverage-chunk-unknown"
  | "client-coverage-chunk-count"
  | "client-coverage-incomplete"
  | "client-coverage-row-shape"
  /** Amendment 3 item 9: a row of an unmeasured object type inside the target's or the test app's id ranges. */
  | "client-coverage-type-unmeasured"
  | "client-coverage-no-witness"
  | "client-coverage-empty"
  /** Amendment 3 item 9: a selected test codeunit is not in the parsed test-app files. */
  | "client-coverage-source-missing";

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

/**
 * The AL object type names the coverage text uses, as BC object type numbers. Amendment 3 item 4: only the four
 * types measured on both sides (client and headless). Page is line-less until measured (below); every other type is
 * unmeasured.
 */
const TYPE_NUMBERS: ReadonlyMap<string, number> = new Map([
  ["table", 1],
  ["codeunit", 5],
  ["tableextension", 15],
  ["reportextension", 22],
]);
const CODEUNIT_TYPE = 5;
const DONE = "Done.";

const isCount = (s: string): boolean => /^\d+$/.test(s);

/** An inclusive object id range: the target app's or the test app's (`app.json`'s idRanges). */
export interface IdRange {
  readonly from: number;
  readonly to: number;
}
export const inRanges = (id: number, ranges: readonly IdRange[]): boolean =>
  ranges.some((r) => id >= r.from && id <= r.to);

/**
 * Amendment 3 item 2: the coverage baseline op's per-method page outcomes did not equal the coverage-off baseline's.
 * Verdicts stay against the off baseline, so a coverage op that behaved differently proves coverage changed the run.
 */
export class ClientCoverageInterferenceError extends Error {
  readonly reason = "client-coverage-interference";
  constructor(
    readonly codeunit: string,
    readonly difference: string,
  ) {
    super(
      `client-coverage-interference: codeunit ${codeunit}: the coverage-on baseline op differs from the coverage-off baseline op: ${difference}. Coverage changed what the tests did, so no verdict can be compared with the coverage-off baseline. Run without client coverage (--backend bcdev-client, coverage off).`,
    );
    this.name = "ClientCoverageInterferenceError";
  }
}

/** Both ops' per-method page outcomes: the same methods, in the same order, each passing or failing alike. */
export function assertNoInterference(
  codeunit: string,
  off: ReadonlyArray<{ readonly method: string; readonly outcome: string }>,
  on: ReadonlyArray<{ readonly method: string; readonly outcome: string }>,
): void {
  const n = Math.max(off.length, on.length);
  for (let i = 0; i < n; i++) {
    const a = off[i];
    const b = on[i];
    if (a === undefined)
      throw new ClientCoverageInterferenceError(
        codeunit,
        `the coverage op has an extra method ${b?.method} at position ${i + 1}`,
      );
    if (b === undefined)
      throw new ClientCoverageInterferenceError(
        codeunit,
        `the coverage op is missing method ${a.method} (position ${i + 1})`,
      );
    if (a.method !== b.method)
      throw new ClientCoverageInterferenceError(
        codeunit,
        `position ${i + 1} is ${a.method} without coverage and ${b.method} with it`,
      );
    if (a.outcome !== b.outcome)
      throw new ClientCoverageInterferenceError(
        codeunit,
        `method ${a.method} is ${a.outcome} without coverage and ${b.outcome} with it`,
      );
  }
}

/** What the parser returns: line evidence per method, and the Page rows kept apart (never line evidence). */
export interface ParsedClientCoverage {
  /** Rows of the four measured types, hits > 0, per declared method. */
  readonly rows: Map<string, FencedCoverageRow[]>;
  /**
   * Amendment 3 item 4: Page rows with hits > 0 whose object id is inside the id ranges, per declared method, with
   * `objectType` 8. Visible to the caller, and NOT line evidence: a page's line frame is unmeasured and R975 decides
   * trigger mutants by line. Page rows outside the ranges are dropped.
   */
  readonly pageRows: Map<string, FencedCoverageRow[]>;
}

const PAGE_TYPE = 8;

/**
 * One row. `null` is a row of a type this layer does not use and that lies outside `ranges` (dropped). A Page row is
 * returned with objectType 8 for the caller to set aside.
 */
function parseRow(
  row: string,
  where: string,
  ranges: readonly IdRange[],
): FencedCoverageRow | null {
  const cols = row.split(",");
  const [type, id, line, , hits] = cols;
  if (cols.length !== 5)
    throw new ClientCoverageError(
      "client-coverage-row-shape",
      `${where}: row ${JSON.stringify(row)} needs exactly 5 columns`,
    );
  if (!isCount(id ?? "") || !isCount(line ?? "") || !isCount(hits ?? ""))
    throw new ClientCoverageError(
      "client-coverage-row-shape",
      `${where}: row ${JSON.stringify(row)} has a non-integer id, line or hits`,
    );
  const typeName = (type ?? "").trim().toLowerCase();
  const objectId = Number(id);
  const objectType = typeName === "page" ? PAGE_TYPE : TYPE_NUMBERS.get(typeName);
  if (objectType === undefined) {
    if (inRanges(objectId, ranges))
      throw new ClientCoverageError(
        "client-coverage-type-unmeasured",
        `${where}: row ${JSON.stringify(row)} is of object type ${JSON.stringify((type ?? "").trim())}, not measured on both sides, and object ${objectId} is inside the target's or the test app's id ranges`,
      );
    return null; // another app's object of an unmeasured type
  }
  return { objectType, objectId, lineNo: Number(line), hits: Number(hits) };
}

/**
 * Parses the ordered `GetCodeCoverage` chunks into rows per test method (keyed by the declared method name).
 * Only rows with hits > 0 are kept, after every row has passed the shape check.
 * `ranges` are the target's and the test app's object id ranges (amendment 3 item 9): an unmeasured type refuses only
 * inside them.
 */
export function parseClientCoverageChunks(
  chunks: readonly CoverageChunk[],
  declared: { readonly codeunitId: number; readonly methods: readonly string[] },
  ran: readonly string[],
  ranges: readonly IdRange[],
): ParsedClientCoverage {
  const last = chunks[chunks.length - 1];
  const doneCount = chunks.filter((c) => c.info === DONE).length;
  if (last === undefined || last.info !== DONE || doneCount !== 1 || last.text !== "")
    throw new ClientCoverageError(
      "client-coverage-incomplete",
      "the download must end in exactly one empty 'Done.' chunk",
    );
  const byName = new Map(declared.methods.map((m) => [normalizeAlName(m), m]));
  const out = new Map<string, FencedCoverageRow[]>();
  const pageOut = new Map<string, FencedCoverageRow[]>();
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
    const parsed = (c.text === "" ? [] : c.text.split("\r\n")).flatMap((r) => {
      const p = parseRow(r, c.info, ranges);
      return p === null ? [] : [p];
    });
    const hit = parsed.filter((r) => r.hits > 0);
    out.set(
      method,
      hit.filter((r) => r.objectType !== PAGE_TYPE),
    );
    pageOut.set(
      method,
      hit.filter((r) => r.objectType === PAGE_TYPE && inRanges(r.objectId, ranges)),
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
  return { rows: out, pageRows: pageOut };
}

/**
 * Amendment 3 item 4: Page objects are line-less. Adds each page object the test reached to the map as an OBJECT-level
 * entry (no procedure, no line), and as a naming gap. What that does downstream, with the existing rules and nothing new:
 * - a page TRIGGER mutant takes selection's fallback 1 (`byObject`): the tests that reached the page run it;
 * - a page PROCEDURE mutant (local or public) has no member entry, and the widening for locals is for hub modes only:
 *   it is `no-coverage`, flagged `unplaceable` (R175) by the gap, which says "coverage saw this object execute a member
 *   it could not name", never "your tests miss this code".
 * A page's own line frame is unmeasured, so no page row ever becomes a line entry.
 */
export function withPageObjects(
  map: CoverageMap,
  pageRows: readonly FencedCoverageRow[],
): CoverageMap {
  const ids = [...new Set(pageRows.map((r) => r.objectId))].sort((a, b) => a - b);
  if (ids.length === 0) return map;
  return {
    ...map,
    entries: [...map.entries, ...ids.map((objectId) => ({ objectType: "Page", objectId }))],
    namingGaps: [
      ...(map.namingGaps ?? []),
      ...ids.map((objectId) => ({ objectType: "Page", objectId })),
    ],
  };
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
  /** OBJECT-relative lines (the line within the test codeunit object, as coverage rows are), never file lines. */
  readonly startLine: number;
  readonly endLine: number;
  /** False when the body holds only comments (amendment 3 item 8): such a test runs no statement and is exempt. */
  readonly hasStatements: boolean;
}

/**
 * Amendment 3 item 8: the body range of every procedure of test codeunit `codeunitId`, keyed by normalised name,
 * in OBJECT-relative lines. The base is the line map's (`fileLineMapEntries`: an object begins one line after the
 * previous object ends), so a multi-object file and a file header cannot shift it. The range is the procedure's own
 * extent, declaration through `end;`, as the line map's spans are. Throws when the codeunit is not in `files`, or sits
 * in a `#if`-wrapped object (the map refuses such a base).
 */
export function testMethodBodies(
  files: ReadonlyArray<{ path: string; text: string }>,
  codeunitId: number,
): Map<string, MethodBody> {
  for (const f of files) {
    const entry = fileLineMapEntries(wrapRoot(parseAL(f.text)), objectIdentityOf, f.path).find(
      (e) => e.objectType.toLowerCase() === "codeunit" && e.objectId === codeunitId,
    );
    if (entry === undefined) continue;
    if (entry.refused !== undefined)
      throw new ClientCoverageError(
        "client-coverage-no-witness",
        `codeunit ${codeunitId} (${f.path}) is inside an #if wrapper: its object-relative lines are refused, so no test body range can be computed`,
      );
    const out = new Map<string, MethodBody>();
    visit(entry.root, (p) => {
      const nameNode = p.rawKind === "procedure" ? p.childForFieldName("name") : null;
      if (nameNode === null) return;
      const block = p.namedChildren.find((c) => c.rawKind === "code_block");
      out.set(normalizeAlName(nameNode.text), {
        objectId: codeunitId,
        startLine: p.startPosition.row + 1 - entry.baseLine + 1,
        endLine: p.endPosition.row + 1 - entry.baseLine + 1,
        hasStatements: block?.namedChildren.some((c) => !NOT_STATEMENT.has(c.rawKind)) === true,
      });
    });
    return out;
  }
  throw new ClientCoverageError(
    "client-coverage-source-missing",
    `test codeunit ${codeunitId} is not in the parsed test-app files`,
  );
}

/**
 * Amendment 1 item 5a, refined by amendment 3 item 8: each green test's rows hold a line inside its own body in the
 * test codeunit, unless the body holds no executable statement. `perTestAll` is the parser's `rows` (test codeunit
 * rows still in). `bodies` is `testMethodBodies`, keyed by normalised name. A per-op check; the per-RUN emptiness
 * check is `checkRunCoverageNotEmpty`.
 */
export function checkWitness(
  perTestAll: ReadonlyMap<string, readonly FencedCoverageRow[]>,
  bodies: ReadonlyMap<string, MethodBody>,
  green: readonly string[],
): void {
  for (const m of green) {
    const body = bodies.get(normalizeAlName(m));
    if (body === undefined)
      throw new ClientCoverageError(
        "client-coverage-no-witness",
        `no body range for green test ${m}`,
      );
    if (!body.hasStatements) continue;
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
}

/**
 * Amendment 3 item 8: `client-coverage-empty`, checked ONCE per RUN (never per op): zero target rows across every
 * coverage op's `targetRowsOnly` output while some test is green. A codeunit may legitimately reach no target.
 */
export function checkRunCoverageNotEmpty(
  perOpTarget: ReadonlyArray<ReadonlyMap<string, readonly FencedCoverageRow[]>>,
  greenTests: number,
  /** Amendment 4 item 4: Page rows inside the id ranges (line-less, so never in `perOpTarget`); a page a test reached is not "empty". */
  pageRowCount = 0,
): void {
  if (
    greenTests > 0 &&
    pageRowCount === 0 &&
    !perOpTarget.some((m) => [...m.values()].some((rows) => rows.length > 0))
  )
    throw new ClientCoverageError(
      "client-coverage-empty",
      `no test reached any target object or page, though ${greenTests} test(s) are green`,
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
  const parsed = new Set<number>();
  for (const f of files) {
    visit(wrapRoot(parseAL(f.text)), (cu: ALSyntaxNode) => {
      if (cu.rawKind !== "codeunit_declaration") return;
      const id = Number(cu.namedChildren.find((c) => c.rawKind === "integer")?.text);
      if (!selectedCodeunitIds.has(id)) return;
      parsed.add(id);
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
  // Amendment 3 item 9: a selected codeunit the parse cannot find would pass this check unread.
  const missing = [...selectedCodeunitIds].filter((id) => !parsed.has(id));
  if (missing.length > 0)
    throw new ClientCoverageError(
      "client-coverage-source-missing",
      `selected test codeunit(s) ${missing.join(", ")} not found in the parsed test-app files, so their OnRun cannot be checked`,
    );
  return found;
}

// ---- The route refusal (amendment 3 item 3) ----

/** A test-app subscriber to a test-runner event whose coverage route is not measured as seen. */
export interface UnmeasuredRouteSubscriber {
  readonly path: string;
  readonly subscriber: string;
  readonly publisher: string;
  readonly event: string;
}

export class ClientCoverageRouteUnmeasuredError extends Error {
  readonly reason = "client-coverage-route-unmeasured";
  constructor(readonly subscribers: readonly UnmeasuredRouteSubscriber[]) {
    super(
      `client-coverage-route-unmeasured: ${subscribers
        .map((s) => `${s.path}: ${s.subscriber} subscribes to ${s.publisher}.${s.event}`)
        .join(
          "; ",
        )}. Only OnBeforeTestMethodRun is measured as seen by client coverage. Run without client coverage (--backend bcdev-client, coverage off).`,
    );
    this.name = "ClientCoverageRouteUnmeasuredError";
  }
}

/**
 * "Test Runner - Mgt" and "Test Runner - Get Methods", by name and by id. A name is compared with everything but letters
 * and digits removed (`publisherKey`), so the quoted name, an identifier spelling such as `TestRunnerMgt`, and any
 * casing all match: the check fails closed, refusing a spelling it is unsure of rather than missing one.
 */
const TEST_RUNNER_PUBLISHERS: ReadonlyMap<string, string> = new Map([
  ["testrunnermgt", "Test Runner - Mgt"],
  ["130454", "Test Runner - Mgt"],
  ["testrunnergetmethods", "Test Runner - Get Methods"],
  ["130452", "Test Runner - Get Methods"],
]);
const publisherKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const MEASURED_EVENT = "onbeforetestmethodrun";

/** The publisher and event of an `[EventSubscriber]` attribute_item, read from its parsed arguments (amendment 4 item 3). */
const UNREADABLE = "<unreadable>";
/**
 * `undefined`: not an `[EventSubscriber]`, or one on a non-codeunit publisher. Otherwise the parts it could read; a part
 * it could not read is `undefined` and the caller fails closed (round 3b): a form this check cannot read is never a pass.
 */
function subscriberTarget(
  attr: ALSyntaxNode,
): { publisher: string | undefined; event: string | undefined } | undefined {
  const content = attr.namedChildren.find((c) => c.rawKind === "attribute_content");
  const unreadable = { publisher: undefined, event: undefined };
  if (content === undefined)
    // An ERROR node or an unknown shape: refuse when it still says EventSubscriber.
    return attr.text.toLowerCase().includes("eventsubscriber") ? unreadable : undefined;
  if (content.childForFieldName("name")?.text.toLowerCase() !== "eventsubscriber") return undefined;
  const list = content
    .childForFieldName("arguments")
    ?.namedChildren.find((c) => c.rawKind === "attribute_argument_list");
  if (list === undefined) return unreadable;
  const [objectType, target, eventNode] = argumentList(list);
  if (objectType?.rawKind !== "qualified_enum_value") return unreadable;
  if (objectType.childForFieldName("value")?.text.toLowerCase() !== "codeunit") return undefined;
  // `Codeunit::"Name"`, `Codeunit::Name` (a database_reference) or the bare number.
  const publisher =
    target?.rawKind === "database_reference"
      ? target.namedChildren.at(-1)?.text.replace(/"/g, "").trim()
      : target?.rawKind === "integer"
        ? String(Number(target.text))
        : undefined;
  const event =
    eventNode !== undefined &&
    ["string_literal", "identifier", "quoted_identifier"].includes(eventNode.rawKind)
      ? eventNode.text.replace(/^['"]|['"]$/g, "")
      : undefined;
  return { publisher, event };
}

/** Every `[EventSubscriber]` on a test-runner event other than `OnBeforeTestMethodRun`, read from the parsed AST. */
export function unmeasuredRouteSubscribers(
  files: ReadonlyArray<{ path: string; text: string }>,
): UnmeasuredRouteSubscriber[] {
  const found: UnmeasuredRouteSubscriber[] = [];
  for (const f of files) {
    visit(wrapRoot(parseAL(f.text)), (p) => {
      const nameNode = p.rawKind === "procedure" ? p.childForFieldName("name") : null;
      if (nameNode === null) return;
      for (const a of attributeRun(p, false, p.endIndex, true).attributes) {
        const t = subscriberTarget(a);
        if (t === undefined) continue;
        const publisher =
          t.publisher === undefined
            ? undefined
            : TEST_RUNNER_PUBLISHERS.get(publisherKey(t.publisher));
        // A readable publisher that is not a test runner is none of our business; an unreadable one is refused.
        if (t.publisher !== undefined && publisher === undefined) continue;
        if (publisher !== undefined && t.event?.toLowerCase() === MEASURED_EVENT) continue;
        found.push({
          path: f.path,
          subscriber: nameNode.text,
          publisher: publisher ?? UNREADABLE,
          event: t.event ?? UNREADABLE,
        });
      }
    });
  }
  return found;
}

/** Throws `ClientCoverageRouteUnmeasuredError` when the test app subscribes to an unmeasured test-runner event. */
export function assertNoUnmeasuredRoutes(
  files: ReadonlyArray<{ path: string; text: string }>,
): void {
  const found = unmeasuredRouteSubscribers(files);
  if (found.length > 0) throw new ClientCoverageRouteUnmeasuredError(found);
}

/** Throws `ClientCoverageOnRunUnseenError` when any selected codeunit's OnRun holds code. */
export function assertNoOnRunCode(
  files: ReadonlyArray<{ path: string; text: string }>,
  selectedCodeunitIds: ReadonlySet<number>,
): void {
  const found = codeunitsWithOnRunCode(files, selectedCodeunitIds);
  if (found.length > 0) throw new ClientCoverageOnRunUnseenError(found);
}
