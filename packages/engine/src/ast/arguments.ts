import type { ALSyntaxNode } from "./syntax-node";

/**
 * Argument-list readers, MOVED here from `builtin-tier2/src/mutate-helpers.ts` (R-452) so a Tier-1
 * operator (`flip-boolean-literal`) reads a call's arguments through the SAME comment-aware,
 * exact-count accessor Tier 2 uses. Tier 2 re-exports them unchanged.
 */

/** `argument_list` isn't in `ALNodeKind`; the field name is grammar-stable regardless. */
const ARGUMENTS_FIELD = "arguments";

/**
 * The comma token separating one argument from the next, as it appears among an `argument_list`'s
 * `children`. Anonymous, so it is absent from `namedChildren` — which is exactly why the two are
 * read separately below.
 */
const ARGUMENT_SEPARATOR = ",";

/**
 * Comment kinds the grammar emits as **named** children (measured against the vendored
 * tree-sitter-al v3.0.1 wasm, not assumed):
 *
 *   `C.SetRange("No." <block comment>)` -> ["quoted_identifier", "multiline_comment"]
 *   `C.SetRange("No."  // x` + newline + `)` -> ["quoted_identifier", "comment"]
 *   `C.SetRange("No.")`                 -> ["quoted_identifier"]
 *
 * A raw `namedChildren.length` therefore counts comments as arguments. `///` XML-doc comments
 * parse as plain `comment`, so the two kinds below are the whole comment surface.
 */
const COMMENT_KINDS: ReadonlySet<string> = new Set(["comment", "multiline_comment"]);

/**
 * The argument expressions of `call`, with comment trivia removed.
 *
 * Comments are the only trivia this filters, because they are the only trivia the operators must
 * see *through*: `Modify(true)` followed by a trailing `// why` is still a one-argument
 * `Modify(true)`. Other trivia the grammar also admits inside a parenthesis pair — `pragma`,
 * `preproc_region`,
 * `preproc_endregion`, all measured as named children — is deliberately left in: it inflates this
 * list, and every consumer below treats a longer-than-expected list as "refuse", which is the safe
 * direction. A consumer that reads by POSITION asks `argumentsReadable` first (R567).
 *
 * `node` is a call (its `arguments` field), or the list node itself: an `argument_list`, or an
 * attribute's `attribute_argument_list` (R567: attribute arguments are read through that node).
 */
export function argumentList(node: ALSyntaxNode): readonly ALSyntaxNode[] {
  const list = listNode(node);
  if (list === null) return [];
  return list.namedChildren.filter((n) => !COMMENT_KINDS.has(n.rawKind));
}

/**
 * R567: can `argumentList(node)` be read by position? True when no OTHER trivia (a `#pragma`, a
 * preprocessor node) and no parse `ERROR` sits among the arguments, so the i-th entry is the i-th
 * argument. Checked from both directions, as `exactArguments` is: the list is as long as the
 * top-level comma count, and holds none of those kinds (`F(@)` parses as one `ERROR` and one comma
 * slot, so the count alone agrees).
 */
export function argumentsReadable(node: ALSyntaxNode): boolean {
  const nodes = argumentList(node);
  return (
    nodes.length === countArguments(node) &&
    !nodes.some(
      (n) => n.rawKind === "pragma" || n.rawKind === "ERROR" || n.rawKind.startsWith("preproc"),
    )
  );
}

const LIST_KINDS: ReadonlySet<string> = new Set(["argument_list", "attribute_argument_list"]);

function listNode(node: ALSyntaxNode): ALSyntaxNode | null {
  return LIST_KINDS.has(node.rawKind) ? node : node.childForFieldName(ARGUMENTS_FIELD);
}

/**
 * How many arguments does `call` carry?
 *
 * Counted from the **top-level comma separators**, not from the number of named children, so no
 * trivia node kind — present or future, comment or otherwise — can inflate the answer. A nested
 * call's or subscript's own commas belong to that node's own `argument_list`/brackets and are not
 * children here (measured: `SetRange(GetF(A, B))` -> one named child, zero top-level commas;
 * `SetRange(Arr[1, 2])` likewise).
 *
 * Returns 0 for an empty (or comment-only) argument list, and 0 when there is no argument list at
 * all — a shape that should not parse for the calls Tier 2 targets, but which is not this helper's
 * contract to police.
 */
export function countArguments(call: ALSyntaxNode): number {
  const list = listNode(call);
  if (list === null) return 0;
  if (argumentList(call).length === 0) return 0;
  const separators = list.children.filter((c) => c.rawKind === ARGUMENT_SEPARATOR).length;
  return separators + 1;
}

/**
 * The `count` argument expressions of `call`, in declaration order, or `null` unless the call
 * carries EXACTLY that many.
 *
 * Checked from both directions at once, the same way `soleArgument` always has: the top-level
 * comma count (`countArguments`) must equal `count`, AND the comment-filtered named-child count
 * (`argumentList`) must also equal `count`. Neither check alone is enough. Docs/superpowers/specs/
 * 2026-08-12-r136-tier2-trio-design.md §2.3 amendment 1 is why this is an EXACT-COUNT accessor
 * rather than an indexed one: an indexed `argumentAt(call, 0)` would return whatever sits first
 * among the named children, and this file deliberately leaves non-comment trivia (a pragma, a
 * `#region`) IN that list, on the ground that every consumer here treats a longer-than-expected list
 * as a refusal. An index does not refuse anything; it just reads whatever is first, trivia or not.
 * The exact-count contract keeps that refusal for every caller, this one included.
 */
export function exactArguments(call: ALSyntaxNode, count: number): readonly ALSyntaxNode[] | null {
  if (countArguments(call) !== count) return null;
  const nodes = argumentList(call);
  return nodes.length === count ? nodes : null;
}

/**
 * The single argument of `call`, or `null` if it does not carry exactly one.
 *
 * Delegates to `exactArguments(call, 1)`, so this predicate's own behaviour is unchanged by that
 * function's introduction: "exactly one" is still checked from both directions, no top-level comma
 * separator AND exactly one non-comment named child, which is what makes an unrecognised trivia node
 * (a `#region` between the parens, say) refuse rather than be mistaken for the argument.
 */
export function soleArgument(call: ALSyntaxNode): ALSyntaxNode | null {
  return exactArguments(call, 1)?.[0] ?? null;
}

/**
 * R455: record and query builtins whose arguments NAME a field, by 1-based position ("every" means
 * all of them). In such an argument the receiver's field wins over a local of the same name (alc
 * 18.0.43), so the swap `R.SetRange(Value, Amount)` of `R.SetRange(Amount, Value)` is AL0166;
 * BaseApp had 28 of them. Matched by METHOD NAME, on a member call and on an unqualified call (an
 * implicit record), without resolving the receiver. That is conservative: a custom procedure or a
 * value-taking overload with one of these names loses swap sites at those positions; it never
 * gains a wrong one. The list is the measured set of builtins, not all of them. RecordRef's `Field`/`FieldIndex` take numbers, so they are not listed.
 */
const FIELD_POSITIONS: ReadonlyMap<string, "every" | 1> = new Map<string, "every" | 1>([
  ...[
    "calcfields",
    "calcsums",
    "setloadfields",
    "addloadfields",
    "setcurrentkey",
    "setautocalcfields",
    "loadfields",
    "arefieldsloaded",
  ].map((m) => [m, "every"] as const),
  ...[
    "setrange",
    "setfilter",
    "validate",
    "testfield",
    "fielderror",
    "fieldno",
    "fieldcaption",
    "fieldname",
    "fieldactive",
    "getfilter",
    "getrangemin",
    "getrangemax",
    "modifyall",
    "setascending",
    // R1533: `R.CopyFilter(Field, Dest.Field)` takes two arguments, and any record's field may be the second (alc).
    "copyfilter",
  ].map((m) => [m, 1] as const),
]);

/** Whether the 1-based argument `position` of a call to `method` (its name, quoted or not) names a field of the receiver. */
export function namesFieldAt(method: string, position: number): boolean {
  const at = FIELD_POSITIONS.get(method.replace(/^"(.*)"$/, "$1").toLowerCase());
  return at === "every" || at === position;
}
