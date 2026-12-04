#!/usr/bin/env bun
/**
 * PR-637: which AL built-ins does a project use that no generated family (`refusal-family.ts` FAMILIES) exercises?
 * Answered by parse, never by a line grep (R577).
 *
 *   bun scripts/census-builtin-use.ts --corpus <app dir> --catalog <language-catalog.json> [--report <SessionReport.json>]
 *     --out <ranking.json>
 *
 * `--catalog` is al-runner's `docs/language-catalog.json` (upstream repo): its `methods` items name every AL built-in by
 * owner type. A call is keyed only when the catalog names it, so a project or dependency procedure is never counted:
 * - `Type.Method` when the receiver is a variable whose declared type resolves (`resolveVarRef`); the type is its first
 *   word (`Record "Customer"` -> `Record`, `List of [Text]` -> `List`). `Rec`/`xRec` count as `Record`.
 * - `Name.Method` when the receiver is a bare name that is no variable: a static built-in (`IsolatedStorage.Get`), or an
 *   object-type reference (`Codeunit.Run`).
 * - `System.Name`, `Dialog.Name`, a static `Database.Name` or `Text.Name` (PR-652: `Commit()`, `CopyStr(...)`), or
 *   `Record.Name` for an unqualified call (a global function, or a record method on the implicit `Rec`), unless the
 *   enclosing object declares a procedure of that name.
 * - `Type.Method` too when the receiver is a field or a call (PR-652): a field of a project table (`R.Data`, `Rec.Data`,
 *   or a bare `Data` inside the table or a tableextension of it) takes the field's type, and `X.M()` takes M's return
 *   type from the catalog. So one call keys alike however it is spelled.
 * - `(chain).Method` only when such a receiver's type is not established (a field of a table the project does not
 *   declare, a `Joker` return) and some type has the method.
 *
 * The same keying runs over every family's emitted app, so "covered" means a family cell makes that very call.
 * With `--report`, each call is weighted by the tests that reach its procedure: the union of `coveringTests` of the
 * report's mutants in the same file and procedure. Only key names and counts leave the process, never source text.
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ALNodeKind } from "../packages/engine/src/ast/node-kinds";
import { initParser, parseAL } from "../packages/engine/src/ast/parser";
import { type ALSyntaxNode, wrapRoot } from "../packages/engine/src/ast/syntax-node";
import { declarationMembers } from "../packages/engine/src/ast/tree-walks";
import {
  type SemanticContext,
  buildSemanticContext,
} from "../packages/engine/src/semantic/context";
import { resolveVarRef } from "../packages/engine/src/semantic/resolve-var-ref";
import {
  type SourceFile,
  enclosingObjectScopeKey,
  objectScopeKey,
} from "../packages/engine/src/semantic/symbol-table";
import { collectAlFiles } from "./lib/collect-al-files";
import { FAMILIES, emitApp } from "./refusal-family";

const strip = (s: string): string =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;

/** The base type of a declared type text: its first word, without a length or a `of [...]`. */
export function baseType(typeText: string): string {
  const m = /^\s*([A-Za-z]+)/.exec(typeText);
  return m?.[1] ?? typeText.trim();
}

/** The object name a declared type names (`Codeunit "X"` -> `X`), or null. */
function namedObject(typeText: string): string | null {
  const m = /^\s*[A-Za-z]+\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/.exec(typeText);
  return m?.[1] === undefined ? null : strip(m[1]);
}

function enclosing(node: ALSyntaxNode): {
  object: string | null;
  procedure: string | null;
  executable: boolean;
} {
  let object: string | null = null;
  let procedure: string | null = null;
  let executable = false;
  for (let n: ALSyntaxNode | null = node.parent; n !== null; n = n.parent) {
    if ((n.kind === ALNodeKind.procedure || n.kind === ALNodeKind.trigger) && !executable) {
      executable = true;
      const name = n.childForFieldName("name");
      procedure = name === null ? null : strip(name.text);
    }
    const on = n.childForFieldName("object_name");
    if (on !== null && object === null) object = strip(on.text);
  }
  return { object, procedure, executable };
}

export interface CallSite {
  readonly key: string;
  readonly file: string;
  readonly procedure: string | null;
}

/**
 * The built-in methods by owner type, from al-runner's `docs/language-catalog.json` (items of area `methods`):
 * lowercase owner -> lowercase method -> `Owner.Method` as the catalog spells it, and the type it returns (null when
 * the catalog names none).
 */
export interface CatalogMethod {
  readonly key: string;
  readonly returns: string | null;
  /** The catalog's `static`: callable on the type name (`Text.CopyStr`), not only on a value. */
  readonly static: boolean;
}
export type Catalog = ReadonlyMap<string, ReadonlyMap<string, CatalogMethod>>;

export function readCatalog(json: {
  items: readonly {
    area: string;
    owner: string;
    name: string;
    returns?: string | null;
    static?: boolean | null;
  }[];
}): Catalog {
  const out = new Map<string, Map<string, CatalogMethod>>();
  for (const i of json.items) {
    if (i.area !== "methods" || i.owner === "") continue;
    const m = out.get(i.owner.toLowerCase()) ?? new Map<string, CatalogMethod>();
    // An overload listed twice: static if any listing is.
    const prev = m.get(i.name.toLowerCase());
    m.set(i.name.toLowerCase(), {
      key: `${i.owner}.${i.name}`,
      returns: i.returns ?? prev?.returns ?? null,
      static: i.static === true || prev?.static === true,
    });
    out.set(i.owner.toLowerCase(), m);
  }
  return out;
}

/** Every built-in call of `files`, keyed as the header says. */
export function builtinCalls(
  files: readonly SourceFile[],
  ctx: SemanticContext,
  cat: Catalog,
): CallSite[] {
  const out: CallSite[] = [];
  for (const { path, root } of files) {
    const walk = (n: ALSyntaxNode): void => {
      if (n.kind === ALNodeKind.procedure_call) {
        const site = keyOf(n, ctx, cat);
        const where = enclosing(n);
        if (site !== null && where.executable)
          out.push({ key: site, file: path, procedure: where.procedure });
      }
      for (const c of n.namedChildren) walk(c);
    };
    walk(root);
  }
  return out;
}

const lookup = (cat: Catalog, owner: string, method: string): string | null =>
  cat.get(owner.toLowerCase())?.get(method.toLowerCase())?.key ?? null;

/**
 * An unqualified call's built-in, unless `node`'s object declares a procedure of that name: a global function (System,
 * Dialog, and since PR-652 the Database and Text statics AL lets a call name unqualified: `Commit()`,
 * `CopyStr(...)`; since PR-659 the Session ones: `CurrentClientType()`, `BindSubscription(...)`), else a record method
 * where an implicit record is in scope (`implicitRecord`).
 * R1337: in a table or page extension, a procedure its base object declares counts as the object's own.
 */
function globalMethod(
  node: ALSyntaxNode,
  name: string,
  ctx: SemanticContext,
  cat: Catalog,
): CatalogMethod | null {
  if (declaresProcedure(node, name, ctx)) return null;
  const m = (owner: string, onlyStatic: boolean): CatalogMethod | undefined => {
    const x = cat.get(owner)?.get(name.toLowerCase());
    return x !== undefined && (!onlyStatic || x.static) ? x : undefined;
  };
  return (
    m("system", false) ??
    m("dialog", false) ??
    m("database", true) ??
    m("text", true) ??
    m("session", true) ??
    (implicitRecord(node) ? m("record", false) : undefined) ??
    null
  );
}

/**
 * Whether the object around `node` declares a procedure `name`; in a table or page extension, its base object counts
 * too. R1337: the symbol table keys members by scope key (`codeunit:X`), never by the bare name; asked by the bare
 * name, as before R1337, it never found the object's own procedure.
 */
function declaresProcedure(node: ALSyntaxNode, name: string, ctx: SemanticContext): boolean {
  const scope = objectScope(node);
  const base = scope?.childForFieldName("base_object");
  const baseKind =
    scope?.rawKind === ALNodeKind.tableextension
      ? "table"
      : scope?.rawKind === ALNodeKind.pageextension
        ? "page"
        : null;
  const owners = [
    enclosingObjectScopeKey(node),
    base === null || base === undefined || baseKind === null
      ? null
      : objectScopeKey(baseKind, strip(base.text)),
  ];
  return owners.some(
    (owner) =>
      owner !== null &&
      (ctx.symbols.resolveProcedure(owner, name) !== null ||
        ctx.symbols.uniqueProcedure(owner, name) !== null),
  );
}

/** The innermost object declaration around `node`, extensions included, or null. */
function objectScope(node: ALSyntaxNode): ALSyntaxNode | null {
  for (let n: ALSyntaxNode | null = node.parent; n !== null; n = n.parent)
    if (n.childForFieldName("object_name") !== null) return n;
  return null;
}

function hasProperty(objectNode: ALSyntaxNode, name: string): boolean {
  return declarationMembers(objectNode).some(
    (m) =>
      m.kind === ALNodeKind.property &&
      m.childForFieldName("name")?.text.toLowerCase() === name.toLowerCase(),
  );
}

/**
 * R1337: whether an unqualified record method has a record to bind to where `node` stands: a table or
 * tableextension, a page with a `SourceTable`, a pageextension, a report dataitem's trigger, or the `OnRun` of a
 * codeunit with `TableNo`. ponytail: a report request page's `SourceTable` is not read; it is rare.
 */
function implicitRecord(node: ALSyntaxNode): boolean {
  let trigger: string | null = null;
  for (let p: ALSyntaxNode | null = node.parent; p !== null; p = p.parent) {
    if (p.kind === ALNodeKind.trigger && trigger === null)
      trigger = strip(p.childForFieldName("name")?.text ?? "").toLowerCase();
    switch (p.rawKind) {
      case "report_dataitem":
      case ALNodeKind.table:
      case ALNodeKind.tableextension:
      case ALNodeKind.pageextension:
        return true;
      case ALNodeKind.page:
        return hasProperty(p, "SourceTable");
      case ALNodeKind.codeunit:
        return trigger === "onrun" && hasProperty(p, "TableNo");
    }
    if (p.childForFieldName("object_name") !== null) return false;
  }
  return false;
}

/** A resolved type: its base type, and for a `Record "X"` the table name. */
interface Typed {
  readonly base: string;
  readonly table: string | null;
}

/** `Joker` is the catalog's "depends on the arguments" return type: not a type the census can key by. */
function typed(typeText: string): Typed | null {
  const base = baseType(typeText);
  if (base.toLowerCase() === "joker") return null;
  return { base, table: base.toLowerCase() === "record" ? namedObject(typeText) : null };
}

const returnOf = (m: CatalogMethod | undefined): Typed | null =>
  m === undefined || m.returns === null ? null : typed(m.returns);

/** The table behind the implicit `Rec` where `node` stands: its table, or a tableextension's base table. */
function recTable(node: ALSyntaxNode, ctx: SemanticContext): string | null {
  const key = enclosingObjectScopeKey(node);
  if (key === null) return null;
  const i = key.indexOf(":");
  const kind = key.slice(0, i);
  const name = key.slice(i + 1);
  if (kind === "table") return name;
  if (kind === "tableextension")
    return (
      ctx.symbols.tableExtensions.find((e) => e.name.toLowerCase() === name.toLowerCase())
        ?.baseObject ?? null
    );
  return null;
}

function fieldType(table: string, member: string, ctx: SemanticContext): Typed | null {
  const name = strip(member).toLowerCase();
  const f = ctx.symbols.fieldsOf(table).find((x) => x.name.toLowerCase() === name);
  return f === undefined ? null : typed(f.typeText);
}

/**
 * PR-652: the type of a call's receiver, so one call keys alike however it is spelled (`B.Data`, `Rec.Data` and a
 * bare `Data` inside the table are all `Blob`). A name: a variable's declared type, `Rec`/`xRec`, or a field of the
 * implicit `Rec`. `X.F`: field F of X's project table. `X.M()`: M's return type in the catalog. Null when any step
 * is not established here (a field of a table the project does not declare, a method returning `Joker`).
 */
function typeOf(node: ALSyntaxNode, ctx: SemanticContext, cat: Catalog): Typed | null {
  if (node.kind === ALNodeKind.field_access) {
    const recv = node.childForFieldName("object");
    const member = node.childForFieldName("member");
    if (recv === null || member === null) return null;
    const t = typeOf(recv, ctx, cat);
    if (t === null) return null;
    if (t.base.toLowerCase() === "record")
      return t.table === null ? null : fieldType(t.table, member.text, ctx);
    // PR-655: a method AL lets a call name without parentheses (`Resp.Content`, `EI.CustomDimensions`).
    // ponytail: a query column or test page control named like one of its type's methods (`TP.Caption`) is typed as
    // that method (rare); skipping TestPage would instead lose every real `TP.Filter.SetFilter(...)`.
    return returnOf(cat.get(t.base.toLowerCase())?.get(strip(member.text).toLowerCase()));
  }
  if (node.kind === ALNodeKind.procedure_call) {
    const callee = node.childForFieldName("function");
    if (callee === null) return null;
    // PR-655: a global function's return (`LowerCase(T).EndsWith(...)`)
    if (callee.kind !== ALNodeKind.field_access)
      return returnOf(globalMethod(node, strip(callee.text), ctx, cat) ?? undefined);
    const recv = callee.childForFieldName("object");
    const member = callee.childForFieldName("member");
    if (recv === null || member === null) return null;
    const t = typeOf(recv, ctx, cat);
    if (t === null) return null;
    return returnOf(cat.get(t.base.toLowerCase())?.get(strip(member.text).toLowerCase()));
  }
  const v = resolveVarRef(node, ctx);
  if (v !== null) return typed(v.typeText);
  const low = strip(node.text).toLowerCase();
  const table = recTable(node, ctx);
  if (low === "rec" || low === "xrec") return { base: "Record", table };
  const f = table === null ? null : fieldType(table, node.text, ctx);
  if (f !== null) return f;
  // A type name used statically (`XmlElement.Create(...)`, `Text.CopyStr(...)`).
  return cat.has(low) ? { base: strip(node.text), table: null } : null;
}

/** A built-in call's key, or null for anything the catalog does not name (a project or dependency procedure). */
function keyOf(call: ALSyntaxNode, ctx: SemanticContext, cat: Catalog): string | null {
  const callee = call.childForFieldName("function");
  if (callee === null) return null;
  const own = (name: string): boolean => declaresProcedure(call, name, ctx);
  if (callee.kind !== ALNodeKind.field_access)
    return globalMethod(call, strip(callee.text), ctx, cat)?.key ?? null;
  const recv = callee.childForFieldName("object");
  const member = callee.childForFieldName("member");
  if (recv === null || member === null) return null;
  const method = strip(member.text);
  const chain = recv.kind === ALNodeKind.procedure_call || recv.kind === ALNodeKind.field_access;
  const r = strip(recv.text);
  const low = r.toLowerCase();
  if (!chain && (low === "rec" || low === "xrec"))
    return own(method) ? null : lookup(cat, "Record", method);
  const t = typeOf(recv, ctx, cat);
  if (t !== null) return lookup(cat, t.base, method);
  if (chain) {
    // An expression whose type is not established here: kept only when SOME type has the method.
    for (const methods of cat.values())
      if (methods.has(method.toLowerCase())) return `(chain).${method}`;
    return null;
  }
  // A static built-in (`IsolatedStorage.Get`) or an object-type reference (`Codeunit.Run`).
  return lookup(cat, r, method);
}

async function emittedFamilies(): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const f of Object.values(FAMILIES))
    for (const [name, text] of Object.entries(emitApp(f)))
      if (name.endsWith(".al"))
        files.push({ path: `${f.name}/${name}`, root: wrapRoot(parseAL(text)) });
  return files;
}

interface ReportMutant {
  readonly file: string;
  readonly procedureName?: string;
  readonly coveringTests?: readonly string[];
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      corpus: { type: "string" },
      catalog: { type: "string" },
      report: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });
  const { corpus, catalog, report, out } = values;
  if (corpus === undefined || catalog === undefined || out === undefined)
    throw new Error(
      "usage: census-builtin-use.ts --corpus <dir> --catalog <language-catalog.json> [--report <report.json>] --out <ranking.json>",
    );
  const cat = readCatalog(JSON.parse(await Bun.file(catalog).text()));
  if (cat.size === 0)
    throw new Error(`census-builtin-use: ${catalog} names no method, refusing to report`);
  await initParser();
  const files = await collectAlFiles(corpus);
  if (files.length === 0)
    throw new Error(`census-builtin-use: no .al files under ${corpus}, refusing to report`);
  const calls = builtinCalls(files, buildSemanticContext(files), cat);
  const fam = await emittedFamilies();
  const covered = new Set(
    builtinCalls(fam, buildSemanticContext(fam), cat).map((c) => c.key.toLowerCase()),
  );
  if (covered.size === 0)
    throw new Error("census-builtin-use: the families' apps gave no call, refusing to report");

  const reach = new Map<string, Set<string>>();
  if (report !== undefined) {
    const r = JSON.parse(await Bun.file(report).text()) as { mutants: readonly ReportMutant[] };
    for (const m of r.mutants) {
      const k = `${m.file}|${(m.procedureName ?? "").toLowerCase()}`;
      const s = reach.get(k) ?? new Set<string>();
      for (const t of m.coveringTests ?? []) s.add(t);
      reach.set(k, s);
    }
    if (reach.size === 0)
      throw new Error(`census-builtin-use: ${report} has no mutants, refusing to weight`);
  }
  const rows = new Map<
    string,
    { calls: number; reachedCalls: number; tests: Set<string>; files: Set<string> }
  >();
  for (const c of calls) {
    const row = rows.get(c.key) ?? {
      calls: 0,
      reachedCalls: 0,
      tests: new Set(),
      files: new Set(),
    };
    row.calls += 1;
    row.files.add(c.file);
    const t = reach.get(`${c.file}|${(c.procedure ?? "").toLowerCase()}`);
    if (t !== undefined && t.size > 0) {
      row.reachedCalls += 1;
      for (const x of t) row.tests.add(x);
    }
    rows.set(c.key, row);
  }
  const ranking = [...rows.entries()]
    .map(([key, r]) => ({
      key,
      covered: covered.has(key.toLowerCase()),
      calls: r.calls,
      reachedCalls: r.reachedCalls,
      tests: r.tests.size,
      files: r.files.size,
    }))
    .sort((a, b) => b.tests - a.tests || b.calls - a.calls || a.key.localeCompare(b.key));
  await writeFile(
    out,
    `${JSON.stringify({ corpusFiles: files.length, calls: calls.length, familyKeys: covered.size, ranking }, null, 1)}\n`,
  );
  const un = ranking.filter((r) => !r.covered);
  console.log(
    `census-builtin-use: ${files.length} files, ${calls.length} built-in calls, ${rows.size} keys (${un.length} uncovered); families cover ${covered.size} keys`,
  );
}
