// PR-537 (R1269 (b)): the shape rules ported from PR-534's census (`/coord/handoff/PR-534/census/census.ts`), whose
// self-check cases are these tests, plus the repo's two shaped fixture codeunits PR-537's census found.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import { classifyShapeSource, shapedTestCodeunits } from "../src/isolation-shape";

beforeAll(async () => {
  await initParser();
});

const wrap = (props: string, vars: string, procs: string) =>
  `codeunit 50000 "Inv"\n{\n Subtype = Test;\n ${props}\n var\n ${vars}\n ${procs}\n}`;
const one = (src: string) => {
  const r = classifyShapeSource(src);
  if (!r.ok) throw new Error(`did not parse: ${r.why}`);
  const c = r.cus[0];
  if (c === undefined) throw new Error("no test codeunit");
  return c;
};

describe("PR-537: R1269-shaped test codeunits (PR-534's rules)", () => {
  // Red: drop the guard-test or the set-true half of class A.
  test("class A: an Initialize guard (if G then exit; G := true), counted tests", () => {
    const a = one(
      wrap(
        "",
        'IsInit: Boolean;\n Lib: Codeunit "Lib X";',
        "[Test]\n procedure T1()\n begin\n Initialize();\n end;\n [Test]\n procedure T2()\n begin\n Initialize();\n end;\n local procedure Initialize()\n begin\n if IsInit then\n exit;\n IsInit := true;\n end;",
      ),
    );
    expect([a.A, a.B, a.tests]).toEqual([true, false, 2]);
    expect(a.guards).toEqual(["isinit"]);
  });

  test("class A through `if not G then begin G := true end`", () => {
    const a = one(
      wrap(
        "",
        "IsInit: Boolean;",
        "local procedure Initialize()\n begin\n if not IsInit then begin\n IsInit := true;\n end;\n end;",
      ),
    );
    expect(a.A).toBe(true);
  });

  // Red: read only the top-level nodes (a `#if`-wrapped codeunit is then missed, never named).
  test("a `#if`-wrapped test codeunit is classified, not read as unshaped", () => {
    const a = one(
      `#if not CLEAN\n${wrap(
        "",
        "IsInit: Boolean;",
        "[Test]\n procedure T1()\n begin\n Initialize();\n end;\n local procedure Initialize()\n begin\n if IsInit then\n exit;\n IsInit := true;\n end;",
      )}\n#endif\n`,
    );
    expect(a.A).toBe(true);
  });

  // Red: let a single procedure count as writer and reader (drop `a !== b`).
  test("class B only: globals written in one test and read in another (the Label and Codeunit globals never)", () => {
    const b = one(
      wrap(
        "",
        "Cnt: Integer;\n Cust: Record Customer;",
        "[Test]\n procedure T1()\n begin\n Cnt += 1;\n Cust.Insert();\n end;\n [Test]\n procedure T2()\n begin\n if Cnt = 1 then;\n Cust.FindFirst();\n end;",
      ),
    );
    expect([b.A, b.B]).toEqual([false, true]);
    expect([...b.carriers].sort()).toEqual(["cnt", "cust"]);
  });

  test("neither: a Label, a Codeunit global and a Boolean only read", () => {
    const n = one(
      wrap(
        "",
        "Lbl: Label 'x';\n Lib: Codeunit \"Lib X\";\n Flag: Boolean;",
        "[Test]\n procedure T1()\n begin\n Lib.Run();\n Message(Lbl);\n end;\n [Test]\n procedure T2()\n begin\n if Flag then;\n end;",
      ),
    );
    expect([n.A, n.B]).toEqual([false, false]);
  });

  // Red: let one procedure count as writer and reader (drop `a !== b` in class B). Build review r1 found no test for it.
  test("not class B: a global written and read in the SAME procedure only carries nothing across tests", () => {
    const s = one(
      wrap(
        "",
        "Cnt: Integer;",
        "[Test]\n procedure T1()\n begin\n Cnt := 1;\n if Cnt = 1 then;\n end;\n [Test]\n procedure T2()\n begin\n end;",
      ),
    );
    expect([s.A, s.B]).toEqual([false, false]);
    expect(s.carriers).toEqual([]);
  });

  // Red: treat a `var` argument to a same-codeunit procedure as a read, or ignore the local shadow in T2.
  test("class B through a var argument; a local of the same name in another test is not the global", () => {
    const e = one(
      wrap(
        "",
        "N: Integer;",
        "[Test]\n procedure T1()\n begin\n Bump(N);\n end;\n [Test]\n procedure T2()\n var N: Integer;\n begin\n N := 3;\n end;\n local procedure Bump(var X: Integer)\n begin\n end;\n [Test]\n procedure T3()\n begin\n if N > 0 then;\n end;",
      ),
    );
    expect(e.B).toBe(true);
    // without the var argument, T2's local write would be the only write: not shaped
    const noVar = one(
      wrap(
        "",
        "N: Integer;",
        "[Test]\n procedure T2()\n var N: Integer;\n begin\n N := 3;\n end;\n [Test]\n procedure T3()\n begin\n if N > 0 then;\n end;",
      ),
    );
    expect(noVar.B).toBe(false);
  });

  test("a codeunit that is not Subtype = Test is never classified", () => {
    const r = classifyShapeSource('codeunit 50001 "Plain"\n{\n var\n IsInit: Boolean;\n}');
    expect(r.ok && r.cus.length).toBe(0);
  });

  // Red: read a file with parse errors as unshaped instead of naming it.
  test("a file that does not parse is named as unparsed, never read as unshaped", () => {
    const r = shapedTestCodeunits([
      { path: "bad.al", text: 'codeunit 50002 "Bad"\n{\n Subtype = Test;\n procedure (\n}' },
      {
        path: "a.al",
        text: wrap(
          "",
          "IsInit: Boolean;",
          "local procedure I()\n begin\n if IsInit then exit;\n IsInit := true;\n end;",
        ),
      },
    ]);
    expect(r.unparsed).toEqual(["bad.al (the tree has errors)"]);
    expect([...r.shaped.keys()]).toEqual(["inv"]);
  });

  test("the repo's fixtures: exactly the two shaped test codeunits PR-537's census found (both class B)", () => {
    const fixtures = join(import.meta.dir, "..", "..", "..", "fixtures");
    const files: { path: string; text: string }[] = [];
    const rec = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isSymbolicLink() || e.name === ".alpackages" || e.name === "node_modules") continue;
        const p = join(d, e.name);
        if (e.isDirectory()) rec(p);
        else if (e.name.toLowerCase().endsWith(".al"))
          files.push({ path: p, text: readFileSync(p, "utf8") });
      }
    };
    rec(fixtures);
    const r = shapedTestCodeunits(files);
    expect(r.unparsed).toEqual([]);
    expect([...r.shaped.values()].map((c) => `${c.name} A=${c.A} B=${c.B}`).sort()).toEqual([
      "Recheck B Tests A=false B=true",
      "Tailcut Tests A=false B=true",
    ]);
  });
});
