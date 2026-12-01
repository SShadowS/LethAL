import type {
  ALSyntaxNode,
  FileRefusalFields,
  FileRefusalShape,
  MutationSpec,
} from "@lethal/engine";
import {
  ALNodeKind,
  FileRefusedError,
  declarationMembers,
  findFirst,
  isObjectContainer,
  isProcedureLike,
  isStatementPosition,
  planEdits,
} from "@lethal/engine";
import type { SpanEdit } from "@lethal/engine";
import { type Component, type ComponentMember, buildComponents } from "./components";
import {
  type PlannedComponent,
  type PlannedMember,
  endsInSemicolon,
  planMember,
  preambleArmHeaderEnds,
  reachLatchRefusedOwner,
  splitVarHoistAnchor,
} from "./dispatch-plan";
import { type IdedSpec, assignMutantIds } from "./ids";
import { REACH_LATCH } from "./reach-latch";

/**
 * R-307 O5. The PLAN half of `compileSchemataForFile`: every decision and every throw (C1-C8, E1-E4,
 * the overlap refusal), frozen as plain data. No instrumented text is built here; `emitFile`
 * (compile-emit.ts) builds it from the plan alone and reads no node.
 */

/** What replaces one planned span: literal text, a free block's guard, or a dispatch chain EMIT
 *  writes from its plan. */
export type PlannedPayload =
  | { readonly kind: "text"; readonly text: string }
  | {
      /** R827: the opening half of a free block's guard pair. */
      readonly kind: "guard";
      readonly member: PlannedMember;
      readonly latch: string;
      readonly selector: string;
    }
  | {
      /**
       * `chain` is the root's text replaced by the whole chain. `chain-open` (R828 O1) is a zero-width
       * insertion at the root's start: the wrap, the own branches (each a plain copy of the root) and
       * `else begin`. The root's original text then stays in place, with its nested components' edits,
       * and a `text` closer at the root's end ends the chain.
       */
      readonly kind: "chain" | "chain-open";
      readonly component: PlannedComponent;
      /** The latch name the chain's markers use: the owner's, else `REACH_LATCH` (no marker). */
      readonly latch: string;
      /** R470: the selector variable the chain's guards and markers call (`selectorVarName`). */
      readonly selector: string;
      /** The chain needs a `begin ... end` around it (`needsWrap`). */
      readonly wrap: boolean;
    };

export type PlannedEdit = SpanEdit<PlannedPayload>;

/** One file's frozen plan. `edits` are sorted and checked (E4, overlap) by `planEdits`. */
export interface CompilePlan {
  readonly source: string;
  readonly edits: readonly PlannedEdit[];
  /** Every member's frozen plan (grain included), components in order, members in member order. */
  readonly members: readonly PlannedMember[];
}

export function planFile(
  source: string,
  root: ALSyntaxNode,
  specs: readonly MutationSpec[],
  ided?: readonly IdedSpec[],
  /** Target file path, used only to name the file in the "cannot instrument this object kind"
   *  error below. Single-file callers (tests) may omit it. */
  filePath?: string,
): CompilePlan {
  // Mutant ids must be allocated exactly once, artifact-wide (see
  // `writeInstrumentedProject`), so multi-file callers pass their
  // pre-assigned ids in verbatim. Only single-file callers (tests, or
  // callers that genuinely have just one file) fall back to allocating
  // ids locally here.
  const resolvedIded = ided ?? assignMutantIds(new Map([["<file>", specs]])).get("<file>") ?? [];

  // Emission is a FLAT dispatch chain per containment component: only one mutant is ever active, so
  // mutants that overlap are siblings in one if/else-if chain. Wrapping guards inside copies is what
  // produced 2^depth growth.
  // R827: a free `empty-block` is a guard pair around a body: it copies no text.
  // R828 O1: a root with its own mutants copies itself PLAIN per own mutant, and what sits inside it
  // is its own component in the ORIGINAL branch, so nothing nests inside a copy.
  // lift.ts/duplicate.ts are intentionally no longer routed to — see the design
  // spec §4: hoisting into a temp breaks AL evaluation order, cannot be typed
  // reliably, and is unsafe around ternaries and `var` parameters.
  const components = buildComponents(resolvedIded);
  // Each member is planned ONCE, when first asked (R-307: `reachGrainOf` used to run three times
  // per member). Lazily, so the throws keep today's order: the latch pass plans members up to a
  // component's first statement-grain one, the chain pass plans the rest.
  const memberPlans = new Map<ComponentMember, PlannedMember>();
  const planOf = (c: Component, m: ComponentMember): PlannedMember => {
    const known = memberPlans.get(m);
    if (known !== undefined) return known;
    const planned = planMember(c.root, m, source);
    memberPlans.set(m, planned);
    return planned;
  };
  const rewrites = new Map<ALSyntaxNode, PlannedPayload>();
  // R246. Before the chains: a latch insertion can end exactly where a body-rooted chain starts,
  // and the printer keeps map order on a tie, so the zero-width insertion must come first.
  // PR-576 (R1255): the selector is a LOCAL of each guarded routine, declared in the latch's own insertion (ahead of the
  // chains, review SHOULD 1), except in an object holding a latch-refused routine, which keeps the object global.
  const globalObjects = objectsKeepingGlobal(components);
  const { latches, selectors } = injectReachLatches(
    components,
    rewrites,
    filePath ?? "<file>",
    planOf,
    globalObjects,
  );
  const selectorOf = (c: Component): string =>
    selectors.get(c) ?? selectorVarName(enclosingObjectDeclaration(c.root)) ?? SELECTOR_VAR;
  const latchEntries = [...rewrites];
  const members: PlannedMember[] = [];
  // R828 O1. Closers are zero-width, innermost first: the printer keeps map order on a tie, and
  // `if C then Foo()` ends one root and its host at one index. Where they sit: see `ordered` below.
  const closers: Array<[ALSyntaxNode, PlannedPayload]> = [];
  for (const component of components) {
    const planned = component.members.map((m) => planOf(component, m));
    members.push(...planned);
    if (component.free === true) {
      const [member] = planned;
      const begin = component.root.children.find((n) => n.rawKind === "begin_keyword");
      const end = component.root.children.filter((n) => n.rawKind === "end_keyword").at(-1);
      if (member === undefined || begin === undefined || end === undefined) {
        throw new Error(
          `planFile: free block at ${component.root.startIndex} is not begin ... end`,
        );
      }
      // Two insertions and no newline: the body is not copied, and no line of it moves.
      rewrites.set(insertionNodeAt(begin, begin.endIndex), {
        kind: "guard",
        member,
        latch: latches.get(component) ?? REACH_LATCH,
        selector: selectorOf(component),
      });
      // `Foo()end` is legal: a space, so this `end` does not join the chain's.
      const glued = !/\s/.test(source.charAt(end.startIndex - 1));
      closers.push([insertionNodeAt(end, end.startIndex), text(`${glued ? " " : ""}end `)]);
      continue;
    }
    const chain = {
      kind: "chain" as const,
      component: {
        rootStart: component.root.startIndex,
        rootEnd: component.root.endIndex,
        members: planned,
      },
      latch: latches.get(component) ?? REACH_LATCH,
      // PR-576: the routine's own local, or, in an object keeping the global, R470's object name. A root outside any
      // object, or a reportextension with no numeric id, keeps the bare name here; the injections refuse that file.
      selector: selectorOf(component),
      wrap: needsWrap(component.root),
    };
    if (component.split !== true) {
      rewrites.set(component.root, chain);
      continue;
    }
    // The own branches copy the root plain; what sits inside it is other components' edits, so the
    // root is two zero-width insertions around its ORIGINAL text, and nothing nests in a rewrite.
    // The `;` the root consumed is read from the source, as the whole-span form reads it.
    const terminated = endsInSemicolon(source, component.root.startIndex, component.root.endIndex);
    rewrites.set(insertionNodeAt(component.root, component.root.startIndex), {
      ...chain,
      kind: "chain-open",
    });
    const semi = terminated ? ";" : "";
    // No gap after the last `end` when the source goes straight on: `Foo(C + 1)end` would join the
    // source's `end` as `endend` (AL0111). A space moves no line.
    const next = source[component.root.endIndex];
    const gap = semi === "" && next !== undefined && !/[\s;]/.test(next) ? " " : "";
    closers.push([
      insertionNodeAt(component.root, component.root.endIndex),
      text(` end${semi}${chain.wrap ? ` end${semi}` : ""}${gap}`),
    ]);
  }
  // Closers go FIRST in the map. Ties at one index are printed in map order, and a root ending in
  // `;` (`else;`, a parenless call) ends at the index where the next statement starts: its closer
  // must come before that statement's opener or whole-span chain, or the statement lands inside
  // the chain. No tie needs an opener first: an opener sits at its root's START, a closer at its
  // END, and a root is never empty. Closers among themselves stay inner first. Latches stay ahead
  // of the chains, as above.
  const ordered = new Map<ALSyntaxNode, PlannedPayload>([...latchEntries, ...closers.reverse()]);
  for (const [node, payload] of rewrites) if (!ordered.has(node)) ordered.set(node, payload);

  // Every dispatch chain above emits a bare
  // `MutationSelector.Active(...)` call — verified against a real AL
  // compiler: AL has no implicit access to a codeunit by object name, so
  // without a `var MutationSelector: Codeunit "Mutation Selector";`
  // declaration in scope, every guard site fails with AL0118 ("The name
  // 'MutationSelector' does not exist in the current context"). Inject one
  // declaration per codeunit or TABLE that actually has a mutation in it — and throw for any
  // other object kind, since by this point the guard calls are already in `rewrites` and
  // shipping them without a declaration is precisely the AL0118 this injection prevents.
  // Per-object (R6): a file may legally declare more than one AL object, so this groups `specs`
  // by their OWN enclosing object rather than injecting into whichever object the file happens
  // to declare first — see `injectMutationSelectorVar`'s doc comment.
  // PR-576 (R1255): outside `globalObjects` the object-level splice keeps its newlines and declares nothing, so no line
  // moves; the guards there call their routine's local.
  if (specs.length > 0)
    injectMutationSelectorVar(specs, ordered, filePath ?? "<file>", globalObjects);

  // E4, the stable sort and the overlap refusal: `printWithRewrites`'s PLAN half.
  const edits = planEdits(source, root, ordered, filePath ?? "<file>");
  return { source, edits, members };
}

/** A latch declaration, a blanked `var` keyword or the selector var: literal text. */
function text(t: string): PlannedPayload {
  return { kind: "text", text: t };
}

/**
 * PR-576 (R1255, review BLOCK 1): the objects (start offsets) that keep today's object-level selector global: those
 * holding a guarded routine in one of `reachLatchRefusedOwner`'s four shapes (R313, R316, R303, R877). Such a routine has
 * no local placement, and its members are instrumented and scored today only because the global is in scope; the whole
 * object keeps it, and every routine of that object calls it. Measured population: 0 on DO (c7) and on every gate fixture.
 */
function objectsKeepingGlobal(components: readonly Component[]): Set<number> {
  const out = new Set<number>();
  for (const c of components) {
    if (reachLatchRefusedOwner(c.root) === null) continue;
    const object = enclosingObjectDeclaration(c.root);
    if (object !== null) out.add(object.startIndex);
  }
  return out;
}

/**
 * R246. Declares a latch Boolean as a local of every procedure or trigger that holds a
 * statement-grain reach marker, once each. Appended to an existing `var` section, or added as one
 * right after the header. The inserted text has no newline, so no line moves. A LOCAL, not a
 * selector or object global: it is fresh on every call, so a hit can never outlive the test that
 * made it, which the per-test reach reading depends on.
 *
 * Returns each marked component's latch name, which its markers must use (see `latchNameFor`).
 */
function injectReachLatches(
  components: readonly Component[],
  rewrites: Map<ALSyntaxNode, PlannedPayload>,
  filePath: string,
  planOf: (c: Component, m: ComponentMember) => PlannedMember,
  /** PR-576 (R1255): objects (start offsets) that keep the object-level selector global (`objectsKeepingGlobal`); every
   *  other guarded routine declares the selector as a local, in the same insertion as its latch. */
  globalObjects: ReadonlySet<number> = new Set(),
): { latches: Map<Component, string>; selectors: Map<Component, string> } {
  const latches = new Map<Component, string>();
  const selectors = new Map<Component, string>();
  // Pass 1: each component's owner routine, and what that owner must declare.
  const owners = new Map<
    number,
    {
      owner: ALSyntaxNode;
      begin: ALSyntaxNode;
      latch: boolean;
      selector: boolean;
      comps: Component[];
    }
  >();
  for (const c of components) {
    const needLatch = c.members.some((m) => planOf(c, m).grain === "statement");
    const object = enclosingObjectDeclaration(c.root);
    const needSelector = object !== null && !globalObjects.has(object.startIndex);
    if (!needLatch && !needSelector) continue;
    let owner: ALSyntaxNode | null = c.root;
    // R301: a split-header procedure's shared var section and body are its own direct children.
    while (owner !== null && !isProcedureLike(owner) && owner.kind !== ALNodeKind.trigger)
      owner = owner.parent;
    const body = owner?.children.find((n) => n.kind === ALNodeKind.block);
    const begin = body?.children[0];
    if (owner === null || begin === undefined) {
      if (!needLatch) {
        // PR-576: a guard outside any procedure or trigger body (PR-520's parse found none on the fixtures or DO), or a
        // latch-refused shape `objectsKeepingGlobal` did not catch: refused by name, never a compile error.
        throw new FileRefusedError(
          `compileSchemataForFile: cannot instrument ${filePath}: a mutation guard sits outside any procedure or trigger body, so its selector local has nowhere to be declared (R1255, PR-576).`,
          { site: "compile.selector-owner", ...refusal(filePath, "latch-owner", c.root) },
        );
      }
      throw new FileRefusedError(
        `compileSchemataForFile: cannot instrument ${filePath}: a reach marker sits outside any procedure or trigger body, so its latch \`${REACH_LATCH}\` has nowhere to be declared. No known shape reaches here: every procedure, both split-header procedure shapes and every trigger own their body (R301, R316). A trigger whose header and var section are both #if-split parses as preproc_split_trigger_preamble since tree-sitter-al 4.6.0; \`reachLatchRefusedOwner\` refuses that member before this walk, so no marker reaches here (R877).`,
        { site: "compile.latch-owner", ...refusal(filePath, "latch-owner", c.root) },
      );
    }
    const entry = owners.get(owner.startIndex) ?? {
      owner,
      begin,
      latch: false,
      selector: false,
      comps: [],
    };
    entry.latch ||= needLatch;
    entry.selector ||= needSelector;
    entry.comps.push(c);
    owners.set(owner.startIndex, entry);
  }
  // Pass 2: one insertion per owner, the latch and the selector local together (two `var` keywords in one routine would
  // not compile, R303). No newline, so no LINE moves.
  for (const { owner, begin, latch: wantLatch, selector: wantSelector, comps } of owners.values()) {
    const latch = wantLatch ? latchNameFor(owner) : undefined;
    let selector: string | undefined;
    if (wantSelector) {
      const name = selectorLocalNameFor(owner);
      if (name === null) {
        throw new FileRefusedError(
          `compileSchemataForFile: cannot instrument ${filePath} — its reportextension has no numeric object id to name the selector var after (R470).`,
          {
            site: "compile.selector-name",
            ...refusal(filePath, "no-header", owner, enclosingObjectDeclaration(owner)),
          },
        );
      }
      selector = name;
    }
    for (const c of comps) {
      if (latch !== undefined) latches.set(c, latch);
      if (selector !== undefined) selectors.set(c, selector);
    }
    const decls = [
      ...(latch !== undefined ? [`${latch}: Boolean;`] : []),
      ...(selector !== undefined ? [`${selector}: Codeunit "Mutation Selector";`] : []),
    ].join(" ");
    const what = latch !== undefined ? `latch \`${latch}\`` : `selector \`${selector ?? ""}\``;
    // R316: a preamble, each `#if` arm with its own header and var section. R303's hoist, once per
    // arm: ` var <latch>: Boolean;` right after each arm's header end, and every var-section `var`
    // keyword before the body blanked to spaces, so each build declares the latch exactly once, in
    // the one section its arm's declarations then continue. No newline, so no LINE moves.
    if (owner.rawKind === "preproc_split_procedure_preamble") {
      const ends = preambleArmHeaderEnds(owner);
      if (ends === null) {
        // `placeReach` refuses these members, so no statement-grain marker can reach here.
        throw new FileRefusedError(
          `compileSchemataForFile: cannot instrument ${filePath}: a reach marker sits in a split-header procedure whose #if arms each have their own var section, and not every arm's header end was found (R316).`,
          { site: "compile.latch-preamble-anchor", ...refusal(filePath, "no-anchor", owner) },
        );
      }
      for (const end of ends)
        rewrites.set(insertionNodeAt(end, end.endIndex), text(` var ${decls}`));
      for (const k of owner.children) blankVarKeywords(k, rewrites);
      continue;
    }
    // R303: the var section sits inside `#if`. One unconditional `var` on the header line, and
    // every arm's own `var` keyword blanked to spaces, so the arms' declarations join that one
    // section in every build. No newline, so no LINE moves (offsets and later columns do).
    // tree-sitter-al 4.6.0 (#30, #31) also parses two blocks in a row, and a block nested in an
    // arm: every block, at any depth, or a second `var` survives and alc rejects it (AL0104).
    const splits = owner.children.filter((n) => n.rawKind === "preproc_conditional_var_block");
    if (splits.length > 0) {
      const anchor = splitVarHoistAnchor(owner);
      if (anchor === null) {
        // `placeReach` refuses these members, so no statement-grain marker can reach here.
        throw new FileRefusedError(
          `compileSchemataForFile: cannot instrument ${filePath}: a reach marker sits in a member whose var section is split by #if in a shape with no latch placement (R303).`,
          { site: "compile.latch-split-var-anchor", ...refusal(filePath, "no-anchor", owner) },
        );
      }
      rewrites.set(insertionNodeAt(anchor, anchor.endIndex), text(` var ${decls}`));
      for (const split of splits) blankVarKeywords(split, rewrites);
      continue;
    }
    // Fix round 1: a comment is a node of its own, so neither anchor may be "the node before
    // begin". After a `//` comment the declaration would be commented out (AL0118), and a comment
    // between the var section and begin used to hide the section and emit a second one.
    const vars = owner.children.find((n) => n.kind === ALNodeKind.var_section);
    if (vars !== undefined) {
      const anchor = latchAnchorInVarSection(vars);
      if (anchor === undefined) {
        throw new FileRefusedError(
          `compileSchemataForFile: cannot instrument ${filePath}: a var section that does not end in a declaration has no var keyword to anchor the ${what} after.`,
          { site: "compile.latch-var-anchor", ...refusal(filePath, "no-anchor", owner) },
        );
      }
      rewrites.set(insertionNodeAt(anchor, anchor.endIndex), text(` ${decls}`));
    } else {
      // Directly before `begin`, after any comment: the header's own line comment ends at a newline.
      rewrites.set(insertionNodeAt(begin, begin.startIndex), text(`var ${decls} `));
    }
  }
  return { latches, selectors };
}

/**
 * Every var-section `var` keyword under `n`, at any depth, blanked to spaces of its own length (R303,
 * R316). Stops at the body: a `var` parameter's keyword sits under a parameter, never a var section.
 */
function blankVarKeywords(n: ALSyntaxNode, rewrites: Map<ALSyntaxNode, PlannedPayload>): void {
  if (n.kind === ALNodeKind.block) return;
  if (n.rawKind === "var_keyword" && n.parent?.kind === ALNodeKind.var_section) {
    rewrites.set(n, text(" ".repeat(n.endIndex - n.startIndex)));
    return;
  }
  for (const k of n.children) blankVarKeywords(k, rewrites);
}

/**
 * GH-24 review r1. The latch is a new local, so a name already in scope would be shadowed (an
 * object global or table field, which even the dispatch chain's ORIGINAL branch would then read)
 * or redeclared (a parameter, a local or the return value: no compile). So the name is
 * `REACH_LATCH`, suffixed `2`, `3`, ... until it is none of the identifiers the owner can see,
 * compared case-insensitively and without quotes, as AL compares them: every identifier in the
 * enclosing object except those inside OTHER procedures and triggers (their locals are not in
 * scope here; a call to one of them is a token in the owner itself).
 *
 * Identifier TOKENS of the parsed object, never its text: a comment or a string is a node of its
 * own, so the name inside one forces no rename. Over-avoiding (a name the owner only references)
 * costs nothing but a suffix.
 */
function latchNameFor(owner: ALSyntaxNode): string {
  return freshLocalName(owner, REACH_LATCH);
}

/**
 * `base`, suffixed `2`, `3`, ... until it is none of the identifiers `owner` can see (see `latchNameFor`). Shared by the
 * reach latch and, since PR-576 (R1255), the selector local, which is a new local of the same owner for the same reason.
 */
function freshLocalName(owner: ALSyntaxNode, base: string): string {
  const object = enclosingObjectDeclaration(owner) ?? owner;
  const used = new Set<string>();
  const walk = (n: ALSyntaxNode): void => {
    // Span, not identity: the engine's wrapper nodes are created per traversal.
    const isOwner = n.startIndex === owner.startIndex && n.endIndex === owner.endIndex;
    if (!isOwner && (isProcedureLike(n) || n.kind === ALNodeKind.trigger)) return;
    if (n.rawKind === ALNodeKind.identifier || n.rawKind === "quoted_identifier") {
      used.add(n.text.replace(/^"|"$/g, "").toLowerCase());
    }
    for (const c of n.children) walk(c);
  };
  walk(object);
  // A base ending in a digit (a reportextension's `MutationSelector<id>`) takes `_2`, `_3`, ..., as R470 suffixed: a bare
  // `2` would read as another object's id (`MutationSelector504732`).
  const sep = /\d$/.test(base) ? "_" : "";
  let name = base;
  for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base}${sep}${k}`;
  return name;
}

/**
 * PR-576 (R1255): the selector LOCAL `owner` declares: R470's base for the object (`MutationSelector`, or
 * `MutationSelector<id>` in a reportextension), made fresh against what the owner can see. `null` where R470's base is
 * `null` (a reportextension with no numeric id), which the caller refuses as today.
 */
function selectorLocalNameFor(owner: ALSyntaxNode): string | null {
  const base = selectorBaseName(enclosingObjectDeclaration(owner));
  return base === null ? null : freshLocalName(owner, base);
}

/**
 * The node a plain (unsplit) var section's latch goes right after: its last DECLARATION when the
 * section ends in one, which keeps the latch before any trailing comment on that line, else its
 * `var` keyword, which is unconditional and on a line holding no directive.
 *
 * "Ends in a declaration" is an allowlist of one kind on purpose. R312: after a trailing `#if`
 * block comes the `#endif` line, where alc allows no code (AL0631). R-303 run 002: text after a
 * `#pragma`, `#region` or `#endregion` is part of the directive. Those are grammar extras, and
 * tree-sitter-al 4.4.1 was measured attaching a TRAILING one to the member rather than to the var
 * section in every shape tried, so that case is not reached today; the allowlist covers it anyway.
 */
export function latchAnchorInVarSection(vars: ALSyntaxNode): ALSyntaxNode | undefined {
  const decls = vars.children.find((n) => n.kind === ALNodeKind.var_body) ?? vars;
  const last = decls.children.filter((n) => !isComment(n)).at(-1);
  if (last?.rawKind === ALNodeKind.variable_declaration) return last;
  return vars.children.find((n) => n.rawKind === "var_keyword");
}

function isComment(n: ALSyntaxNode): boolean {
  return n.rawKind === "comment" || n.rawKind === "multiline_comment";
}

/** Raw grammar kinds of a `codeunit_declaration`'s three header tokens. */
const CODEUNIT_HEADER_KINDS: ReadonlySet<string> = new Set([
  "codeunit_keyword",
  ALNodeKind.integer_literal,
  "quoted_identifier",
  ALNodeKind.identifier,
]);

/** Raw grammar kinds of a `table_declaration`'s three header tokens. */
const TABLE_HEADER_KINDS: ReadonlySet<string> = new Set([
  "table_keyword",
  ALNodeKind.integer_literal,
  "quoted_identifier",
  ALNodeKind.identifier,
]);

/** Builds the zero-width synthetic node `planEdits` plans an insertion at (EMIT inserts there). */
function insertionNodeAt(anchor: ALSyntaxNode, index: number): ALSyntaxNode {
  const position = index === anchor.startIndex ? anchor.startPosition : anchor.endPosition;
  return {
    kind: anchor.kind,
    rawKind: anchor.rawKind,
    text: "",
    startIndex: index,
    endIndex: index,
    startPosition: position,
    endPosition: position,
    parent: anchor.parent,
    children: [],
    namedChildren: [],
    fieldName: null,
    isMissing: false,
    hasError: false,
    childForFieldName: () => null,
  };
}

/**
 * Grammar kinds ending in `_declaration` that are NOT an AL object declaration — they name a
 * member (or a page control) inside one, so they must never be reported as "the object kind
 * this file declares".
 */
const NON_OBJECT_DECLARATION_KINDS: ReadonlySet<string> = new Set([
  "declaration_body",
  "trigger_declaration",
  "variable_declaration",
  "action_declaration",
]);

/**
 * True when this file's object declaration can carry the
 * `var MutationSelector: Codeunit "Mutation Selector";` declaration — i.e. its kind is one of
 * `CARRIER_KINDS` below. Exported as the SINGLE construction point of that predicate:
 * `generateMutationSet` (@lethal/runner) drops a file's specs up front when this is false, and
 * `injectMutationSelectorVar` below throws on the same condition as the backstop. Two hand-rolled
 * copies of the carrier list could drift, and the drift is silent in the dangerous direction
 * (specs generated for a file the injector will then refuse, aborting the session).
 *
 * This doc comment used to say "i.e. it is a codeunit or a table", which was true when the list
 * held two kinds and has been false since R40 added `page`/`report` and R30 added the two
 * extension kinds. The list itself is the authority; nothing here restates it any more.
 */
export function canCarryMutationSelectorVar(root: ALSyntaxNode): boolean {
  return CARRIER_KINDS.some((k) => findFirst(root, k) !== null);
}

/**
 * Object kinds that can carry the injected selector var.
 *
 * The list used to be codeunit + table, on the stated grounds that no other kind could hold the
 * declaration and a guard in one "cannot compile (AL0118)". **Measured 2026-07-27 and disproven**
 * (R40): a probe declaring the exact var inside a `page` (with layout, actions and a trigger) and
 * a `report` (with dataset, requestpage and a trigger) compiles clean — `alc 17.0.29`, exit 0.
 * The real constraint was never the KIND, it was WHERE the var is anchored, exactly as R38 turned
 * out to be for codeunits. On Continia Document Output the old refusal cost 41% of the app's
 * mutation sites; pages and reports are 6,492 of those 8,259.
 *
 * `pageextension`/`tableextension` were added by R30 after the coverage-attribution question this
 * comment used to defer on was measured — the tables gate covers both (a `tableextension`'s five
 * mutants are all killed; a `pageextension`'s are `no-coverage`). Enums stay out for a simpler
 * reason: they hold no code, so they can hold no var. `query` is the kind that still holds code and
 * still cannot carry it.
 *
 * `xmlport` was added by R924 (coord R-919): an invented XMLport with code in element and table
 * element triggers, `OnPreXmlPort` and a global procedure compiles instrumented with alc, 18 of its
 * sites guarded (`/coord/handoff/R-919/xp/`). That woke R500's XMLport hang refusal
 * (`openItemHangRefuses` is asked only in a carrier file), which `r500-dispatch.test.ts` now pins
 * as live: an open `Integer` table element's reachable writes are refused, a bounded twin's emit.
 * R497's BC shape rule is kind-blind, so `bcWrappedShapeRefusal` refuses an `#if`-wrapped XMLport
 * by name until a pre-committed `sandbox-wrapped` arm measures one (R545's census: 4 in BaseApp).
 *
 * `reportextension` was added by R254 once its coverage was measured: BC reports it as object
 * type 22 under the extension's own id, al-runner as its own Cobertura class
 * (scripts/r254-probe/README.md); the tables gate's `DataBandExt` arm executes it.
 *
 * Exported (R127) so the ONE user-facing message that names these kinds — `generateMutationSet`'s
 * skipped-file warning in @lethal/runner — derives the list instead of restating it. It restated
 * it as "only a codeunit or a table" for two releases after that stopped being true.
 */
export const CARRIER_KINDS: readonly ALNodeKind[] = [
  ALNodeKind.codeunit,
  ALNodeKind.table,
  ALNodeKind.page,
  ALNodeKind.report,
  ALNodeKind.pageextension,
  ALNodeKind.tableextension,
  ALNodeKind.reportextension,
  ALNodeKind.xmlport,
];

/**
 * Names the object declaration(s) this file actually contains, for the "cannot instrument this
 * object kind" error below and for `generateMutationSet`'s skip warning. `wrapRoot(parseAL(src))`
 * yields a `source_file`; every `#if` wrapper, nested or not, is looked inside (R308).
 * A caller that passed a declaration node straight in is handled too.
 */
export function describeObjectKinds(root: ALSyntaxNode): string {
  // Not `objectDeclarationsOf`: it drops `preproc_split_declaration`, which must still name its object
  // at any depth (R307). Only a `#if` wrapper is replaced by what it holds.
  const unwrap = (n: ALSyntaxNode): ALSyntaxNode[] =>
    n.namedChildren.flatMap((c) => (c.rawKind === "preproc_conditional_object" ? unwrap(c) : [c]));
  const candidates = root.rawKind.endsWith("_declaration") ? [root] : unwrap(root);
  const kinds = [
    ...new Set(
      candidates
        .map((c) => c.rawKind)
        .filter((k) => k.endsWith("_declaration") && !NON_OBJECT_DECLARATION_KINDS.has(k)),
    ),
  ];
  return kinds.length > 0 ? kinds.join(", ") : `no object declaration (root is ${root.rawKind})`;
}

/**
 * Insert `var MutationSelector: Codeunit "Mutation Selector";` into the
 * file's codeunit or table — reusing its existing `var_section` if present,
 * or inserting a fresh one otherwise. A zero-width edit (`start === end`) is
 * used for the "no existing var_section" case: `printWithRewrites` keys
 * rewrites by node identity and applies each as `[start, end)`, so a
 * synthetic node with `start === end` inserts text there without consuming
 * (or conflicting with) any other rewrite targeting a real member's own
 * contents.
 *
 * A codeunit's/table's members (`var_section`, `procedure`, `trigger`, ...)
 * sit inside v3's `declaration_body` container, not as direct
 * `namedChildren` of the object itself — reading `object.namedChildren`
 * straight finds neither an existing `var_section` nor a first member under
 * v3, so every object silently fell through to the "no existing var_section"
 * branch and got a second, separate object-level `var` section instead of
 * reusing the one it already had. `declarationMembers` skips the container
 * (and is a no-op under a grammar without one).
 *
 * The insertion ANCHOR differs by object kind, and this is measured against
 * `alc`, not assumed: in a TABLE, `var` before `fields` is a hard syntax
 * error (AL0107/AL0104/AL0198 — the parse does not recover). So for a table
 * the selector must go AFTER the section-like members (`fields`, `keys`,
 * `fieldgroups`) — before the first object-level trigger, or trailing (after
 * the last member) when the table has none. A table CAN have no object-level
 * trigger while still carrying a mutable trigger body: a field-level
 * `OnValidate` lives inside `fields_section`, not as an object-level member,
 * so it never becomes a `declarationMembers` anchor candidate.
 *
 * BOTH kinds must also clear the object's own PROPERTIES (R38). AL requires every object-level
 * property (`Permissions`, `Access`, `Subtype`, `SingleInstance`, `EventSubscriberInstance`,
 * `TableNo`, …) to precede any `var` section, so a codeunit anchored at `members[0]` emits
 * `{ var MutationSelector … Permissions = …` and `alc` reads `Permissions` as a variable name,
 * never recovering. This had gone unnoticed because every fixture codeunit declares no
 * properties: `members[0]` was a `procedure` and the emission was legal by accident. Measured on
 * the real Continia Document Output app — 19 of 162 instrumented files, 246 errors, whole-app
 * compile fails, so not one mutant could run. Note tree-sitter RECOVERS from the bad ordering
 * without an ERROR node, so re-parsing the emission does not catch it; only `alc` does.
 *
 * A table needed no separate fix for this: properties precede `fields`, and both table anchors
 * (before the first object-level trigger, or trailing) already sit after `fields`.
 *
 * "Before the first object-level trigger" is safe, not merely lucky, and the reason is about
 * where a TRIGGER may go, not only about where a `var` may go: in a table, an object-level
 * trigger may not precede `fields`, and may not sit between `fields` and `keys`. Both were
 * verified against `alc 18.0.2498801` — `trigger OnInsert` declared before `fields` is
 * `AL0104: Syntax error, 'fields' expected`, and `fields` → `trigger` → `keys` is
 * `AL0104`/`AL0198`. So the first object-level trigger, when there is one, always sits AFTER
 * every section-like member; anchoring immediately before it therefore lands the `var` after
 * `fields`/`keys`/`fieldgroups` by construction, for every table AL will accept.
 *
 * Only a codeunit and a table can carry the declaration today. Every other object kind THROWS
 * rather than returning: this runs only when `specs.length > 0`, i.e. after the guard calls have
 * already been spliced in, so a silent return emits `MutationSelector.Active(...)` with no
 * declaration in scope — AL0118, an `AlcCompileError`, and bisection then halves the mutant set
 * and converges on an innocent mutant.
 *
 * This throw is the BACKSTOP, not the primary handling: `generateMutationSet` (@lethal/runner)
 * already drops the specs of any file `canCarryMutationSelectorVar` rejects, so an ordinary
 * session with a `page` full of `OnAction` bodies skips that page rather than aborting. What
 * reaches here is a caller that assembled its own `InstrumentedFile` list without applying that
 * filter — a caller-contract violation, and refusing it loudly beats emitting AL that cannot
 * compile.
 */
const DECLARATION_ONLY: ReadonlySet<string> = new Set([
  "variable_declaration",
  "var_attribute_item",
  "comment",
  "multiline_comment",
  "pragma",
  "preproc_region",
  "preproc_endregion",
]);
const PREPROC_MARKERS: ReadonlySet<string> = new Set([
  "preproc_if",
  "preproc_elif",
  "preproc_else",
  "preproc_endif",
]);

/**
 * R297: true when `n` can only hold declarations, so a `var` line may follow it. An allowlist: the
 * grammar lets any body element (procedures, split procedures, attributes) into a
 * `preproc_conditional_var`, and a denylist of member kinds is always one kind short. An attribute
 * in a `#if` at the end of the section belongs to the procedure AFTER the section, so it ends the
 * run too: appending after it binds the attribute to the selector variable instead.
 */
function isDeclarationOnly(n: ALSyntaxNode): boolean {
  if (DECLARATION_ONLY.has(n.rawKind)) return true;
  if (n.rawKind !== "preproc_conditional_var") return false;
  return n.namedChildren.every((c) => PREPROC_MARKERS.has(c.rawKind) || isDeclarationOnly(c));
}

function injectSelectorVarIntoObject(
  object: ALSyntaxNode,
  rewrites: Map<ALSyntaxNode, PlannedPayload>,
  filePath: string,
  /** PR-576 (R1255): `false` keeps the splice point, its refusals and the exact NEWLINES it inserts, but no declaration
   *  text, so no line of the instrumented output moves while the selector lives in each routine instead. */
  declare = true,
): void {
  // Every line of the splice that held code holds `SELECTOR_LOCAL_NOTE` instead, at the same indentation: the same lines,
  // and text a test can strip exactly as it stripped the declaration.
  const text = (t: string): PlannedPayload => ({
    kind: "text",
    text: declare
      ? t
      : t
          .split("\n")
          .map((line) => line.replace(/\S.*$/, SELECTOR_LOCAL_NOTE))
          .join("\n"),
  });
  const name = selectorVarName(object);
  if (name === null) {
    throw new FileRefusedError(
      `compileSchemataForFile: cannot instrument ${filePath} — its reportextension has no numeric object id to name the selector var after (R470).`,
      { site: "compile.selector-name", ...refusal(filePath, "no-header", object, object) },
    );
  }
  const isTable = object.kind === ALNodeKind.table;
  // R40: a page/report carries structural sections (`layout`, `actions`, `dataset`,
  // `requestpage`) that a `var` may not precede, and unlike a table there is no member the var is
  // reliably allowed to sit BEFORE. Measured: trailing placement — after every member, including
  // object-level triggers — compiles clean for both kinds with realistic sections present. So they
  // take the same trailing branch a trigger-less table already uses, by having no anchor.
  const isTrailingOnly =
    object.kind === ALNodeKind.page ||
    object.kind === ALNodeKind.report ||
    object.kind === ALNodeKind.pageextension ||
    object.kind === ALNodeKind.tableextension ||
    object.kind === ALNodeKind.reportextension ||
    // R924: a var-less XMLport with the var placed before `schema` fails alc with AL0926 (measured)
    object.kind === ALNodeKind.xmlport;
  const headerKinds = isTable ? TABLE_HEADER_KINDS : CODEUNIT_HEADER_KINDS;
  // Under the current v3 grammar `declarationMembers` already strips the
  // `declaration_body` container, so header tokens never actually reach
  // `members` here — this filter only matters as a defensive fallback for a
  // grammar without that container (see `declarationMembers`'s own fallback).
  const members = declarationMembers(object).filter((c) => !headerKinds.has(c.kind));

  const existingVar = members.find((c) => c.kind === ALNodeKind.var_section);
  if (existingVar !== undefined) {
    // R297: insert, never replace; see `isDeclarationOnly`. For an ordinary section the leading
    // declaration-only run is the whole section, so the emitted text is unchanged.
    const body = existingVar.children.find((c) => c.rawKind === "var_body");
    let anchor = existingVar.children.find((c) => c.rawKind === "var_keyword");
    for (const c of body?.namedChildren ?? []) {
      if (!isDeclarationOnly(c)) break;
      anchor = c;
    }
    if (anchor === undefined) {
      throw new FileRefusedError(
        `compileSchemataForFile: cannot instrument ${filePath}: its var section has no \`var\` keyword to anchor the selector var after.`,
        {
          site: "compile.selector-var-keyword",
          ...refusal(filePath, "no-anchor", existingVar, object),
        },
      );
    }
    rewrites.set(
      insertionNodeAt(anchor, anchor.endIndex),
      text(`\n        ${name}: Codeunit "Mutation Selector";`),
    );
    return;
  }

  // Header-only object: no member to anchor the insertion against. Unreachable in practice (a
  // spec implies mutable code, which lives in a member) but throws for the same reason the
  // unsupported-kind branch above does — the guard calls are already emitted, so returning here
  // ships AL that cannot compile.
  if (members.length === 0) {
    throw new FileRefusedError(
      `compileSchemataForFile: cannot instrument ${filePath} — its object declaration has no members to anchor the selector var against, yet mutation guards were emitted for it.`,
      { site: "compile.selector-no-members", ...refusal(filePath, "no-anchor", object, object) },
    );
  }

  // A codeunit anchors before its first NON-PROPERTY member (R38) — `members[0]` would land the
  // `var` ahead of `Permissions`/`Access`/`Subtype`, which AL rejects. `undefined` here (a
  // codeunit whose members are all properties) falls through to the trailing branch below, the
  // same one the trigger-less table uses.
  // R-898: only a member AFTER the last property: a comment between two properties is a member too,
  // and anchoring before it left a property after the `var` (alc AL0104/AL0107).
  let lastProperty = -1;
  members.forEach((c, i) => {
    if (c.kind === ALNodeKind.property) lastProperty = i;
  });
  const anchor = isTrailingOnly
    ? undefined
    : isTable
      ? members.find((c) => c.kind === ALNodeKind.trigger)
      : members.find((c, i) => i > lastProperty && c.kind !== ALNodeKind.property);

  if (anchor !== undefined) {
    rewrites.set(
      insertionNodeAt(anchor, anchor.startIndex),
      text(`    var\n        ${name}: Codeunit "Mutation Selector";\n\n`),
    );
    return;
  }

  // No member to anchor BEFORE: a table with no object-level trigger, a codeunit whose members are
  // all properties (R38), or a page/report, which is always trailing (R40). Appending after the last member is right for both — it
  // clears every property by construction, and for the table it also clears `fields`/`keys`.
  const lastMember = members.at(-1);
  if (lastMember === undefined) {
    // Unreachable — `members.length === 0` threw above — but a silent return here would ship the
    // already-emitted guard calls with no declaration in scope (AL0118), exactly like the two
    // branches above. Same failure, same answer.
    throw new FileRefusedError(
      `compileSchemataForFile: cannot instrument ${filePath} — no member to anchor the selector var after, yet mutation guards were emitted for it.`,
      {
        site: "compile.selector-no-last-member",
        ...refusal(filePath, "no-anchor", object, object),
      },
    );
  }
  rewrites.set(
    insertionNodeAt(lastMember, lastMember.endIndex),
    text(`\n\n    var\n        ${name}: Codeunit "Mutation Selector";`),
  );
}

/**
 * Nearest ancestor AL object declaration containing `node` (`codeunit_declaration`,
 * `table_declaration`, `page_declaration`, ...): the ancestor whose OWN parent is an object
 * container (`isObjectContainer`): the `source_file` root, or, for a `#if`-wrapped object, the
 * `preproc_conditional_object` holding it (R298; each arm's declaration is its own object, so a
 * two-arm wrapper gets one selector var per arm). AL object declarations are never nested inside
 * another declaration, so this is exact regardless of which grammar kind
 * the object is, unlike matching on a `_declaration`-suffixed rawKind: a TABLE's field-level
 * trigger sits inside `field_declaration` (itself `_declaration`-suffixed, several levels below
 * the table), so a "first `_declaration` ancestor" walk stops there instead of at the table —
 * caught by `compile.test.ts`'s field-level-trigger case. `null` when `node` sits outside any
 * object — shouldn't happen for AL actually parsed from a file, but a caller-constructed tree
 * could hit it, and a defensive `null` beats silently walking off the top of the tree.
 *
 * This is a pure AST walk, so unlike `project.ts`'s regex-based `objectHeadersOf` it needs no
 * comment-stripping of its own: a comment is never a syntax node, so a commented-out object
 * simply isn't part of the tree to walk into.
 */
function enclosingObjectDeclaration(node: ALSyntaxNode): ALSyntaxNode | null {
  let current: ALSyntaxNode | null = node;
  while (current !== null) {
    if (current.parent !== null && isObjectContainer(current.parent)) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

/** The selector variable every carrier kind but a reportextension declares and calls. */
const SELECTOR_VAR = "MutationSelector";

/**
 * PR-576 (R1255): the comment the object-level splice writes in place of the selector global, line for line. A BLOCK
 * comment: in the trailing placement the splice's last line is followed by whatever followed the last member on its line
 * (in a one-line object, the closing `}`), which a `//` comment would swallow.
 */
export const SELECTOR_LOCAL_NOTE =
  "/* LethAL (R1255): the mutation selector is a local of each guarded routine */";

/**
 * R470: the selector variable `object` declares and its guards call. A report's globals and its
 * reportextensions' globals are ONE namespace (alc 18.0.43, AL0155 "already defined in Report"),
 * so a report and its extension, or two extensions of one report, each declaring `MutationSelector`
 * do not compile. A reportextension's selector is therefore `MutationSelector<its object id>`: unique
 * among the report's extensions by construction, and stateless, since it never depends on whether
 * the base report or a sibling also got one. If that identifier already occurs in the extension's
 * own text, `_1`, `_2`, ... is appended until it does not (a same-named global in ANOTHER file of
 * the namespace is not checked, the exposure `MutationSelector` itself has for every kind). Other
 * kinds keep `MutationSelector`: an extension's own declaration shadows a table's or page's
 * (probed, R469). `null` for a reportextension with no numeric id, which the caller refuses.
 */
function selectorVarName(object: ALSyntaxNode | null): string | null {
  if (object?.kind !== ALNodeKind.reportextension) return SELECTOR_VAR;
  const id = object.childForFieldName("object_id")?.text ?? "";
  if (!/^\d+$/.test(id)) return null;
  const taken = (name: string) => new RegExp(`\\b${name}\\b`, "i").test(object.text);
  const base = `${SELECTOR_VAR}${id}`;
  let name = base;
  for (let n = 1; taken(name); n++) name = `${base}_${n}`;
  return name;
}

/** PR-576: R470's base name for `object` before any suffix: `MutationSelector`, or `MutationSelector<id>` in a
 *  reportextension; `null` for a reportextension with no numeric id. */
function selectorBaseName(object: ALSyntaxNode | null): string | null {
  if (object?.kind !== ALNodeKind.reportextension) return SELECTOR_VAR;
  const id = object.childForFieldName("object_id")?.text ?? "";
  return /^\d+$/.test(id) ? `${SELECTOR_VAR}${id}` : null;
}

/** R307: the structured fields of a per-file refusal: `at`'s 1-based lines and the object it sits
 *  in. Names and ids only, never source text, so `formatRefusal` can put them in a report. */
function refusal(
  file: string,
  shape: FileRefusalShape,
  at: ALSyntaxNode,
  object: ALSyntaxNode | null = enclosingObjectDeclaration(at),
): Omit<FileRefusalFields, "site"> {
  const lines: [number, number] = [at.startPosition.row + 1, at.endPosition.row + 1];
  const id = Number.parseInt(object?.childForFieldName("object_id")?.text ?? "", 10);
  if (object === null || Number.isNaN(id)) return { file, shape, lines };
  const name = (object.childForFieldName("object_name")?.text ?? "").replace(/^"(.*)"$/, "$1");
  return {
    file,
    shape,
    objects: [{ type: object.rawKind.replace(/_declaration$/, ""), id, name }],
    lines,
  };
}

/**
 * Injects `var MutationSelector: Codeunit "Mutation Selector";` into every object this file's
 * `specs` actually put a guard in — not just the file's first object. A file may legally declare
 * more than one AL object (rare, but legal AL); the old version of this function picked exactly
 * one object for the whole file (`findFirst(codeunit) ?? findFirst(table)`), so for `table` +
 * `codeunit` in one file it injected into the codeunit only, leaving every guard inside the
 * table with no declaration in scope — AL0118 (R6).
 *
 * Per-object attribution here is the AST-accurate half of R6's fix: each spec's OWN enclosing
 * object is found by walking up from `spec.before` (`enclosingObjectDeclaration`), objects are
 * deduped by start offset (R209; two specs in the same object must not double-inject), and each
 * distinct object gets exactly one declaration. The companion half — labelling each manifest
 * entry with ITS OWN object's `(objectType, objectId)` instead of the file's first header — is
 * `project.ts`'s `attributeHeader`.
 *
 * A spec whose enclosing object is missing, or present but not a codeunit/table, still throws
 * exactly as the single-object version did: the guard call is already spliced into `rewrites` by
 * this point, so shipping it without a declaration in scope is the AL0118 this function exists
 * to prevent. `writeInstrumentedProject` (@lethal/runner-adjacent, `project.ts`) is expected to
 * have already refused any file mixing an injectable object with a non-injectable one
 * (`assertNoUnsupportedObjectMix`) before this ever runs — what reaches here from an
 * unsupported-kind object is therefore either a caller that assembled its own `InstrumentedFile`
 * list without that check, or a mutation site sitting outside any object at all.
 */
function injectMutationSelectorVar(
  specs: readonly MutationSpec[],
  rewrites: Map<ALSyntaxNode, PlannedPayload>,
  filePath: string,
  /** PR-576: the objects (start offsets) that still declare the global; every other object gets the splice's newlines
   *  only. */
  globalObjects: ReadonlySet<number>,
): void {
  // Keyed by start offset, not node identity (R209, R251): specs from two separate tree walks over
  // one object carry distinct node objects, and each would otherwise inject its own selector.
  const objects = new Map<number, ALSyntaxNode>();
  for (const spec of specs) {
    const object = enclosingObjectDeclaration(spec.before);
    if (object === null || !CARRIER_KINDS.includes(object.kind)) {
      const why =
        'the `var MutationSelector: Codeunit "Mutation Selector";` declaration can only be ' +
        `injected into ${CARRIER_KINDS.join(", ")}. Mutation guards were already emitted for this ` +
        "file, so every `MutationSelector.Active(...)` call would fail to compile with AL0118. " +
        "Spec generation is supposed to have dropped this file already (`generateMutationSet` " +
        "filters on `canCarryMutationSelectorVar`, `writeInstrumentedProject` on " +
        "`assertNoUnsupportedObjectMix`); a caller building its own file list must apply the " +
        "same filters, or add selector-var support for this object kind.";
      const kindText = object === null ? "no enclosing AL object declaration" : object.rawKind;
      throw new FileRefusedError(
        `compileSchemataForFile: cannot instrument ${filePath} — a mutation guard sits inside ${kindText}, and ${why}`,
        {
          site: "compile.unsupported-kind",
          ...refusal(filePath, "unsupported-kind", spec.before, object),
        },
      );
    }
    objects.set(object.startIndex, object);
  }
  for (const object of objects.values()) {
    injectSelectorVarIntoObject(object, rewrites, filePath, globalObjects.has(object.startIndex));
  }
}

/**
 * A component's dispatch chain must be wrapped in `begin ... end` whenever
 * `statement` is not already a plain member of an existing `begin ... end`
 * — `emitDispatch`'s chain is itself shaped like a complete, self-terminating
 * `if ... then ... else ...;`, and splicing that in unwrapped is unsafe in
 * two positions:
 *
 * - **`statement.kind === ALNodeKind.block`** — `findEnclosingStatement`
 *   (packages/engine) treats a `code_block` whose parent is a
 *   procedure/trigger/branch as itself the "enclosing statement". That
 *   parent isn't always a procedure/trigger: `packages/builtin-tier1`'s
 *   `empty-block` operator also targets a block that is the bare body of an
 *   `if`/`while`/`for`/`repeat`/`case` branch (no separate begin/end of its
 *   own containing THIS block — the block itself IS that branch's body). A
 *   procedure/trigger body must literally be a `code_block` — verified
 *   against the real AL compiler, which rejects a bare `if` as a procedure
 *   body with AL0104/AL0198 — so this case always needs the wrap.
 *
 * - **`!isStatementPosition(statement)`** — the root sits in a bare BRANCH
 *   position instead: the single then/else statement of an `if`, or the
 *   single body of a `while`/`for`/`repeat`/`case`, with no surrounding
 *   `begin ... end` of its own (e.g. `if X then Y := 1 else Y := 2;` —
 *   `Y := 1`'s parent is the `if_statement`, not a block's statement list).
 *   `isStatementPosition` (packages/engine) answers this by the statement's
 *   immediate parent rather than a fixed container kind: the grammar
 *   interposes a `statement_block` between a `code_block` and its
 *   statements, so a genuine statement-list member's parent is the
 *   `statement_block`, not the `code_block` itself — keying on `code_block`
 *   directly would misclassify every ordinary statement as a bare branch
 *   and wrap it unnecessarily.
 *
 * In BOTH cases, splicing the chain in unwrapped embeds a complete nested
 * `if ... then ... else ...;` directly as that branch: if its own trailing
 * `;` survives, it closes the OUTER `if` before the outer `else` is reached
 * — AL0110 "Orphaned ELSE statement" (the exact failure the `begin...end`
 * wrap around EVERY branch inside `emitDispatch`/`wrapStatement` already
 * defends against one level down) — and even with no following `else`, an
 * unwrapped chain is itself an `if`, so a dangling-else ambiguity exists
 * regardless of what follows. This bug pre-dates flat-dispatch coalescing:
 * the old `applyWrap` path had the identical exposure for statement-position
 * specs; only `applyLift`'s hoist-in-place approach (never replacing the
 * enclosing statement) shielded expression-position specs from it, and lift
 * is no longer routed to (see above).
 *
 * **Whether the wrap's own closing needs a trailing `;` is answered by what
 * was actually consumed, not by `kind`.** `printWithRewrites` replaces
 * exactly `[statement.startIndex, statement.endIndex)`, so the replacement
 * must reproduce a `;` if and only if `statement.text` itself already ended
 * in one — that's true or false independently of `kind`/parent: a
 * procedure-body block conventionally does (`begin ... end;`), but the SAME
 * block kind used as a bare `if`-branch does NOT when an `else` follows
 * directly in source (`if X then begin ... end else ...` — no `;` before
 * `else`, exactly as for any other bare branch); conversely a nested
 * `if_statement` used as a bare `while`/`for` body DOES already include its
 * own trailing `;` in `.text` (unlike `exit_statement`/`assignment_statement`
 * bare statements, which never do). In valid AL a trailing `;` and a
 * following `else` are mutually exclusive (a `;` right before `else` is
 * AL0110 in the ORIGINAL source too), so reproducing exactly what was
 * consumed can neither orphan an `else` nor drop a terminator the next
 * statement needs.
 *
 * Only a genuine statement-position member (root is one of possibly several
 * statements inside an existing `begin ... end`, per `isStatementPosition`)
 * needs no wrap at all — the next token there can never be a misattributed
 * `else`.
 *
 * R-307 O5: this is the DECISION only (PLAN). The wrap text, and its consumed-terminator `;`, read
 * from the root's text, are EMIT's (`compile-emit.ts`).
 */
function needsWrap(statement: ALSyntaxNode): boolean {
  return statement.kind === ALNodeKind.block || !isStatementPosition(statement);
}
