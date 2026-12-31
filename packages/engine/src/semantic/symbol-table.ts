/**
 * Project-local symbol table (Layer 1).
 *
 * Resolves identifiers in parsed AL source to their definitions: objects
 * (codeunit / table / page / report), procedures, globals, parameters,
 * and procedure-local vars. Base-app / system-app symbols are **out of
 * scope** at Layer 1; callers treat unresolved names as external.
 *
 * Grammar-field adjustments (SShadowS/tree-sitter-al v3.0.1):
 *   - Object header id is exposed as the field `object_id` (not `id`).
 *   - Object header name is exposed as `object_name` (not `name`), and the
 *     name node is either `identifier` or `quoted_identifier`; quotes are
 *     stripped when present.
 *   - `procedure` exposes `name` and `return_type` as fields, but its
 *     parameter list is a positional namedChild of kind `parameter_list`
 *     (no field name in the grammar), so we locate it by kind.
 *   - `parameter` and `variable_declaration` both expose `name` and `type`
 *     as fields, matching the plan.
 *   - v3 wraps an object declaration's members (`var_section`, `procedure`)
 *     in a `declaration_body` container, and a `var_section`'s declarations
 *     in a `var_body` container. See `declarationMembers` / `varDeclarations`
 *     in `ast/tree-walks.ts`, which skip these containers.
 */
import { ALNodeKind } from "../ast/node-kinds";
import { lastFieldChild } from "../ast/qualified-name";
import type { ALSyntaxNode } from "../ast/syntax-node";
import { findAll } from "../ast/syntax-node";
import {
  allProcedureLikes,
  declarationMembers,
  liveMembers,
  memberArms,
  objectDeclarationsOf,
  procedureLikeNameNode,
  procedureLikeReturnType,
  varDeclarations,
} from "../ast/tree-walks";
import { canonicalTypeText } from "../ast/type-text";

export interface SourceFile {
  readonly path: string;
  readonly root: ALSyntaxNode;
}

export interface ObjectSymbol {
  readonly kind: "codeunit" | "table" | "page" | "report";
  readonly id: number;
  readonly name: string;
  readonly node: ALSyntaxNode;
  /**
   * R502: the file's `namespace` (`Contoso.Sales`), segments unquoted and joined by `.`; absent
   * when the file declares none. Read by `qualifiedObjectName`, never by an unqualified lookup.
   */
  readonly namespace?: string;
}

/**
 * A `tableextension` declaration, indexed SEPARATELY from `objects`.
 *
 * Not an `ObjectSymbol`: an extension declares no object of its own, it adds members to one the
 * header only NAMES. Folding it into `objects` would silently change what `buildCallerIndex` and
 * `buildTypeTable` (both of which walk `objects`) consider a declaring object, which is a much
 * wider change than the one this exists for. A parallel list changes nothing that already works.
 *
 * WHY IT EXISTS: in AL, a `tableextension`'s public procedures are callable on a variable of the
 * EXTENDED table's type. `Rec.SetRange(A, B)` where a project `tableextension` declares
 * `procedure SetRange(A; B)` is that procedure, not the builtin — so a consumer asking "does the
 * project declare a procedure of this name on this table?" must see extensions or it answers
 * wrongly in the dangerous direction. `claimsRecordMethod` in `@lethal/builtin-tier2` is that
 * consumer.
 *
 * No `id` field: nothing needs it, and an extension whose `object_id` failed to parse would then
 * have to be either dropped (losing a refusal) or given a fabricated id. `name` and `baseObject`
 * are the two the matching actually depends on, and an entry is indexed only when both are real.
 */
export interface ExtensionSymbol {
  readonly kind: "tableextension";
  /** The extension object's own name, quotes stripped. */
  readonly name: string;
  /** The `extends` target verbatim, quotes stripped — always a NAME in AL, never an id. */
  readonly baseObject: string;
  readonly node: ALSyntaxNode;
}

export interface VarSymbol {
  readonly name: string;
  readonly typeText: string;
  readonly node: ALSyntaxNode;
}

/**
 * One `field(<id>; <name>; <type>)` declaration of a table.
 *
 * R160. Indexed because `types.ts` could not type `Rec.Amount` at all — `computeType` had no
 * `member_expression` case and fell through to `null` — and BC code does its arithmetic and its
 * comparisons on record fields. Measured on a partner project while spiking R159: of 170 arithmetic
 * expressions whose operands could not be typed, 49 were a `member_expression`.
 *
 * `typeText` is VERBATIM, `Code[20]` and not `Code`, matching `VarSymbol.typeText`. Consumers
 * compare declared types for equality (`swap-call-arguments`) or test them for membership in a
 * numeric set, and both want the declaration as written rather than a normalisation this layer
 * invented.
 */
export interface FieldSymbol {
  /** Quote-stripped, so `"No."` indexes as `No.`. */
  readonly name: string;
  readonly typeText: string;
  readonly node: ALSyntaxNode;
}

/**
 * One `value(<id>; <name>)` of an `enum`, in DECLARATION ORDER.
 *
 * R162. `lethal.swap-enum-member` replaces a qualified enum value with a sibling of the same type,
 * which needs the sibling list and needs it ordered: picking "the next member, wrapping" is what
 * makes the mutant deterministic, so the same source always yields the same mutant and a diff of
 * two runs means something.
 *
 * `text` is the value name VERBATIM, quotes included when the declaration quoted it, because the
 * operator emits it back into AL. `name` is the same thing unquoted, for comparison.
 */
export interface EnumValueSymbol {
  /** Unquoted, for matching. */
  readonly name: string;
  /** As written, including quotes — this is what gets emitted. */
  readonly text: string;
}

export interface ProcedureSymbol {
  readonly name: string;
  readonly owner: string;
  readonly parameters: readonly VarSymbol[];
  /** The member's own `var` declarations and, since R323, its named return value
   *  (`procedure P() Result: Text`), whose `node` is the `return_value` identifier and whose
   *  `typeText` is the `return_type`. A local hides a global of its name. */
  readonly locals: readonly VarSymbol[];
  readonly returnType: string | null;
  readonly node: ALSyntaxNode;
  /** R302: lowercase names a split member's arms declare differently, or that only some arms
   *  declare. Absent on a plain procedure. */
  readonly ambiguous?: readonly string[];
}

export interface SymbolTable {
  resolveObject(q: {
    kind: ObjectSymbol["kind"];
    idOrName: string;
  }): ObjectSymbol | null;
  resolveProcedure(ownerName: string, procName: string): ProcedureSymbol | null;
  /**
   * The procedure DECLARED at `declStartIndex`, or null.
   *
   * [[R210]]. `resolveProcedure` matches by name alone, and AL lets one object declare several
   * procedures with the same name distinguished by parameter list, which `alc` compiles. So a
   * caller that already knows WHICH declaration it is standing in, because it walked up the tree to
   * find it, must not ask by name: it would be answered with the first same-named declaration's
   * locals and parameters. Measured as the largest single cause of unresolved variable references
   * on both reference corpora, 15 of 30 sampled sites on one and 16 of 30 on the other.
   *
   * The declaration's own start offset is the unambiguous key, for the same reason [[R209]] gives:
   * positions are unique within a file and the AST wrapper nodes are rebuilt on access, so
   * reference identity is not available.
   */
  resolveProcedureAt(ownerName: string, declStartIndex: number): ProcedureSymbol | null;
  /** R302/R324: the procedure of that name when the owner declares EXACTLY ONE (names compared as
   *  AL compares them; a split member counts under every arm's name; a declaration the table does
   *  not index, swallowed into the global var section (R327) or inside a `#if` region (R330),
   *  still counts), else null. Never a renamed split member
   *  (Decision 2). */
  uniqueProcedure(ownerName: string, procName: string): ProcedureSymbol | null;
  globalsOf(ownerName: string): readonly VarSymbol[];
  /**
   * R331 (run 003): object declarations wrapped in a `#if` object region (R298's
   * `preproc_conditional_object`). They are NOT indexed (every other member of this table reads
   * only `file.root.children`), so a consumer that asks "does the project declare X" must read
   * them here, or it answers "no" for an object that exists in some build.
   */
  readonly unindexedObjects: readonly ALSyntaxNode[];
  /**
   * R331 (run 005): every outermost ERROR node, at any depth (under a `#if` wrapper too): source the
   * grammar could not parse. Rule 3 reads their TEXT, conservatively, since they have no structure;
   * see `projectDeclaresProcedureOnTable`.
   */
  readonly unparsedObjects: readonly ALSyntaxNode[];
  /**
   * R485: every object declaration whose HEADER is split by `#if` (`preproc_split_declaration`),
   * at any depth (top-level or inside a `#if` wrapper). Indexed nowhere else (R494), so a reader
   * that must know whether every object of the project is visible to it asks here.
   */
  readonly splitObjects: readonly ALSyntaxNode[];
  /** R485: some input file has parse damage, an ERROR or a MISSING node, in ANY object (indexed
   *  ones included), so its structure cannot be trusted to show every trigger. */
  readonly parseDamaged: boolean;
  localsOf(ownerName: string, procName: string): readonly VarSymbol[];
  /**
   * Every field of a table, by the table's own name, INCLUDING fields a project `tableextension`
   * adds to it. Empty for a name that is not a project table, never absent.
   *
   * Case-insensitive on the table name, because AL is: a variable declared `Record "data main"`
   * names the same table as `table 79300 "Data Main"`.
   */
  fieldsOf(tableName: string): readonly FieldSymbol[];
  /**
   * Every value of an `enum` this project declares, in declaration order, INCLUDING values an
   * `enumextension` adds. Empty for a name this project does not declare, never absent.
   *
   * Case-insensitive on the enum name, because AL is.
   */
  enumValuesOf(enumName: string): readonly EnumValueSymbol[];
  readonly objects: readonly ObjectSymbol[];
  /** Every `tableextension` in the project — see `ExtensionSymbol`. Empty, never absent. */
  readonly tableExtensions: readonly ExtensionSymbol[];
}

const OBJECT_KIND_BY_NODE: Record<string, ObjectSymbol["kind"]> = {
  [ALNodeKind.codeunit]: "codeunit",
  [ALNodeKind.table]: "table",
  [ALNodeKind.page]: "page",
  [ALNodeKind.report]: "report",
};

/**
 * The grammar's node kind for `tableextension 50000 "X" extends "Y"`, and its `extends` field.
 *
 * Local consts rather than `ALNodeKind` members, matching how `receiver.ts` handles
 * `quoted_identifier`: `ALNodeKind` enumerates the kinds the mutation pipeline TARGETS, and
 * widening it also widens `isALNodeKind`, which every `ALSyntaxNode.kind` consumer reads.
 * Measured against the vendored tree-sitter-al v3.0.1 grammar: the header exposes `object_id`,
 * `object_name` and `base_object` as fields, and members sit in the same `declaration_body`
 * container an ordinary object uses.
 */
const TABLEEXTENSION_DECLARATION = "tableextension_declaration";
const PAGEEXTENSION_DECLARATION = "pageextension_declaration";
const REPORTEXTENSION_DECLARATION = "reportextension_declaration";
const BASE_OBJECT_FIELD = "base_object";

/** The extension object kinds whose members are indexed for variable scope (`reportextension`
 *  since R254, when it became instrumentable). */
export type ExtensionKind = "tableextension" | "pageextension" | "reportextension";

/**
 * R861: the object an extension's `extends` text names. tree-sitter-al 4.6.0 parses `extends 18` as
 * an `integer` base, which name-matching readers silently missed (4.5.0 left such an extension
 * unparsed, and two conservative fallbacks refused it). One rule for every reader: a NUMBER
 * resolves to the object in `objects` of `objectRawKind` (e.g. `table_declaration`) with that id,
 * by that object's name (quotes stripped); no such object (a dependency's) is `{ unresolved: true }`
 * and the reader must take its conservative path ("could extend any object of that type"). Text
 * that is not a number is a name, returned as written (quotes stripped).
 */
export function resolveNumericBase(
  objects: Iterable<ALSyntaxNode>,
  objectRawKind: string,
  baseText: string,
): { readonly name: string } | { readonly unresolved: true } {
  const text = baseText.trim();
  if (!/^\d+$/.test(text)) return { name: stripQuotes(text) };
  for (const o of objects) {
    if (o.rawKind !== objectRawKind || o.childForFieldName("object_id")?.text.trim() !== text)
      continue;
    const name = o.childForFieldName("object_name");
    if (name !== null) return { name: stripQuotes(name.text) };
  }
  return { unresolved: true };
}

/**
 * The `procedures`/`globals` key under which an extension object's own members are indexed for
 * VARIABLE SCOPE lookup (R30).
 *
 * Namespaced on purpose. The bare extension name must keep resolving to nothing, because
 * `resolveProcedure("My Ext", "SetRange")` would otherwise answer for a receiver no AL expression
 * can name — the documented reason extensions were skipped in the first place. This lets a caller
 * that legitimately needs the extension's SCOPE ask for it without weakening that contract.
 *
 * Keyed by KIND as well as name: AL permits a `tableextension` and a `pageextension` to carry the
 * same name, and one namespace for both would let each resolve the other's variables — a receiver
 * classified from the wrong declaration, which is the direction that CLAIMS a site wrongly.
 */
export function extensionScopeKey(kind: ExtensionKind, extensionName: string): string {
  return `${kind}:${extensionName}`;
}

/**
 * The `procedures`/`globals` key under which an ORDINARY object's members are indexed for VARIABLE
 * SCOPE lookup (R70) — the same shape `extensionScopeKey` uses one namespace over.
 *
 * Keyed by KIND because BC object ids and names are unique PER TYPE, and the single most ordinary
 * convention in the platform — a card page named after its table — puts `table 50000 "CDO Setup"`
 * and `page 50000 "CDO Setup"` in one project. Under a bare-name key whichever parsed LAST won
 * WHOLESALE: `globalsOf("CDO Setup")` returned the page's variables and the table's were simply
 * gone. Measured on a partner project: 13 names shared across kinds, 12 of them
 * page+table.
 *
 * The consumer is `claimsRecordMethod`'s `lookupVar`, and the direction is the unsafe one — a
 * receiver that should be UNRESOLVABLE inside the table can resolve through the page's declaration
 * and be CLAIMED, and a receiver resolving to a DIFFERENT table sends rule 3's shadowing guard at
 * the wrong table. A wrong claim mislabels the mutation and, under §3.2 dedup precedence, DELETES
 * the correct Tier-1 mutant at that site.
 *
 * `resolveObject` never had this defect and is deliberately untouched: it already filters on kind.
 */
export function objectScopeKey(kind: ObjectSymbol["kind"], objectName: string): string {
  return `${kind}:${objectName}`;
}

/**
 * R502: the name to look a referenced object up by, from the reference's segments
 * (`fieldSegments`/`nameSegments`). One segment is returned as it is, so an unqualified reference
 * reads exactly as before. A qualified one (`Microsoft.Sales.Customer`) is returned as its last
 * segment only when the project declares EXACTLY ONE object of that kind and name and that object's
 * file declares exactly the qualifier as its namespace. Otherwise it is the dotted text with every
 * segment quoted (`"Microsoft"."Sales"."Customer"`), which names no project object, so the
 * reference stays UNRESOLVED as before R502.
 *
 * Why so strict (opus, R-502 plan review, C1): a qualified name is the spelling AL needs precisely
 * when a name collides. Binding `Microsoft.Sales.Customer` to the project's own `Contoso.Sales`
 * `Customer` would read the wrong table's triggers and drop a trigger-skip tag, the unsafe
 * direction for a screen. And `resolveObject` returns the FIRST same-named object, so a second
 * same-named object in another namespace would make even a matching namespace unsafe to return.
 * Returns null for no segments.
 */
export function qualifiedObjectName(
  segments: readonly string[],
  kind: ObjectSymbol["kind"],
  symbols: Pick<SymbolTable, "objects">,
): string | null {
  const name = segments.at(-1);
  if (name === undefined) return null;
  if (segments.length === 1) return name;
  const qualifier = segments.slice(0, -1).join(".").toLowerCase();
  const same = symbols.objects.filter(
    (o) => o.kind === kind && o.name.toLowerCase() === name.toLowerCase(),
  );
  const [only] = same;
  if (same.length === 1 && only !== undefined && only.namespace?.toLowerCase() === qualifier) {
    return only.name;
  }
  // Every segment quoted: no object name can contain `"`, so this can never resolve, not even to a
  // project table literally named `"Sales.Setup"` (opus, R-502 build review, minor 1).
  return segments.map((s) => `"${s}"`).join(".");
}

/**
 * `objectScopeKey` for a parsed object NODE — the form a mutation operator has in hand, where the
 * kind is an `ALNodeKind` rather than an `ObjectSymbol["kind"]`. Returns `null` for a node that is
 * not an object declaration this table indexes, so a caller cannot silently key on a guess.
 */
export function objectScopeKeyOfNode(node: ALSyntaxNode, objectName: string): string | null {
  const kind = OBJECT_KIND_BY_NODE[node.kind];
  return kind === undefined ? null : objectScopeKey(kind, objectName);
}

/**
 * The scope key of the object (or extension) a node physically sits INSIDE, found by walking up
 * from the node itself. `null` when the node is not inside any declaration this table indexes.
 *
 * R87. This exists because the alternative — iterating `symbols.objects` and asking each one
 * "does this node belong to you?" — is the defect it replaces. That loop ran in PARSE ORDER and
 * answered from the first object declaring a procedure of the right NAME, which on
 * a partner project (its release worktree; 244 objects, 1,793 distinct procedure names, 184 of them declared by more than
 * one object) meant 27 of 390 claimed sites were typed by an object other than the one containing
 * them, and 73 of 463 candidate sites were lost outright.
 *
 * Walking UP cannot have that failure: a node has exactly one enclosing declaration, and reading
 * the key off that declaration's OWN header needs no search, no ordering, and no node-identity
 * comparison (`ALSyntaxNode` wrappers are constructed per access, so `===` between a walked node
 * and a stored one is not reliable in the first place).
 *
 * Extensions are handled on the same footing as objects, under `extensionScopeKey`, because
 * `indexMembers` files their members under exactly that key — a local declared inside a
 * `tableextension` procedure is resolvable, and answering `null` for it would trade R87's wrong
 * answers for a new set of missing ones.
 */
export function enclosingObjectScopeKey(node: ALSyntaxNode): string | null {
  let current: ALSyntaxNode | null = node;
  while (current !== null) {
    const header = parseObjectHeader(current);
    if (header !== null) return objectScopeKey(header.kind, header.name);
    const extension = parseExtensionHeader(current);
    if (extension !== null) return extensionScopeKey(extension.kind, extension.name);
    current = current.parent;
  }
  return null;
}

/**
 * `armOf` (R405 a) is `SemanticContext.armOf`, raw: present only when the context has an arm map.
 * With it, members inside a member-level `#if` are read by arm (see `liveMembers`); without it,
 * direct members only, exactly as before.
 */
export function buildSymbolTable(
  files: readonly SourceFile[],
  armOf?: (node: ALSyntaxNode) => "active" | "inactive" | "undecided",
): SymbolTable {
  const objects: ObjectSymbol[] = [];
  const procedures = new Map<string, ProcedureSymbol[]>();
  // R327: `null` stands for a split member the grammar swallowed into the global var section. It
  // is not indexed, but its names still count, so no other procedure of that name is "unique".
  const procedureNames = new Map<string, Map<string, (ProcedureSymbol | null)[]>>();
  const globals = new Map<string, VarSymbol[]>();

  const tableExtensions: ExtensionSymbol[] = [];
  /** Keyed on the LOWERCASED enum name, same reason as `fields`. */
  const enumValues = new Map<string, EnumValueSymbol[]>();

  /**
   * Index an `enum`'s or `enumextension`'s values onto `enumName`, appending rather than replacing.
   *
   * Appending is what makes an `enumextension` work, exactly as it does for `tableextension` fields:
   * the extension adds values to an enum declared elsewhere, and a base enum parsed afterwards must
   * not drop them.
   */
  const indexEnumValues = (objectNode: ALSyntaxNode, enumName: string): void => {
    const body = objectNode.namedChildren.find((c) => c.rawKind === "declaration_body");
    if (body === undefined) return;
    const key = enumName.toLowerCase();
    const list = enumValues.get(key) ?? [];
    for (const decl of body.namedChildren) {
      if (decl.rawKind !== "enum_value_declaration") continue;
      const nameNode = decl.childForFieldName("value_name");
      if (nameNode === null) continue;
      list.push({ name: stripQuotes(nameNode.text), text: nameNode.text });
    }
    enumValues.set(key, list);
  };

  /** Keyed on the LOWERCASED table name — AL is case-insensitive and declarations disagree. */
  const fields = new Map<string, FieldSymbol[]>();

  /**
   * Index a `fields { ... }` section onto `tableName`, appending rather than replacing.
   *
   * Appending is what makes a `tableextension` work: it adds fields to a table declared elsewhere,
   * so its section has to join the base table's list rather than overwrite it. A base table parsed
   * after its extension must not lose the extension's fields either, which is why this never
   * `set`s a fresh array.
   */
  const indexFields = (objectNode: ALSyntaxNode, tableName: string): void => {
    const section = declarationMembers(objectNode).find((c) => c.rawKind === "fields_section");
    if (section === undefined) return;
    const body = section.namedChildren.find((c) => c.rawKind === "fields_body") ?? section;
    const key = tableName.toLowerCase();
    const list = fields.get(key) ?? [];
    for (const decl of body.namedChildren) {
      if (decl.rawKind !== "field_declaration") continue;
      const nameNode = decl.childForFieldName("name");
      const typeNode = decl.childForFieldName("type");
      if (nameNode === null || typeNode === null) continue;
      list.push({ name: stripQuotes(nameNode.text), typeText: typeNode.text, node: decl });
    }
    fields.set(key, list);
  };

  /**
   * Index one declaration's members (globals, procedures with their locals and parameters) under
   * `ownerName`. Shared by ordinary objects and by `tableextension`s — see the extension branch
   * below for why an extension owns its members for SCOPE purposes while owning no call target.
   */
  const indexMembers = (objectNode: ALSyntaxNode, ownerName: string): void => {
    // Object members (var_section, procedure) sit inside v3's
    // declaration_body container rather than being direct namedChildren.
    // R405 (a): with an arm map, also the members inside a member-level `#if` whose arm is active
    // (`liveMembers`); without one, the direct members only, as before.
    const placed = liveMembers(objectNode, armOf);
    const members = placed.map((m) => m.node);

    // Globals: EVERY var_section that's a direct member of the object, plus (R405 a) every
    // var_section inside a member-level `#if` whose arm the build compiles, in source order.
    // R468: this read only the FIRST direct section, so `protected var A; var B;` (621 of 704 extra
    // sections in the BaseApp history corpus) left every name of the second section unresolved:
    // Tier 2 lost the receiver and R196's hang check declined the write. A procedure's own `var`
    // section is not a member of the object, and a swallowed split member's sits inside a section's
    // body (R327), so neither is read here.
    const varSections = placed.filter((m) => m.node.kind === ALNodeKind.var_section);
    const globalSections = varSections.filter(
      (m) => m.place === "direct" || m.place === "inside-if",
    );
    if (globalSections.length > 0) {
      globals.set(
        ownerName,
        globalSections.flatMap((m) => collectVarDeclarations(m.node)),
      );
    }

    // Procedures: members of kind `procedure`. Avoid a recursive
    // search so we don't misattribute nested future constructs.
    const procs: ProcedureSymbol[] = [];
    for (const child of members) {
      if (child.kind === ALNodeKind.procedure) {
        const proc = parseProcedure(child, ownerName);
        if (proc !== null) procs.push(proc);
      } else if (
        child.rawKind === "preproc_split_procedure" ||
        child.rawKind === "preproc_split_procedure_preamble"
      ) {
        procs.push(parseSplitProcedure(child, ownerName));
      }
    }
    procedures.set(ownerName, procs);
    const byName = new Map<string, (ProcedureSymbol | null)[]>();
    const count = (node: ALSyntaxNode, p: ProcedureSymbol | null): void => {
      const names = new Set(
        node.children
          .filter((c) => c.fieldName === "name")
          .map((c) => stripQuotes(c.text).toLowerCase()),
      );
      for (const nm of names) byName.set(nm, [...(byName.get(nm) ?? []), p]);
    };
    for (const p of procs) count(p.node, p);
    // R327, R330: a declaration the table did not index (swallowed by the global var section, or
    // inside a `#if` region) still counts under its names, as `null`, so no other procedure of the
    // same name is "unique" and a call to that name gets no type. R405 (a): except one the build
    // compiles out, which is not a declaration of this build at all. An undecided one still counts.
    const indexed = new Set(procs.map((p) => p.node.startIndex));
    for (const other of allProcedureLikes(objectNode)) {
      if (indexed.has(other.startIndex)) continue;
      if (armOf !== undefined && armOf(other) === "inactive") continue;
      count(other, null);
    }
    procedureNames.set(ownerName, byName);
  };

  const numericTableExts: ALSyntaxNode[] = [];
  const unindexedObjects: ALSyntaxNode[] = [];
  const unparsedObjects: ALSyntaxNode[] = [];
  const splitObjects: ALSyntaxNode[] = [];
  for (const file of files) {
    const collectErrors = (n: ALSyntaxNode): void => {
      for (const c of n.children) {
        if (c.rawKind === "ERROR") unparsedObjects.push(c);
        else {
          if (c.rawKind === "preproc_split_declaration") splitObjects.push(c);
          collectErrors(c);
        }
      }
    };
    collectErrors(file.root);
    // R502: `namespace Contoso.Sales;` -> "Contoso.Sales", for `qualifiedObjectName`.
    const namespaceName = file.root.namedChildren
      .find((c) => c.rawKind === "namespace_declaration")
      ?.childForFieldName("name");
    const fileNamespace =
      namespaceName === undefined || namespaceName === null
        ? undefined
        : namespaceName.namedChildren.map((c) => stripQuotes(c.text)).join(".");
    // R343: an object wrapped whole in `#if` is indexed like a root object when the BUILD compiles
    // it (its arm decided active under the build's symbols). Anything else stays unindexed, as R331
    // and R-364 rely on: no arm map (every arm would look live), an inactive or undecided arm, or a
    // node that is not a clean object declaration. A `namespace` declared inside the wrapper's
    // active arm is that object's namespace (R502).
    const wrappedLive: ALSyntaxNode[] = [];
    const namespaceOf = new Map<ALSyntaxNode, string>();
    for (const c of file.root.namedChildren) {
      if (c.rawKind !== "preproc_conditional_object") continue;
      let armNamespace: string | undefined;
      for (const o of objectDeclarationsOf(c)) {
        const live = armOf !== undefined && armOf(o) === "active";
        if (live && o.rawKind === "namespace_declaration") {
          const name = o.childForFieldName("name");
          if (name !== null)
            armNamespace = name.namedChildren.map((n) => stripQuotes(n.text)).join(".");
        }
        if (live && isCleanObjectDeclaration(o)) {
          wrappedLive.push(o);
          const ns = armNamespace ?? fileNamespace;
          if (ns !== undefined) namespaceOf.set(o, ns);
        } else unindexedObjects.push(o);
      }
    }
    for (const objectNode of [...file.root.children, ...wrappedLive]) {
      // R162: enums are indexed for their VALUES only. They declare no procedures and no variables,
      // so they deliberately do not enter `objects` and nothing below needs to know about them.
      if (objectNode.rawKind === "enum_declaration") {
        const name = objectNode.childForFieldName("object_name");
        if (name !== null) indexEnumValues(objectNode, stripQuotes(name.text));
        continue;
      }
      if (objectNode.rawKind === "enumextension_declaration") {
        const base = lastFieldChild(objectNode, "base_object");
        if (base !== null) indexEnumValues(objectNode, stripQuotes(base.text));
        continue;
      }
      const extension = parseExtensionHeader(objectNode);
      if (extension !== null) {
        // Only TABLE extensions enter `tableExtensions`. That array is the rule-3 shadowing
        // guard's input and is keyed on the extended TABLE (`extensionDeclaresProcedure` in
        // @lethal/builtin-tier2); a `pageextension` extends a PAGE, so an entry there could only
        // ever match a table name by coincidence.
        if (extension.kind === "tableextension") {
          tableExtensions.push({ ...extension, kind: "tableextension", node: objectNode });
        }
        // NOT pushed to `objects`: an extension's procedures belong to the EXTENDED table, not to
        // an object of its own, and registering it as an object would invent a call target no AL
        // expression can name. `resolveObject` and `types.ts` (which iterates `objects`) therefore
        // never see it, and procedure SHADOWING keeps going through `tableExtensions` /
        // `extensionDeclaresProcedure`, keyed on the extended table.
        //
        // Its MEMBERS are indexed for VARIABLE SCOPE — R30 — but under a NAMESPACED key, never
        // under the bare extension name. Scope and callability are different questions: a local,
        // parameter or global declared inside an extension is visible only there, so for scope the
        // extension genuinely is the owner; but `resolveProcedure("My Ext", ...)` must keep
        // answering `null`, because that receiver is one no AL call can name. Keying scope
        // separately keeps both true, and the test asserting the second is deliberately unchanged.
        //
        // Skipping this entirely made `lookupVar` find nothing for a site written in an extension,
        // so every call on a declared record variable there was refused as unresolvable. Measured
        // on Continia Document Output: that is the shape its extension code overwhelmingly uses —
        // 17 sites in its `tableextension`s and 18 more in a `pageextension`
        // (`scripts/probe-r30-pageext.ts`), which is why BOTH kinds are indexed here. R254 adds
        // `reportextension` (instrumentable since then); it is never pushed to `tableExtensions`
        // and gets no `indexFields`, since it adds report columns, not table fields.
        indexMembers(objectNode, extensionScopeKey(extension.kind, extension.name));
        // R160: a `tableextension`'s fields belong to the table it EXTENDS, which is the name any
        // expression uses to reach them. Keyed on `baseObject` for that reason, never on the
        // extension's own name.
        if (extension.kind === "tableextension") {
          if (/^\d+$/.test(extension.baseObject)) numericTableExts.push(objectNode);
          else indexFields(objectNode, extension.baseObject);
        }
        continue;
      }
      const header = parseObjectHeader(objectNode);
      if (header === null) continue;
      const objectNamespace = namespaceOf.get(objectNode) ?? fileNamespace;
      objects.push({
        ...header,
        node: objectNode,
        ...(objectNamespace !== undefined ? { namespace: objectNamespace } : {}),
      });
      if (header.kind === "table") indexFields(objectNode, header.name);
      // R70: scope is keyed by (kind, name). A bare-name key let a page named after its table
      // overwrite the table's variables wholesale.
      indexMembers(objectNode, objectScopeKey(header.kind, header.name));
    }
  }
  // R861: `extends 18`. A base table the project declares gets the fields under its NAME. An
  // unresolved base (a dependency table) stays keyed by the number, so `fieldsOf` misses: safe, it
  // only adds tags or untyped refusals.
  const tableNodes = objects.filter((o) => o.kind === "table").map((o) => o.node);
  for (const ext of numericTableExts) {
    const text = lastFieldChild(ext, "base_object")?.text ?? "";
    const base = resolveNumericBase(tableNodes, "table_declaration", text);
    indexFields(ext, "name" in base ? base.name : stripQuotes(text));
  }

  const resolveProcedure = (ownerName: string, procName: string): ProcedureSymbol | null => {
    const list = procedures.get(ownerName);
    if (list === undefined || procName === "") return null;
    return list.find((p) => p.name === procName) ?? null;
  };

  const resolveProcedureAt = (
    ownerName: string,
    declStartIndex: number,
  ): ProcedureSymbol | null => {
    const list = procedures.get(ownerName);
    if (list === undefined) return null;
    return list.find((p) => p.node.startIndex === declStartIndex) ?? null;
  };

  return {
    resolveObject({ kind, idOrName }) {
      // R510: an id only when the reference is all digits. `parseInt` read `50000 Foo` as 50000, so
      // a table named so bound to table 50000 and its triggers decided the tag.
      const id = /^\d+$/.test(idOrName.trim()) ? Number(idOrName) : Number.NaN;
      for (const o of objects) {
        if (o.kind !== kind) continue;
        if (!Number.isNaN(id) && o.id === id) return o;
        if (o.name === idOrName) return o;
      }
      return null;
    },
    resolveProcedure,
    resolveProcedureAt,
    unindexedObjects,
    unparsedObjects,
    splitObjects,
    parseDamaged: files.some((f) => f.root.hasError),
    uniqueProcedure(ownerName, procName) {
      const list = procedureNames.get(ownerName)?.get(stripQuotes(procName).toLowerCase()) ?? [];
      const [only] = list;
      // Decision 2: a renamed split member (name "") still counts under each arm's name, but a
      // call by either name never resolves to it.
      return list.length === 1 && only !== undefined && only !== null && only.name !== ""
        ? only
        : null;
    },
    fieldsOf(tableName) {
      return fields.get(tableName.toLowerCase()) ?? [];
    },
    enumValuesOf(enumName) {
      return enumValues.get(enumName.toLowerCase()) ?? [];
    },
    globalsOf(ownerName) {
      return globals.get(ownerName) ?? [];
    },
    localsOf(ownerName, procName) {
      return resolveProcedure(ownerName, procName)?.locals ?? [];
    },
    objects,
    tableExtensions,
  };
}

/**
 * `tableextension|pageextension|reportextension <id> "<name>" extends "<base>"` -> its kind, name
 * and extends target.
 *
 * `null` for any other node kind, and for an extension missing either name — both are what the
 * matching in `@lethal/builtin-tier2`'s `claimsRecordMethod` keys on, and half an entry could
 * only ever produce a wrong match.
 *
 * All three kinds are parsed because each owns a variable SCOPE (R30; R254 for reportextension).
 * What the caller does with them differs: only a `tableextension` declares procedures callable on
 * a record, so only it enters `tableExtensions`.
 */
function parseExtensionHeader(
  node: ALSyntaxNode,
): { kind: ExtensionKind; name: string; baseObject: string } | null {
  const kind =
    node.rawKind === TABLEEXTENSION_DECLARATION
      ? "tableextension"
      : node.rawKind === PAGEEXTENSION_DECLARATION
        ? "pageextension"
        : node.rawKind === REPORTEXTENSION_DECLARATION
          ? "reportextension"
          : null;
  if (kind === null) return null;
  const nameNode = node.childForFieldName("object_name");
  const baseNode = lastFieldChild(node, BASE_OBJECT_FIELD);
  if (nameNode === null || baseNode === null) return null;
  const name = stripQuotes(nameNode.text);
  const baseObject = stripQuotes(baseNode.text);
  if (name === "" || baseObject === "") return null;
  return { kind, name, baseObject };
}

function parseObjectHeader(
  node: ALSyntaxNode,
): { kind: ObjectSymbol["kind"]; id: number; name: string } | null {
  const kind = OBJECT_KIND_BY_NODE[node.kind];
  if (kind === undefined) return null;

  const idNode = node.childForFieldName("object_id");
  const nameNode = node.childForFieldName("object_name");
  if (idNode === null || nameNode === null) return null;

  const id = Number.parseInt(idNode.text, 10);
  if (Number.isNaN(id)) return null;
  const name = stripQuotes(nameNode.text);
  return { kind, id, name };
}

function parseProcedure(node: ALSyntaxNode, owner: string): ProcedureSymbol | null {
  const nameNode = node.childForFieldName("name");
  if (nameNode === null) return null;

  // parameter_list has no field name in the grammar; find by kind.
  const paramsNode = node.namedChildren.find((c) => c.kind === ALNodeKind.parameter_list);
  const parameters = paramsNode === undefined ? [] : collectParameters(paramsNode);

  // Procedure-local vars: a var_section that is a direct namedChild of the
  // procedure node (not nested inside the code_block).
  const varSection = node.namedChildren.find((c) => c.kind === ALNodeKind.var_section);
  const locals = varSection === undefined ? [] : collectVarDeclarations(varSection);

  const returnTypeNode = node.childForFieldName("return_type");
  // R323: a named return value is a local of its procedure. It hides a global of its name.
  const returnValue = node.childForFieldName("return_value");
  if (returnValue !== null && returnTypeNode !== null)
    locals.push({
      name: stripQuotes(returnValue.text),
      typeText: returnTypeNode.text,
      node: returnValue,
    });
  const returnType = returnTypeNode === null ? null : returnTypeNode.text;
  const ambiguous = conditionallyDeclared(node);

  return {
    name: stripQuotes(nameNode.text),
    owner,
    parameters,
    locals,
    returnType,
    node,
    ...(ambiguous.length > 0 ? { ambiguous } : {}),
  };
}

/**
 * R330 (run 002 fix round): the nearest enclosing trigger of `node`, or `null`. Triggers are not in
 * the symbol table (their names repeat across an object), so their locals are found from the node.
 */
export function enclosingTrigger(node: ALSyntaxNode): ALSyntaxNode | null {
  for (let p: ALSyntaxNode | null = node.parent; p !== null; p = p.parent) {
    if (p.kind === ALNodeKind.trigger) return p;
  }
  return null;
}

/**
 * R330 (run 002 fix round): the lowercase names a trigger declares in its own header: its
 * parameters, its named return value (R323), and its locals in a plain `var` section or inside a
 * `#if` region. Type resolution does not index trigger locals, so each
 * such name is UNKNOWN there: it gets no type and hides a global of the same name (with R322's
 * case-insensitive global lookup, also one whose casing differs). The body is not read.
 */
export function triggerLocalNames(trigger: ALSyntaxNode): ReadonlySet<string> {
  const out = new Set<string>();
  const walk = (n: ALSyntaxNode): void => {
    for (const c of n.namedChildren) {
      if (c.kind === ALNodeKind.block) continue;
      // R330 (run 003 fix round): a trigger's PARAMETERS are its header's names too.
      if (c.kind === ALNodeKind.variable_declaration || c.kind === ALNodeKind.parameter) {
        for (const name of declaredNames(c)) out.add(name.toLowerCase());
      }
      if (c.kind === ALNodeKind.variable_declaration)
        for (const name of conditionalVarNames(c)) out.add(name.toLowerCase()); // R796
      // R323: a trigger's named return value is a header name too.
      if (c.fieldName === "return_value") out.add(stripQuotes(c.text).toLowerCase());
      walk(c);
    }
  };
  walk(trigger);
  return out;
}

/**
 * R340: a trigger's header as a procedure's (`parseProcedure`'s rules, read from the trigger node
 * itself, so a trigger name repeated across an object does not matter): its parameters, its plain
 * `var` locals and its named return value (R323) with their declared types, and the names it
 * declares inside a `#if` region of its own header, which stay unknown (R330's
 * `conditionallyDeclared`).
 */
export function triggerHeaderSymbols(trigger: ALSyntaxNode): {
  readonly parameters: readonly VarSymbol[];
  readonly locals: readonly VarSymbol[];
  readonly ambiguous: readonly string[];
} {
  const paramsNode = trigger.namedChildren.find((c) => c.kind === ALNodeKind.parameter_list);
  const parameters = paramsNode === undefined ? [] : collectParameters(paramsNode);
  const varSection = trigger.namedChildren.find((c) => c.kind === ALNodeKind.var_section);
  const locals = varSection === undefined ? [] : collectVarDeclarations(varSection);
  const returnTypeNode = trigger.childForFieldName("return_type");
  const returnValue = trigger.childForFieldName("return_value");
  if (returnValue !== null && returnTypeNode !== null)
    locals.push({
      name: stripQuotes(returnValue.text),
      typeText: returnTypeNode.text,
      node: returnValue,
    });
  return { parameters, locals, ambiguous: conditionallyDeclared(trigger) };
}

/**
 * R330: the lowercase names a member's HEADER declares inside a `#if` region of its own (a
 * `preproc_conditional_var_block`, R303's shape, or a conditional parameter). Neither parser
 * indexes them as locals or parameters, and which of them exists depends on symbols the engine
 * never sees, so each such name is unknown: it resolves to nothing and hides a global of the same
 * name, exactly as an ambiguous split-member name does. The body is not read.
 */
function conditionallyDeclared(member: ALSyntaxNode): string[] {
  const out = new Set<string>();
  const walk = (n: ALSyntaxNode, inPreproc: boolean): void => {
    for (const c of n.namedChildren) {
      if (c.kind === ALNodeKind.block) continue;
      const under = inPreproc || c.rawKind.startsWith("preproc_");
      if (
        under &&
        (c.kind === ALNodeKind.variable_declaration || c.kind === ALNodeKind.parameter)
      ) {
        for (const name of declaredNames(c)) out.add(name.toLowerCase());
      }
      // R796: `A, #if X B, #endif C: T` is ONE declaration (tree-sitter-al 4.5.0) whose B sits under
      // a `preproc_conditional_var_names` child, so `declaredNames` misses it and whether it exists
      // depends on symbols the engine never sees: B is conditionally declared, hence unknown.
      // R796: `A, #if X B, #endif C: T` is ONE declaration (tree-sitter-al 4.5.0) whose B sits under
      // a `preproc_conditional_var_names` child, so `declaredNames` misses it and whether it exists
      // depends on symbols the engine never sees: B is conditionally declared, hence unknown.
      if (c.kind === ALNodeKind.variable_declaration)
        for (const name of conditionalVarNames(c)) out.add(name.toLowerCase());
      walk(c, under);
    }
  };
  walk(member, false);
  return [...out];
}

/**
 * R302: a split member (R301's `preproc_split_procedure`, R316's `_preamble`) as one procedure
 * symbol, by the every-arm rule. A parameter, an arm's own local or an arm's named return value
 * (R323) resolves only when EVERY arm
 * declares it with the same type text; any other name an arm declares is `ambiguous` and resolves
 * to nothing, hiding a global of that name. A shared `var` section after `#endif` belongs to every
 * arm. The name is the agreed one (`procedureLikeNameNode`); a renamed member gets `""`, so it is
 * reachable by position only and never by a call's name.
 */
function parseSplitProcedure(node: ALSyntaxNode, owner: string): ProcedureSymbol {
  const norm = (t: string): string => canonicalTypeText(t.replace(/\s+/g, " ").trim());
  const arms = memberArms(node);
  const perArm = arms.map((arm) => {
    const m = new Map<string, { sym: VarSymbol; type: string; param: boolean }>();
    const bad = new Set<string>();
    const add = (sym: VarSymbol, param: boolean): void => {
      const k = sym.name.toLowerCase();
      const prev = m.get(k);
      if (prev !== undefined && prev.type !== norm(sym.typeText)) bad.add(k);
      m.set(k, { sym, type: norm(sym.typeText), param });
    };
    for (const c of arm) {
      if (c.fieldName === "return_value") {
        // R323: an arm's named return is one more declaration of that arm (every-arm rule).
        const rt = arm.find((x) => x.fieldName === "return_type" && x.startIndex > c.startIndex);
        add({ name: stripQuotes(c.text), typeText: rt?.text ?? "", node: c }, false);
      } else if (c.kind === ALNodeKind.parameter_list) {
        for (const p of collectParameters(c)) add(p, true);
      } else if (
        c.kind === ALNodeKind.var_section ||
        c.rawKind === "preproc_conditional_var_block"
      ) {
        for (const d of findAll(c, ALNodeKind.variable_declaration))
          for (const sym of declarationSymbols(d)) add(sym, false);
      }
    }
    return { m, bad };
  });
  const all = new Set<string>();
  for (const a of perArm) for (const k of a.m.keys()) all.add(k);
  const parameters: VarSymbol[] = [];
  const locals: VarSymbol[] = [];
  const ambiguous: string[] = [];
  const [first] = perArm;
  for (const k of all) {
    const e0 = first?.m.get(k);
    const agree =
      e0 !== undefined && perArm.every((a) => !a.bad.has(k) && a.m.get(k)?.type === e0.type);
    if (!agree || e0 === undefined) ambiguous.push(k);
    else if (e0.param) parameters.push(e0.sym);
    else locals.push(e0.sym);
  }
  for (const k of conditionallyDeclared(node)) if (!ambiguous.includes(k)) ambiguous.push(k);
  const inArm = new Set(arms.flat().map((c) => c.startIndex));
  for (const c of node.namedChildren)
    if (c.kind === ALNodeKind.var_section && !inArm.has(c.startIndex))
      locals.push(...collectVarDeclarations(c));
  const nameNode = procedureLikeNameNode(node);
  return {
    name: nameNode === null ? "" : stripQuotes(nameNode.text),
    owner,
    parameters,
    locals,
    returnType: procedureLikeReturnType(node),
    node,
    ambiguous,
  };
}

function collectParameters(paramsNode: ALSyntaxNode): VarSymbol[] {
  const out: VarSymbol[] = [];
  for (const p of findAll(paramsNode, ALNodeKind.parameter)) {
    const name = p.childForFieldName("name")?.text ?? "";
    const type = p.childForFieldName("type")?.text ?? "";
    if (name !== "") {
      out.push({ name: stripQuotes(name), typeText: type, node: p });
    }
  }
  return out;
}

/**
 * R68: exported so `lookupVar` (@lethal/builtin-tier2) can read a TRIGGER's own `var` section.
 *
 * Trigger-local scope is deliberately NOT indexed in the maps above: a `var` section belongs to
 * one trigger, and trigger names repeat across an object (every field can have its own
 * `OnValidate`), so a name-keyed entry would be ambiguous. The AST node is the unambiguous
 * identity, so the consumer resolves from the node it already has and shares this parser rather
 * than growing a second one that would drift.
 */
export function collectVarDeclarations(varSection: ALSyntaxNode): VarSymbol[] {
  const out: VarSymbol[] = [];
  for (const decl of varDeclarations(varSection)) {
    if (decl.kind !== ALNodeKind.variable_declaration) continue;
    out.push(...declarationSymbols(decl));
  }
  return out;
}

/**
 * R295: every name a declaration declares. `A, B: T` repeats the grammar's `name` field, and
 * `childForFieldName("name")` returns only the first, so B was invisible and a use of it resolved
 * to a same-named global of another type. DIRECT children only: a Label's attributes
 * (`Comment = '...'`) carry `name` fields of their own one level down. The four readers of a
 * declaration (`collectVarDeclarations`, `triggerLocalNames`, `conditionallyDeclared`,
 * `parseSplitProcedure`) all go through this, so they cannot drift apart.
 */
export function declaredNames(decl: ALSyntaxNode): string[] {
  return decl.children
    .filter((c) => c.fieldName === "name" && c.text !== "")
    .map((c) => stripQuotes(c.text));
}

/** R796: the names a declaration holds inside a `#if` (`preproc_conditional_var_names`, one level
 *  down, so `declaredNames` does not see them). Their existence depends on symbols. */
export function conditionalVarNames(decl: ALSyntaxNode): string[] {
  const out: string[] = [];
  for (const ch of decl.children)
    if (ch.rawKind === "preproc_conditional_var_names")
      for (const n of ch.children)
        if (n.fieldName === "name" && n.text !== "") out.push(stripQuotes(n.text));
  return out;
}

/** One symbol per name, each with the declaration's full type text and the SHARED declaration
 *  node (`receiver.ts` reads that node's `type` field; `loop-hazard.ts` keys by its position AND
 *  the name, since all names of one declaration share it). */
function declarationSymbols(decl: ALSyntaxNode): VarSymbol[] {
  const typeText = decl.childForFieldName("type")?.text ?? "";
  return declaredNames(decl).map((name) => ({ name, typeText, node: decl }));
}

/** R343: an OBJECT declaration that parsed cleanly (no ERROR or MISSING node anywhere in it). A
 *  `namespace_declaration` is a declaration too, but no object. */
function isCleanObjectDeclaration(node: ALSyntaxNode): boolean {
  return (
    node.rawKind.endsWith("_declaration") &&
    node.rawKind !== "namespace_declaration" &&
    !node.hasError
  );
}

function stripQuotes(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1);
  }
  return s;
}
