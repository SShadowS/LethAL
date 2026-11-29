/**
 * PR-537 (R1269 (b)): which AL test codeunits keep state across their tests, so v3's isolation `test` (one codeunit run,
 * globals kept) can run their setup once where BC's per-method path runs it per test. The rules are lethal-preproc's
 * PR-534 census (`/coord/handoff/PR-534/census/census.ts`), ported unchanged:
 *  - A test codeunit = a `codeunit` with the property `Subtype = Test`.
 *  - Globals = the variables of a `var` section directly in the object body; names compared case-insensitively, quotes
 *    stripped. A procedure whose parameters or locals reuse a global's name is skipped for it (shadowing).
 *  - Class A (an Initialize guard): a Boolean global G, and one procedure holding BOTH a guard test (an `if` whose
 *    condition is `G` and whose then-branch is an `exit`, directly or first-level in a `begin..end`; or an `if` whose
 *    condition is `not G`) AND the assignment `G := true`.
 *  - Class B: a global that is neither a Label nor a Codeunit, written in one procedure and read in a DIFFERENT one
 *    (triggers count as procedures). A write: the left of an assignment (`G.Field := ...` too); the receiver of a write
 *    method (`WRITE_METHODS`); an argument to `Clear` or `Evaluate`; an argument at a `var` parameter of a procedure of
 *    the same codeunit (by name, any overload). Anything else that names G is a read.
 *  - A file that throws or parses with errors is UNPARSED: named, never classified (never read as unshaped).
 * Shaped = A or B. Pure: no file access here.
 */
import { type ALSyntaxNode, parseAL, wrapRoot } from "@lethal/engine";

type N = ALSyntaxNode;

const WRITE_METHODS = new Set([
  "insert",
  "init",
  "modify",
  "delete",
  "deleteall",
  "modifyall",
  "setrange",
  "setfilter",
  "copy",
  "copyfilters",
  "reset",
  "transferfields",
  "validate",
  "rename",
  "setrecfilter",
  "setcurrentkey",
  "add",
  "remove",
  "removeat",
  "addrange",
  "set",
  "clear",
  "clearall",
  "settable",
  "setview",
]);
const WRITE_FUNCS = new Set(["clear", "evaluate"]);

const norm = (s: string): string => s.replace(/^"|"$/g, "").toLowerCase();
function walk(n: N, f: (x: N) => void): void {
  f(n);
  for (const c of n.namedChildren) walk(c, f);
}
const field = (n: N, name: string): N | null => n.childForFieldName(name);

/** One test codeunit's shape. `guards` are class A's globals, `carriers` class B's. */
export interface TestCodeunitShape {
  readonly name: string;
  readonly id: string;
  readonly tests: number;
  readonly A: boolean;
  readonly B: boolean;
  readonly guards: readonly string[];
  readonly carriers: readonly string[];
}

function props(cu: N): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of field(cu, "body")?.namedChildren ?? []) {
    if (p.rawKind !== "property") continue;
    const k = field(p, "name");
    const v = field(p, "value");
    if (k !== null && v !== null) m.set(norm(k.text), v.text.trim());
  }
  return m;
}

interface Proc {
  readonly name: string;
  readonly node: N;
  readonly shadow: Set<string>;
}

function classify(cu: N): TestCodeunitShape {
  const members = field(cu, "body")?.namedChildren ?? [];
  const globals = new Map<string, { isBool: boolean; isLabel: boolean; isCu: boolean }>();
  for (const m of members) {
    if (m.rawKind !== "var_section") continue;
    for (const d of field(m, "body")?.namedChildren ?? []) {
      if (d.rawKind !== "variable_declaration") continue;
      const t = (field(d, "type")?.text ?? "").trim().toLowerCase();
      const info = {
        isBool: t === "boolean",
        isLabel: t.startsWith("label"),
        isCu: /^codeunit\b/.test(t),
      };
      for (const nm of d.namedChildren)
        if (nm.fieldName === "name") globals.set(norm(nm.text), info);
    }
  }
  const procs: Proc[] = [];
  const localSigs = new Map<string, boolean[][]>();
  let tests = 0;
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    if (m === undefined) continue;
    if (m.rawKind !== "procedure" && m.rawKind !== "trigger_declaration") continue;
    const nm = field(m, "name");
    const name = nm !== null ? norm(nm.text) : "?";
    const shadow = new Set<string>();
    const varFlags: boolean[] = [];
    for (const c of m.namedChildren) {
      if (c.rawKind === "var_section") {
        for (const d of field(c, "body")?.namedChildren ?? [])
          for (const x of d.namedChildren) if (x.fieldName === "name") shadow.add(norm(x.text));
      }
      if (c.rawKind === "parameter_list") {
        for (const prm of c.namedChildren) {
          if (prm.rawKind !== "parameter") continue;
          const pn = field(prm, "name");
          if (pn !== null) shadow.add(norm(pn.text));
          varFlags.push(field(prm, "modifier") !== null);
        }
      }
    }
    if (m.rawKind === "procedure") {
      const arr = localSigs.get(name) ?? [];
      arr.push(varFlags);
      localSigs.set(name, arr);
      // the attributes are the attribute_item siblings directly before it
      let j = i - 1;
      let isTest = false;
      while (j >= 0 && members[j]?.rawKind === "attribute_item") {
        const it = members[j];
        if (it !== undefined)
          walk(it, (x) => {
            if (x.rawKind !== "attribute_content") return;
            const a = field(x, "name");
            if (a !== null && norm(a.text) === "test") isTest = true;
          });
        j--;
      }
      if (isTest) tests++;
    }
    procs.push({ name, node: m, shadow });
  }
  const writers = new Map<string, Set<string>>();
  const readers = new Map<string, Set<string>>();
  const setTrue = new Map<string, Set<string>>();
  const guardTest = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, k: string, v: string): void => {
    const s = map.get(k) ?? new Set<string>();
    s.add(v);
    map.set(k, s);
  };
  for (const pr of procs) {
    const pid = `${pr.name}@${pr.node.startIndex}`;
    walk(pr.node, (x) => {
      if (x.rawKind === "identifier" || x.rawKind === "quoted_identifier") {
        const par = x.parent;
        if (par !== null && par.rawKind === "member_expression" && x.fieldName === "member") return;
        const g = norm(x.text);
        const gi = globals.get(g);
        if (gi === undefined || pr.shadow.has(g)) return;
        if (x.fieldName === "name") return;
        let isWrite = false;
        if (par !== null && par.rawKind === "assignment_statement" && x.fieldName === "left") {
          isWrite = true;
          if (
            gi.isBool &&
            field(par, "operator")?.text === ":=" &&
            /^true$/i.test(field(par, "right")?.text ?? "")
          )
            add(setTrue, g, pid);
        } else if (
          par !== null &&
          par.rawKind === "member_expression" &&
          x.fieldName === "object"
        ) {
          let top: N = par;
          while (
            top.parent !== null &&
            top.parent.rawKind === "member_expression" &&
            top.fieldName === "object"
          )
            top = top.parent;
          const tp = top.parent;
          if (tp !== null && tp.rawKind === "assignment_statement" && top.fieldName === "left")
            isWrite = true;
          else if (
            tp !== null &&
            tp.rawKind === "call_expression" &&
            top.fieldName === "function"
          ) {
            const mem = field(top, "member");
            if (mem !== null && WRITE_METHODS.has(norm(mem.text))) isWrite = true;
          }
        } else if (par !== null && par.rawKind === "argument_list") {
          const call = par.parent;
          const fn = call !== null ? field(call, "function") : null;
          if (fn !== null && fn.rawKind !== "member_expression") {
            const fnn = norm(fn.text);
            const idx = par.namedChildren.findIndex((c) => c.startIndex === x.startIndex);
            if (WRITE_FUNCS.has(fnn)) isWrite = true;
            else if ((localSigs.get(fnn) ?? []).some((sig) => sig[idx] === true)) isWrite = true;
          }
        }
        add(isWrite ? writers : readers, g, pid);
      }
      if (x.rawKind === "if_statement") {
        const cond = field(x, "condition");
        const th = field(x, "then_branch");
        if (cond === null) return;
        let g: string | null = null;
        let isNot = false;
        if (cond.rawKind === "identifier" || cond.rawKind === "quoted_identifier")
          g = norm(cond.text);
        else if (cond.rawKind === "unary_expression" && /^not\b/i.test(cond.text.trim())) {
          const op = field(cond, "operand");
          if (op !== null && (op.rawKind === "identifier" || op.rawKind === "quoted_identifier")) {
            g = norm(op.text);
            isNot = true;
          }
        }
        if (g === null || pr.shadow.has(g)) return;
        let exits = false;
        if (th?.rawKind === "exit_statement") exits = true;
        else if (th?.rawKind === "code_block")
          for (const s of th.namedChildren.flatMap((b) => b.namedChildren))
            if (s.rawKind === "exit_statement") exits = true;
        if (isNot || exits) add(guardTest, g, pid);
      }
    });
  }
  const guards: string[] = [];
  const carriers: string[] = [];
  for (const [g, gi] of globals) {
    if (gi.isBool) {
      const t = guardTest.get(g);
      const s = setTrue.get(g);
      if (t !== undefined && s !== undefined && [...t].some((p) => s.has(p))) guards.push(g);
    }
    if (!gi.isLabel && !gi.isCu) {
      const w = writers.get(g);
      const r = readers.get(g);
      if (w !== undefined && r !== undefined && [...w].some((a) => [...r].some((b) => a !== b)))
        carriers.push(g);
    }
  }
  return {
    name: field(cu, "object_name")?.text.replace(/^"|"$/g, "") ?? "?",
    id: field(cu, "object_id")?.text ?? "?",
    tests,
    A: guards.length > 0,
    B: carriers.length > 0,
    guards,
    carriers,
  };
}

/** One source file's test codeunits, or why it was not classified. `initParser()` must have run. */
export function classifyShapeSource(
  src: string,
):
  | { readonly ok: true; readonly cus: readonly TestCodeunitShape[] }
  | { readonly ok: false; readonly why: string } {
  let root: N;
  try {
    root = wrapRoot(parseAL(src.replace(/^﻿/, "")));
  } catch {
    return { ok: false, why: "the parser threw" };
  }
  if (root.hasError) return { ok: false, why: "the tree has errors" };
  const cus: TestCodeunitShape[] = [];
  // A `#if`-wrapped object parses as `preproc_conditional_object` holding the declaration: look inside it, so a
  // wrapped codeunit is classified, never read as unshaped.
  const visit = (nodes: readonly N[]): void => {
    for (const o of nodes) {
      if (o.rawKind.startsWith("preproc_")) visit(o.namedChildren);
      if (o.rawKind !== "codeunit_declaration") continue;
      if (norm(props(o).get("subtype") ?? "") !== "test") continue;
      cus.push(classify(o));
    }
  };
  visit(root.namedChildren);
  return { ok: true, cus };
}

/** The shaped (A or B) test codeunits of a set of files, keyed by lower-cased name, and the files never classified. */
export function shapedTestCodeunits(
  files: readonly { readonly path: string; readonly text: string }[],
): {
  readonly shaped: ReadonlyMap<string, TestCodeunitShape>;
  readonly unparsed: readonly string[];
} {
  const shaped = new Map<string, TestCodeunitShape>();
  const unparsed: string[] = [];
  for (const f of files) {
    const r = classifyShapeSource(f.text);
    if (!r.ok) {
      unparsed.push(`${f.path} (${r.why})`);
      continue;
    }
    for (const c of r.cus) if (c.A || c.B) shaped.set(c.name.toLowerCase(), c);
  }
  return { shaped, unparsed };
}
