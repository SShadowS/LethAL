import { beforeAll, expect, test } from "bun:test";
import {
  ALNodeKind,
  findAll,
  initParser,
  parseAL,
  triggerOwnerText,
  wrapRoot,
} from "../../src/index";

/** R1521: whose trigger it is, in every object kind that nests one. */
const owners = (source: string): string[] =>
  findAll(wrapRoot(parseAL(source)), ALNodeKind.trigger).map((t) => triggerOwnerText(source, t));

const T = "trigger OnX() begin X := 1; end;";

beforeAll(async () => {
  await initParser();
});

test("a table field, and the table itself", () => {
  expect(
    owners(
      `table 50100 "T"\n{\n fields\n {\n field(1; "My Id"; Integer)\n {\n ${T}\n }\n }\n ${T}\n}`,
    ),
  ).toEqual(['field(1; "My Id"; Integer)', 'table 50100 "T"']);
});

test("a page control in a group, and an action", () => {
  expect(
    owners(
      `page 50101 "P"\n{\n layout { area(Content) { group(G) { field(Alpha; Rec.Id) { ${T} } } } }\n actions { area(Processing) { action(DoIt) { ${T} } } }\n}`,
    ),
  ).toEqual(["field(Alpha; Rec.Id)", "action(DoIt)"]);
});

test("modify in a page extension, a nested data item, and a request page", () => {
  expect(
    owners(`pageextension 50102 "E" extends "P" { layout { modify(Alpha) { ${T} } } }`),
  ).toEqual(["modify(Alpha)"]);
  expect(
    owners(
      `report 50103 "R"\n{\n dataset { dataitem(Cust; Customer) { ${T} dataitem(Inner; Vendor) { ${T} } } }\n requestpage { ${T} }\n}`,
    ),
  ).toEqual(["dataitem(Cust; Customer)", "dataitem(Inner; Vendor)", "requestpage"]);
});

test("#if around the trigger, and a field header split by #if", () => {
  const table = (body: string) => `table 50100 "T"\n{\n fields\n {\n${body}\n }\n}`;
  expect(owners(table(`field(1; A; Integer)\n{\n#if X\n${T}\n#endif\n}`))).toEqual([
    "field(1; A; Integer)",
  ]);
  const split = "#if X\nfield(1; A; Integer)\n#else\nfield(1; A; Code[10])\n#endif";
  expect(owners(table(`${split}\n{\n${T}\n}`))).toEqual([split]);
});

test("a procedure has none", () => {
  const source = `codeunit 50104 "C" { procedure P() begin end; }`;
  const [p] = findAll(wrapRoot(parseAL(source)), ALNodeKind.procedure);
  if (p === undefined) throw new Error("no procedure parsed");
  expect(triggerOwnerText(source, p)).toBe("");
});
