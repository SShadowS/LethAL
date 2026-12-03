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
 * - `System.Name`, `Dialog.Name` or `Record.Name` for an unqualified call (a global function, or a record method on the
 *   implicit `Rec`), unless the enclosing object declares a procedure of that name.
 * - `(chain).Method` when the receiver is itself an expression (its type is not resolved here) and some type has it.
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
import {
  type SemanticContext,
  buildSemanticContext,
} from "../packages/engine/src/semantic/context";
import { resolveVarRef } from "../packages/engine/src/semantic/resolve-var-ref";
import type { SourceFile } from "../packages/engine/src/semantic/symbol-table";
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
 * lowercase owner -> lowercase method -> `Owner.Method` as the catalog spells it.
 */
export type Catalog = ReadonlyMap<string, ReadonlyMap<string, string>>;

export function readCatalog(json: {
  items: readonly { area: string; owner: string; name: string }[];
}): Catalog {
  const out = new Map<string, Map<string, string>>();
  for (const i of json.items) {
    if (i.area !== "methods" || i.owner === "") continue;
    const m = out.get(i.owner.toLowerCase()) ?? new Map<string, string>();
    m.set(i.name.toLowerCase(), `${i.owner}.${i.name}`);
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
  cat.get(owner.toLowerCase())?.get(method.toLowerCase()) ?? null;

/** A built-in call's key, or null for anything the catalog does not name (a project or dependency procedure). */
function keyOf(call: ALSyntaxNode, ctx: SemanticContext, cat: Catalog): string | null {
  const callee = call.childForFieldName("function");
  if (callee === null) return null;
  const { object } = enclosing(call);
  const own = (name: string): boolean =>
    object !== null && ctx.symbols.resolveProcedure(object, name) !== null;
  if (callee.kind !== ALNodeKind.field_access) {
    // A global function (System, Dialog), else a record method on the implicit `Rec` inside a table or page.
    const name = strip(callee.text);
    if (own(name)) return null;
    return (
      lookup(cat, "System", name) ?? lookup(cat, "Dialog", name) ?? lookup(cat, "Record", name)
    );
  }
  const recv = callee.childForFieldName("object");
  const member = callee.childForFieldName("member");
  if (recv === null || member === null) return null;
  const method = strip(member.text);
  if (recv.kind === ALNodeKind.procedure_call || recv.kind === ALNodeKind.field_access) {
    // The receiver is an expression whose type is not resolved here: kept only when SOME type has the method.
    for (const methods of cat.values())
      if (methods.has(method.toLowerCase())) return `(chain).${method}`;
    return null;
  }
  const v = resolveVarRef(recv, ctx);
  if (v !== null) return lookup(cat, baseType(v.typeText), method);
  const r = strip(recv.text);
  const low = r.toLowerCase();
  if (low === "rec" || low === "xrec") return own(method) ? null : lookup(cat, "Record", method);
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
