import { beforeAll, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ALNodeKind,
  type ALSyntaxNode,
  buildSemanticContext,
  findAll,
  initParser,
  parseAL,
  wrapRoot,
} from "@lethal/engine";
import { emptyBlock } from "../src/empty-block";

describe("emptyBlock", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("generates one spec per non-empty block; skips already-empty blocks", async () => {
    const src = await readFile(resolve(__dirname, "./fixtures/al/empty-block.al"), "utf8");
    const root = wrapRoot(parseAL(src));
    const ctx = buildSemanticContext([{ path: "fixture.al", root }]);

    const specs = findAll(root, ALNodeKind.block)
      .filter((n) => emptyBlock.targets(n, ctx))
      .flatMap((n) => emptyBlock.generate(n, ctx));

    expect(specs.length).toBe(2);
    for (const s of specs) {
      expect(s.parentContext).toBe("statement-position");
      expect(s.after.text).toBe("begin end");
      expect(s.operatorName).toBe("lethal.empty-block");
    }
  });

  // R244: a `repeat` body is never claimed, whether its `until` advances a cursor or not. The only
  // blocks claimed below are the two procedure bodies; a claimed repeat body would make it 3 or more.
  it("claims no repeat body, Next-terminated or not, plain or begin...end", () => {
    const src = `codeunit 51702 "R" {
      procedure CursorLoop(var Cust: Record Customer)
      begin
        if Cust.FindSet() then
          repeat
            Cust.Mark(true);
          until Cust.Next() = 0;
        if Cust.FindSet() then
          repeat
            begin
              Cust.Mark(false);
            end;
          until Cust.Next() = 0;
      end;
      procedure CounterLoop(Limit: Integer)
      var
        Counter: Integer;
      begin
        repeat
          Counter += 1;
        until Counter >= Limit;
        repeat
          begin
            Counter += 1;
          end;
        until Counter >= Limit;
      end;
    }`;
    const root = wrapRoot(parseAL(src));
    const ctx = buildSemanticContext([{ path: "repeat.al", root }]);
    // Every node is offered, not only `code_block`s, so claiming a repeat's `statement_block` (the
    // shape option (B) would take) also shows here.
    const all: ALSyntaxNode[] = [];
    const walk = (n: ALSyntaxNode): void => {
      all.push(n);
      for (const c of n.namedChildren) walk(c);
    };
    walk(root);
    const claimed = all.filter((n) => emptyBlock.targets(n, ctx));
    expect(claimed.map((n) => n.parent?.kind)).toEqual([
      ALNodeKind.procedure,
      ALNodeKind.procedure,
    ]);
    // Positive control: the four repeats exist, and so do the begin...end blocks inside two of them.
    expect(findAll(root, ALNodeKind.repeat_statement)).toHaveLength(4);
    expect(findAll(root, ALNodeKind.block)).toHaveLength(4);
  });

  // R883: revert = drop the comment filter in `targets`; this goes red.
  it("refuses a comment-only body, in an event publisher and in a plain procedure", () => {
    const src = `codeunit 51703 "Ev" {
      [IntegrationEvent(false, false)]
      procedure OnA() begin // nothing here
      end;
      [BusinessEvent(false)]
      procedure OnB() begin /* block comment */ end;
      procedure Plain() begin // only a comment
      end;
      procedure Real() begin DoThing(); end;
    }`;
    const root = wrapRoot(parseAL(src));
    const ctx = buildSemanticContext([{ path: "comment-only.al", root }]);
    const blocks = findAll(root, ALNodeKind.block);
    expect(blocks).toHaveLength(4);
    const specs = blocks
      .filter((n) => emptyBlock.targets(n, ctx))
      .flatMap((n) => emptyBlock.generate(n, ctx));
    expect(specs.map((s) => s.before.text)).toEqual(["begin DoThing(); end"]);
  });

  // R1534: revert = drop `NOT_A_STATEMENT` in `targets`. An `#if` can hold a statement, so it stays.
  it("refuses a body of only #pragma, #region or #endregion lines, and keeps an #if with a statement", () => {
    const claims = (body: string) => {
      const root = wrapRoot(
        parseAL(`codeunit 51704 C {\n  procedure P()\n  begin\n${body}\n  end;\n}`),
      );
      const ctx = buildSemanticContext([{ path: "directives.al", root }]);
      const blocks = findAll(root, ALNodeKind.block);
      expect(blocks).toHaveLength(1);
      return blocks.filter((n) => emptyBlock.targets(n, ctx)).length;
    };
    expect(claims("#pragma warning disable AA0001\n#pragma warning restore AA0001")).toBe(0);
    expect(claims("#region Later\n// nothing yet\n#endregion")).toBe(0);
    expect(claims("#region Now\n    DoThing();\n#endregion")).toBe(1);
    expect(claims("#if CLEAN\n    DoThing();\n#endif")).toBe(1);
  });
});
