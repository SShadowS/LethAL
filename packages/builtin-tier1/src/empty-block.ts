import { isProcedureLike } from "@lethal/engine";
import {
  ALNodeKind,
  type ALSyntaxNode,
  type MutationOperator,
  type MutationSpec,
  type SemanticContext,
} from "@lethal/operator-sdk";
import { synthesizeAfter } from "./mutate-helpers";

const NOT_A_STATEMENT: ReadonlySet<string> = new Set([
  "pragma",
  "preproc_region",
  "preproc_endregion",
]);

const BODY_PARENT_KINDS: ReadonlySet<string> = new Set([
  ALNodeKind.procedure,
  ALNodeKind.trigger,
  ALNodeKind.if_statement,
  ALNodeKind.while_statement,
  ALNodeKind.for_statement,
  // R244: NO `repeat_statement`. It was listed and matched nothing: in tree-sitter-al 4.4.1's
  // `node-types.json` a `repeat_statement`'s only named children are its `body` (a
  // `statement_block`), its `condition` and its two keywords, and `repeat_statement` is not among
  // `code_block`'s possible parents. A `begin ... end` written in a repeat is a `code_block` whose
  // parent is that `statement_block`. Repeat bodies are left unclaimed on purpose: emptying one can
  // freeze an `until` that the body advances and hang the session, the hazard R179 cedes `while`
  // bodies for (MEASURED 2026-10-05: 537 of 12,041 BaseApp-history loops have an `until` that calls
  // no `Next(`, a textual risk class, not a count of proven hangs). Mutating only the
  // cursor-advanced ones is a separate product question, R467.
  // R180: a case ARM's body. `case_statement` used to be listed here and matched NOTHING — an arm's
  // body is a `code_block` whose parent is `case_branch`, never the `case_statement` itself, so
  // every `begin ... end` case arm in every AL project went unmutated while the list looked like it
  // covered them. MEASURED on a partner project: 233 such blocks, 0 claimed before this. R161's shape
  // one construct over, a guard naming a plausible node kind rather than the one the grammar emits.
  //
  // The `else` arm is NOT covered by this and is deliberately left: its block parses as
  // `code_block <- statement_block <- case_else_branch`, so the parent is a `statement_block` and no
  // parent-kind entry reaches it. Only 9 else arms on that corpus hold a block at all (the other 49
  // are a single statement, which has no block to empty), which is under R13's bar on its own.
  "case_branch",
]);

export const emptyBlock: MutationOperator = {
  name: "lethal.empty-block",
  version: "1.0.0",
  tier: 1,
  targetNodeKinds: [ALNodeKind.block],
  producesNodeKinds: [ALNodeKind.block],
  requiresSemantic: [],

  targets(node: ALSyntaxNode, _ctx: SemanticContext): boolean {
    if (node.kind !== ALNodeKind.block) return false;
    if (node.parent === null) return false;
    if (!BODY_PARENT_KINDS.has(node.parent.kind) && !isProcedureLike(node.parent)) return false;
    // R179: CEDE a `while` loop's body to `lethal.loop-skip`.
    //
    // A `while` loop's body is what advances its condition — it must be, or the original would never
    // end — so emptying the body freezes the condition and the mutant CANNOT terminate. MEASURED on
    // a partner project at 19 of the 28 `while` bodies claimed here, and MEASURED live on
    // `itest:hang`'s `DrainQueue` arm, where this exact mutant was scored `timeout-killed` before
    // this cession landed. Each one strands its tier on the default path, where
    // `--stop-hung-sessions` is off because it ends a session on the user's own server.
    //
    // `loop-skip` asks the same question, "does anything notice if this body does not run", as
    // `while false`, and cannot hang THAT loop on any input. An enclosing loop that relies on the
    // body can still spin (an open report data item is one); R501 refuses every operator in such
    // code at the orchestrator's dispatch. This is `loop-truncate`'s relationship to
    // `negate-conditional` at `repeat` (R164), one visibility level out.
    //
    // POSITIONAL on purpose. The precise rule would be "refuse where the body advances the
    // condition", which is an inference about VALUES — the class of reasoning R175 was. Reading the
    // parent node is checkable; guessing what a loop does is not. Cost: at the 9 `while` bodies
    // where this mutant currently terminates, it is replaced by `loop-skip`'s, which asks nearly the
    // same question.
    //
    // A `repeat` body never reaches this point: no block has a `repeat_statement` parent (R244,
    // see BODY_PARENT_KINDS), so the "6 frozen repeat bodies" R179 recorded were never claimed.
    if (node.parent.kind === ALNodeKind.while_statement) return false;
    // Skip already-empty blocks. Cheapest signal: whether the block has any
    // namedChildren that aren't `begin` / `end` keywords. The grammar exposes
    // these tokens as named nodes with rawKind `begin_keyword` / `end_keyword`
    // (v3.0.1); older/alternate grammars may use bare `begin` / `end`.
    // R883: a comment is not a statement. A comment-only body is already empty, so the mutant is
    // equivalent everywhere, and in an event publisher it is illegal (AL0286/AL0287: the dispatch
    // puts code in the event).
    // R1534: nor is a `#pragma`, `#region` or `#endregion`. Named one by one: an `#if` can hold statements.
    const hasContent = node.namedChildren.some(
      (c) =>
        !NOT_A_STATEMENT.has(c.rawKind) &&
        c.rawKind !== "begin_keyword" &&
        c.rawKind !== "end_keyword" &&
        c.rawKind !== "begin" &&
        c.rawKind !== "end" &&
        !c.rawKind.includes("comment"),
    );
    return hasContent;
  },

  generate(node: ALSyntaxNode, _ctx: SemanticContext): readonly MutationSpec[] {
    return [
      {
        operatorName: "lethal.empty-block",
        operatorVersion: "1.0.0",
        astNodeId: `${node.startIndex}-${node.endIndex}`,
        before: node,
        after: synthesizeAfter(node, "begin end"),
        parentContext: "statement-position",
      },
    ];
  },

  conformanceTests: [
    {
      name: "empties a procedure body",
      sourceAL: `codeunit 51701 "E" { procedure P() begin DoThing(); end; }`,
      expectedSpecs: [
        {
          parentContext: "statement-position",
          // Grammar 4.0.0 moved the statement terminator OUT of `code_block`: the block
          // node now ends at its `end`, and the `;` belongs to the enclosing construct.
          // Under 3.x this beforeText was `begin DoThing(); end;` and the mutation
          // deleted the terminator with the block; now the `;` survives untouched.
          beforeText: "begin DoThing(); end",
          afterText: "begin end",
        },
      ],
    },
  ],
};
