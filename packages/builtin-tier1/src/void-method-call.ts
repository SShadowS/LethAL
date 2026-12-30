import { claimsRecordMethod } from "@lethal/engine";
import {
  ALNodeKind,
  type ALSyntaxNode,
  type EquivalenceRisk,
  type MutationOperator,
  type MutationSpec,
  type SemanticContext,
  isStatementSlot,
} from "@lethal/operator-sdk";
import { synthesizeAfter } from "./mutate-helpers";

/** Record methods whose deletion an ordinary test rarely notices. The mark needs a proven record
 *  receiver: a codeunit's own procedure of the same name, or a RecordRef, gets none. */
const RISK_BY_RECORD_METHOD: ReadonlyArray<readonly [string, EquivalenceRisk]> = [
  ["SetLoadFields", "load-fields"],
  ["AddLoadFields", "load-fields"],
  ["LockTable", "lock-table"],
  ["SetCurrentKey", "sort-key"],
];

export const voidMethodCall: MutationOperator = {
  name: "lethal.void-method-call",
  version: "1.1.0",
  tier: 1,
  targetNodeKinds: [ALNodeKind.procedure_call],
  producesNodeKinds: [ALNodeKind.procedure_call],
  requiresSemantic: ["symbol-table"],

  targets(node: ALSyntaxNode, _ctx: SemanticContext): boolean {
    if (node.kind !== ALNodeKind.procedure_call) return false;
    // Only calls in a statement SLOT. v3 wraps a block's statements in a `statement_block`, so
    // this cannot key on `code_block` directly; R161 widened it from `isStatementPosition` to admit
    // the un-braced body of a branch, where a call is equally a statement.
    return isStatementSlot(node);
  },

  generate(node: ALSyntaxNode, ctx: SemanticContext): readonly MutationSpec[] {
    const risk = RISK_BY_RECORD_METHOD.find(([method]) =>
      claimsRecordMethod(node, ctx, method),
    )?.[1];
    return [
      {
        operatorName: "lethal.void-method-call",
        operatorVersion: "1.1.0",
        astNodeId: `${node.startIndex}-${node.endIndex}`,
        before: node,
        after: synthesizeAfter(node, ""),
        parentContext: "statement-position",
        ...(risk !== undefined ? { equivalenceRisk: risk } : {}),
      },
    ];
  },

  conformanceTests: [
    {
      name: "deletes a statement-position call",
      sourceAL: `codeunit 51501 "V" { procedure P() begin DoThing(); end; }`,
      expectedSpecs: [
        {
          parentContext: "statement-position",
          beforeText: "DoThing()",
          afterText: "",
        },
      ],
    },
  ],
};
