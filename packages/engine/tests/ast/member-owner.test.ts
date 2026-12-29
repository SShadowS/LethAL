import { beforeAll, expect, test } from "bun:test";
import {
  ALNodeKind,
  findAll,
  initParser,
  memberOwnerPath,
  memberSpanText,
  parseAL,
  wrapRoot,
} from "../../src/index";

/** R1521: each trigger's path, nearest owner first; the steps without a header (node kinds) left out. */
const owners = (source: string): string[][] =>
  findAll(wrapRoot(parseAL(source)), ALNodeKind.trigger).map((t) =>
    (memberOwnerPath(source, t) ?? "no owner")
      .split("\0")
      .filter((step) => !/^(\d+|[a-z_]+_body)$/.test(step)),
  );

const T = "trigger OnX() begin X := 1; end;";

beforeAll(async () => {
  await initParser();
});

test("a table field, and the table itself, without the table's id", () => {
  expect(
    owners(
      `table 50100 "T"\n{\n fields\n {\n field(1; "My Id"; Integer)\n {\n ${T}\n }\n }\n ${T}\n}`,
    ),
  ).toEqual([['field(1; "My Id"; Integer)', "fields", 'table "T"'], ['table "T"']]);
});

test("a page control in a group, and an action", () => {
  expect(
    owners(
      `page 50101 "P"\n{\n layout { area(Content) { group(G) { field(Alpha; Rec.Id) { ${T} } } } }\n actions { area(Processing) { action(DoIt) { ${T} } } }\n}`,
    ),
  ).toEqual([
    ["field(Alpha; Rec.Id)", "group(G)", "area(Content)", "layout", 'page "P"'],
    ["action(DoIt)", "area(Processing)", "actions", 'page "P"'],
  ]);
});

test("modify in a page extension, a nested data item, and a request page", () => {
  expect(
    owners(`pageextension 50102 "E" extends "P" { layout { modify(Alpha) { ${T} } } }`),
  ).toEqual([["modify(Alpha)", "layout", 'pageextension "E" extends "P"']]);
  expect(
    owners(
      `report 50103 "R"\n{\n dataset { dataitem(Cust; Customer) { ${T} dataitem(Inner; Vendor) { ${T} } } }\n requestpage { ${T} }\n}`,
    ),
  ).toEqual([
    ["dataitem(Cust; Customer)", "dataset", 'report "R"'],
    ["dataitem(Inner; Vendor)", "dataitem(Cust; Customer)", "dataset", 'report "R"'],
    ["requestpage", 'report "R"'],
  ]);
});

test("#if around the trigger, and a field header split by #if", () => {
  const table = (body: string) => `table 50100 "T"\n{\n fields\n {\n${body}\n }\n}`;
  expect(owners(table(`field(1; A; Integer)\n{\n#if X\n${T}\n#endif\n}`))).toEqual([
    ["preproc_conditional", "field(1; A; Integer)", "fields", 'table "T"'],
  ]);
  const split = "#if X\nfield(1; A; Integer)\n#else\nfield(1; A; Code[10])\n#endif";
  expect(owners(table(`${split}\n{\n${T}\n}`))).toEqual([[split, "fields", 'table "T"']]);
});

test("an action opened in each arm of an #if: its trigger has no owner", () => {
  expect(
    owners(
      `page 50101 "P"\n{\nactions\n{\narea(Processing)\n{\n#if X\naction(A)\n{\nVisible = true;\n#else\naction(A)\n{\n#endif\n${T}\n}\n}\n}\n}`,
    ),
  ).toEqual([["no owner"]]);
});

test("an attribute is in the member's text across an #if with no attribute in it, not across a procedure", () => {
  const spanOf = (between: string) => {
    const source = `codeunit 50104 "C"\n{\n[Obsolete('a')]\n${between}\nprocedure P()\nbegin\nend;\n}`;
    // The keyword `procedure` has the same kind as the declaration, and no children.
    const p = findAll(wrapRoot(parseAL(source)), ALNodeKind.procedure)
      .filter((n) => n.children.length > 0)
      .at(-1);
    if (p === undefined) throw new Error("no procedure parsed");
    return memberSpanText(source, p);
  };
  for (const between of [
    "#if X\n#pragma warning disable AL0432\n#endif",
    "#if X\n#endif",
    "#if X\n// note\n#endif",
  ]) {
    expect(spanOf(between)).toStartWith("[Obsolete('a')]");
  }
  expect(spanOf("procedure Q()\nbegin\nend;")).toStartWith("procedure P()");
});
