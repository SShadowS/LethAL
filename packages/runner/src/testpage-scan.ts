/**
 * R-236c: which discovered tests have a reachable call that may open a TestPage, read from the test
 * app's SOURCE before anything is sent. Sending such a test into the fenced session gets at best
 * BC's refusal (R69) and at worst a lost reply and a wedged server tier
 * (docs/measurements/2026-09-27-nst-wedge-incidents.md). The reply cannot be recovered (R-236b).
 *
 * A static, safety-first policy: conditions are not evaluated, so an opening behind
 * `if GuiAllowed then` is refused too, and same-arity overloads are all walked. A receiver the
 * scanner cannot resolve to a plain declared name (parenthesised, subscripted, a with-statement's
 * implicit receiver, or a same-codeunit call with no matching procedure) refuses too when the
 * called name is itself opening-shaped, since the scanner cannot prove it is safe. Any other call
 * on a non-plain receiver (`Libs[1].Helper()`, `GetLib().Helper()`) is walked into every codeunit
 * the receiver's value can be; a receiver EXPRESSION of a kind the scanner does not model is a
 * loud error.
 * The undeclared-root rule: a receiver whose root NAME has no declaration the scanner collects is
 * read as a type name, a system object or a built-in function, never a codeunit instance, so no
 * call edge is followed from it. That is safe only because every form of declaration that can
 * hold a codeunit IS collected (parameters, var parameters, locals, globals, protected vars, named
 * return values, declarations inside `#if` regions); the test "declaration-form completeness:
 * every form that can hold a codeunit is in scope" in tests/testpage-scan.test.ts pins each form.
 * Documented limits, sent as before: handler-driven pages, helpers outside the test app or in
 * non-codeunit objects, Codeunit.Run, event subscribers, interfaces, and a bare zero-argument call
 * without parentheses in expression position (`B := Helper;`).
 *
 * Scope is read from the AST here, NOT through the engine: `collectVarDeclarations` keeps only the
 * first name of `A, B: TestPage X`, and `resolveVarRef` never resolves a member receiver. Either
 * would read as "not a TestPage" and send the test (see the roadmap items filed by R-236c).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ALSyntaxNode,
  type AttributeRun,
  attributeRun,
  initParser,
  memberArms,
  nameSegments,
  normalizeAlName,
  parseAL,
  spanText,
  visit,
  wrapRoot,
} from "@lethal/engine";
import type { TestMethodRef } from "./backend";
import { discoveredRelPaths } from "./line-filter";
import { testKeyOf } from "./selection";
import { walkFiles } from "./walk";

/** Checked against Microsoft Learn's TestPage/TestRequestPage method lists (Task 1 Step 0). */
const OPENING_METHODS = new Set(["openview", "openedit", "opennew", "trap"]);
/** Anchored at the start, but `array[...] of TestPage X` is a TestPage-typed declaration too. */
const PAGE_TYPE = /^\s*(?:array\s*\[[^\]]*\]\s*of\s+)?test(request)?page\b/i;
const CODEUNIT_TYPE = /^\s*codeunit\s+(.+?)\s*$/i;
const NAME_KINDS = new Set(["identifier", "quoted_identifier"]);
/** The grammar's `extras` that can sit between any two tokens and so show up as NAMED children:
 *  counted as an argument or read as a member name they silently drop a call (final review #1). */
const TRIVIA = new Set([
  "comment",
  "multiline_comment",
  "pragma",
  "preproc_region",
  "preproc_endregion",
  "preproc_define",
  "preproc_undef",
]);
/** Named children minus trivia: every POSITIONAL or counted read goes through this. */
const realChildren = (n: ALSyntaxNode): ALSyntaxNode[] =>
  n.namedChildren.filter((c) => !TRIVIA.has(c.rawKind));
/** `#if`/`#elif`/`#else`/`#endif` branch markers inside a `preproc_conditional*` wrapper: not real
 *  content, dropped before recursing into the wrapper's branches. */
const PREPROC_BRANCH_MARKER = new Set([
  "preproc_if",
  "preproc_elif",
  "preproc_else",
  "preproc_endif",
]);
/**
 * R424: a procedure whose HEADER is split by `#if` (tree-sitter-al 4.4.1): one header per arm and
 * one shared body. `preproc_split_procedure` shares its `var` section too; a
 * `preproc_split_procedure_preamble` has a `var` section per arm. Each arm is its own `Proc`
 * (`splitProcsOf`).
 */
const SPLIT_PROCEDURE = new Set(["preproc_split_procedure", "preproc_split_procedure_preamble"]);
/** A member a body walk stops at: a procedure, a trigger, or a split-header procedure. */
const isMemberKind = (kind: string): boolean =>
  kind === "procedure" || kind === "trigger_declaration" || SPLIT_PROCEDURE.has(kind);

/**
 * Unwraps every `preproc_conditional`/`preproc_conditional_var`/`preproc_conditional_object` node,
 * keeping EVERY branch: the scanner is static and safety-first, so a procedure, object or
 * declaration inside any `#if`/`#elif`/`#else` arm must be visible, not only the arm that would be
 * active at compile time for one particular build.
 */
function flattenPreproc(nodes: readonly ALSyntaxNode[]): ALSyntaxNode[] {
  const out: ALSyntaxNode[] = [];
  for (const n of nodes) {
    if (n.rawKind.startsWith("preproc_conditional")) {
      out.push(
        ...flattenPreproc(n.namedChildren.filter((c) => !PREPROC_BRANCH_MARKER.has(c.rawKind))),
      );
    } else {
      out.push(n);
    }
  }
  return out;
}

/** Thrown before anything is sent: a test whose reachable source could not be read is not sent. */
export class TestPageScanError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(
      `TestPage scan could not classify the test app, so nothing was sent (R-236c): ${reasons.join("; ")}`,
    );
    this.name = "TestPageScanError";
  }
}

export interface TestPageAnalysis {
  readonly refused: ReadonlyMap<string, string>;
  readonly errors: readonly string[];
  /** PR-307: the same errors by test key (`testKeyOf`); a test with none has no entry. Read only to label. */
  readonly errorsByTest: ReadonlyMap<string, readonly string[]>;
}

interface ErrorSite {
  readonly startIndex: number;
  /** The ERROR/MISSING node's own text: an unclosed object can swallow the next one whole, so its
   *  ERROR span can literally contain a later object's keyword (`docs/...`, review round 1 #5). */
  readonly text: string;
}

/** Every ERROR and MISSING node (MISSING carries the missing token's type, and its text is empty). */
function errorOffsets(root: ALSyntaxNode): ErrorSite[] {
  if (!root.hasError) return [];
  const out: ErrorSite[] = [];
  const walk = (n: ALSyntaxNode): void => {
    if (n.rawKind === "ERROR" || n.isMissing) out.push({ startIndex: n.startIndex, text: n.text });
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

/** An ERROR node's span can name an object kind it swallowed whole, not just the one it sits in. */
const SWALLOWS_CODEUNIT = /\bcodeunit\b/i;

const within = (off: number, n: ALSyntaxNode) => off >= n.startIndex && off <= n.endIndex;

/**
 * Is `n` lexically inside some enclosing `with_statement`'s body (not its `record:` target
 * expression)? A `with X do ...` shadows a bare call's receiver with `X`, which the scanner does
 * not resolve (review round 2, #B); stops at the enclosing procedure/trigger, since a with-statement
 * never spans a procedure boundary.
 */
function insideWithStatement(n: ALSyntaxNode): boolean {
  let cur = n.parent;
  while (cur !== null) {
    if (cur.rawKind === "with_statement") return true;
    if (isMemberKind(cur.rawKind)) return false;
    cur = cur.parent;
  }
  return false;
}

const NO_WITH: readonly Recv[] = Object.freeze([]);

/** R-371: the target expression of every with-statement enclosing `n`, innermost first. */
function withTargets(n: ALSyntaxNode): readonly Recv[] {
  let out: Recv[] | undefined;
  let cur = n.parent;
  while (cur !== null) {
    if (cur.rawKind === "with_statement") {
      const r = cur.childForFieldName("record");
      out ??= [];
      out.push(r === null ? { k: "opaque", kind: "with_statement" } : toRecv(r));
    }
    if (isMemberKind(cur.rawKind)) break;
    cur = cur.parent;
  }
  return out ?? NO_WITH;
}

/**
 * Plain facts only, no syntax nodes: no parse result may outlive the reading of its file. Under WASM a
 * kept tree lived in the wasm heap, and BC.History/BaseApp's 9,620 kept trees hit its 2,048 MB
 * ceiling and aborted; natively a kept ParsedAL still holds its source and flat arrays (R-236c's
 * memory test). A call site, in source pre-order, as the traversal will need it.
 */
type Site =
  /** A bare call (`Name(...)` or a call statement): same codeunit, possibly a with-receiver. */
  | {
      readonly kind: "bare";
      readonly name: string;
      readonly args: number;
      readonly inWith: boolean;
      /** R-371: the target of every enclosing with-statement, innermost first; empty outside one. */
      readonly withRecv: readonly Recv[];
      /** R-371: the first argument's text, read only for `Codeunit::X` in an object run. */
      readonly arg0: string | undefined;
      /** R-371: the arguments that can name a test-app object (`ArgFact`). */
      readonly argFacts: readonly ArgFact[];
    }
  /** `receiver.member`, called or not; `recv` is the receiver's shape, a bare name when plain. */
  | {
      readonly kind: "member";
      readonly recv: Recv;
      readonly receiver: string;
      readonly member: string;
      readonly args: number;
      readonly arg0: string | undefined;
      readonly argFacts: readonly ArgFact[];
      /** PR-36: the call sits inside an `asserterror` statement (an error there is expected). Read only by
       *  restrictive-default.ts. */
      readonly inAssertError?: true;
      /** R1486: the member expression is the left side of an assignment (`a.b.Value := x`). Read only by
       *  stale-part-scan.ts. */
      readonly assigned?: true;
    };

/**
 * R-371: an argument that can name a test-app object, as plain facts: an object reference
 * (`Report::"X"`, `Database::"T"`), a plain name (a variable, read against the caller's scope
 * later), `this`, or an integer literal (a codeunit id, read only for a run by id). Every other
 * argument shape (an expression, a field) is dropped. `at` is the argument's position.
 */
type ArgFact =
  | {
      readonly k: "ref";
      readonly at: number;
      readonly kind: string;
      readonly name: string;
      /** R698: a namespace-qualified chain. A run by id reads it as master did (a fallback). */
      readonly qualified?: true;
    }
  | { readonly k: "int"; readonly at: number; readonly value: string }
  /** Any other argument but a literal or an operator's result: its shape, read in the caller. */
  | { readonly k: "expr"; readonly at: number; readonly recv: Recv };

const NO_ARGS: readonly ArgFact[] = Object.freeze([]);

/**
 * A receiver expression as plain facts, enough to ask "which codeunit could this value be?"
 * (run 002, review r1 #1): a non-plain receiver was dropped as safe unless its member was
 * opening-shaped, so `Libs[1].OpenIt()` never reached `OpenIt`.
 */
type Recv =
  | { readonly k: "name"; readonly name: string }
  | { readonly k: "index"; readonly base: Recv }
  /** `recv.member(...)` or the paren-less `recv.member`. */
  | { readonly k: "member"; readonly recv: Recv; readonly member: string; readonly args: number }
  | { readonly k: "call"; readonly name: string; readonly args: number; readonly inWith: boolean }
  | { readonly k: "either"; readonly options: readonly Recv[] }
  /** A literal, an operator's result or an enum value: never a codeunit instance. */
  | { readonly k: "value" }
  /** A shape the scanner does not model: its type is unknown, which fails loudly. */
  | { readonly k: "opaque"; readonly kind: string };

const VALUE_KINDS =
  /^(?:string_literal|integer|decimal|boolean|date_literal|time_literal|datetime_literal|qualified_enum_value|database_reference|(?:additive|multiplicative|unary|comparison|logical|relational|equality|binary|in|range)_expression)$/;

function toRecv(n: ALSyntaxNode): Recv {
  // A variable may be named like a keyword (`Page`, `Report`): the grammar calls it keyword_identifier.
  if (NAME_KINDS.has(n.rawKind) || n.rawKind === "keyword_identifier")
    return { k: "name", name: n.text };
  if (VALUE_KINDS.test(n.rawKind)) return { k: "value" };
  switch (n.rawKind) {
    case "parenthesized_expression": {
      const [inner] = realChildren(n);
      return inner === undefined ? { k: "opaque", kind: n.rawKind } : toRecv(inner);
    }
    case "subscript_expression": {
      const base = n.childForFieldName("object");
      return base === null ? { k: "opaque", kind: n.rawKind } : { k: "index", base: toRecv(base) };
    }
    case "member_expression": {
      const [recv, name] = realChildren(n);
      if (recv === undefined || name === undefined) return { k: "opaque", kind: n.rawKind };
      return { k: "member", recv: toRecv(recv), member: name.text, args: 0 };
    }
    case "call_expression": {
      const fn = n.childForFieldName("function");
      const list = n.namedChildren.find((c) => c.rawKind === "argument_list");
      const args = list === undefined ? 0 : realChildren(list).length;
      if (fn !== null && NAME_KINDS.has(fn.rawKind))
        return { k: "call", name: fn.text, args, inWith: insideWithStatement(n) };
      if (fn !== null && fn.rawKind === "member_expression") {
        const inner = toRecv(fn);
        if (inner.k === "member") return { ...inner, args };
      }
      return { k: "opaque", kind: n.rawKind };
    }
    case "ternary_expression": {
      const a = n.childForFieldName("then_value");
      const b = n.childForFieldName("else_value");
      if (a === null || b === null) return { k: "opaque", kind: n.rawKind };
      return { k: "either", options: [toRecv(a), toRecv(b)] };
    }
    default:
      return { k: "opaque", kind: n.rawKind };
  }
}

const ARRAY_OF = /^\s*array\s*\[[^\]]*\]\s*of\s+([\s\S]*)$/i;

/**
 * R-389: one way a Variant variable of a procedure gets its value, as plain facts: assigned
 * (`V := <recv>`), a `foreach` loop variable, or handed as an argument to a call (`callee` as
 * written, `on` its receiver for a member call), which may fill it through a `var` parameter.
 * An array or collection of Variant is never traced (the fallback), so it has no facts.
 */
type VariantSource =
  | { readonly k: "assign"; readonly recv: Recv }
  | { readonly k: "foreach" }
  | {
      readonly k: "passed";
      readonly callee: string;
      readonly args: number;
      readonly at: number;
      readonly on: Recv | undefined;
    };

const VARIANT_TYPE = /^\s*variant\s*$/i;
const INTERFACE_TYPE = /^\s*interface\s+(.+?)\s*$/i;
/** R-389 (option a): how many traced Variants (parameters and locals, across callers) deep a
 *  trace goes before it falls back. */
const MAX_CALLER_DEPTH = 32;

/** The element types of a `List of [...]` / `Dictionary of [...]` text, split at top-level commas. */
const elementTypes = (text: string): string[] => text.match(/(?:"[^"]*"|[^,"])+/g) ?? [];

/** R-389: `plain` for a Variant, `container` for an array or collection that can hold one. */
function variantShape(t: string): "plain" | "container" | undefined {
  if (VARIANT_TYPE.test(t)) return "plain";
  const arr = ARRAY_OF.exec(t)?.[1];
  if (arr !== undefined) return variantShape(arr) === undefined ? undefined : "container";
  const elems = COLLECTION_OF.exec(t)?.[1];
  if (elems !== undefined && elementTypes(elems).some((e) => variantShape(e) !== undefined))
    return "container";
  return undefined;
}

const NO_SOURCES: ReadonlyMap<string, readonly VariantSource[]> = new Map();
const NO_POSITIONS: ReadonlySet<number> = new Set();
const NO_RECVS: readonly Recv[] = Object.freeze([]);

/** R-389: how the Variant names `tracked` get their values in `block`, and every `exit(<value>)`. */
function variantFacts(
  block: ALSyntaxNode,
  tracked: ReadonlySet<string>,
  exits: boolean,
): { sources: Map<string, VariantSource[]>; exitValues: Recv[] } {
  const sources = new Map<string, VariantSource[]>();
  const exitValues: Recv[] = [];
  const add = (raw: string, s: VariantSource): void => {
    const k = normalizeAlName(raw);
    if (!tracked.has(k)) return;
    const list = sources.get(k);
    if (list === undefined) sources.set(k, [s]);
    else list.push(s);
  };
  visit(block, (n) => {
    if (n.rawKind === "assignment_statement") {
      const l = n.childForFieldName("left");
      const r = n.childForFieldName("right");
      if (l === null || r === null) return;
      if (NAME_KINDS.has(l.rawKind)) add(l.text, { k: "assign", recv: toRecv(r) });
    } else if (n.rawKind === "foreach_statement") {
      const v = n.childForFieldName("variable");
      if (v !== null) add(v.text, { k: "foreach" });
    } else if (n.rawKind === "exit_statement" && exits) {
      const v = n.childForFieldName("return_value");
      if (v !== null) exitValues.push(toRecv(v));
    } else if (n.rawKind === "call_expression") {
      const fn = n.childForFieldName("function");
      const list = n.namedChildren.find((c) => c.rawKind === "argument_list");
      const args = list === undefined ? [] : realChildren(list);
      let callee: string | undefined;
      let on: Recv | undefined;
      if (fn !== null && NAME_KINDS.has(fn.rawKind)) callee = fn.text;
      else if (fn !== null && fn.rawKind === "member_expression") {
        const [recv, name] = realChildren(fn);
        callee = name?.text;
        on = recv === undefined ? undefined : toRecv(recv);
      }
      if (callee === undefined) return;
      for (const [at, a] of args.entries())
        if (NAME_KINDS.has(a.rawKind))
          add(a.text, { k: "passed", callee, args: args.length, at, on });
    }
  });
  return { sources, exitValues };
}

export interface Unit {
  /** R-371: `codeunit`, or the object kind of a non-codeunit unit (`table`, `pageextension`, ...). */
  readonly kind: string;
  readonly file: string;
  readonly id: number;
  readonly name: string; // normalised
  readonly display: string;
  readonly damaged: boolean;
  /** Every declared name -> EVERY type text it has across `#if` arms (run 003). */
  readonly globals: ReadonlyMap<string, readonly string[]>;
  /** R-371: the variables AL declares implicitly (`Rec`, `xRec`, a data item's name), read by
   *  the digest's walk only, so the TestPage scan's reading of a name did not change. */
  readonly implicit: ReadonlyMap<string, readonly string[]>;
  /** R-371: a non-codeunit object whose `Rec` type is not known here (see `buildObjectUnit`). */
  readonly implicitUnknown: boolean;
  readonly pageNamesAnywhere: ReadonlySet<string>;
  readonly procs: readonly Proc[];
  readonly problems: readonly string[];
  /** R-371: the codeunit's triggers (OnRun), or every trigger of a non-codeunit object, nested
   *  ones included. Apart from `procs`, so the TestPage scan never walks or matches one. */
  readonly triggers: readonly Proc[];
  /** R-371: holds an `[EventSubscriber]` procedure or says `EventSubscriberInstance = Manual`. */
  readonly subscriber: boolean;
  /** R-371: for a codeunit, SHA-256 of the object minus its procedures (the header, properties,
   *  globals and their initialisation, triggers, and the `#if` lines between members); for any
   *  other object, of its whole text. */
  readonly partsHash: string;
  /** R-371: SHA-256 of the whole object's text. */
  readonly textHash: string;
  /** R-371, non-codeunit units: `<kind>:<normalised name>` of the object it declares or, for an
   *  extension, extends. The units under one base key are one object's code. */
  readonly baseKey: string | undefined;
  /** R-371: the target of every `part(Name; Target)` in the object (a page's subpages), as
   *  written; `""` when the target could not be read. Empty for a codeunit. */
  readonly parts: readonly string[];
  /** R697: the objects the object's properties name, as written (`SourceTable`, `CardPageId`,
   *  `LookupPageId`, `DrillDownPageId`, `RunObject`, an xmlport/report data item's table). Empty
   *  for a codeunit. Their code runs when this object is opened or run. */
  readonly objectRefs: readonly ObjectRef[];
  /** R-371, an enum or enumextension: every implementation codeunit it names, as written
   *  (`Implementation = "I" = "C"` on a value, `DefaultImplementation`, ...). */
  readonly implementations: readonly string[];
  /** R-389: a codeunit's `implements` interfaces, or an interface's `extends` ones, as written:
   *  the interfaces whose variables can hold this codeunit (or an implementation of this one). */
  readonly implements: readonly string[];
  /** R-389: the file's `namespace` (normalised by `namespaceOf`), `""` for none. */
  readonly namespace: string;
  /** R-389: the file's `using` namespaces, normalised. */
  readonly usings: readonly string[];
  /** PR-36 (R1048): a codeunit's `TestPermissions` value as written, when it declares one. */
  readonly testPermissions?: string;
}

/** R-389: a namespace as written, normalised: each dotted segment unquoted and lower-cased. */
function namespaceOf(text: string): string {
  return (text.trim().match(/"[^"]*"|[^.]+/g) ?? [])
    .map((s) => normalizeAlName(s.trim().replace(/^"|"$/g, "")))
    .join(".");
}

/** R-389: a file's namespace and `using` directives, read once per file. */
interface FileNamespace {
  readonly namespace: string;
  readonly usings: readonly string[];
}

export interface Proc {
  readonly unit: Unit;
  /** Undefined when the procedure has no code block. */
  readonly sites: readonly Site[] | undefined;
  readonly name: string; // normalised
  readonly display: string;
  readonly params: number;
  /** The declared return type's text, when there is one. */
  readonly returnType: string | undefined;
  /** Parameters, named return value and locals -> every type text across `#if` arms. A name here
   *  hides every global of that name (ordinary shadowing). */
  readonly scope: ReadonlyMap<string, readonly string[]>;
  /** R-371: the normalised names a `[HandlerFunctions('A,B')]` attribute lists. */
  readonly handlers: readonly string[];
  /** R-371: SHA-256 of the procedure's span, its attributes included (R-278's span). */
  readonly spanHash: string;
  /** R-371: unique within the test app: `[<kind> ]<id>:<display>`, `#<n>` for a repeat (one
   *  counter over the whole app, so two `#if` arms of one object get two keys). Read only to
   *  explain a too-many-new-tests refusal, never to decide a verdict. */
  readonly key: string;
  /** R-371: carries an `[EventSubscriber]` attribute. */
  readonly subscriber: boolean;
  /** R-371: every `Codeunit::X` name and every integer literal of 1000 or more in the body, as
   *  written, and (R684) a `Report::`, `Page::`, `XmlPort::`, `Query::` or `Database::` reference as
   *  `<kind>::<name>`: where an id an Integer can carry may come from (`Scanner.foldIdTargets`). */
  readonly idRefs: readonly string[];
  /** R-389: an attribute says the platform or another app calls it (`PLATFORM_CALLED`). */
  readonly platformCalled: boolean;
  /** R-389: declared `local`, so only its own object can call it. */
  readonly local: boolean;
  /** R389 guard: declared `internal`, so only the test app and an `internalsVisibleTo` app can. */
  readonly internal: boolean;
  /** R-389: the parameters' names as written, in order. */
  readonly paramNames: readonly string[];
  /** R-389: the positions of its `var` parameters. */
  readonly varParams: ReadonlySet<number>;
  /** R-389: how each Variant in its scope gets a value. */
  readonly variantSources: ReadonlyMap<string, readonly VariantSource[]>;
  /** R-389: every `exit(<value>)`, kept only when the return type is a Variant. */
  readonly exitValues: readonly Recv[];
  /** R-389: the named return value's name as written, when there is one. */
  readonly returnName: string | undefined;
}

/** R-371: one parse of the test app, as plain facts, shared by the TestPage scan and the digest. */
export interface TestAppModel {
  /** The codeunits: the only units the TestPage scan reads. */
  readonly units: readonly Unit[];
  /** R-371: every other object with a name, as a walkable unit. */
  readonly objects: readonly Unit[];
  /** Parse damage inside a codeunit or outside every object: either could hide a target. */
  readonly suspect: readonly string[];
  /** R-371: every file with any parse damage; the digest's walk trusts no EXTERNAL then. */
  readonly damaged: readonly string[];
  /** SHA-256 of every file's normalised text, sorted: the whole-source fallback's input. */
  readonly fileHashes: readonly string[];
}

/** R-278's normalisation: line endings and trailing spaces and tabs only, and R-372's BOM. */
export const normalizeSource = (text: string): string =>
  text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "");

export const sha256 = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

function nameNode(n: ALSyntaxNode): ALSyntaxNode | undefined {
  return n.namedChildren.find((c) => NAME_KINDS.has(c.rawKind));
}

/** Adds `type` to `name`'s types: a name declared in two `#if` arms keeps BOTH (run 003, review r2:
 *  a Map that kept the last type walked only one arm's codeunit). Not named `declare`: Bun's
 *  transpiler dropped a statement `declare(...)` as a TypeScript ambient declaration, silently. */
function addType(into: Map<string, string[]>, name: string, type: string): void {
  const key = normalizeAlName(name);
  const list = into.get(key);
  if (list === undefined) into.set(key, [type]);
  else if (!list.includes(type)) list.push(type);
}

/**
 * Every name of every `variable_declaration` under `section`, into `into`. With `skipProcedures`,
 * a `procedure` subtree is not entered: see `procsInVarSection`, whose procedures' locals must not
 * read as globals. R424: nor is a split-header procedure's.
 */
function addDeclarations(
  section: ALSyntaxNode,
  into: Map<string, string[]>,
  where: string,
  problems: string[],
  skipProcedures = false,
): void {
  const walk = (d: ALSyntaxNode): void => {
    if (skipProcedures && (d.rawKind === "procedure" || SPLIT_PROCEDURE.has(d.rawKind))) return;
    if (d.rawKind === "variable_declaration") {
      const type = d.namedChildren.find((c) => c.rawKind === "type_specification")?.text ?? "";
      const names = d.namedChildren.filter((c) => NAME_KINDS.has(c.rawKind));
      if (names.length === 0 && PAGE_TYPE.test(type)) {
        problems.push(`${where}: a TestPage declaration whose name the scanner cannot read`);
      }
      for (const n of names) addType(into, n.text, type);
    }
    for (const c of d.children) walk(c);
  };
  walk(section);
}

/**
 * tree-sitter-al 4.4.1 parses an `#if` region that directly follows the global `var` section INSIDE
 * that section (`var_section > var_body > preproc_conditional_var > procedure`), where the AL
 * compiler places the same procedures at codeunit level (upstream tree-sitter-al #29). Kept until
 * the grammar is fixed. Every branch's procedures are returned, in source order. R424: a
 * split-header procedure directly after the global `var` section lands there too (measured).
 */
function procsInVarSection(section: ALSyntaxNode): ALSyntaxNode[] {
  const out: ALSyntaxNode[] = [];
  const walk = (n: ALSyntaxNode): void => {
    if (n.rawKind === "procedure" || SPLIT_PROCEDURE.has(n.rawKind)) {
      out.push(n);
      return;
    }
    for (const c of n.namedChildren) walk(c);
  };
  walk(section);
  return out;
}

/** `[Test]`, as an attribute item's text. */
const TEST_ATTRIBUTE = /^\[\s*Test\s*\]$/i;

/**
 * R420: `decl`'s attribute run, WIDENED (an attribute-only `#if`, S11's outer run) only when the
 * widened run holds a `[Test]`, i.e. for a test procedure. Every other member keeps R-278's
 * pre-R420 run exactly (siblings only, stopping at any `#if`), so a helper under the common
 * `#if not CLEAN24 [Obsolete(...)] #endif` keeps its span, its codeunit's parts and its
 * subscriber reading byte for byte.
 */
function memberRun(decl: ALSyntaxNode, andTrivia = false): AttributeRun {
  const wide = attributeRun(decl, andTrivia, decl.endIndex, true);
  const isTest = (a: ALSyntaxNode): boolean => TEST_ATTRIBUTE.test(a.text.trim());
  if (wide.attributes.some(isTest)) return wide;
  // R424: a split-header procedure whose `[Test]` sits inside an arm (V4) is a test procedure too.
  if (
    SPLIT_PROCEDURE.has(decl.rawKind) &&
    decl.children.some((c) => c.rawKind === "attribute_item" && isTest(c))
  )
    return wide;
  return attributeRun(decl, andTrivia, decl.endIndex, false);
}

const HANDLER_ATTRIBUTE = /^\[\s*HandlerFunctions\s*\(\s*'([^']*)'/i;
const SUBSCRIBER_ATTRIBUTE = /^\[\s*EventSubscriber\s*\(/i;
/** R-389: attributes under which the platform or another app calls the procedure: a subscriber,
 *  a test, a UI handler (`[MessageHandler]`, ...), a web service or external business event. */
const PLATFORM_CALLED =
  /^\[\s*(?:EventSubscriber|Test|ServiceEnabled|ExternalBusinessEvent|\w*Handler)\b/i;
const MANUAL_BINDING = /EventSubscriberInstance\s*=\s*Manual/i;

/**
 * R-371: `node`'s text with every procedure span in it cut out (attributes and the comments
 * directly above included), each remaining piece trimmed and blank ones dropped. What is left is
 * the object's header, properties, globals, triggers and the `#if` lines between members, and
 * adding or editing a procedure leaves it unchanged.
 */
function partsText(source: string, node: ALSyntaxNode): string {
  const cuts: Array<readonly [number, number]> = [];
  visit(node, (n) => {
    if (n.rawKind === "procedure") cuts.push(...memberRun(n, true).pieces);
  });
  cuts.sort((x, y) => x[0] - y[0]);
  const pieces: string[] = [];
  let at = node.startIndex;
  for (const [from, to] of cuts) {
    // Nested inside a cut already taken, or (S11) the outer run two arms' procedures share.
    if (from < at) {
      at = Math.max(at, to);
      continue;
    }
    pieces.push(source.slice(at, from));
    at = to;
  }
  pieces.push(source.slice(at, node.endIndex));
  return pieces
    .map((x) => normalizeSource(x).trim())
    .filter((x) => x.length > 0)
    .join("\n");
}

/** One declaration's header as `procFrom` reads it: a plain procedure or trigger, or one arm of a
 *  split-header procedure (R424). */
interface Header {
  readonly name: ALSyntaxNode;
  /** The `parameter` nodes. */
  readonly params: readonly ALSyntaxNode[];
  readonly returnType: string | undefined;
  readonly returnValue: ALSyntaxNode | undefined;
  /** R-389: the access modifier as written (`local`, `internal`, `protected`), or undefined. */
  readonly modifier: string | undefined;
  /** Every `var` section of the declaration: a plain procedure's one; a split arm's own (a
   *  preamble's) and the shared one. */
  readonly vars: readonly ALSyntaxNode[];
  readonly block: ALSyntaxNode | undefined;
  /** The member's attribute run; for a split arm, the run before the split node. */
  readonly run: AttributeRun;
  /** R424: a split arm's own attributes (V4), nearest first. Empty for a plain procedure. */
  readonly own: readonly ALSyntaxNode[];
}

/** A procedure or trigger as plain facts; `problems` is the scan's list, `null` for R-371 only. */
function procOf(
  p: ALSyntaxNode,
  unit: Unit,
  source: string,
  problems: string[] | null,
  keys: Map<string, number>,
): Proc | undefined {
  const name = nameNode(p);
  if (name === undefined) return undefined;
  const plist = p.namedChildren.find((c) => c.rawKind === "parameter_list");
  const block = p.namedChildren.find((c) => c.rawKind === "code_block");
  const vars = p.namedChildren.find((c) => c.rawKind === "var_section");
  return procFrom(
    {
      name,
      params: plist?.namedChildren.filter((c) => c.rawKind === "parameter") ?? [],
      returnType: p.childForFieldName("return_type")?.text,
      returnValue: p.childForFieldName("return_value") ?? undefined,
      modifier: p.childForFieldName("modifier")?.text,
      vars: vars === undefined ? [] : [vars],
      block,
      run: memberRun(p),
      own: [],
    },
    p.rawKind === "trigger_declaration",
    unit,
    source,
    problems,
    keys,
    block === undefined ? undefined : callSites(block),
    block === undefined ? NO_IDS : idRefsIn(block),
  );
}

/**
 * R424: one `Proc` per arm of a split-header procedure, never merged (plan r2 §3(a)). Each arm has
 * its own name, parameters, return type, named return value and (in a preamble) `var` section,
 * read from the node's children between two `#if`/`#elif`/`#else` markers (`memberArms`). Every
 * arm shares:
 * - the `var` section and body after `#endif`, so `sites` is one array for all of them;
 * - the attribute run before the split node, to which each arm adds its own attributes (V4), the
 *   handler lists as a union;
 * - the span: that run plus the WHOLE split node, so an edit to either arm's header or to the body
 *   moves every arm's span hash.
 * An arm with no readable name is left out, as `procOf` leaves out a procedure with none.
 */
function splitProcsOf(
  p: ALSyntaxNode,
  unit: Unit,
  source: string,
  problems: string[] | null,
  keys: Map<string, number>,
): Proc[] {
  let endif = -1;
  for (const [i, c] of p.children.entries()) if (c.rawKind === "preproc_endif") endif = i;
  const tail = endif < 0 ? [] : p.children.slice(endif + 1);
  const shared = tail.filter((c) => c.rawKind === "var_section");
  const block = tail.find((c) => c.rawKind === "code_block");
  const sites = block === undefined ? undefined : callSites(block);
  const idRefs = block === undefined ? NO_IDS : idRefsIn(block);
  const run = memberRun(p);
  const out: Proc[] = [];
  for (const arm of memberArms(p)) {
    const name = arm.find((c) => c.fieldName === "name");
    if (name === undefined) continue;
    const plist = arm.find((c) => c.rawKind === "parameter_list");
    const proc = procFrom(
      {
        name,
        params: plist?.namedChildren.filter((c) => c.rawKind === "parameter") ?? [],
        returnType: arm.find((c) => c.fieldName === "return_type")?.text,
        returnValue: arm.find((c) => c.fieldName === "return_value"),
        modifier: arm.find((c) => c.fieldName === "modifier")?.text,
        vars: [...arm.filter((c) => c.rawKind === "var_section"), ...shared],
        block,
        run,
        own: arm.filter((c) => c.rawKind === "attribute_item").reverse(),
      },
      false,
      unit,
      source,
      problems,
      keys,
      sites,
      idRefs,
      true,
    );
    out.push(proc);
  }
  return out;
}

/** The declarations of one member: `procOf`'s one, or a split-header procedure's arms. */
function procsOf(
  p: ALSyntaxNode,
  unit: Unit,
  source: string,
  problems: string[] | null,
  keys: Map<string, number>,
): Proc[] {
  if (SPLIT_PROCEDURE.has(p.rawKind)) return splitProcsOf(p, unit, source, problems, keys);
  const proc = procOf(p, unit, source, problems, keys);
  return proc === undefined ? [] : [proc];
}

function procFrom(
  h: Header,
  isTrigger: boolean,
  unit: Unit,
  source: string,
  problems: string[] | null,
  keys: Map<string, number>,
  sites: readonly Site[] | undefined,
  idRefs: readonly string[],
  deferKey = false,
): Proc {
  const id2 = h.name;
  const scope = new Map<string, string[]>();
  const paramNames: string[] = [];
  let varParams: Set<number> | undefined;
  for (const [i, prm] of h.params.entries()) {
    const n = nameNode(prm);
    const t = prm.namedChildren.find((c) => c.rawKind === "type_specification")?.text ?? "";
    if (n !== undefined) addType(scope, n.text, t);
    paramNames.push(n === undefined ? "" : n.text);
    if (prm.childForFieldName("modifier") !== null) {
      varParams ??= new Set();
      varParams.add(i);
    }
  }
  // A named return value (`procedure H() R: Codeunit Lib`) is a variable in its procedure
  // (run 002 re-review): unscoped, `R.Helper()` read as an undeclared name and was dropped.
  const { returnType, returnValue, run } = h;
  if (returnValue !== undefined && returnType !== undefined)
    addType(scope, returnValue.text, returnType);
  // A trigger's locals, and anything outside a codeunit, are read by R-371's walk only, so they
  // report no scan problem.
  for (const vars of h.vars)
    addDeclarations(
      vars,
      scope,
      `${unit.display}.${id2.text}`,
      isTrigger || problems === null ? [] : problems,
    );
  // R-389: only for the names a Variant can sit in, to keep the model small.
  const tracked = new Set<string>();
  for (const [n, ts] of scope) if (ts.some((t) => variantShape(t) === "plain")) tracked.add(n);
  const exits = returnType !== undefined && variantShape(returnType) === "plain";
  const facts =
    h.block !== undefined && (tracked.size > 0 || exits)
      ? variantFacts(h.block, tracked, exits)
      : undefined;
  const attributes = [...h.own, ...run.attributes].map((x) => x.text.trim());
  // R420: where the run took an `#if`, every `[HandlerFunctions]` in it, so every arm's (the
  // union). Otherwise the pre-R420 reading: the nearest `[HandlerFunctions]`, duplicates kept.
  // R424: a split arm's handlers are the union of its own attributes and the run before it.
  const handlers =
    run.conditional || h.own.length > 0
      ? [
          ...new Set(
            attributes
              .flatMap((t) => (HANDLER_ATTRIBUTE.exec(t)?.[1] ?? "").split(","))
              .map((x) => normalizeAlName(x.trim()))
              .filter((x) => x.length > 0),
          ),
        ]
      : (attributes.map((t) => HANDLER_ATTRIBUTE.exec(t)?.[1]).find((x) => x) ?? "")
          .split(",")
          .map((x) => normalizeAlName(x.trim()))
          .filter((x) => x.length > 0);
  const display = `${unit.display}.${id2.text}`;
  const kind = unit.kind === "codeunit" ? "" : `${unit.kind} `;
  const suffix = isTrigger ? " (trigger)" : "";
  const keyBase = `${kind}${unit.id}:${display}${suffix}`.toLowerCase();
  const keyFor = (): string => {
    const seen = keys.get(keyBase) ?? 0;
    keys.set(keyBase, seen + 1);
    return `${kind}${unit.id}:${display}${seen > 0 ? `#${seen}` : ""}${suffix}`;
  };
  // R424 review: a split arm is keyed AFTER every plain procedure of the app, so a plain
  // procedure keeps the key it had at 61ad4d84 and a test that never reaches a split member
  // keeps its digest. `finishDeferredKeys` numbers the arms, in source order.
  const proc: { -readonly [K in keyof Proc]: Proc[K] } = {
    unit,
    sites,
    idRefs,
    name: normalizeAlName(id2.text),
    display,
    params: h.params.length,
    returnType,
    scope,
    handlers,
    spanHash: sha256(normalizeSource(spanText(source, run))),
    key: "",
    subscriber: attributes.some((t) => SUBSCRIBER_ATTRIBUTE.test(t)),
    platformCalled: attributes.some((t) => PLATFORM_CALLED.test(t)),
    local: h.modifier !== undefined && /^\s*local\s*$/i.test(h.modifier),
    internal: h.modifier !== undefined && /^\s*internal\s*$/i.test(h.modifier),
    paramNames,
    varParams: varParams ?? NO_POSITIONS,
    variantSources: facts === undefined || facts.sources.size === 0 ? NO_SOURCES : facts.sources,
    exitValues: facts === undefined || facts.exitValues.length === 0 ? NO_RECVS : facts.exitValues,
    returnName: returnValue?.text,
  };
  if (deferKey) {
    const pending = DEFERRED_KEYS.get(keys) ?? [];
    pending.push(() => {
      proc.key = keyFor();
    });
    DEFERRED_KEYS.set(keys, pending);
  } else proc.key = keyFor();
  return proc;
}

/** The split arms whose keys wait for the plain procedures', per key counter. */
const DEFERRED_KEYS = new WeakMap<Map<string, number>, Array<() => void>>();

function finishDeferredKeys(keys: Map<string, number>): void {
  for (const assign of DEFERRED_KEYS.get(keys) ?? []) assign();
  DEFERRED_KEYS.delete(keys);
}

/** The value of a declaration_body-level property (`TableNo`, `SourceTable`), as written. */
function propertyValue(body: ALSyntaxNode | undefined, name: string): string | undefined {
  for (const c of flattenPreproc(body?.namedChildren ?? [])) {
    if (c.rawKind !== "property") continue;
    const m = /^\s*([A-Za-z]+)\s*=\s*([\s\S]*?)\s*;?\s*$/.exec(c.text);
    if (m?.[1] !== undefined && m[1].toLowerCase() === name.toLowerCase()) return m[2];
  }
  return undefined;
}

function buildUnit(
  file: string,
  node: ALSyntaxNode,
  errors: readonly ErrorSite[],
  source: string,
  keys: Map<string, number>,
  ns: FileNamespace,
): Unit {
  const id = Number(node.namedChildren.find((c) => c.rawKind === "integer")?.text);
  const display = (nameNode(node)?.text ?? "").replace(/^"|"$/g, "");
  const body = node.namedChildren.find((c) => c.rawKind === "declaration_body");
  const problems: string[] = [];
  const globals = new Map<string, string[]>();
  const pageNamesAnywhere = new Set<string>();
  const text = source.slice(node.startIndex, node.endIndex);
  // R-371: a codeunit with `TableNo` has an implicit `Rec` of that table in its OnRun.
  const implicit = new Map<string, string[]>();
  const tableNo = propertyValue(body, "TableNo");
  if (tableNo !== undefined) addType(implicit, "Rec", `Record ${tableNo}`);
  const testPermissions = propertyValue(body, "TestPermissions");
  const unitShell = {
    ...(testPermissions !== undefined ? { testPermissions } : {}),
    kind: "codeunit",
    file,
    id,
    name: normalizeAlName(display),
    display,
    damaged: errors.some((e) => within(e.startIndex, node)),
    globals,
    implicit,
    implicitUnknown: false,
    pageNamesAnywhere,
    problems,
    procs: [] as Proc[],
    triggers: [] as Proc[],
    subscriber: MANUAL_BINDING.test(text),
    partsHash: sha256(partsText(source, node)),
    textHash: sha256(normalizeSource(text)),
    baseKey: undefined,
    parts: [],
    objectRefs: [],
    implementations: [],
    implements: node.namedChildren
      .filter((c) => c.rawKind === "implements_clause")
      .flatMap((c) => c.namedChildren.filter((i) => i.fieldName === "interface"))
      .map((i) => i.text),
    namespace: ns.namespace,
    usings: ns.usings,
  };
  if (body !== undefined) {
    const members = flattenPreproc(body.namedChildren).flatMap((c) =>
      c.rawKind.endsWith("var_section") ? [c, ...procsInVarSection(c)] : [c],
    );
    for (const c of members) {
      if (c.rawKind.endsWith("var_section"))
        addDeclarations(c, globals, `${display} globals`, problems, true);
    }
    const all = new Map<string, string[]>();
    addDeclarations(body, all, `${display}`, []);
    for (const [n, ts] of all) if (ts.some((t) => PAGE_TYPE.test(t))) pageNamesAnywhere.add(n);
    for (const p of members) {
      // R424: a split-header procedure is a member too, one `Proc` per arm.
      if (!isMemberKind(p.rawKind)) continue;
      for (const proc of procsOf(p, unitShell, source, problems, keys)) {
        if (proc.subscriber) unitShell.subscriber = true;
        (p.rawKind === "trigger_declaration" ? unitShell.triggers : unitShell.procs).push(proc);
      }
    }
  }
  return unitShell;
}

/** `<x>Implementation = "I" = "C", "J" = D;`: every `C` and `D`, as written. */
function implementationsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b\w*Implementation\s*=\s*([^;]*);/gi)) {
    for (const pair of (m[1] ?? "").match(/(?:"[^"]*"|[^,"])+/g) ?? []) {
      const impl = /=\s*("[^"]*"|[^=]+?)\s*$/.exec(pair)?.[1];
      out.push(impl ?? "");
    }
  }
  return out;
}

/** R697: an object a property names. */
export interface ObjectRef {
  readonly kind: string;
  readonly raw: string;
  /** A candidate only (a `TableRelation` value holds field names too): folded when the test app
   *  declares it, never sent to `outside()`. */
  readonly soft?: true;
}

/** R697: the properties that name one kind of object (`RunObject` names its own kind). */
const PROPERTY_OBJECT_KIND: Readonly<Record<string, string | undefined>> = {
  sourcetable: "table",
  cardpageid: "page",
  lookuppageid: "page",
  drilldownpageid: "page",
};

/** A report, query or xmlport data item's name and table: `dataitem(Name; Table)`. */
const DATA_ITEM =
  /^\s*(?:dataitem|tableelement)\s*\(\s*("[^"]*"|[A-Za-z_]\w*)\s*;\s*([^)]+?)\s*\)/i;
const DATA_ITEM_KIND = /dataitem|tableelement/;

/**
 * R-371 (ruling B): a non-codeunit test-app object (table, page, report, extension, ...) as a
 * walkable unit. Its procedures and EVERY trigger in it, nested ones (field, action, data item)
 * included, so a walk that enters the object can walk them all. `partsHash` is its whole text:
 * any edit to the object is an edit to what a test that reaches it runs. Never seen by the
 * TestPage scan.
 */
function buildObjectUnit(
  file: string,
  node: ALSyntaxNode,
  errors: readonly ErrorSite[],
  source: string,
  kind: string,
  baseKey: string | undefined,
  extendsText: string | undefined,
  keys: Map<string, number>,
  ns: FileNamespace,
): Unit {
  const id = Number(node.namedChildren.find((c) => c.rawKind === "integer")?.text);
  const nameText = nameNode(node)?.text ?? "";
  const display = nameText.replace(/^"|"$/g, "");
  const body = node.namedChildren.find((c) => c.rawKind === "declaration_body");
  const globals = new Map<string, string[]>();
  for (const c of flattenPreproc(body?.namedChildren ?? [])) {
    if (c.rawKind.endsWith("var_section")) addDeclarations(c, globals, display, [], true);
  }
  // The implicit record variables AL declares for the object's code. Where their type is not
  // known here (a page with no SourceTable, a page or report extension), `implicitUnknown` makes
  // a trigger-capable call on one fall back.
  const implicit = new Map<string, string[]>();
  let recType: string | undefined;
  if (kind === "table") recType = `Record ${nameText}`;
  else if (kind === "tableextension" && extendsText !== undefined)
    recType = `Record ${extendsText}`;
  else if (kind === "page") {
    const src = propertyValue(body, "SourceTable");
    if (src !== undefined) recType = `Record ${src}`;
  }
  if (recType !== undefined) {
    addType(implicit, "Rec", recType);
    addType(implicit, "xRec", recType);
  }
  const parts: string[] = [];
  const objectRefs: ObjectRef[] = [];
  visit(node, (x) => {
    if (x.rawKind === "part_section") {
      const target = realChildren(x).filter((c) => c.rawKind !== "part_keyword")[1];
      parts.push(target === undefined || target.rawKind === "declaration_body" ? "" : target.text);
    }
    if (DATA_ITEM_KIND.test(x.rawKind)) {
      const m = DATA_ITEM.exec(x.text);
      if (m?.[1] !== undefined && m[2] !== undefined) {
        addType(implicit, m[1], `Record ${m[2]}`);
        objectRefs.push({ kind: "table", raw: m[2] });
      }
    }
    if (x.rawKind === "xmlport_element") {
      const m = DATA_ITEM.exec(x.text);
      if (m?.[2] !== undefined && /^\s*tableelement/i.test(x.text))
        objectRefs.push({ kind: "table", raw: m[2] });
    }
    if (x.rawKind === "property") {
      const m = /^\s*([A-Za-z]+)\s*=\s*([\s\S]*?)\s*;?\s*$/.exec(x.text);
      const name = m?.[1]?.toLowerCase();
      const value = m?.[2];
      if (name === "runobject" && value !== undefined) {
        const r = /^(codeunit|page|report|xmlport|query|table)\s*(?:::)?\s*(.+)$/i.exec(value);
        if (r?.[1] !== undefined && r[2] !== undefined)
          objectRefs.push({ kind: r[1].toLowerCase(), raw: r[2] });
      } else if (name === "tablerelation" && value !== undefined) {
        // Every name in the value is a candidate table (`if (...) "A" else "B"`, `"A".Field`).
        for (const t of value.match(/"[^"]*"|[A-Za-z_]\w*/g) ?? [])
          objectRefs.push({ kind: "table", raw: t, soft: true });
      } else if (name !== undefined && value !== undefined) {
        const kind = PROPERTY_OBJECT_KIND[name];
        if (kind !== undefined)
          objectRefs.push({ kind, raw: value.replace(/^table\s*::\s*/i, "") });
      }
    }
  });
  const text = normalizeSource(source.slice(node.startIndex, node.endIndex));
  const hash = sha256(text);
  const unit = {
    kind,
    file,
    id,
    name: normalizeAlName(display),
    display: `${kind} ${display}`,
    damaged: errors.some((e) => within(e.startIndex, node)),
    globals,
    implicit,
    implicitUnknown: recType === undefined,
    pageNamesAnywhere: new Set<string>(),
    problems: [],
    procs: [] as Proc[],
    triggers: [] as Proc[],
    subscriber: false,
    partsHash: hash,
    textHash: hash,
    baseKey,
    parts,
    objectRefs,
    implementations: kind.startsWith("enum") ? implementationsIn(text) : [],
    implements:
      kind === "interface"
        ? node.namedChildren.filter((c) => c.fieldName === "extends_interface").map((c) => c.text)
        : [],
    namespace: ns.namespace,
    usings: ns.usings,
  };
  const walk = (n: ALSyntaxNode): void => {
    if (isMemberKind(n.rawKind)) {
      for (const proc of procsOf(n, unit, source, null, keys))
        (n.rawKind === "trigger_declaration" ? unit.triggers : unit.procs).push(proc);
      return;
    }
    for (const c of n.namedChildren) walk(c);
  };
  walk(node);
  return unit;
}
/**
 * The argument count, and the first argument's text when it is an object reference
 * (`Codeunit::X`, which R-371's walk reads for an object run); `""` for any other first argument,
 * so no argument's text is kept that nothing reads.
 */
function argInfo(call: ALSyntaxNode): {
  args: number;
  arg0: string | undefined;
  argFacts: readonly ArgFact[];
} {
  const list = call.namedChildren.find((c) => c.rawKind === "argument_list");
  const real = list === undefined ? [] : realChildren(list);
  const first = real[0];
  let argFacts: ArgFact[] | undefined;
  for (const [at, a] of real.entries()) {
    let f: ArgFact | undefined;
    if (a.rawKind === "database_reference" || qualifiedRef(a)) {
      const m = /^\s*(\w+)\s*::\s*([\s\S]+?)\s*$/.exec(a.text);
      if (m?.[1] !== undefined && m[2] !== undefined)
        f = {
          k: "ref",
          at,
          kind: m[1].toLowerCase(),
          name: m[2],
          ...(a.rawKind === "database_reference" ? {} : { qualified: true as const }),
        };
    } else if (a.rawKind === "integer") {
      f = { k: "int", at, value: intLiteral(a.text) };
    } else {
      const recv = toRecv(a);
      if (recv.k !== "value") f = { k: "expr", at, recv };
    }
    if (f === undefined) continue;
    argFacts ??= [];
    argFacts.push(f);
  }
  return {
    args: real.length,
    arg0:
      first === undefined
        ? undefined
        : first.rawKind === "database_reference"
          ? first.text.trim()
          : "",
    argFacts: argFacts ?? NO_ARGS,
  };
}

/**
 * R698: `Codeunit::My.Ns.CU` parses as a member chain on the reference `Codeunit::My`. True for
 * such a chain (a member expression whose leftmost part is a `database_reference`), so the whole
 * chain is read as ONE reference, `<kind>::<qualified name>`.
 */
function qualifiedRef(n: ALSyntaxNode): boolean {
  let cur: ALSyntaxNode | undefined = n;
  if (cur.rawKind !== "member_expression") return false;
  while (cur?.rawKind === "member_expression") cur = cur.namedChildren[0];
  return cur?.rawKind === "database_reference";
}

const NO_IDS: readonly string[] = Object.freeze([]);

/**
 * R684: the kinds other than a codeunit that external code can run, or open, by an integer id
 * (`Report.Run(Id)`, `Page.Run(Id)`, `Xmlport.Run(Id)`, a query by id, `RecRef.Open(Id)`).
 */
const ID_RUN_KINDS = ["report", "page", "xmlport", "query", "table"] as const;
const ID_RUN_REF = /^\s*(report|page|xmlport|query|database)\s*::\s*([\s\S]+?)\s*$/i;
const KINDED_REF = /^(report|page|xmlport|query|table)::([\s\S]+)$/;
/** R685: the reference kinds `foldIdTargets` folds, so handing one out is no fallback. */
const FOLDED_REF_KINDS: ReadonlySet<string> = new Set([
  "codeunit",
  "page",
  "report",
  "xmlport",
  "query",
  "database",
]);

/** R699: an integer literal as its number's text, so `01000` and `1000` are one id in every lookup. */
function intLiteral(text: string): string {
  return text.trim().replace(/^0+(?=\d)/, "");
}

/**
 * `Proc.idRefs`: `Codeunit::X` names (bare), integer literals of 1000 or more, and (R684) a
 * reference to another kind in `ID_RUN_KINDS` as `<kind>::<name>`, `Database::` read as `table`.
 */
function idRefsIn(block: ALSyntaxNode): readonly string[] {
  let out: string[] | undefined;
  visit(block, (n) => {
    let v: string | undefined;
    // R698: every node of a chain is read too (the inner reference gives master's entry), so the
    // extra entries only widen.
    if (n.rawKind === "database_reference" || qualifiedRef(n)) {
      const m = /^\s*codeunit\s*::\s*([\s\S]+?)\s*$/i.exec(n.text);
      v = m?.[1];
      if (v === undefined) {
        const o = ID_RUN_REF.exec(n.text);
        const kind = o?.[1]?.toLowerCase();
        if (kind !== undefined && o?.[2] !== undefined)
          v = `${kind === "database" ? "table" : kind}::${o[2]}`;
      }
    } else if (n.rawKind === "integer") {
      const num = intLiteral(n.text);
      if (num.length >= 4) v = num;
    }
    if (v === undefined) return;
    out ??= [];
    out.push(v);
  });
  return out ?? NO_IDS;
}

/** The call sites under `block`, in the pre-order the traversal used to visit them live. */
function callSites(block: ALSyntaxNode): Site[] {
  const out: Site[] = [];
  const member = (
    m: ALSyntaxNode,
    args: number,
    arg0: string | undefined,
    argFacts: readonly ArgFact[],
  ): void => {
    const [receiver, name] = realChildren(m);
    if (receiver === undefined || name === undefined) return;
    let inAssertError = false;
    for (let p = m.parent; p !== null && p.startIndex >= block.startIndex; p = p.parent)
      if (p.rawKind === "asserterror_statement") {
        inAssertError = true;
        break;
      }
    const assigned =
      m.parent?.rawKind === "assignment_statement" &&
      m.parent.childForFieldName("left")?.startIndex === m.startIndex;
    out.push({
      kind: "member",
      recv: toRecv(receiver),
      receiver: receiver.text,
      member: name.text,
      args,
      arg0,
      argFacts,
      ...(inAssertError ? { inAssertError: true as const } : {}),
      ...(assigned ? { assigned: true as const } : {}),
    });
  };
  const bare = (
    n: ALSyntaxNode,
    name: string,
    args: number,
    arg0: string | undefined,
    argFacts: readonly ArgFact[],
  ): void => {
    const withRecv = withTargets(n);
    out.push({ kind: "bare", name, args, inWith: withRecv.length > 0, withRecv, arg0, argFacts });
  };
  visit(block, (n) => {
    if (n.rawKind === "call_expression") {
      const fn = n.childForFieldName("function");
      const { args, arg0, argFacts } = argInfo(n);
      if (fn === null) return;
      if (NAME_KINDS.has(fn.rawKind)) bare(n, fn.text, args, arg0, argFacts);
      else if (fn.rawKind === "member_expression") member(fn, args, arg0, argFacts);
      return;
    }
    if (n.rawKind === "member_expression") {
      const parent = n.parent;
      const isCallee =
        parent !== null &&
        parent.rawKind === "call_expression" &&
        parent.childForFieldName("function")?.startIndex === n.startIndex;
      if (!isCallee) member(n, 0, undefined, NO_ARGS);
      return;
    }
    if (n.rawKind === "call_statement") {
      const id = nameNode(n);
      if (id !== undefined) bare(n, id.text, 0, undefined, NO_ARGS);
    }
  });
  return out;
}

interface TestState {
  readonly visited: Set<Proc>;
  readonly reached: Set<Unit>;
  readonly unresolvedTargets: Set<string>;
  readonly problems: string[];
  reason: string | undefined;
}

/** R-371: what one digest walk reached. Built per test, hashed, and dropped at once. */
export interface ReachState {
  readonly procs: Set<Proc>;
  readonly units: Set<Unit>;
  /** Non-codeunit objects whose triggers were walked (`enterObject`), by base key. */
  readonly entered: Set<string>;
  /** R-389: codeunits folded whole as entries (`Scanner.foldEntryUnit`), each checked once. */
  readonly entryUnits: Set<Unit>;
  /** The first UNFOLLOWED edge met, in words; undefined while every edge was classified. */
  fallback: string | undefined;
}

export const newReachState = (): ReachState => ({
  procs: new Set(),
  units: new Set(),
  entered: new Set(),
  entryUnits: new Set(),
  fallback: undefined,
});

function fallBack(st: ReachState, why: string): void {
  st.fallback ??= why;
}

/** The object name a type or reference text ends in: the last dotted segment, quotes kept whole. */
function lastSegment(raw: string): string {
  return normalizeAlName(nameSegments(raw).at(-1) ?? raw);
}

/**
 * R-371 (the orchestrator's EXTERNAL condition): whether a reference is ONE plain name that the
 * test app's objects can be checked against: a bare identifier, or one quoted name (dots inside
 * the quotes are part of the name). R-389 (option a): also a namespace-qualified name, plain
 * names joined by dots (`System.RestClient."Http Response Message"`): every resolver here matches
 * a test-app object by the LAST segment (`unitsNamed`, `objectsNamed`, `implementationsOf`), so
 * when none has that name the reference is a dependency's object. An id and any other shape are
 * not, and a reference the test app does not declare is then UNFOLLOWED, never EXTERNAL.
 */
const PLAIN_NAME =
  /^\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))*\s*$/;

const OBJ_TYPE =
  /^\s*(codeunit|record|page|report|query|xmlport|testpage|testrequestpage)\s+(.+?)(?:\s+temporary)?\s*$/i;
const KIND_OF: Readonly<Record<string, string>> = {
  codeunit: "codeunit",
  record: "table",
  page: "page",
  testpage: "page",
  report: "report",
  testrequestpage: "report",
  query: "query",
  xmlport: "xmlport",
};
const RUN_ROOTS = new Set(["codeunit", "page", "report", "xmlport", "query"]);
const RUN_MEMBER = /^(run|execute|import|export|saveas|print|open|trap)/i;
const RECORD_TRIGGER = new Set([
  "insert",
  "modify",
  "delete",
  "deleteall",
  "modifyall",
  "validate",
  "rename",
]);
/** Names AL declares in non-codeunit code whose calls reach only the object's own triggers
 *  (walked whenever its code is entered) or the platform. */
const SYSTEM_ROOTS = new Set([
  "currpage",
  "currreport",
  "currxmlport",
  "currquery",
  "database",
  "session",
  "system",
  "companyproperty",
  "requestoptionspage",
]);

/** R-371: a type whose value may be a record of any table (folded, not fallen back). */
const HOLDS_RECORD = /^\s*(variant|recordref|fieldref)\b/i;
/**
 * R390: a record over a platform table that lists object ids, also as `array[n] of` and namespaced
 * (`System.Reflection.AllObj`). `Published Application` is left out: it lists apps, whose ids
 * nothing runs. Measured cost on the final rule (`/coord/handoff/R-175/digest-diff/`): 20 more tests
 * on the fallback across BC.History, CDO and DO.
 */
const PLATFORM_ID_TABLE =
  /^\s*(?:array\s*\[[^\]]*\]\s*of\s+)?record\s+(?:[\w.]+\.)?("?)(allobjwithcaption|allobj|object|object metadata|application object metadata)\1\s*(?:temporary\s*)?$/i;
/** R-371: the position(s) of the codeunit-id arguments of a platform run by id, by `root.member`;
 *  the bare `StartSession` is `reachBare`'s. */
const RUN_BY_ID: Readonly<Record<string, readonly number[]>> = {
  "session.startsession": [1],
  "taskscheduler.createtask": [0, 1],
  "currpage.enqueuebackgroundtask": [1],
};
/** R-371: `List of [...]` and `Dictionary of [...]`, with the element types' text. */
const COLLECTION_OF = /^\s*(?:list|dictionary)\s+of\s*\[([\s\S]*)\]\s*$/i;
const NO_RUN: ReadonlySet<number> = new Set();

/**
 * R466: the implicit variable `key` as `p` sees it. A TableNo codeunit's `Rec` exists in its
 * `OnRun` trigger only (alc 18.0.43: AL0118 in any other procedure, measured under R-458; the
 * engine's `implicitRecordShadowsGlobals` agrees). The trigger is checked by NAME as well as by
 * membership: a codeunit's `triggers` holds every trigger it declares (an install codeunit's
 * `OnInstallAppPerCompany`, for one), not only `OnRun`. Other kinds are unchanged.
 */
function implicitAt(p: Proc, key: string): readonly string[] | undefined {
  if (p.unit.kind === "codeunit" && !(p.name === "onrun" && p.unit.triggers.includes(p))) {
    return undefined;
  }
  return p.unit.implicit.get(key);
}

/**
 * R389 guard (`closed-world.ts`): whether only the test app can call its `public` (and
 * `protected`) procedures, and its `internal` ones. True only when the server measured that no
 * published app depends on the test app; `internal` also needs no `internalsVisibleTo`.
 */
export interface ClosedWorld {
  readonly public: boolean;
  readonly internal: boolean;
}

/** The guard's fall-back answer: every non-`local` procedure can be called from outside. */
export const OPEN_WORLD: ClosedWorld = { public: false, internal: false };

export class Scanner {
  /** Every unit by `String(id)` and by name, in `units` order: a linear filter per call site was
   *  349 of BaseApp's 415 s (CPU profile, R-236c round 2). */
  private readonly byKey = new Map<string, Unit[]>();
  /** R-371: `<kind>:<name or id>` of an object -> the test-app units declaring or extending it. */
  private readonly otherByBase = new Map<string, Unit[]>();
  /** R-371: every test-app table and tableextension unit (case 14). */
  private readonly tableUnits: readonly Unit[];
  /** R-371: the name of every procedure any test-app object declares. */
  private readonly procNames = new Set<string>();
  /** R-371: any file of the test app has parse damage. */
  private readonly anyDamage: boolean;
  /** R-371: a test-app codeunit's id is below 1000, which `Proc.idRefs` does not keep. */
  private readonly lowIds: boolean;
  /** R684: every non-extension test-app object of an `ID_RUN_KINDS` kind. */
  private readonly idRunObjects: readonly Unit[];
  /** R684: one of `idRunObjects` has an id below 1000, which `Proc.idRefs` does not keep. */
  private readonly lowObjectIds: boolean;
  /** `normalizeAlName` per distinct text, once: a walk asks for the same few names millions of
   *  times on a large suite, and each answer was a fresh string (R-371's RSS measurement). */
  private readonly normCache = new Map<string, string>();
  /** R390: `platformIdTable` per procedure, once: `reach` asks for every procedure of every test. */
  private readonly platformCache = new Map<Proc, string | undefined>();
  /** `unitsFor` per distinct type text, once, for the same reason. */
  private readonly unitsForCache = new Map<string, Unit[]>();
  /** R-389: interface name -> the test-app codeunits and interfaces naming it in `implements`. */
  private readonly implementers = new Map<string, Unit[]>();
  /** R-389: the normalised name of every interface the test app declares. */
  private readonly testAppInterfaces = new Map<string, Set<string>>();
  /** R-389: every test-app unit with an `implements` (or interface `extends`) list. */
  private readonly implementing: Unit[] = [];
  private unknownAncestryCache: Set<Unit> | undefined;
  /** R-389 (option a): every name a `[HandlerFunctions]` lists (the platform calls those). */
  private readonly handlerNames = new Set<string>();
  /** R-389 (option a): `name|arity` -> every call site of that name and arity in the test app. */
  private callSiteIndex: Map<string, Array<{ q: Proc; site: Site }>> | undefined;
  private readonly allProcs: readonly Proc[];
  /** R-389: `name|arity` -> the `var` positions of every test-app procedure of that name and arity. */
  private readonly varPositions = new Map<string, Set<number>>();

  private norm(raw: string): string {
    let v = this.normCache.get(raw);
    if (v === undefined) {
      v = normalizeAlName(raw);
      this.normCache.set(raw, v);
    }
    return v;
  }

  constructor(
    model: TestAppModel,
    private readonly closedWorld: ClosedWorld = OPEN_WORLD,
  ) {
    const add = (map: Map<string, Unit[]>, k: string, u: Unit): void => {
      const list = map.get(k);
      if (list === undefined) map.set(k, [u]);
      else if (!list.includes(u)) list.push(u);
    };
    for (const u of model.units) {
      for (const k of new Set([String(u.id), u.name])) add(this.byKey, k, u);
      for (const p of u.procs) this.procNames.add(p.name);
    }
    for (const u of model.objects) {
      const kind = u.kind.replace(/extension$/, "");
      if (u.baseKey !== undefined) add(this.otherByBase, u.baseKey, u);
      if (!u.kind.endsWith("extension")) add(this.otherByBase, `${kind}:${u.id}`, u);
      for (const p of u.procs) this.procNames.add(p.name);
    }
    this.tableUnits = model.objects.filter(
      (u) => u.kind === "table" || u.kind === "tableextension",
    );
    this.anyDamage = model.damaged.length > 0;
    this.lowIds = model.units.some((u) => u.id < 1000);
    const idRunKinds: ReadonlySet<string> = new Set(ID_RUN_KINDS);
    this.idRunObjects = model.objects.filter((u) => idRunKinds.has(u.kind));
    this.lowObjectIds = this.idRunObjects.some((u) => u.id < 1000);
    this.allProcs = [...model.units, ...model.objects].flatMap((u) => [...u.procs, ...u.triggers]);
    for (const u of [...model.units, ...model.objects]) {
      for (const i of u.implements) add(this.implementers, lastSegment(i), u);
      if (u.kind === "interface") {
        const spaces = this.testAppInterfaces.get(u.name) ?? new Set<string>();
        spaces.add(u.namespace);
        this.testAppInterfaces.set(u.name, spaces);
      }
      if (u.implements.length > 0) this.implementing.push(u);
      for (const p of u.procs) for (const h of p.handlers) this.handlerNames.add(h);
      for (const p of u.procs) {
        if (p.varParams.size === 0) continue;
        const k = `${p.name}|${p.params}`;
        const set = this.varPositions.get(k) ?? new Set<number>();
        for (const i of p.varParams) set.add(i);
        this.varPositions.set(k, set);
      }
    }
  }

  /**
   * R-389: every test-app codeunit an `Interface <raw>` variable can hold: each codeunit that
   * implements it, or implements an interface that extends it, transitively through the test
   * app's own interfaces. A dependency's implementations are EXTERNAL (the dependency
   * fingerprint). An interface the test app does not declare may also be extended by another
   * interface the test app does not declare (`IDerived extends IBase` in a dependency), which the
   * walk cannot see: so for such an interface, every test-app codeunit whose ancestry reaches a
   * non-test-app interface counts too (final review, hole 3). A test-app interface cannot be
   * extended by a dependency's (it cannot name the test app's types), so it needs only the first.
   * Re-review #2: "the test app declares it" is decided with the namespace (`ownsInterface`), not
   * the last name segment, so a test-app `Tests.IBase` does not hide a dependency's `Dep.IBase`.
   */
  private implementationsOf(raw: string, from: Unit): Unit[] {
    const out = this.implementersOf([lastSegment(raw)]);
    if (!this.ownsInterface(raw, from)) for (const u of this.unknownAncestry()) out.add(u);
    return [...out];
  }

  /**
   * R-389 re-review #2: whether the interface reference `raw`, written in `from`'s file, resolves to
   * a test-app interface. A qualified name must equal a test-app interface's namespace plus name;
   * an unqualified one resolves through the file's own namespace, its `using` directives, or no
   * namespace. Anything else, an ambiguity with a dependency's interface included (the walk cannot
   * see those), counts as not the test app's: the safe answer, since it adds the unknown-ancestry
   * fold.
   */
  private ownsInterface(raw: string, from: Unit): boolean {
    const segments = raw.trim().match(/"[^"]*"|[^.]+/g) ?? [raw];
    const spaces = this.testAppInterfaces.get(lastSegment(raw));
    if (spaces === undefined) return false;
    if (segments.length > 1) return spaces.has(namespaceOf(segments.slice(0, -1).join(".")));
    return [from.namespace, ...from.usings, ""].some((n) => spaces.has(n));
  }

  /** Every test-app codeunit implementing one of `names`, through test-app `extends`. */
  private implementersOf(names: Iterable<string>): Set<Unit> {
    const out = new Set<Unit>();
    const seen = new Set<string>();
    const go = (name: string): void => {
      if (seen.has(name)) return;
      seen.add(name);
      for (const u of this.implementers.get(name) ?? []) {
        if (u.kind === "codeunit") out.add(u);
        else go(u.name);
      }
    };
    for (const n of names) go(n);
    return out;
  }

  /** Every test-app codeunit whose `implements` ancestry names an interface that does not resolve
   *  to a test-app one (`ownsInterface`, in the declaring file), computed once. */
  private unknownAncestry(): Set<Unit> {
    if (this.unknownAncestryCache === undefined) {
      const out = new Set<Unit>();
      for (const u of this.implementing)
        for (const i of u.implements) {
          if (this.ownsInterface(i, u)) continue;
          if (u.kind === "codeunit") out.add(u);
          else for (const c of this.implementersOf([u.name])) out.add(c);
        }
      this.unknownAncestryCache = out;
    }
    return this.unknownAncestryCache;
  }

  /**
   * Every codeunit a `Codeunit <type text>` reference could plausibly name, ALL candidates, not
   * the first (review round 3): a reference is genuinely ambiguous without full AL symbol
   * resolution (which the scanner deliberately does not do), so every textually-plausible reading
   * is walked, and a call is resolved, or a test refused, if ANY of them says so.
   */
  unitsFor(typeText: string): Unit[] {
    let v = this.unitsForCache.get(typeText);
    if (v === undefined) {
      const raw = CODEUNIT_TYPE.exec(typeText)?.[1];
      v = raw === undefined ? [] : this.unitsNamed(raw);
      this.unitsForCache.set(typeText, v);
    }
    return v;
  }

  /** R-371: `unitsFor` on a reference that is already the name (`Codeunit::X` gives `X`). */
  private unitsNamed(raw: string): Unit[] {
    // A namespace-qualified reference (`Codeunit My.Tests."Lib"`) carries the namespace as leading
    // dotted segments OUTSIDE any quotes; the object itself is always the LAST such segment
    // (review round 1, #3). A quoted segment is kept whole even if it contains its own dot
    // (review round 2, #A): the quote-and-dot alternation matches a whole `"..."` run as one token.
    const segments = raw.match(/"[^"]*"|[^.]+/g) ?? [raw];
    const candidates = new Set<Unit>();
    // The WHOLE text as one literal name: only when it cannot itself be a namespace-dotted path,
    // i.e. it is a single quoted identifier or a bare name with no dots at all (one segment either
    // way). An UNQUOTED multi-segment reference (`Codeunit A.B`) must NOT be tried as a literal
    // name here, since it can coincidentally equal an UNRELATED codeunit's own quoted name
    // (`"A.B"`) that has nothing to do with namespace `A`'s object `B` (review round 3).
    if (segments.length === 1) {
      for (const u of this.byNameAll(this.norm(raw))) candidates.add(u);
    }
    const last = segments[segments.length - 1] ?? raw;
    for (const u of this.byNameAll(this.norm(last))) candidates.add(u);
    return [...candidates];
  }

  /** By id (numeric) or by declared name; both checked for every candidate string above. */
  private byNameAll(want: string): Unit[] {
    return this.byKey.get(want) ?? [];
  }

  walk(p: Proc, path: readonly string[], st: TestState): void {
    if (st.visited.has(p)) return;
    st.visited.add(p);
    st.reached.add(p.unit);
    const here = [...path, p.display];
    if (p.sites === undefined) return;
    for (const site of p.sites) {
      if (site.kind === "bare")
        this.sameCodeunitCall(p.unit, site.name, site.args, here, st, site.inWith);
      else this.member(p, site, here, st);
    }
  }

  /** Returns whether at least one procedure of `owner` matched (and was walked). */
  private calls(
    owner: Unit,
    rawName: string,
    args: number,
    path: readonly string[],
    st: TestState,
  ): boolean {
    const name = this.norm(rawName);
    let matched = false;
    for (const c of owner.procs) {
      if (c.name === name && c.params === args) {
        matched = true;
        this.walk(c, path, st);
      }
    }
    return matched;
  }

  /**
   * A call into the CALLING procedure's own codeunit (a bare name, `this.Name`, or a
   * with-statement's implicit receiver, which parses as a bare name too). When no procedure of
   * that name and arity exists, an ordinary call could not have compiled, so this is either a
   * with-statement's implicit receiver method or a shape the scanner does not otherwise resolve.
   * Refused when the name itself is opening-shaped (safety-first; review round 1, #6), or, for a
   * genuinely bare call, when it sits inside a `with` body: the scanner does not
   * resolve the with-target's own type, so an unresolved bare call there could be a call into that
   * codeunit instead (safety-first; review round 2, #B). `this.Name` passes `inWith` false, since an
   * explicit receiver is not ambiguous with a with-statement's implicit one.
   */
  private sameCodeunitCall(
    unit: Unit,
    rawName: string,
    args: number,
    path: readonly string[],
    st: TestState,
    inWith: boolean,
  ): void {
    const matched = this.calls(unit, rawName, args, path, st);
    if (matched) return;
    if (OPENING_METHODS.has(this.norm(rawName))) {
      st.reason ??= `${path.join(" -> ")} calls ${rawName} (unresolved same-codeunit call, safety-first)`;
      return;
    }
    if (inWith) {
      st.reason ??= `${path.join(" -> ")} calls ${rawName} inside a with-statement, unresolved in this codeunit (safety-first)`;
    }
  }

  private member(
    p: Proc,
    site: Extract<Site, { kind: "member" }>,
    path: readonly string[],
    st: TestState,
  ): void {
    const { args, receiver, member } = site;
    if (site.recv.k !== "name") {
      // A non-plain receiver (parenthesised, subscripted, chained, ...): an opening-shaped member
      // refuses outright (review round 1, #4). Any other member is a call edge on whatever
      // codeunit the receiver's value can be, walked like a plain one; a receiver whose type the
      // scanner cannot work out fails loudly, never "not an edge" (run 002, review r1 #1).
      if (OPENING_METHODS.has(this.norm(member))) {
        st.reason ??= `${path.join(" -> ")} calls ${receiver}.${member} on an unresolved receiver`;
        return;
      }
      const types = this.typesOf(p, site.recv);
      if (typeof types === "string") {
        st.problems.push(
          `${p.display} calls ${receiver}.${member}, and the scanner cannot tell what ${receiver} is (${types})`,
        );
        return;
      }
      for (const t of types) this.callOn(t, receiver, member, args, path, st);
      return;
    }
    const key = this.norm(site.recv.name);
    if (key === "this") {
      // `this` refers to the codeunit instance itself (review round 1, #1): not a declared name,
      // so it is never in scope/globals, and must not silently fall through as "not a TestPage".
      this.sameCodeunitCall(p.unit, member, args, path, st, false);
      return;
    }
    const types = p.scope.get(key) ?? p.unit.globals.get(key);
    if (types === undefined) {
      if (p.unit.pageNamesAnywhere.has(key)) {
        st.problems.push(
          `${p.display} uses ${receiver}, which matches a TestPage declaration the scanner cannot place in scope`,
        );
      }
      return;
    }
    for (const t of types) this.callOn(t, receiver, member, args, path, st);
  }

  /** `receiver.member(args)` where the receiver's declared type text is `type`. */
  private callOn(
    type: string,
    receiver: string,
    member: string,
    args: number,
    path: readonly string[],
    st: TestState,
  ): void {
    if (PAGE_TYPE.test(type) && OPENING_METHODS.has(this.norm(member))) {
      st.reason ??= `${path.join(" -> ")} calls ${receiver}.${member} on ${type.trim()}`;
      return;
    }
    if (!CODEUNIT_TYPE.test(type)) return;
    const targets = this.unitsFor(type);
    if (targets.length === 0) {
      st.unresolvedTargets.add(type.trim());
      return;
    }
    // Resolved if ANY candidate was found; walk every one, like overloads (review round 3).
    for (const target of targets) {
      st.reached.add(target);
      this.calls(target, member, args, path, st);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // R-371: the digest's walk. Every call edge is FOLLOWED, EXTERNAL or UNFOLLOWED, fail closed: an
  // edge not positively FOLLOWED or EXTERNAL is UNFOLLOWED, and an UNFOLLOWED edge sends the test
  // to the broad fallback (a digest of the whole test-app source). The cases are numbered as in
  // scripts/r371-reach-measure/RESULTS.md ("The classifier's cases"); cases 14, 15 and 16 are
  // FOLLOWED by walking the object's code (the r2 ruling on the subscriber closure, option B).
  // The TestPage scan above is not changed by any of this: it walks `walk`, which reads none of
  // R-371's facts.
  // ---------------------------------------------------------------------------------------------

  /** Walks `p` and everything it reaches into `st`. */
  reach(p: Proc, st: ReachState): void {
    if (st.procs.has(p)) return;
    st.procs.add(p);
    this.reachUnit(p.unit, st);
    // R390: an object id read from the platform names no test-app object in the source, so no
    // fold can follow it to the codeunit or report external code then runs.
    const platform = this.platformIdTable(p);
    if (platform !== undefined)
      fallBack(
        st,
        `${p.display} declares a Record ${platform}, whose object ids can be a test-app object's that code the walk does not follow runs (R390)`,
      );
    // Any code of a non-codeunit object can fire that object's triggers (`Modify(true)`,
    // `CurrPage.Update()`, ...): walk them all, and the test app's extensions' with them.
    if (p.unit.kind !== "codeunit" && p.unit.baseKey !== undefined)
      this.enterObject(p.unit.baseKey, st);
    // Case 4: a `[HandlerFunctions]` handler is looked up in the test's own codeunit; case 20.
    for (const h of p.handlers) {
      let found = false;
      for (const c of p.unit.procs) {
        if (c.name === h) {
          found = true;
          this.reach(c, st);
        }
      }
      if (!found) fallBack(st, `handler ${h} is named but not found in ${p.unit.display}`);
    }
    for (const site of p.sites ?? []) {
      if (site.kind === "bare") this.reachBare(p, site, st);
      else this.reachMember(p, site, st);
    }
  }

  /**
   * R390: the platform object-id table (`PLATFORM_ID_TABLE`) that `p`'s variables or parameters, its
   * object's globals, or its object's implicit records (`Rec` of a page's `SourceTable` or a
   * codeunit's `TableNo`, a report data item) are a record of, as written; undefined when none is.
   */
  private platformIdTable(p: Proc): string | undefined {
    if (this.platformCache.has(p)) return this.platformCache.get(p);
    let found: string | undefined;
    const all = [...p.scope.values(), ...p.unit.globals.values(), ...p.unit.implicit.values()];
    for (const types of all) {
      for (const t of types) {
        const m = PLATFORM_ID_TABLE.exec(t);
        if (m !== null) found ??= t.trim().replace(/^record\s+/i, "");
      }
    }
    this.platformCache.set(p, found);
    return found;
  }

  private reachUnit(u: Unit, st: ReachState): void {
    if (st.units.has(u)) return;
    st.units.add(u);
    if (u.damaged) fallBack(st, `${u.display} (${u.file}) does not parse cleanly`);
  }

  /**
   * R-371: walks EVERY trigger of every test-app unit under `baseKey` (the object and the test
   * app's extensions of it), nested field, action and data-item triggers included. Complete for
   * "which of this object's code can run": in AL an object's code is its triggers and its
   * procedures, a procedure runs only when called (and every call from a walked trigger is itself
   * a walked site), and `buildObjectUnit` collects every trigger in the object's text.
   */
  private enterObject(baseKey: string, st: ReachState): void {
    if (st.entered.has(baseKey)) return;
    st.entered.add(baseKey);
    for (const u of this.otherByBase.get(baseKey) ?? []) {
      this.reachUnit(u, st);
      for (const t of u.triggers) this.reach(t, st);
      // A page part's page runs with its host: its code is entered too. A part the test app does
      // not declare is a dependency's page (EXTERNAL) only by the same condition as any object.
      for (const raw of u.parts) {
        const found = this.objectsNamed("page", raw);
        for (const f of found) {
          this.reachUnit(f, st);
          if (f.baseKey !== undefined) this.enterObject(f.baseKey, st);
        }
        if (found.length === 0) this.outside("page", raw, `${u.display} part ${raw}`, st);
      }
      // R697: the objects its properties name run with it (a SourceTable's field triggers, an
      // action's RunObject, a card or lookup page). Only widens; `st.entered` ends a cycle.
      for (const { kind, raw, soft } of u.objectRefs) {
        const label = `${u.display} property ${kind} ${raw}`;
        if (kind === "codeunit") {
          const us = this.unitsNamed(raw);
          this.foldWhole(us, st);
          if (us.length === 0) this.outside("codeunit", raw, label, st);
          continue;
        }
        const found = this.objectsNamed(kind, raw);
        for (const f of found) this.foldObject(f, st);
        if (found.length === 0) {
          if (soft !== true) this.outside(kind, raw, label, st);
          else if (this.anyDamage)
            fallBack(
              st,
              `${label} is not in the test app, which has parse errors that could hide it`,
            );
        }
      }
    }
  }

  /** Cases 1-3: every same-arity procedure of that name in `owner`. */
  private reachCalls(owner: Unit, rawName: string, args: number, st: ReachState): boolean {
    const name = this.norm(rawName);
    let matched = false;
    for (const c of owner.procs) {
      if (c.name === name && c.params === args) {
        matched = true;
        this.reach(c, st);
      }
    }
    return matched;
  }

  /**
   * A bare or `this.` call in `u`'s own code. In a codeunit it resolves to the codeunit's own
   * procedures only. In any other object it can also resolve to a procedure of the object it
   * extends, or that its base declares (a tableextension's code calling its table's procedure),
   * so every test-app unit under the same base key is searched. A name one of them declares at no
   * arity that matched is not known to be a built-in, so it falls back. Returns whether the call
   * was handled (walked, or fallen back).
   */
  private reachOwn(u: Unit, rawName: string, args: number, st: ReachState): boolean {
    if (this.reachCalls(u, rawName, args, st)) return true;
    if (u.kind === "codeunit" || u.baseKey === undefined) return false;
    const name = this.norm(rawName);
    const kin = this.otherByBase.get(u.baseKey) ?? [];
    let matched = false;
    for (const k of kin) if (k !== u && this.reachCalls(k, rawName, args, st)) matched = true;
    if (matched) return true;
    if (kin.some((k) => k.procs.some((c) => c.name === name))) {
      fallBack(
        st,
        `${u.display} calls ${rawName}, which its object declares at no arity that matches`,
      );
      return true;
    }
    return false;
  }

  /** `X.Run()` on a test-app codeunit, or `Codeunit.Run(Codeunit::X)`: its OnRun trigger. */
  private runUnit(u: Unit, st: ReachState): void {
    this.reachUnit(u, st);
    for (const t of u.triggers) if (t.name === "onrun") this.reach(t, st);
  }

  private reachBare(p: Proc, site: Extract<Site, { kind: "bare" }>, st: ReachState): void {
    if (this.reachOwn(p.unit, site.name, site.args, st)) return;
    // Ruling 1 (R-371 r2): Bind/UnbindSubscription is NOT an edge. What it binds is a test-app
    // subscriber codeunit, and every such codeunit, with everything it reaches, is already in
    // EVERY test's digest (`subscriberFold` in test-digest.ts). Treating it as UNFOLLOWED would
    // only add the whole-source fallback a second time, for no coverage it does not already have.
    const nn = this.norm(site.name);
    if (nn === "bindsubscription" || nn === "unbindsubscription") return;
    // A bare name its own object does not declare, outside any `with`, is a built-in function:
    // only a built-in compiles there. Not an edge. (A built-in such as `Modify` in a table's code
    // can fire the object's own triggers, which `reach` walks on entering the object.) Unless it
    // is handed a reference to a test-app object (`StartSession(Id, Codeunit::"X")`): the
    // platform may run that object, which the walk does not follow.
    if (site.withRecv.length === 0) {
      const ran =
        nn === "startsession" ? this.runById(site.argFacts, site.args, [1], site.name, st) : NO_RUN;
      // In an extension, a name no test-app unit under its base declares may be a procedure of
      // the DEPENDENCY's base object, which runs code the walk does not follow: every argument
      // is read, not only object references.
      const inExtension = p.unit.kind.endsWith("extension");
      this.passesTestApp(p, site.argFacts, !inExtension, site.name, st, ran);
      return;
    }
    // Case 7 (I4): through every enclosing with-target's declared types; case 19 when unknown.
    const types: string[] = [];
    for (const r of site.withRecv) {
      const t = this.typesOf(p, r);
      // A with-target is a declared variable: an empty list is an undeclared name, unknown.
      if (typeof t === "string" || t.length === 0) {
        fallBack(
          st,
          `${p.display} calls ${site.name} inside a with-statement whose target's type is unknown`,
        );
        return;
      }
      types.push(...t);
    }
    for (const t of types) this.reachOn(t, "(with)", site.name, site.args, st, p, site.argFacts);
  }

  private reachMember(p: Proc, site: Extract<Site, { kind: "member" }>, st: ReachState): void {
    const { args, receiver, member, arg0 } = site;
    const nm = this.norm(member);
    const inObject = p.unit.kind !== "codeunit";
    if (site.recv.k !== "name") {
      const types = this.typesOf(p, site.recv);
      if (typeof types === "string") {
        // Case 18.
        fallBack(st, `${p.display} calls ${receiver}.${member} on a receiver of unmodelled shape`);
        return;
      }
      // In a non-codeunit object's code, a chain the walk types as nothing (`CurrPage.Part.Page`)
      // may still name a test-app procedure: not known complete, so it falls back.
      if (inObject && types.length === 0 && this.procNames.has(nm)) {
        fallBack(st, `${p.display} calls ${receiver}.${member}, whose receiver's type is unknown`);
        return;
      }
      for (const t of types) this.reachOn(t, receiver, member, args, st, p, site.argFacts);
      return;
    }
    const key = this.norm(site.recv.name);
    if (key === "this") {
      if (!this.reachOwn(p.unit, member, args, st) && p.unit.kind.endsWith("extension"))
        this.passesTestApp(p, site.argFacts, false, `this.${member}`, st);
      return;
    }
    const types = p.scope.get(key) ?? p.unit.globals.get(key) ?? implicitAt(p, key);
    if (types === undefined) {
      // An undeclared root is a type or system name (the scan's rule). The only call edges from
      // one are object runs (cases 5, 9 and 11).
      if (RUN_ROOTS.has(key) && RUN_MEMBER.test(member)) {
        this.objectRun(key, arg0, `${receiver}.${member}`, st, p, site.argFacts);
        return;
      }
      // A system call handed a reference to a test-app object may run it (`TaskScheduler`).
      const at = RUN_BY_ID[`${key}.${nm}`];
      const ran =
        at === undefined
          ? NO_RUN
          : this.runById(site.argFacts, args, at, `${receiver}.${member}`, st);
      this.passesTestApp(p, site.argFacts, true, `${receiver}.${member}`, st, ran);
      // Outside a codeunit, AL declares names the walk may not type (`Rec` on a page extension, a
      // report extension's data items): a call on one that could run test-app code falls back.
      if (
        inObject &&
        !SYSTEM_ROOTS.has(key) &&
        (RECORD_TRIGGER.has(nm) || RUN_MEMBER.test(member) || this.procNames.has(nm))
      )
        fallBack(st, `${p.display} calls ${receiver}.${member}, whose receiver's type is unknown`);
      return;
    }
    for (const t of types) this.reachOn(t, receiver, member, args, st, p, site.argFacts);
  }

  /** `Codeunit.Run(Codeunit::X)` and friends: by name, resolved; by id or variable, case 11. */
  private objectRun(
    root: string,
    arg0: string | undefined,
    label: string,
    st: ReachState,
    p: Proc,
    argFacts: readonly ArgFact[],
  ): void {
    const m =
      arg0 === undefined ? null : /^(codeunit|page|report|xmlport|query)\s*::\s*(.+)$/i.exec(arg0);
    const kind = m?.[1]?.toLowerCase();
    const raw = m?.[2];
    if (kind === undefined || raw === undefined || kind !== root) {
      fallBack(st, `${label} runs an object by id or through a variable`);
      return;
    }
    if (kind === "codeunit") {
      const us = this.unitsNamed(raw);
      if (us.length > 0) {
        for (const u of us) this.runUnit(u, st);
        return;
      }
    } else if (this.testAppObject(kind, raw, "run", 0, label, st)) return;
    this.outside(kind, raw, label, st, p, argFacts);
  }

  /**
   * The ruling on arguments (R-371): a test-app object handed to code the walk does not follow
   * (an EXTERNAL call, or a platform call) can have its code run there, unseen: a mock codeunit
   * through an interface parameter, a record whose triggers the callee fires, a report the callee
   * runs. Such a call is UNFOLLOWED. Read: an object reference to a test-app object; with
   * `refsOnly` false also `this` and a variable whose declared type is a test-app codeunit,
   * record, page or other object, or an Interface (its implementation may be a test-app
   * codeunit, which is not known here). An extension's object is not counted: every
   * test-app extension is in every digest already (`subscriberFold`).
   *
   * R685 narrows this: an id or reference of a test-app codeunit or `ID_RUN_KINDS` object is
   * folded by `foldIdTargets` (no fallback here), and a plain `Codeunit X` or `Interface I`
   * variable is folded as an entry in `argHolds`. `this`, a record, a page/report/xmlport/query
   * variable, an array or collection element and a mixed `#if` declaration still fall back.
   */
  private passesTestApp(
    p: Proc,
    facts: readonly ArgFact[],
    refsOnly: boolean,
    label: string,
    st: ReachState,
    skipAt: ReadonlySet<number> = NO_RUN,
  ): void {
    for (const f of facts) {
      if (skipAt.has(f.at)) continue;
      // R685: an id of a test-app codeunit or `ID_RUN_KINDS` object (an `int` whose `idOwner` is
      // defined, or a `ref` of an allow-listed kind) is no fallback: `foldIdTargets` folds every
      // reached procedure's `idRefs`, which name it (`traceParam` keeps its own fallbacks).
      if (f.k === "int") continue;
      let what: string | undefined;
      if (f.k === "ref") {
        if (
          !FOLDED_REF_KINDS.has(f.kind) &&
          this.isTestAppObject(f.kind === "database" ? "table" : f.kind, f.name)
        )
          what = `${f.kind}::${f.name}`;
      } else if (refsOnly) {
        this.builtinArg(p, f.recv, label, st);
        continue;
      } else what = this.argHolds(p, f.recv, st, label);
      if (what !== undefined) {
        fallBack(st, `${label} is handed ${what}, a test-app object, by ${p.display}`);
        return;
      }
    }
  }

  /**
   * Whether an argument's value can be a test-app object, in words, or undefined when it cannot.
   * Fail closed: a shape the walk does not model counts. A name is typed through the caller's
   * scope (`this` is the caller's own object); a subscript or member of an array or a collection
   * whose element can hold a test-app object counts; a call or member is typed by its return.
   */
  private argHolds(p: Proc, r: Recv, st: ReachState, label: string): string | undefined {
    switch (r.k) {
      case "value":
        return undefined;
      case "opaque":
        return `an argument of a shape the walk does not model (${r.kind})`;
      case "either":
        for (const o of r.options) {
          const w = this.argHolds(p, o, st, label);
          if (w !== undefined) return w;
        }
        return undefined;
      case "name": {
        const key = this.norm(r.name);
        if (key === "this") return "this";
        const types = p.scope.get(key) ?? p.unit.globals.get(key) ?? implicitAt(p, key);
        // Final review, hole 2: an undeclared name may be a parenthesis-less call.
        const call = types === undefined ? this.parenless(p, r.name) : undefined;
        if (call !== undefined) return this.argHolds(p, call, st, label);
        // A Variant or RecordRef may hold a record of any test-app table: every test-app table,
        // with its triggers and what they reach, is folded in (an unfollowed edge there falls
        // back).
        if (types?.some((t) => HOLDS_RECORD.test(ARRAY_OF.exec(t)?.[1] ?? t))) this.foldTables(st);
        // R-389: a Variant can also hold a test-app codeunit, which the external code can run:
        // what it can hold is traced in this procedure (`traceVariant`).
        const shapes = new Set(types?.map(variantShape));
        const why = `${label} is handed ${r.name} by ${p.display}`;
        if (shapes.has("container"))
          fallBack(
            st,
            `${why}: an array or collection of Variant, whose elements the walk cannot see`,
          );
        else if (shapes.has("plain")) this.traceVariant(p, r.name, why, st, false, []);
        const holding = types?.filter((t) => this.holdsTestApp(t)) ?? [];
        // R685: a plain test-app codeunit or Interface variable is folded as an entry (what
        // external code can call on it), not a fallback. Every type an `#if` arm declares must be
        // one; a record, a page variable, an array or collection element and `this` fall back.
        if (holding.length > 0 && holding.every((t) => this.plainEntryType(t))) {
          for (const t of holding) this.builtinHolds(t, why, st, p.unit);
          return undefined;
        }
        const held = holding[0];
        return held === undefined ? undefined : `${r.name} (${held.trim()})`;
      }
      case "index":
      case "member": {
        const base = r.k === "index" ? r.base : r.recv;
        const baseTypes =
          base.k === "name" && this.norm(base.name) !== "this"
            ? (p.scope.get(this.norm(base.name)) ??
              p.unit.globals.get(this.norm(base.name)) ??
              implicitAt(p, this.norm(base.name)) ??
              [])
            : this.typesOf(p, base);
        if (typeof baseTypes === "string") return `an argument of unknown type (${baseTypes})`;
        const coll = baseTypes.find(
          (t) => (ARRAY_OF.test(t) || COLLECTION_OF.test(t)) && this.holdsTestApp(t),
        );
        if (coll !== undefined) return `an element of ${coll.trim()}`;
        // R-389: an element of a Variant array or collection is not traced: the fallback.
        const vcoll = baseTypes.find((t) => variantShape(t) === "container");
        if (vcoll !== undefined) return `an element or a return of ${vcoll.trim()}`;
        if (r.k === "index") return undefined;
        break;
      }
      case "call":
        // A name no test-app object declares is a built-in or a dependency's procedure, and
        // neither can return a test-app type (a dependency cannot name one).
        if (!this.procNames.has(this.norm(r.name))) return undefined;
        break;
    }
    const types = this.typesOf(p, r);
    if (typeof types === "string") return `an argument of unknown type (${types})`;
    const held = types.find((t) => this.holdsTestApp(t) || variantShape(t) !== undefined);
    return held === undefined ? undefined : `a value of ${held.trim()}`;
  }

  /**
   * R-371 (external review r1 #3): every test-app codeunit a reached procedure names as a value
   * (`Codeunit::X`, or its literal id), folded whole, with what it reaches. Code outside the walk
   * can run a codeunit by an id it is handed, through an Integer argument, a field it reads back
   * or a global, and the walk does not follow values. Iterates to a fixpoint (a `Set` visits what
   * is added while it is iterated). `extra` are procedures whose ids count although they were not
   * reached (the test codeunit's other methods, whose writes the test can read back). With a
   * test-app codeunit whose id is below 1000 (`idRefs` keeps no such literal), every test-app
   * codeunit is folded. Stated limit: an id read from the platform (an AllObj loop) is not seen.
   *
   * R684: the same for every other kind external code can run or open by id (`ID_RUN_KINDS`): an
   * object a reached procedure names (`Report::X`, `Database::X`, ...) or by its literal id is
   * folded with `foldObject`, every trigger of it and of its extensions. With such an object below
   * 1000, every one is folded. The object half runs whatever `lowIds` says: only the codeunit
   * half is conditional (plan r2, review finding 1).
   */
  foldIdTargets(st: ReachState, extra: readonly Proc[] = []): void {
    const foldCodeunit = (raw: string): void => {
      this.foldWhole(this.unitsNamed(raw), st); // R698: a qualified name folds by its last segment
    };
    const foldObjects = (raw: string): boolean => {
      const kinded = KINDED_REF.exec(raw);
      if (kinded !== null) {
        const [, kind = "", name = ""] = kinded;
        for (const u of this.objectsNamed(kind, name)) this.foldObject(u, st);
        return true;
      }
      if (/^\d+$/.test(raw))
        for (const kind of ID_RUN_KINDS)
          for (const u of this.objectsNamed(kind, raw)) this.foldObject(u, st);
      return false;
    };
    if (this.lowObjectIds) for (const u of this.idRunObjects) this.foldObject(u, st);
    if (this.lowIds)
      for (const list of this.byKey.values()) for (const u of list) foldCodeunit(String(u.id));
    const foldRef = (r: string): void => {
      if (!foldObjects(r) && !this.lowIds) foldCodeunit(r);
    };
    for (const p of extra) for (const r of p.idRefs) foldRef(r);
    for (const p of st.procs) for (const r of p.idRefs) foldRef(r);
  }

  /**
   * R684: the kind of the test-app object whose id `value` is, for the two `int` checks: a
   * codeunit, else a non-extension object of an `ID_RUN_KINDS` kind; undefined for any other value.
   */
  private idOwner(value: string): string | undefined {
    if (this.byNameAll(value).length > 0) return "codeunit";
    for (const kind of ID_RUN_KINDS)
      if (this.objectsNamed(kind, value).some((u) => !u.kind.endsWith("extension"))) return kind;
    return undefined;
  }

  /** A codeunit folded whole: reached, with every procedure and trigger of it. */
  private foldWhole(us: readonly Unit[], st: ReachState): void {
    for (const u of us) {
      this.reachUnit(u, st);
      for (const c of [...u.procs, ...u.triggers]) this.reach(c, st);
    }
  }

  /** R-371: an object folded into every digest: entered, with its parts (`enterObject`). */
  foldObject(u: Unit, st: ReachState): void {
    this.reachUnit(u, st);
    if (u.baseKey !== undefined) this.enterObject(u.baseKey, st);
  }

  /**
   * R-371: an enum's implementation codeunit, folded into every digest: every procedure and
   * trigger of every test-app codeunit the name can be, and what they reach. A name the test app
   * does not declare is EXTERNAL only under `outside`'s condition. Returns the units found.
   */
  foldImplementation(raw: string, label: string, st: ReachState): Unit[] {
    const us = this.unitsNamed(raw);
    for (const u of us) this.foldEntryUnit(u, st);
    if (us.length === 0) this.outside("codeunit", raw, label, st);
    return us;
  }

  // ---------------------------------------------------------------------------------------------
  // R-389 (plan docs/superpowers/plans/2026-10-04-R-389-variant-interface-reach.md, r2): a value
  // handed to code the walk does not follow, in a Variant or an Interface, can be a test-app
  // codeunit that code runs. Part 1: a Variant ARGUMENT is traced inside the procedure that hands
  // it out. Part 2: an ENTRY procedure (one external code can call: a subscriber, every procedure
  // of a codeunit folded whole) can hand a value back through a `var` parameter or its return.
  // What the walk cannot see falls back (the whole-source digest); it never folds nothing.
  // ---------------------------------------------------------------------------------------------

  /** R-389: a codeunit external code can hold an instance of, folded whole: every procedure and
   *  trigger, what they reach, and what each hands back (`handOuts`). Once per `ReachState`. */
  foldEntryUnit(u: Unit, st: ReachState): void {
    if (st.entryUnits.has(u)) return;
    st.entryUnits.add(u);
    this.reachUnit(u, st);
    for (const c of [...u.procs, ...u.triggers]) this.foldEntryProc(c, st);
  }

  /** R-389: a procedure external code can call: reached, and its hand-outs read. */
  foldEntryProc(p: Proc, st: ReachState): void {
    this.reach(p, st);
    this.handOuts(p, st);
  }

  /** R-389 part 2: every `var` parameter and the return value of `p`, as a hand-out. By-value
   *  parameters are inputs: an assignment to one is not seen by the caller. */
  private handOuts(p: Proc, st: ReachState): void {
    for (const i of p.varParams) {
      const name = p.paramNames[i];
      if (name === undefined || name === "") continue;
      for (const t of p.scope.get(this.norm(name)) ?? [])
        this.handOutType(p, t, name, `${p.display} hands out ${name}`, st, false, false);
    }
    if (p.returnType !== undefined)
      this.handOutType(
        p,
        p.returnType,
        p.returnName,
        `${p.display} hands out its return value`,
        st,
        true,
        false,
      );
  }

  private handOutType(
    p: Proc,
    t: string,
    name: string | undefined,
    why: string,
    st: ReachState,
    isReturn: boolean,
    element: boolean,
  ): void {
    const arr = ARRAY_OF.exec(t)?.[1];
    if (arr !== undefined) {
      this.handOutType(p, arr, undefined, why, st, false, true);
      return;
    }
    const elems = COLLECTION_OF.exec(t)?.[1];
    if (elems !== undefined) {
      for (const e of elementTypes(elems)) this.handOutType(p, e, undefined, why, st, false, true);
      return;
    }
    const iface = INTERFACE_TYPE.exec(t)?.[1];
    // The type alone bounds what an Interface can hold: no tracing.
    if (iface !== undefined) this.foldInterface(iface, why, st, p.unit);
    else if (/^\s*(recordref|fieldref)\b/i.test(t)) this.foldTables(st);
    else if (!VARIANT_TYPE.test(t)) return;
    else if (element)
      fallBack(st, `${why}: an array or collection of Variant, whose elements the walk cannot see`);
    else {
      if (name !== undefined) this.traceVariant(p, name, why, st, true, []);
      if (isReturn) for (const r of p.exitValues) this.traceValue(p, r, why, st, []);
    }
  }

  /** R-389: every test-app implementation of an interface, folded whole as an entry. With none,
   *  nothing is added, unless the name could hide one (`outside`'s condition). */
  private foldInterface(raw: string, why: string, st: ReachState, from: Unit): void {
    const us = this.implementationsOf(raw, from);
    for (const u of us) this.foldEntryUnit(u, st);
    if (us.length === 0) this.outside("interface", raw, why, st);
  }

  /**
   * R-389: what the Variant `raw` of `p` can hold, folded. `root`: it is the hand-out's own `var`
   * parameter or return value, so being a parameter is not by itself unseen. `path` holds the
   * Variants being traced, so a cycle is unseen.
   */
  private traceVariant(
    p: Proc,
    raw: string,
    why: string,
    st: ReachState,
    root: boolean,
    path: readonly string[],
  ): void {
    const key = this.norm(raw);
    const at = `${p.key}|${key}`;
    if (path.includes(at)) {
      fallBack(st, `${why}: ${raw} is assigned in a cycle`);
      return;
    }
    if (!p.scope.has(key)) {
      fallBack(st, `${why}: it can hold what the global ${raw} holds`);
      return;
    }
    const here = [...path, at];
    const param = p.paramNames.findIndex((n) => this.norm(n) === key);
    if (!root && param >= 0) this.traceParam(p, raw, param, why, st, here);
    for (const s of p.variantSources.get(key) ?? []) {
      if (s.k === "foreach") fallBack(st, `${why}: ${raw} is a foreach variable`);
      else if (s.k === "assign") this.traceValue(p, s.recv, why, st, here);
      else if (this.varPositions.get(`${this.norm(s.callee)}|${s.args}`)?.has(s.at))
        fallBack(st, `${why}: ${raw} is filled by ${s.callee} through a var parameter`);
      else if (s.on !== undefined) {
        const on = this.typesOf(p, s.on);
        if (typeof on === "string" || on.some((t) => variantShape(t) === "container"))
          fallBack(
            st,
            `${why}: ${raw} is filled by ${s.on.k === "name" ? s.on.name : "a value"}.${s.callee} from a collection`,
          );
      }
    }
  }

  /**
   * R-389, final review hole 1: a value handed to a BUILT-IN (`Format`, `StrSubstNo`, a system
   * method). `Format` of a Variant holding a codeunit gives its object id (live probe R4d), and
   * that text can reach a dependency's `Evaluate` + `Codeunit.Run` by any road the walk does not
   * follow. So a Variant, an Interface or a test-app codeunit handed to a built-in is a hand-out:
   * traced and folded, or the fallback when the walk cannot see what it holds. A record, a value
   * or a system name is not (its text names no codeunit).
   */
  private builtinArg(p: Proc, r: Recv, label: string, st: ReachState): void {
    const why = `${label} is handed ${r.k === "name" ? r.name : "a value"} by ${p.display}`;
    let recv = r;
    if (r.k === "name") {
      const key = this.norm(r.name);
      if (key === "this") {
        // Re-review #3: `Format(this)` gives the codeunit's id, as `V := this` hands it out.
        this.traceValue(p, r, why, st, []);
        return;
      }
      const types = p.scope.get(key) ?? p.unit.globals.get(key) ?? implicitAt(p, key);
      if (types === undefined) {
        const call = this.parenless(p, r.name);
        if (call === undefined) return; // a system name
        recv = call;
      } else {
        if (types.some((t) => VARIANT_TYPE.test(t)))
          this.traceVariant(p, r.name, why, st, false, []);
        for (const t of types) this.builtinHolds(t, why, st, p.unit);
        return;
      }
    }
    const types = this.typesOf(p, recv);
    if (typeof types === "string") {
      fallBack(st, `${why}: a value of unknown type (${types})`);
      return;
    }
    if (types.some((t) => VARIANT_TYPE.test(t))) this.traceValue(p, recv, why, st, []);
    for (const t of types) this.builtinHolds(t, why, st, p.unit);
  }

  /** R685: whether `t` is exactly `Codeunit <name>` or `Interface <name>` (not an array or
   *  collection). A name `foldInterface` cannot resolve falls back there, in `outside`. */
  private plainEntryType(t: string): boolean {
    return INTERFACE_TYPE.test(t) || CODEUNIT_TYPE.test(t);
  }

  /** `builtinArg` for one non-Variant type: an Interface or a test-app codeunit is folded. */
  private builtinHolds(t: string, why: string, st: ReachState, from: Unit): void {
    const iface = INTERFACE_TYPE.exec(t)?.[1];
    if (iface !== undefined) this.foldInterface(iface, why, st, from);
    else if (CODEUNIT_TYPE.test(t)) for (const u of this.unitsFor(t)) this.foldEntryUnit(u, st);
  }

  /** R-389: `raw` as a parenthesis-less call of `p`'s own object's procedure, when it is one. */
  private parenless(p: Proc, raw: string): Recv | undefined {
    const name = this.norm(raw);
    const has = (u: Unit): boolean => u.procs.some((c) => c.name === name && c.params === 0);
    if (has(p.unit)) return { k: "call", name: raw, args: 0, inWith: false };
    // An extension's code can call its base object's procedure (`reachOwn`), whose return
    // `typesOf` does not read: unknown.
    const kin = p.unit.baseKey === undefined ? [] : (this.otherByBase.get(p.unit.baseKey) ?? []);
    if (p.unit.kind !== "codeunit" && kin.some(has))
      return { k: "opaque", kind: `parenthesis-less call ${raw}` };
    return undefined;
  }

  /**
   * R-389 (option a): what the Variant parameter `raw` (position `at`) of `p` can be given: the
   * union of what every test-app call site of that name and arity passes, each traced as usual.
   * Over-approximated on purpose: a member call matches whatever its receiver (a dependency's
   * procedure of the same name adds callers, never removes one), and a bare call in another
   * object counts only inside a `with`. A caller the walk cannot list keeps the fallback: the
   * platform or another app calling `p` (a subscriber, a test, a handler, a trigger, a web
   * service), interface dispatch (any procedure of a codeunit that implements an interface), or
   * a chain of callers deeper than `MAX_CALLER_DEPTH` (a cycle falls back in `traceVariant`).
   * Re-review #1: so does any procedure that is not `local`. An app that DEPENDS on the test app
   * can call a public procedure (and an `internal` one when the test app names it in
   * `internalsVisibleTo`), for example from a subscriber to a test-app event, handing in a
   * test-app codeunit; that app's code is in no digest. The R389 guard lifts this, and only
   * this, when the server says no published app depends on the test app (`ClosedWorld`).
   */
  private traceParam(
    p: Proc,
    raw: string,
    at: number,
    why: string,
    st: ReachState,
    path: readonly string[],
  ): void {
    const callableOutside =
      !p.local && !(p.internal ? this.closedWorld.internal : this.closedWorld.public);
    const external =
      callableOutside ||
      p.platformCalled ||
      p.subscriber ||
      p.unit.triggers.includes(p) ||
      this.handlerNames.has(p.name) ||
      (p.unit.kind === "codeunit" && p.unit.implements.length > 0);
    if (external) {
      fallBack(
        st,
        `${why}: ${raw} is a parameter of ${p.display}, which can be called from outside the test app`,
      );
      return;
    }
    if (path.length > MAX_CALLER_DEPTH) {
      fallBack(
        st,
        `${why}: ${raw} is passed down a chain of callers deeper than ${MAX_CALLER_DEPTH}`,
      );
      return;
    }
    const kin = p.unit.baseKey === undefined ? [] : (this.otherByBase.get(p.unit.baseKey) ?? []);
    for (const { q, site } of this.callers(p.name, p.params)) {
      if (site.kind === "bare" && !site.inWith && q.unit !== p.unit && !kin.includes(q.unit))
        continue;
      const f = site.argFacts.find((x) => x.at === at);
      if (f === undefined) continue; // a literal or an operator's result: a value
      if (f.k === "int") {
        const owner = this.idOwner(f.value);
        if (owner !== undefined)
          fallBack(st, `${why}: ${q.display} passes ${f.value}, a test-app ${owner}'s id`);
      } else if (f.k === "ref") {
        if (this.isTestAppObject(f.kind === "database" ? "table" : f.kind, f.name))
          fallBack(st, `${why}: ${q.display} passes ${f.kind}::${f.name}`);
      } else this.traceValue(q, f.recv, why, st, path);
    }
  }

  /** R-389 (option a): every call site of `name` with `args` arguments, indexed once. */
  private callers(name: string, args: number): ReadonlyArray<{ q: Proc; site: Site }> {
    if (this.callSiteIndex === undefined) {
      const index = new Map<string, Array<{ q: Proc; site: Site }>>();
      for (const q of this.allProcs)
        for (const site of q.sites ?? []) {
          const k = `${this.norm(site.kind === "bare" ? site.name : site.member)}|${site.args}`;
          const list = index.get(k);
          if (list === undefined) index.set(k, [{ q, site }]);
          else list.push({ q, site });
        }
      this.callSiteIndex = index;
    }
    return this.callSiteIndex.get(`${name}|${args}`) ?? [];
  }

  /** R-389: what a value assigned to a traced Variant can be, folded (part 1's table). */
  private traceValue(p: Proc, r: Recv, why: string, st: ReachState, path: readonly string[]): void {
    switch (r.k) {
      case "value":
        return;
      case "opaque":
        fallBack(st, `${why}: assigned from a shape the walk does not model (${r.kind})`);
        return;
      case "either":
        for (const o of r.options) this.traceValue(p, o, why, st, path);
        return;
      case "name": {
        const key = this.norm(r.name);
        if (key === "this") {
          if (p.unit.kind === "codeunit") this.foldEntryUnit(p.unit, st);
          else fallBack(st, `${why}: assigned from this in a ${p.unit.kind}`);
          return;
        }
        const declared = p.scope.get(key) ?? p.unit.globals.get(key) ?? implicitAt(p, key);
        if (declared === undefined) {
          // Final review, hole 2: a name no variable declares is a parenthesis-less call of the
          // object's own procedure, traced as one; anything else is unknown, never harmless.
          const call = this.parenless(p, r.name);
          if (call !== undefined) this.traceValue(p, call, why, st, path);
          else fallBack(st, `${why}: assigned from ${r.name}, which the walk cannot resolve`);
          return;
        }
        const types = declared;
        if (types.some((t) => VARIANT_TYPE.test(t)))
          this.traceVariant(p, r.name, why, st, false, path);
        for (const t of types) if (!VARIANT_TYPE.test(t)) this.holdType(t, r.name, why, st, p.unit);
        return;
      }
      case "call":
        if (!this.procNames.has(this.norm(r.name))) return; // a built-in
        break;
      case "index":
      case "member": {
        const base = this.typesOf(p, r.k === "index" ? r.base : r.recv);
        const vcoll =
          typeof base === "string" ? undefined : base.find((t) => variantShape(t) === "container");
        if (vcoll !== undefined) {
          fallBack(st, `${why}: assigned from an element of ${vcoll.trim()}`);
          return;
        }
        break;
      }
    }
    const types = this.typesOf(p, r);
    if (typeof types === "string") {
      fallBack(st, `${why}: assigned from a value of unknown type (${types})`);
      return;
    }
    for (const t of types)
      if (VARIANT_TYPE.test(t)) fallBack(st, `${why}: assigned from a value of Variant`);
      else this.holdType(t, "a value", why, st, p.unit);
  }

  /** R-389: a non-Variant value of type `t` in a handed-out Variant (part 1's classes a to c). */
  private holdType(t: string, what: string, why: string, st: ReachState, from: Unit): void {
    if (ARRAY_OF.test(t) || COLLECTION_OF.test(t)) {
      if (variantShape(t) !== undefined || this.holdsTestApp(t))
        fallBack(st, `${why}: assigned from ${what}, an array or collection (${t.trim()})`);
      return;
    }
    // A record: its table's triggers (class a; the argument site folded them already).
    if (/^\s*(record|recordref|fieldref)\b/i.test(t)) {
      this.foldTables(st);
      return;
    }
    const iface = INTERFACE_TYPE.exec(t)?.[1];
    if (iface !== undefined) {
      this.foldInterface(iface, why, st, from);
      return;
    }
    const m = OBJ_TYPE.exec(t);
    const kw = m?.[1]?.toLowerCase();
    const raw = m?.[2];
    if (kw === undefined || raw === undefined) return;
    if (kw === "codeunit") for (const u of this.unitsFor(t)) this.foldEntryUnit(u, st);
    else
      for (const u of this.objectsNamed(KIND_OF[kw] ?? kw, raw)) {
        this.reachUnit(u, st);
        if (u.baseKey !== undefined) this.enterObject(u.baseKey, st);
      }
  }

  /** Every test-app table and tableextension, entered: its parts, its triggers, what they reach. */
  private foldTables(st: ReachState): void {
    for (const u of this.tableUnits) if (u.baseKey !== undefined) this.enterObject(u.baseKey, st);
  }

  /**
   * A platform call that runs a codeunit by id (`StartSession`, `TaskScheduler.CreateTask`): the
   * codeunit argument at each position in `at` is followed into its OnRun when it is a
   * `Codeunit::X` reference or an id literal naming a test-app codeunit, is EXTERNAL (or no
   * codeunit, 0) otherwise, and falls back when it is a variable or an expression. Returns the
   * positions it handled, so the ruling on arguments does not read them again.
   */
  private runById(
    facts: readonly ArgFact[],
    args: number,
    at: readonly number[],
    label: string,
    st: ReachState,
  ): ReadonlySet<number> {
    for (const i of at) {
      if (i >= args) continue;
      const f = facts.find((x) => x.at === i);
      if (f?.k === "ref" && f.kind === "codeunit" && f.qualified !== true)
        for (const u of this.unitsNamed(f.name)) this.runUnit(u, st);
      else if (f?.k === "int") for (const u of this.byNameAll(f.value)) this.runUnit(u, st);
      // A variable, or an expression (which keeps no fact).
      else fallBack(st, `${label} runs a codeunit given by a variable or an expression`);
    }
    return new Set(at);
  }

  /** Whether the test app itself declares (not only extends) the `kind` object `raw` names. */
  private isTestAppObject(kind: string, raw: string): boolean {
    if (kind === "codeunit") return this.unitsNamed(raw).length > 0;
    return this.objectsNamed(kind, raw).some((u) => !u.kind.endsWith("extension"));
  }

  /** Whether a variable of declared type `rawType` can hold a test-app object. */
  private holdsTestApp(rawType: string): boolean {
    const type = ARRAY_OF.exec(rawType)?.[1] ?? rawType;
    // A Variant or RecordRef is not a fallback: `argHolds` folds every test-app table instead.
    if (/^\s*interface\b/i.test(type)) return true;
    const elements = COLLECTION_OF.exec(type)?.[1];
    if (elements !== undefined)
      return (elements.match(/(?:"[^"]*"|[^,"])+/g) ?? []).some((e) => this.holdsTestApp(e));
    const m = OBJ_TYPE.exec(type);
    const kw = m?.[1]?.toLowerCase();
    const raw = m?.[2];
    if (kw === undefined || raw === undefined) return false;
    return this.isTestAppObject(KIND_OF[kw] ?? kw, raw);
  }

  /** Every test-app unit declaring or extending the `kind` object `raw` names, by name or id. */
  private objectsNamed(kind: string, raw: string): Unit[] {
    return [
      ...new Set([
        ...(this.otherByBase.get(`${kind}:${lastSegment(raw)}`) ?? []),
        ...(/^\s*\d+\s*$/.test(raw) ? (this.otherByBase.get(`${kind}:${raw.trim()}`) ?? []) : []),
      ]),
    ];
  }

  /**
   * A member on a variable of a non-codeunit test-app object, or of a dependency's object a
   * test-app extension extends (cases 6, 15, 16). True when a test-app object declares the object
   * itself; false when only extensions of it are in the test app, so the object is a dependency's
   * or nothing visible (`outside` decides).
   */
  private testAppObject(
    kind: string,
    raw: string,
    member: string,
    args: number,
    label: string,
    st: ReachState,
  ): boolean {
    const us = this.objectsNamed(kind, raw);
    if (us.length === 0) return false;
    for (const u of us) this.reachUnit(u, st);
    const nm = this.norm(member);
    // Case 15: a procedure the object (or a test-app extension of it) declares is walked like a
    // codeunit's: every same-arity declaration. Complete, because a member call on an object
    // variable resolves only to the object's own procedures or to a built-in; a name the object
    // declares at another arity alone is not known to be a built-in, so it falls back.
    const named = us.filter((u) => u.procs.some((c) => c.name === nm));
    if (named.length > 0) {
      let matched = false;
      for (const u of named) if (this.reachCalls(u, member, args, st)) matched = true;
      if (!matched)
        fallBack(st, `${label} names a procedure of ${kind} ${raw.trim()} at no arity it declares`);
      return us.some((u) => !u.kind.endsWith("extension"));
    }
    // Case 16: a call that can fire a trigger walks EVERY trigger of the object and of the test
    // app's extensions of it, field and action triggers included (`enterObject`). Complete: which
    // trigger fires depends on runtime data, and every one is walked.
    const triggerCapable = kind === "table" ? RECORD_TRIGGER.has(nm) : RUN_MEMBER.test(member);
    if (triggerCapable) {
      for (const u of us) if (u.baseKey !== undefined) this.enterObject(u.baseKey, st);
    }
    // Case 6: any other member is a built-in that runs no test-app code; the object is reached.
    return us.some((u) => !u.kind.endsWith("extension"));
  }

  /**
   * Case 8, EXTERNAL: an object the test app does not declare. The test app compiled, so only a
   * dependency (or the platform) declares it, and the dependency fingerprint covers it. "Not in
   * the test app" is decided by resolving the name against the test app's own objects
   * (case-insensitively, the last dotted segment), NOT against the dependencies' symbol packages:
   * reading those cost about 500 MB on DO (RESULTS.md, r2) and adds no safety over a compile.
   * UNFOLLOWED instead (case 17) when the test app has parse damage that could hide the
   * declaration, or when the reference is not one plain name the resolver could check (an id, a
   * namespace-qualified name, any other shape): the orchestrator's condition on EXTERNAL.
   */
  private outside(
    kind: string,
    raw: string,
    label: string,
    st: ReachState,
    p?: Proc,
    argFacts: readonly ArgFact[] = NO_ARGS,
  ): void {
    if (this.anyDamage) {
      fallBack(
        st,
        `${label} (${kind} ${raw.trim()}) is not in the test app, which has parse errors that could hide it`,
      );
    } else if (!PLAIN_NAME.test(raw)) {
      fallBack(
        st,
        `${label} names ${kind} ${raw.trim()}, which is not one plain name the test app's objects can be checked against`,
      );
    } else if (p !== undefined) this.passesTestApp(p, argFacts, false, label, st);
  }

  private reachOn(
    rawType: string,
    receiver: string,
    member: string,
    args: number,
    st: ReachState,
    p: Proc,
    argFacts: readonly ArgFact[],
  ): void {
    const type = ARRAY_OF.exec(rawType)?.[1] ?? rawType;
    const nm = this.norm(member);
    const label = `${receiver}.${member}`;
    if (/^\s*interface\b/i.test(type)) {
      fallBack(st, `${label} dispatches through ${type.trim()}`); // case 12
      return;
    }
    if (/^\s*variant\s*$/i.test(type)) {
      // Case 13. A Variant's own methods are type tests (IsRecord, IsDecimal, ...): not edges.
      if (!/^is/i.test(member)) fallBack(st, `${label} is called on a Variant`);
      return;
    }
    if (/^\s*(recordref|fieldref)\b/i.test(type)) {
      // Case 14: a RecordRef/FieldRef call that can fire a trigger walks EVERY trigger (table and
      // field triggers) of EVERY test-app table and tableextension. Complete: the record's table
      // is not known statically, a test-app trigger can only be in one of those objects, and a
      // dependency's table is EXTERNAL through the dependency fingerprint.
      if (RECORD_TRIGGER.has(nm)) {
        for (const u of this.tableUnits)
          if (u.baseKey !== undefined) this.enterObject(u.baseKey, st);
      }
      return;
    }
    const m = OBJ_TYPE.exec(type);
    const kw = m?.[1]?.toLowerCase();
    const raw = m?.[2];
    if (kw === undefined || raw === undefined) {
      // A built-in type's method: not an edge, unless it is handed a reference to a test-app
      // object it may run (`Notification.AddAction(..., Codeunit::"X", ...)`).
      this.passesTestApp(p, argFacts, true, label, st);
      return;
    }
    const kind = KIND_OF[kw] ?? kw;
    if (kind === "codeunit") {
      const targets = this.unitsNamed(raw);
      if (targets.length > 0) {
        for (const t of targets) {
          this.reachUnit(t, st);
          if (!this.reachCalls(t, member, args, st) && nm === "run") this.runUnit(t, st);
        }
        return;
      }
      this.outside("codeunit", raw, label, st, p, argFacts);
      return;
    }
    if (this.testAppObject(kind, raw, member, args, label, st)) return;
    this.outside(kind, raw, label, st, p, argFacts);
  }

  /**
   * Every type text the value `r` can have, read in `p`, or a string saying why that is unknown.
   * An empty list means "not a test-app codeunit": a literal, an operator's result, a built-in's
   * return, an undeclared (system) name as for a plain receiver, or a member of a record, a
   * TestPage or a codeunit outside the test app (which cannot name a test-app type). Walks
   * nothing: every call inside `r` is its own call site.
   */
  private typesOf(p: Proc, r: Recv): string[] | string {
    switch (r.k) {
      case "value":
        return [];
      case "opaque":
        return `a ${r.kind}`;
      case "name": {
        const key = this.norm(r.name);
        if (key === "this") {
          if (p.unit.kind === "codeunit") return [`Codeunit ${p.unit.id}`];
          // In a table or tableextension `this` is the record; elsewhere it is not modelled.
          if (p.unit.kind.startsWith("table")) return [...(p.unit.implicit.get("rec") ?? [])];
          return `this in a ${p.unit.kind}`;
        }
        return [...(p.scope.get(key) ?? p.unit.globals.get(key) ?? implicitAt(p, key) ?? [])];
      }
      case "either": {
        const out: string[] = [];
        for (const o of r.options) {
          const t = this.typesOf(p, o);
          if (typeof t === "string") return t;
          out.push(...t);
        }
        return out;
      }
      case "index": {
        const base = this.typesOf(p, r.base);
        if (typeof base === "string") return base;
        return base.flatMap((t) => ARRAY_OF.exec(t)?.[1] ?? []);
      }
      case "call": {
        const name = this.norm(r.name);
        const procs = p.unit.procs.filter((c) => c.name === name && c.params === r.args);
        // None: a built-in, unless a with-statement's target could own it.
        if (procs.length === 0) return r.inWith ? `${r.name}() inside a with-statement` : [];
        return procs.flatMap((c) => c.returnType ?? []);
      }
      case "member": {
        const recvTypes = this.typesOf(p, r.recv);
        if (typeof recvTypes === "string") return recvTypes;
        const name = this.norm(r.member);
        const out: string[] = [];
        for (const t of recvTypes) {
          // External review r1 #2: a procedure of a test-app table, page or other object (or a
          // test-app extension of one) can return a test-app codeunit too. An object the test
          // app does not declare or extend is a dependency's, and cannot return a test-app type.
          let owners: Unit[];
          if (CODEUNIT_TYPE.test(t)) owners = this.unitsFor(t);
          else {
            const m = OBJ_TYPE.exec(ARRAY_OF.exec(t)?.[1] ?? t);
            const kw = m?.[1]?.toLowerCase();
            const raw = m?.[2];
            owners =
              kw === undefined || raw === undefined
                ? []
                : this.objectsNamed(KIND_OF[kw] ?? kw, raw);
          }
          for (const u of owners)
            for (const c of u.procs)
              if (c.name === name && c.params === r.args && c.returnType !== undefined)
                out.push(c.returnType);
        }
        return out;
      }
    }
  }
}

const OTHER_KIND = /^(\w+?)(extension)?_declaration$/;

/** Reads one file's objects and parse damage into plain facts; `parsed` is not kept. */
function scanFile(
  path: string,
  source: string,
  parsed: ReturnType<typeof parseAL>,
  units: Unit[],
  suspect: string[],
  others: Unit[],
  keys: Map<string, number>,
): void {
  const root = wrapRoot(parsed);
  const errors = errorOffsets(root);
  const top = flattenPreproc(root.namedChildren);
  const objects = top.filter(
    (c) => c.rawKind.endsWith("_declaration") && c.rawKind !== "namespace_declaration",
  );
  // R-389: two `namespace` lines (in `#if` arms) leave the file's namespace unknown, which only
  // `ownsInterface` reads, and an unknown one matches no test-app interface (the safe side).
  const spaces = new Set(
    top
      .filter((c) => c.rawKind === "namespace_declaration")
      .map((c) => namespaceOf(c.childForFieldName("name")?.text ?? "")),
  );
  const ns: FileNamespace = {
    namespace: spaces.size === 0 ? "" : spaces.size === 1 ? ([...spaces][0] ?? "") : "\u0000",
    usings: top
      .filter((c) => c.rawKind === "using_statement")
      .map((c) => namespaceOf(c.childForFieldName("namespace")?.text ?? "")),
  };
  for (const o of objects) {
    if (o.rawKind === "codeunit_declaration") {
      units.push(buildUnit(path, o, errors, source, keys, ns));
      continue;
    }
    // R-371: every other object, for the digest's walk. The TestPage scan never reads these.
    const km = OTHER_KIND.exec(o.rawKind);
    if (km === null || nameNode(o) === undefined) continue;
    const base = km[1] ?? "";
    const isExt = km[2] !== undefined;
    let baseKey = `${base}:${normalizeAlName((nameNode(o)?.text ?? "").replace(/^"|"$/g, ""))}`;
    let extendsText: string | undefined;
    if (isExt) {
      const kids = o.namedChildren;
      const at = kids.findIndex((c) => c.rawKind === "extends_keyword");
      extendsText = at >= 0 ? kids[at + 1]?.text : undefined;
      baseKey = `${base}:${extendsText === undefined ? "" : lastSegment(extendsText)}`;
    }
    others.push(
      buildObjectUnit(
        path,
        o,
        errors,
        source,
        isExt ? `${base}extension` : base,
        baseKey,
        extendsText,
        keys,
        ns,
      ),
    );
  }
  for (const e of errors) {
    const owner = objects.find((o) => within(e.startIndex, o));
    // Suspect exactly as before (inside a codeunit, or outside every object) PLUS an ERROR span
    // that itself names a `codeunit` keyword: an unclosed object can swallow the next one whole,
    // so the swallowed codeunit never becomes a `Unit` and a call into it reads as "not found"
    // rather than as the parse damage it actually is (review round 1, #5).
    if (
      owner === undefined ||
      owner.rawKind === "codeunit_declaration" ||
      SWALLOWS_CODEUNIT.test(e.text)
    ) {
      suspect.push(`${path} at offset ${e.startIndex}`);
    }
  }
}

/**
 * R-371: parses every file ONCE into the plain facts both the TestPage scan and the per-test
 * digest read. No syntax node and no source text outlives this call: each span is hashed while
 * its file's tree is alive, and only the hash is kept.
 */
export function buildTestAppModel(
  files: ReadonlyArray<{ path: string; text: string }>,
): TestAppModel {
  const units: Unit[] = [];
  const objects: Unit[] = [];
  const suspect: string[] = [];
  const damaged: string[] = [];
  const fileHashes: string[] = [];
  // One counter for the whole app, so `Proc.key` is unique across it (`#if` arms, duplicates).
  const keys = new Map<string, number>();
  for (const f of files) {
    const parsed = parseAL(f.text);
    if (wrapRoot(parsed).hasError) damaged.push(f.path);
    scanFile(f.path, f.text, parsed, units, suspect, objects, keys);
    fileHashes.push(sha256(normalizeSource(f.text)));
  }
  finishDeferredKeys(keys);
  return { units, objects, suspect, damaged, fileHashes: fileHashes.sort() };
}

export function analyzeTestPageSources(
  files: ReadonlyArray<{ path: string; text: string }>,
  tests: readonly TestMethodRef[],
): TestPageAnalysis {
  return analyzeTestPageModel(buildTestAppModel(files), tests);
}

export function analyzeTestPageModel(
  model: TestAppModel,
  tests: readonly TestMethodRef[],
): TestPageAnalysis {
  const { units, suspect } = model;
  const scanner = new Scanner(model);
  const refused = new Map<string, string>();
  const errors: string[] = [];
  const byTest = new Map<string, Set<string>>();
  for (const t of tests) {
    const label = `${t.codeunitName}.${t.method}`;
    const key = testKeyOf(t);
    const err = (m: string): void => {
      errors.push(m);
      byTest.set(key, (byTest.get(key) ?? new Set<string>()).add(m));
    };
    if (t.file === undefined) {
      err(`${label} has no file`);
      continue;
    }
    // EVERY codeunit with the test's id and EVERY parameterless procedure of its name: a codeunit
    // or a test declared in two `#if` arms is walked in both, never only the first (run 003).
    const decls = units
      .filter((u) => u.id === t.codeunitId)
      .flatMap((u) =>
        u.procs.filter((p) => p.name === normalizeAlName(t.method) && p.params === 0),
      );
    if (decls.length === 0) {
      err(
        `${label} (codeunit ${t.codeunitId}) was discovered but the parser found it ${decls.length} time(s) as a parameterless procedure`,
      );
      continue;
    }
    const st: TestState = {
      visited: new Set(),
      reached: new Set(),
      unresolvedTargets: new Set(),
      problems: [],
      reason: undefined,
    };
    for (const decl of decls) scanner.walk(decl, [], st);
    for (const u of st.reached) {
      if (u.damaged) err(`${label} reaches ${u.display} (${u.file}), which does not parse cleanly`);
      for (const p of u.problems) err(`${label}: ${p}`);
    }
    for (const p of st.problems) err(`${label}: ${p}`);
    if (st.unresolvedTargets.size > 0 && suspect.length > 0) {
      err(
        `${label} calls ${[...st.unresolvedTargets].join(", ")}, not found in the test app, while the test app has parse errors that could hide it (${suspect.join(", ")})`,
      );
    }
    if (st.reason !== undefined) refused.set(testKeyOf(t), st.reason);
  }
  return {
    refused,
    errors: [...new Set(errors)],
    errorsByTest: new Map([...byTest].map(([k, v]) => [k, [...v]])),
  };
}

export function scanTestPageSources(
  files: ReadonlyArray<{ path: string; text: string }>,
  tests: readonly TestMethodRef[],
): ReadonlyMap<string, string> {
  return scanTestPageModel(buildTestAppModel(files), tests);
}

/** R-371: the scan over a model already parsed, so the digest can share the one parse. */
export function scanTestPageModel(
  model: TestAppModel,
  tests: readonly TestMethodRef[],
): ReadonlyMap<string, string> {
  const { refused, errors } = analyzeTestPageModel(model, tests);
  if (errors.length > 0) throw new TestPageScanError(errors);
  return refused;
}

/** R421: `path` is the `/`-separated form (`discoveredRelPaths`); the file is read through its raw
 *  name. `platform` defaults to `process.platform`; tests pass `"win32"` to simulate Windows. */
export async function readTestAppSources(
  testDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<Array<{ path: string; text: string }>> {
  // R631: a link in the test project refuses (alc and al-runner would follow it).
  const entries = (await walkFiles(testDir, { links: "refuse" })).files;
  const alFiles = discoveredRelPaths(
    entries.filter((e) => e.toLowerCase().endsWith(".al")),
    platform,
  );
  return Promise.all(
    alFiles.map(async ({ rel, raw }) => ({
      path: rel,
      text: await readFile(join(testDir, raw), "utf8"),
    })),
  );
}

export async function scanTestPageTests(
  testDir: string,
  tests: readonly TestMethodRef[],
): Promise<ReadonlyMap<string, string>> {
  await initParser();
  return scanTestPageSources(await readTestAppSources(testDir), tests);
}
