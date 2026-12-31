import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALNodeKind,
  findAll,
  findFirst,
  initParser,
  parseAL,
  procedureLikeNameNode,
  visit,
  wrapRoot,
} from "@lethal/engine";
import type { ALSyntaxNode, MutationSpec } from "@lethal/engine";
import { FileRefusedError } from "@lethal/engine";
import { buildComponents } from "../src/components";
import { REACH_MARKER, reachGrainOf } from "../src/dispatch";
import { assignMutantIds } from "../src/ids";
import {
  CONTROL_REGISTER_FILENAME,
  CONTROL_SELECTOR_FILENAME,
  CONTROL_UPGRADE_FILENAME,
  assignIdentityOrdinals,
  attributeHeader,
  gapIdOf,
  identityEntriesOf,
  identitySiteKey,
  identityTupleOf,
  isNonDebuggable,
  runIdentityOrdinals,
  scanDeclaredObjects,
  withRunIdentityOrdinals,
  writeInstrumentedProject,
} from "../src/project";
import type { ObjectHeader, WriteInput } from "../src/project";
import { objectHeadersOf } from "../src/project-plan";

// The target project's own app.json `id` — threaded into the delegating selector and the
// register-install codeunit so the control extension keys state on the full identity tuple.
const TARGET_APP_ID = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";

// None of these fixtures use colliding operator names, so an empty tier map is enough —
// `dedupeSpecs` (tested on its own in dedup.test.ts) never has to resolve a real precedence
// here. Real callers populate this from the registered operator set (see orchestrator.ts).
const NO_TIERS: ReadonlyMap<string, 1 | 2 | 3 | "custom"> = new Map();

describe("writeInstrumentedProject", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("writes rewritten sources + selector + manifest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      const src = `codeunit 51040 "P" { procedure P() begin X := 1; end; }`;
      const root = wrapRoot(parseAL(src));
      const assign = findFirst(root, ALNodeKind.assignment_statement);
      if (assign === null) throw new Error("no assignment");
      const specs: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign.startIndex}`,
          before: assign,
          after: { ...assign, text: "X := 2;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "P.Codeunit.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const entries = (await readdir(dir)).sort();
      expect(entries).toContain("P.Codeunit.al");
      expect(entries).toContain("MutationSelector.Codeunit.al");
      expect(entries).toContain("MutationRegister.Codeunit.al");
      expect(entries).toContain("mutant-manifest.json");
      // Task 4: the in-target state surface moved to the LethAL Control extension — the target
      // no longer emits its own Mutation Active table, Mutation Control codeunit, or the
      // MutationControl web-service registration.
      expect(entries).not.toContain("MutationActive.Table.al");
      expect(entries).not.toContain("MutationControl.Codeunit.al");
      expect(entries).not.toContain("webservices.xml");

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      expect(manifest.mutants).toHaveLength(1);
      expect(manifest.mutants[0].mutantId).toBe("M0001");
      expect(manifest.mutants[0].operatorName).toBe("op.flip");

      // The dispatch/var-injection seam is UNCHANGED: guards still call MutationSelector.Active(id).
      const rewritten = await readFile(join(dir, "P.Codeunit.al"), "utf8");
      expect(rewritten).toContain("MutationSelector.Active('M0001')");

      // The selector is now a thin delegate into the control extension over the identity tuple.
      const selector = await readFile(join(dir, "MutationSelector.Codeunit.al"), "utf8");
      expect(selector).toContain("codeunit 60000");
      expect(selector).toContain(
        `ControlState.IsActive('${TARGET_APP_ID}', '0123456789abcdef0123456789abcdef', MutantId)`,
      );

      // The register-install codeunit reads identity from the selector (single-sourced) instead
      // of baking targetAppId/artifactId in as args (Layer 5C-A Task 8).
      const register = await readFile(join(dir, "MutationRegister.Codeunit.al"), "utf8");
      expect(register).toContain("Subtype = Install;");
      expect(register).toContain('Selector: Codeunit "Mutation Selector"');
      expect(register).toContain(
        "State.RegisterArtifact(Selector.TargetAppId(), Selector.ArtifactId());",
      );
      expect(register).not.toContain(TARGET_APP_ID);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records the enclosing trigger's name for a mutation inside a table trigger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-trigger-"));
    try {
      const src = `table 50100 "T"
{
    fields { field(1; "No."; Code[20]) { } }
    trigger OnInsert()
    begin
        DoThing();
    end;
}`;
      const root = wrapRoot(parseAL(src));
      const call = findFirst(root, ALNodeKind.procedure_call);
      if (call === null) throw new Error("no call expression");
      const specs: MutationSpec[] = [
        {
          operatorName: "op.void",
          operatorVersion: "1.0.0",
          astNodeId: `${call.startIndex}`,
          before: call,
          after: { ...call, text: "" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "T.Table.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      expect(manifest.mutants[0]?.procedureName).toBe("");
      expect(manifest.mutants[0]?.triggerName).toBe("OnInsert");
      // Coverage keys on (objectType, objectId): `table 50100` is not `codeunit 50100`, and it is
      // the TABLE-ness that entitles this mutant to the coverage fallbacks in
      // packages/runner/src/selection.ts. Without it the fallbacks cannot tell the two apart.
      expect(manifest.mutants[0]?.objectType).toBe("table");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records the enclosing trigger's name for a mutation inside a field-level trigger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-trigger-field-"));
    try {
      const src = `table 50100 "T"
{
    fields
    {
        field(1; "No."; Code[20])
        {
            trigger OnValidate()
            begin
                DoThing();
            end;
        }
    }
    keys { key(PK; "No.") { Clustered = true; } }
}`;
      const root = wrapRoot(parseAL(src));
      const call = findFirst(root, ALNodeKind.procedure_call);
      if (call === null) throw new Error("no call expression");
      const specs: MutationSpec[] = [
        {
          operatorName: "op.void",
          operatorVersion: "1.0.0",
          astNodeId: `${call.startIndex}`,
          before: call,
          after: { ...call, text: "" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "T.Table.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      expect(manifest.mutants[0]?.procedureName).toBe("");
      expect(manifest.mutants[0]?.triggerName).toBe("OnValidate");
      // No enclosing procedure, so no scope — the fallback gate keys on "local" exactly, and a
      // trigger mutant must never carry it.
      expect(manifest.mutants[0]?.procedureScope).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("manifest entries carry procedureScope — local vs public, absent on triggers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      // Two mutants: one in a LOCAL procedure (the shape the hub coverage path can never name),
      // one in a PUBLIC one. R63: coverageFilter's unnamed-member fallback keys on this field —
      // emitting it wrong widens public mutants into vacuous coverage.
      const src = `codeunit 51042 "Scoped" {
  procedure PublicP() begin
    X := 1;
  end;
  local procedure LocalP() begin
    Y := 2;
  end;
  Local procedure CapitalP() begin
    Y := 3;
  end;
}`;
      const root = wrapRoot(parseAL(src));
      const assigns = findAll(root, ALNodeKind.assignment_statement);
      if (assigns.length !== 3) throw new Error(`expected 3 assignments, got ${assigns.length}`);
      const specs: MutationSpec[] = assigns.map((a, i) => ({
        operatorName: "op.flip",
        operatorVersion: "1.0.0",
        astNodeId: `${a.startIndex}`,
        before: a,
        after: { ...a, text: i === 0 ? "X := 10;" : "Y := 20;" } as never,
        parentContext: "statement-position" as const,
      }));
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "Scoped.Codeunit.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );
      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      const byProc = new Map<string, string | undefined>(
        (manifest.mutants as readonly { procedureName: string; procedureScope?: string }[]).map(
          (m) => [m.procedureName, m.procedureScope],
        ),
      );
      expect(byProc.get("PublicP")).toBe("public");
      expect(byProc.get("LocalP")).toBe("local");
      expect(byProc.get("CapitalP")).toBe("local"); // R1532
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("manifest entries carry hangCapable and equivalenceRisk verbatim, and absence is a missing key, not undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      // Two mutants: one at a site an operator tagged hang-capable, one at an ordinary site.
      // R196: the tag must survive verbatim into the manifest for the first, and for the second
      // the KEY must be ABSENT rather than present-and-undefined: `exactOptionalPropertyTypes`
      // makes those two different facts on a JSON round trip.
      const src = `codeunit 51043 "Hang" {
  procedure Tagged() begin
    X := 1;
  end;
  procedure Untagged() begin
    Y := 2;
  end;
}`;
      const root = wrapRoot(parseAL(src));
      const assigns = findAll(root, ALNodeKind.assignment_statement);
      if (assigns.length !== 2) throw new Error(`expected 2 assignments, got ${assigns.length}`);
      const [taggedAssign, untaggedAssign] = assigns;
      if (taggedAssign === undefined || untaggedAssign === undefined) {
        throw new Error("expected both assignments to be present");
      }
      const specs: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${taggedAssign.startIndex}`,
          before: taggedAssign,
          after: { ...taggedAssign, text: "X := 10;" } as never,
          parentContext: "statement-position",
          hangCapable: "loop-condition-target",
          // R983: the site risk rides the same path.
          equivalenceRisk: "compared-value",
        },
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${untaggedAssign.startIndex}`,
          before: untaggedAssign,
          after: { ...untaggedAssign, text: "Y := 20;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "Hang.Codeunit.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );
      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      const byProc = new Map<string, { hangCapable?: string; equivalenceRisk?: string }>(
        (
          manifest.mutants as ReadonlyArray<{
            procedureName: string;
            hangCapable?: string;
            equivalenceRisk?: string;
          }>
        ).map((m) => [m.procedureName, m]),
      );
      const tagged = byProc.get("Tagged");
      const untagged = byProc.get("Untagged");
      if (tagged === undefined || untagged === undefined) {
        throw new Error("expected both procedures to have a manifest entry");
      }
      expect(tagged.hangCapable).toBe("loop-condition-target");
      expect("hangCapable" in untagged).toBe(false);
      expect(tagged.equivalenceRisk).toBe("compared-value");
      expect("equivalenceRisk" in untagged).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // C02-01: write one assignment-mutant project and return its only manifest entry.
  async function onlyManifestEntry(src: string, path: string): Promise<Record<string, unknown>> {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      const root = wrapRoot(parseAL(src));
      const assign = findFirst(root, ALNodeKind.assignment_statement);
      if (assign === null) throw new Error("no assignment");
      const specs: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign.startIndex}`,
          before: assign,
          after: { ...assign, text: "X := 10;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path, source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );
      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      const [entry] = manifest.mutants as Record<string, unknown>[];
      if (entry === undefined || manifest.mutants.length !== 1) {
        throw new Error("expected exactly one manifest entry");
      }
      return entry;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("manifest entries carry the enclosing member's line span (C02-01)", async () => {
    // Line 2 is an attribute, line 3 the declaration, line 7 the mutated statement, line 8 `end;`.
    const src = `codeunit 51044 "Span" {
  [EventSubscriber(ObjectType::Table, Database::Customer, 'OnAfterInsertEvent', '', false, false)]
  local procedure Tagged()
  var
    X: Integer;
  begin
    X := 1;
  end;
}`;
    const entry = await onlyManifestEntry(src, "Span.Codeunit.al");
    expect({
      start: entry.procedureStartLine,
      line: entry.startLine,
      end: entry.procedureEndLine,
    }).toEqual({ start: 3, line: 7, end: 8 });
    // Oracle independent of lineOfIndex: the lines themselves, read off the literal.
    const lines = src.split("\n");
    expect(lines[Number(entry.procedureStartLine) - 1]).toMatch(/^\s*local procedure Tagged\(\)/);
    expect(lines[Number(entry.procedureEndLine) - 1]).toMatch(/^\s*end;\s*$/);
  });

  it("a trigger mutant gets the trigger's span, not an absent one (C02-01)", async () => {
    const src = `table 50100 "T" {
  trigger OnInsert()
  begin
    Y := 2;
  end;
}`;
    const entry = await onlyManifestEntry(src, "T.Table.al");
    expect({
      procedureName: entry.procedureName,
      triggerName: entry.triggerName,
      start: entry.procedureStartLine,
      line: entry.startLine,
      end: entry.procedureEndLine,
    }).toEqual({ procedureName: "", triggerName: "OnInsert", start: 2, line: 4, end: 5 });
  });

  it("manifest entries carry identity and coverage-lookup fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      // Test 1: Basic unquoted procedure name with exact line number
      const src1 = `codeunit 51040 "P" {
  procedure P() begin
    X := 1;
  end;
}`;
      const root1 = wrapRoot(parseAL(src1));
      const assign1 = findFirst(root1, ALNodeKind.assignment_statement);
      if (assign1 === null) throw new Error("no assignment in test 1");
      const specs1: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign1.startIndex}`,
          before: assign1,
          after: { ...assign1, text: "X := 2;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "P.Codeunit.al", source: src1, root: root1, specs: specs1 }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      let manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      expect(manifest.selectorIds).toEqual({ selectorId: 60000, controlId: 60001, tableId: 60002 });
      let entry = manifest.mutants[0];
      expect(entry.astHash).toMatch(/^[0-9a-f]{8,}$/);
      expect(entry.objectType).toBe("codeunit");
      expect(entry.codeunitId).toBe(51040);
      expect(entry.codeunitName).toBe("P");
      expect(entry.procedureName).toBe("P");
      expect(entry.startLine).toBe(3);

      // Test 2: Quoted procedure name - should strip quotes
      await rm(dir, { recursive: true, force: true });
      const src2 = `codeunit 51041 "MyCodeunit" {
  procedure "My Proc"() begin
    Y := 10;
  end;
}`;
      const root2 = wrapRoot(parseAL(src2));
      const assign2 = findFirst(root2, ALNodeKind.assignment_statement);
      if (assign2 === null) throw new Error("no assignment in test 2");
      const specs2: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign2.startIndex}`,
          before: assign2,
          after: { ...assign2, text: "Y := 20;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "MyCodeunit.Codeunit.al", source: src2, root: root2, specs: specs2 }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      entry = manifest.mutants[0];
      expect(entry.codeunitId).toBe(51041);
      expect(entry.codeunitName).toBe("MyCodeunit");
      expect(entry.procedureName).toBe("My Proc");
      expect(entry.startLine).toBe(3);

      // Test 3: Unquoted codeunit name in object header
      await rm(dir, { recursive: true, force: true });
      const src3 = `codeunit 51042 Plain {
  procedure MyProc() begin
    Z := 5;
  end;
}`;
      const root3 = wrapRoot(parseAL(src3));
      const assign3 = findFirst(root3, ALNodeKind.assignment_statement);
      if (assign3 === null) throw new Error("no assignment in test 3");
      const specs3: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign3.startIndex}`,
          before: assign3,
          after: { ...assign3, text: "Z := 10;" } as never,
          parentContext: "statement-position",
        },
      ];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "Plain.Codeunit.al", source: src3, root: root3, specs: specs3 }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      entry = manifest.mutants[0];
      expect(entry.codeunitId).toBe(51042);
      expect(entry.codeunitName).toBe("Plain");
      expect(entry.procedureName).toBe("MyProc");
      expect(entry.startLine).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("allocates mutant ids once, artifact-wide, so manifest ids match emitted guards across multiple files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      // File A: two non-overlapping statement-position mutants (separate
      // statements, so writeInstrumentedProject's overlap check is unaffected).
      const srcA = `codeunit 51050 "A" { procedure P() begin X := 1; Y := 2; end; }`;
      const rootA = wrapRoot(parseAL(srcA));
      const assignsA: ALSyntaxNode[] = [];
      // findFirst only returns the first match; walk manually to collect both.
      const collectAssignments = (node: ALSyntaxNode, out: ALSyntaxNode[]): void => {
        if (node.kind === ALNodeKind.assignment_statement) out.push(node);
        for (const child of node.namedChildren) collectAssignments(child, out);
      };
      collectAssignments(rootA, assignsA);
      if (assignsA.length !== 2) {
        throw new Error(`expected 2 assignments in file A, found ${assignsA.length}`);
      }
      const [assignA1, assignA2] = assignsA;
      if (assignA1 === undefined || assignA2 === undefined) {
        throw new Error("missing assignment nodes in file A");
      }
      const specsA: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignA1.startIndex}`,
          before: assignA1,
          after: { ...assignA1, text: "X := 99;" } as never,
          parentContext: "statement-position",
        },
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignA2.startIndex}`,
          before: assignA2,
          after: { ...assignA2, text: "Y := 99;" } as never,
          parentContext: "statement-position",
        },
      ];

      // File B: one statement-position mutant.
      const srcB = `codeunit 51051 "B" { procedure Q() begin Z := 3; end; }`;
      const rootB = wrapRoot(parseAL(srcB));
      const assignB = findFirst(rootB, ALNodeKind.assignment_statement);
      if (assignB === null) throw new Error("no assignment in file B");
      const specsB: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignB.startIndex}`,
          before: assignB,
          after: { ...assignB, text: "Z := 99;" } as never,
          parentContext: "statement-position",
        },
      ];

      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [
            { path: "A.Codeunit.al", source: srcA, root: rootA, specs: specsA },
            { path: "B.Codeunit.al", source: srcB, root: rootB, specs: specsB },
          ],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      expect(manifest.mutants).toHaveLength(3);

      const rewrittenA = await readFile(join(dir, "A.Codeunit.al"), "utf8");
      const rewrittenB = await readFile(join(dir, "B.Codeunit.al"), "utf8");
      const guardsByFile: Record<string, string> = {
        "A.Codeunit.al": rewrittenA,
        "B.Codeunit.al": rewrittenB,
      };

      // Regression: every manifest id must appear as an emitted guard in its
      // own file, and in no other file.
      for (const entry of manifest.mutants as Array<{ mutantId: string; file: string }>) {
        const guard = `MutationSelector.Active('${entry.mutantId}')`;
        const ownFileText = guardsByFile[entry.file];
        expect(ownFileText).toBeDefined();
        expect(ownFileText).toContain(guard);

        for (const [otherFile, otherText] of Object.entries(guardsByFile)) {
          if (otherFile === entry.file) continue;
          expect(otherText).not.toContain(guard);
        }
      }

      // The manifest's own ids must be unique (sanity check for the assertion
      // above — if two entries share an id, the "own file" check is vacuous).
      const ids = (manifest.mutants as Array<{ mutantId: string }>).map((m) => m.mutantId);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("continues the id counter across files instead of restarting per file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-"));
    try {
      const srcA = `codeunit 51060 "A" { procedure P() begin X := 1; Y := 2; end; }`;
      const rootA = wrapRoot(parseAL(srcA));
      const assignsA: ALSyntaxNode[] = [];
      const collectAssignments = (node: ALSyntaxNode, out: ALSyntaxNode[]): void => {
        if (node.kind === ALNodeKind.assignment_statement) out.push(node);
        for (const child of node.namedChildren) collectAssignments(child, out);
      };
      collectAssignments(rootA, assignsA);
      const [assignA1, assignA2] = assignsA;
      if (assignA1 === undefined || assignA2 === undefined) {
        throw new Error("expected 2 assignments in file A");
      }
      const specsA: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignA1.startIndex}`,
          before: assignA1,
          after: { ...assignA1, text: "X := 99;" } as never,
          parentContext: "statement-position",
        },
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignA2.startIndex}`,
          before: assignA2,
          after: { ...assignA2, text: "Y := 99;" } as never,
          parentContext: "statement-position",
        },
      ];

      const srcB = `codeunit 51061 "B" { procedure Q() begin Z := 3; end; }`;
      const rootB = wrapRoot(parseAL(srcB));
      const assignB = findFirst(rootB, ALNodeKind.assignment_statement);
      if (assignB === null) throw new Error("no assignment in file B");
      const specsB: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assignB.startIndex}`,
          before: assignB,
          after: { ...assignB, text: "Z := 99;" } as never,
          parentContext: "statement-position",
        },
      ];

      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [
            { path: "A.Codeunit.al", source: srcA, root: rootA, specs: specsA },
            { path: "B.Codeunit.al", source: srcB, root: rootB, specs: specsB },
          ],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      const bEntry = (manifest.mutants as Array<{ mutantId: string; file: string }>).find(
        (m) => m.file === "B.Codeunit.al",
      );
      expect(bEntry?.mutantId).toBe("M0003");

      const rewrittenB = await readFile(join(dir, "B.Codeunit.al"), "utf8");
      expect(rewrittenB).toContain("MutationSelector.Active('M0003')");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Exit criterion 4's artifact-level clause: "the suppressed mutant is absent from the EMITTED
  // ARTIFACT, not merely from the manifest". dedup.test.ts covers `dedupeSpecs` in isolation, and
  // that is not the same claim: `compileSchemataForFile` ignores its `specs` argument entirely
  // when `ided` is supplied (except for the `specs.length > 0` var-injection guard), so the only
  // thing that keeps the dropped mutant out of the emitted AL is `assignMutantIds` receiving the
  // DEDUPED map. Nothing pinned that. Wiring the deduped specs to the compile call but the raw
  // ones to `assignMutantIds` would leave an id-bearing guard compiled into the dispatch chain
  // that no manifest entry names — an unreported mutation that still exists in the artifact.
  it("emits the surviving mutant ONCE in the AL, not just once in the manifest, when two specs collide", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-dedup-artifact-"));
    try {
      const src = `codeunit 51070 "D" { procedure P() begin Rec.TestField(Name); end; }`;
      const root = wrapRoot(parseAL(src));
      const call = findFirst(root, ALNodeKind.procedure_call);
      if (call === null) throw new Error("no call expression");
      // Same site, same replacement text (deletion), two operators of different tiers — exactly
      // the collision `dedupeSpecs` resolves in favour of the more specific Tier-2 operator.
      const collide = (operatorName: string): MutationSpec => ({
        operatorName,
        operatorVersion: "1.0.0",
        astNodeId: `${call.startIndex}-${operatorName}`,
        before: call,
        after: { ...call, text: "" } as never,
        parentContext: "statement-position",
      });
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [
            {
              path: "D.Codeunit.al",
              source: src,
              root,
              specs: [collide("lethal.void-method-call"), collide("lethal.remove-testfield")],
            },
          ],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          // A REAL tier map — the empty NO_TIERS map would make `dedupeSpecs` throw on this pair
          // ("one of them is unregistered"), so the collision would never be resolved at all.
          operatorTiers: new Map<string, 1 | 2 | 3 | "custom">([
            ["lethal.void-method-call", 1],
            ["lethal.remove-testfield", 2],
          ]),
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
        mutants: Array<{ mutantId: string; operatorName: string }>;
      };
      expect(manifest.mutants).toHaveLength(1);
      expect(manifest.mutants[0]?.operatorName).toBe("lethal.remove-testfield");

      const emitted = await readFile(join(dir, "D.Codeunit.al"), "utf8");
      const guards = emitted.match(/MutationSelector\.Active\(/g) ?? [];
      expect(guards).toHaveLength(1);
      // ...and the one guard emitted is the one the manifest names. A second mutant would have
      // taken M0002, so an artifact holding M0001 AND M0002 while the manifest lists only one is
      // exactly the "unreported mutation still in the artifact" failure.
      expect(emitted).toContain("MutationSelector.Active('M0001')");
      expect(emitted).not.toContain("M0002");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Task 7 (R12): the same artifact-level claim as the test above, exercised across all four
  // Tier-2 Phase-1 shapes in ONE snippet instead of a single deletion. Three deletion operators
  // (`RemoveTestField`, `RemoveSetRange`, `RemoveCalcFields`) each collide with `void-method-call`
  // at their OWN site with the identical empty after-form — dedup must fire and Tier 2 must win
  // at each, independently. `SwapModifyFlag`'s after-form (`Modify(true)` -> `Modify(false)`)
  // differs from the deletion's empty one, so it must NOT collide with `void-method-call` at the
  // `Modify(true)` site — both coexist there (design doc §4 intro).
  //
  // Specs are hand-built (mirroring exactly what the real operators in @lethal/builtin-tier1 /
  // @lethal/builtin-tier2 emit for this shape) rather than generated by importing those packages:
  // both depend on @lethal/schemata (see their package.json), so schemata importing either back
  // would be a circular package reference that `tsc --build`'s project-reference graph rejects.
  it("Tier 2 precedence and coexistence across all four Phase-1 shapes in one snippet", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-tier2-dedup-"));
    try {
      const src = `table 50200 "T"
{
    fields
    {
        field(1; "No."; Code[20]) { }
        field(2; "Name"; Text[50]) { }
    }

    trigger OnInsert()
    begin
        Rec.TestField("No.");
        Rec.SetRange("No.", 'A');
        Rec.CalcFields("Name");
        Rec.Modify(true);
    end;
}
`;
      const root = wrapRoot(parseAL(src));
      const calls = findAll(root, ALNodeKind.procedure_call);
      const [testFieldCall, setRangeCall, calcFieldsCall, modifyCall] = calls;
      if (
        testFieldCall === undefined ||
        setRangeCall === undefined ||
        calcFieldsCall === undefined ||
        modifyCall === undefined
      ) {
        throw new Error(`fixture expected 4 procedure_call sites, found ${calls.length}`);
      }

      // A deletion collision: void-method-call and a Tier-2 narrowing at the SAME node, both
      // with the empty after-form — exactly the shape dedup must resolve in Tier 2's favour.
      const deletionPair = (call: ALSyntaxNode, tier2Name: string): MutationSpec[] => [
        {
          operatorName: "lethal.void-method-call",
          operatorVersion: "1.0.0",
          astNodeId: `${call.startIndex}-void`,
          before: call,
          after: { ...call, text: "" } as never,
          parentContext: "statement-position",
        },
        {
          operatorName: tier2Name,
          operatorVersion: "1.0.0",
          astNodeId: `${call.startIndex}-${tier2Name}`,
          before: call,
          after: { ...call, text: "" } as never,
          parentContext: "statement-position",
        },
      ];

      // A non-collision: same node, but swap-modify-flag's after-form is NOT empty, so it must
      // survive dedup alongside void-method-call rather than being merged with it.
      const modifyPair: MutationSpec[] = [
        {
          operatorName: "lethal.void-method-call",
          operatorVersion: "1.0.0",
          astNodeId: `${modifyCall.startIndex}-void`,
          before: modifyCall,
          after: { ...modifyCall, text: "" } as never,
          parentContext: "statement-position",
        },
        {
          operatorName: "lethal.swap-modify-flag",
          operatorVersion: "1.0.0",
          astNodeId: `${modifyCall.startIndex}-swap`,
          before: modifyCall,
          after: { ...modifyCall, text: modifyCall.text.replace("true", "false") } as never,
          parentContext: "statement-position",
        },
      ];

      const specs: MutationSpec[] = [
        ...deletionPair(testFieldCall, "lethal.remove-testfield"),
        ...deletionPair(setRangeCall, "lethal.remove-setrange"),
        ...deletionPair(calcFieldsCall, "lethal.remove-calcfields"),
        ...modifyPair,
      ];

      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "T.Table.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: new Map<string, 1 | 2 | 3 | "custom">([
            ["lethal.void-method-call", 1],
            ["lethal.remove-testfield", 2],
            ["lethal.remove-setrange", 2],
            ["lethal.remove-calcfields", 2],
            ["lethal.swap-modify-flag", 2],
          ]),
        }),
      );

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
        mutants: Array<{ mutantId: string; startIndex: number; operatorName: string }>;
      };

      // 8 input specs; the 3 deletion collisions each resolve to 1 winner and the Modify pair
      // does not collide at all — 3 + 2 = 5 survivors.
      expect(manifest.mutants).toHaveLength(5);

      const byStart = (start: number) =>
        manifest.mutants.filter((m) => m.startIndex === start).map((m) => m.operatorName);

      // Requirement 1: each Tier-2 deletion suppresses void-method-call at ITS OWN site.
      expect(byStart(testFieldCall.startIndex)).toEqual(["lethal.remove-testfield"]);
      expect(byStart(setRangeCall.startIndex)).toEqual(["lethal.remove-setrange"]);
      expect(byStart(calcFieldsCall.startIndex)).toEqual(["lethal.remove-calcfields"]);

      // Requirement 2: the Modify(true) site yields TWO mutants — coexistence, not dedup.
      expect(byStart(modifyCall.startIndex).sort()).toEqual([
        "lethal.swap-modify-flag",
        "lethal.void-method-call",
      ]);

      // Requirement 3 / exit criterion 4's artifact-level clause: the suppressed Tier-1 mutants
      // are absent from the EMITTED AL, not merely missing from the manifest. If dedup ran only
      // for the manifest while the compile step still saw the raw (undeduped) 8 specs, 8 ids
      // would be assigned and 8 guards emitted while only 5 are reported — exactly the
      // "unreported mutation still in the artifact" failure §3.2 warns about. Matching the guard
      // count to the manifest count, AND confirming no id past the 5 assigned ones appears
      // anywhere, catches that directly.
      const emitted = await readFile(join(dir, "T.Table.al"), "utf8");
      const guards = emitted.match(/MutationSelector\.Active\(/g) ?? [];
      expect(guards).toHaveLength(5);
      for (const { mutantId } of manifest.mutants) {
        expect(emitted).toContain(`MutationSelector.Active('${mutantId}')`);
      }
      expect(emitted).not.toContain("M0006");
      expect(emitted).not.toContain("M0007");
      expect(emitted).not.toContain("M0008");

      // A "(site, operator) never repeats" loop used to sit here, credited against spec §7.4. It
      // could not fail: with four distinct sites and one spec per operator per site in this
      // batch, no key can repeat whatever `dedupeSpecs` does — and any behaviour that got the
      // grouping wrong is already caught by the `toHaveLength(5)` and `byStart(...)` assertions
      // above. §7.4's invariant only bites over the PRE-dedup set produced by REAL operators, so
      // it is asserted where the real registries are importable:
      // `packages/runner/tests/orchestrator.test.ts` ("generateMutationSet: real cross-tier
      // collisions").
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes the artifact id into the manifest and the generated selector", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-artifactid-"));
    try {
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [],
          selectorIds: { selectorId: 79000, controlId: 79001, tableId: 79002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );
      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
        artifactId: string;
      };
      expect(manifest.artifactId).toBe("0123456789abcdef0123456789abcdef");
      const selector = await readFile(join(dir, "MutationSelector.Codeunit.al"), "utf8");
      expect(selector).toContain("0123456789abcdef0123456789abcdef");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits an Upgrade codeunit registering identity via the selector (Task 8)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-upgrade-"));
    try {
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [],
          selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );

      const entries = await readdir(dir);
      expect(entries).toContain(CONTROL_SELECTOR_FILENAME);
      expect(entries).toContain(CONTROL_REGISTER_FILENAME);
      expect(entries).toContain(CONTROL_UPGRADE_FILENAME);

      const al = await readFile(join(dir, CONTROL_UPGRADE_FILENAME), "utf8");
      expect(al).toContain("OnUpgradePerCompany");
      expect(al).toContain("State.RegisterArtifact(Selector.TargetAppId(), Selector.ArtifactId())");
      // Object id is the freed tableId (the in-target Mutation Active table is gone).
      expect(al).toContain('codeunit 79197 "Mutation Upgrade"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Two objects in ONE file is legal AL (rare, but legal). R6: when every object in the file can
  // carry the injected selector var (a codeunit or a table), LethAL now attributes each mutant to
  // its OWN enclosing object instead of always the first header — see `attributeHeader`
  // (project.ts) and the per-object grouping in `injectMutationSelectorVar` (compile.ts). A file
  // that mixes an injectable object with a non-injectable one (page/report/query/xmlport/enum)
  // still refuses outright: dropping only the non-injectable object's mutants isn't implemented.
  describe("a file declaring more than one AL object", () => {
    // A mutant in EACH object — the fixture that actually exercises attribution, not just
    // "two objects, no throw". If either object's mutant were mislabelled with the OTHER
    // object's (type, id), the assertions below would catch it directly.
    const TWO_INJECTABLE_OBJECTS = `table 51050 "First Obj"
{
    fields { field(1; "No."; Code[20]) { } }

    trigger OnInsert()
    begin
        FirstFlag := 1;
    end;
}

codeunit 51051 "Second Obj"
{
    procedure P()
    begin
        SecondFlag := 1;
    end;
}
`;

    function twoInjectableObjectFile(source: string = TWO_INJECTABLE_OBJECTS) {
      const root = wrapRoot(parseAL(source));
      const assigns: ALSyntaxNode[] = [];
      const collect = (node: ALSyntaxNode): void => {
        if (node.kind === ALNodeKind.assignment_statement) assigns.push(node);
        for (const child of node.namedChildren) collect(child);
      };
      collect(root);
      const [firstAssign, secondAssign] = assigns;
      if (firstAssign === undefined || secondAssign === undefined) {
        throw new Error(`fixture expected 2 assignments, found ${assigns.length}`);
      }
      const specs: MutationSpec[] = [firstAssign, secondAssign].map((assign, i) => ({
        operatorName: "op.flip",
        operatorVersion: "1.0.0",
        astNodeId: `${assign.startIndex}`,
        before: assign,
        after: { ...assign, text: `X := ${i + 2};` } as never,
        parentContext: "statement-position",
      }));
      return { path: "Two.Objects.al", source, root, specs };
    }

    type ManifestEntry = {
      objectType: string;
      codeunitId: number;
      codeunitName: string;
      triggerName?: string;
      procedureName: string;
    };

    async function manifestOf(file: ReturnType<typeof twoInjectableObjectFile>) {
      const dir = await mkdtemp(join(tmpdir(), "lethal-r418-"));
      try {
        await writeInstrumentedProject(
          withRunIdentityOrdinals({
            targetDir: dir,
            files: [file],
            selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
            artifactId: "0123456789abcdef0123456789abcdef",
            targetAppId: TARGET_APP_ID,
            operatorTiers: NO_TIERS,
          }),
        );
        const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
          mutants: ManifestEntry[];
        };
        return manifest.mutants;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // R418: an emoji is two UTF-16 units and one code point. The mask used to index a code-point
    // array by UTF-16 offsets, so an emoji in a comment shifted the next comment's blanking and
    // erased the header after it: the second object's mutant was attributed to the first object.
    it("R418: an emoji comment before the second header does not erase it", async () => {
      const source = TWO_INJECTABLE_OBJECTS.replace(
        'codeunit 51051 "Second Obj"',
        '// 😀😀\n/* a */ codeunit 51051 "Second Obj"',
      );
      expect(source).not.toBe(TWO_INJECTABLE_OBJECTS);
      const mutants = await manifestOf(twoInjectableObjectFile(source));
      const codeunitEntry = mutants.find((m) => m.procedureName === "P");
      expect(codeunitEntry).toMatchObject({
        objectType: "codeunit",
        codeunitId: 51051,
        codeunitName: "Second Obj",
      });
    });

    // R418, the header OFFSET: each blanked emoji made the masked text one unit shorter, so a
    // later header's `startIndex` sat N units early against the SOURCE offsets mutants carry. With
    // N >= the gap from the first mutant to the second header, the first object's mutant was
    // attributed to the second object.
    it("R418: an emoji comment in the first object does not move the second header's offset", async () => {
      const N = 40;
      const source = TWO_INJECTABLE_OBJECTS.replace(
        "    trigger OnInsert()",
        `    // ${"😀".repeat(N)}\n    trigger OnInsert()`,
      );
      expect(source).not.toBe(TWO_INJECTABLE_OBJECTS);
      const file = twoInjectableObjectFile(source);
      const firstMutant = file.specs[0];
      if (firstMutant === undefined) throw new Error("fixture has no first mutant");
      // Precondition: the shift (N) must reach past the gap, or this test passes either way.
      // `FirstFlag := 1;\n    end;\n}\n\n` is 28 units today.
      const gap = source.indexOf("codeunit 51051") - firstMutant.before.startIndex;
      expect(gap).toBeLessThan(N);
      const mutants = await manifestOf(file);
      const tableEntry = mutants.find((m) => m.triggerName === "OnInsert");
      expect(tableEntry).toMatchObject({
        objectType: "table",
        codeunitId: 51050,
        codeunitName: "First Obj",
      });
    });

    it("attributes each mutant to its OWN object, not the file's first header", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-two-injectable-objects-"));
      try {
        await writeInstrumentedProject(
          withRunIdentityOrdinals({
            targetDir: dir,
            files: [twoInjectableObjectFile()],
            selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
            artifactId: "0123456789abcdef0123456789abcdef",
            targetAppId: TARGET_APP_ID,
            operatorTiers: NO_TIERS,
          }),
        );

        const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
          mutants: Array<{
            mutantId: string;
            objectType: string;
            codeunitId: number;
            codeunitName: string;
            triggerName?: string;
            procedureName: string;
          }>;
        };
        expect(manifest.mutants).toHaveLength(2);

        const tableEntry = manifest.mutants.find((m) => m.triggerName === "OnInsert");
        const codeunitEntry = manifest.mutants.find((m) => m.procedureName === "P");
        if (tableEntry === undefined || codeunitEntry === undefined) {
          throw new Error("expected one table-trigger entry and one codeunit-procedure entry");
        }
        // The regression this guards: the old "always the first header" rule would have
        // labelled BOTH entries `table 51050 "First Obj"`.
        expect(tableEntry.objectType).toBe("table");
        expect(tableEntry.codeunitId).toBe(51050);
        expect(tableEntry.codeunitName).toBe("First Obj");
        expect(codeunitEntry.objectType).toBe("codeunit");
        expect(codeunitEntry.codeunitId).toBe(51051);
        expect(codeunitEntry.codeunitName).toBe("Second Obj");

        // Selector-var injection (compile.ts) must have anchored a declaration in BOTH objects —
        // the old `findFirst(codeunit) ?? findFirst(table)` rule injected into only one, leaving
        // the other's guard call with no declaration in scope (AL0118).
        const rewritten = await readFile(join(dir, "Two.Objects.al"), "utf8");
        const declarations = rewritten.match(/MutationSelector: Codeunit "Mutation Selector";/g);
        expect(declarations).toHaveLength(2);
        expect(rewritten).toContain(`MutationSelector.Active('${tableEntry.mutantId}')`);
        expect(rewritten).toContain(`MutationSelector.Active('${codeunitEntry.mutantId}')`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    const MIXED_KIND_OBJECTS = `codeunit 51052 "Injectable"
{
    procedure P()
    begin
        X := 1;
    end;
}

page 51053 "Not Injectable"
{
    PageType = Card;
    layout { area(Content) { } }
}
`;

    function mixedKindFile() {
      const root = wrapRoot(parseAL(MIXED_KIND_OBJECTS));
      const assign = findFirst(root, ALNodeKind.assignment_statement);
      if (assign === null) throw new Error("fixture has no assignment to mutate");
      const specs: MutationSpec[] = [
        {
          operatorName: "op.flip",
          operatorVersion: "1.0.0",
          astNodeId: `${assign.startIndex}`,
          before: assign,
          after: { ...assign, text: "X := 2;" } as never,
          parentContext: "statement-position",
        },
      ];
      return { path: "Mixed.Kind.al", source: MIXED_KIND_OBJECTS, root, specs };
    }

    it("still throws for a file mixing an injectable object with a non-injectable one", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-mixed-kind-"));
      try {
        let thrown: unknown;
        try {
          await writeInstrumentedProject(
            withRunIdentityOrdinals({
              targetDir: dir,
              files: [mixedKindFile()],
              selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
              artifactId: "0123456789abcdef0123456789abcdef",
              targetAppId: TARGET_APP_ID,
              operatorTiers: NO_TIERS,
            }),
          );
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(Error);
        const message = thrown instanceof Error ? thrown.message : "";
        expect(message).toContain("Mixed.Kind.al");
        expect(message).toContain("codeunit 51052");
        expect(message).toContain("page 51053");
        // R307: a per-file refusal, typed, naming every object the file declares.
        expect(thrown).toBeInstanceOf(FileRefusedError);
        if (!(thrown instanceof FileRefusedError)) return;
        expect(thrown.file).toBe("Mixed.Kind.al");
        expect(thrown.shape).toBe("object-mix");
        expect(thrown.site).toBe("project.object-mix");
        expect(thrown.objects).toEqual([
          { type: "codeunit", id: 51052, name: "Injectable" },
          { type: "page", id: 51053, name: "Not Injectable" },
        ]);
        expect(thrown.lines).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("refuses BEFORE writing the half-instrumented source into the artifact dir", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-mixed-kind-nowrite-"));
      try {
        await writeInstrumentedProject(
          withRunIdentityOrdinals({
            targetDir: dir,
            files: [mixedKindFile()],
            selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
            artifactId: "0123456789abcdef0123456789abcdef",
            targetAppId: TARGET_APP_ID,
            operatorTiers: NO_TIERS,
          }),
        ).catch(() => {});
        expect(await readdir(dir)).not.toContain("Mixed.Kind.al");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("still accepts an ordinary one-object file", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-one-object-"));
      try {
        const src = `codeunit 51052 "Only" { procedure P() begin X := 1; end; }`;
        const root = wrapRoot(parseAL(src));
        const assign = findFirst(root, ALNodeKind.assignment_statement);
        if (assign === null) throw new Error("no assignment");
        await writeInstrumentedProject(
          withRunIdentityOrdinals({
            targetDir: dir,
            files: [
              {
                path: "Only.Codeunit.al",
                source: src,
                root,
                specs: [
                  {
                    operatorName: "op.flip",
                    operatorVersion: "1.0.0",
                    astNodeId: `${assign.startIndex}`,
                    before: assign,
                    after: { ...assign, text: "X := 2;" } as never,
                    parentContext: "statement-position",
                  },
                ],
              },
            ],
            selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
            artifactId: "0123456789abcdef0123456789abcdef",
            targetAppId: TARGET_APP_ID,
            operatorTiers: NO_TIERS,
          }),
        );
        const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
          mutants: Array<{ objectType: string; codeunitId: number }>;
        };
        expect(manifest.mutants).toHaveLength(1);
        expect(manifest.mutants[0]?.objectType).toBe("codeunit");
        expect(manifest.mutants[0]?.codeunitId).toBe(51052);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // The refusal above counts headers with a regex, so a COMMENTED-OUT object is a false
    // positive that would refuse a perfectly ordinary file. Worse, a commented object above the
    // live one used to win the `matches[0]` race and label every mutant with ITS (type, id) —
    // the silent misattribution the pair key exists to prevent. Both are why the count runs on
    // comment-stripped text.
    it("ignores a block-commented object header instead of refusing the file", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lethal-commented-object-"));
      try {
        const src = [
          "/*",
          'codeunit 51060 "Retired Impl"',
          "{",
          "}",
          "*/",
          'table 51061 "Live Obj"',
          "{",
          '    fields { field(1; "No."; Code[20]) { } }',
          "",
          "    procedure P()",
          "    begin",
          "        X := 1;",
          "    end;",
          "}",
        ].join("\n");
        const root = wrapRoot(parseAL(src));
        const assign = findFirst(root, ALNodeKind.assignment_statement);
        if (assign === null) throw new Error("fixture has no assignment to mutate");
        await writeInstrumentedProject(
          withRunIdentityOrdinals({
            targetDir: dir,
            files: [
              {
                path: "Live.Table.al",
                source: src,
                root,
                specs: [
                  {
                    operatorName: "op.flip",
                    operatorVersion: "1.0.0",
                    astNodeId: `${assign.startIndex}`,
                    before: assign,
                    after: { ...assign, text: "X := 2;" } as never,
                    parentContext: "statement-position",
                  },
                ],
              },
            ],
            selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
            artifactId: "0123456789abcdef0123456789abcdef",
            targetAppId: TARGET_APP_ID,
            operatorTiers: NO_TIERS,
          }),
        );
        const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
          mutants: Array<{ objectType: string; codeunitId: number }>;
        };
        // The LIVE object, not the commented one — this is the assertion that fails if the
        // stripper is removed (the commented `codeunit 51060` matches first).
        expect(manifest.mutants[0]?.objectType).toBe("table");
        expect(manifest.mutants[0]?.codeunitId).toBe(51061);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  // R3/R4: `validateSelectorIds` (id-ranges.ts) needs every AL object a target project already
  // declares, across every file — not just the single header `objectHeaderOf` enforces for a file
  // this tool instruments. `scanDeclaredObjects` is the lenient counterpart used only for that
  // collision scan; it never throws on more than one header.
  describe("scanDeclaredObjects", () => {
    it("finds a single object header", () => {
      const src = 'codeunit 50100 "Some Codeunit"\n{\n}\n';
      expect(scanDeclaredObjects(src)).toEqual([
        { type: "codeunit", id: 50100, name: "Some Codeunit" },
      ]);
    });

    it("finds every header in a file with more than one object (unlike objectHeaderOf)", () => {
      const src = 'codeunit 50100 "First"\n{\n}\ntable 50101 "Second"\n{\n}\n';
      expect(scanDeclaredObjects(src)).toEqual([
        { type: "codeunit", id: 50100, name: "First" },
        { type: "table", id: 50101, name: "Second" },
      ]);
    });

    it("ignores a commented-out object header", () => {
      const src = '// codeunit 50100 "Dead"\ncodeunit 50101 "Live"\n{\n}\n';
      expect(scanDeclaredObjects(src)).toEqual([{ type: "codeunit", id: 50101, name: "Live" }]);
    });

    it("returns an empty array for a file with no object header", () => {
      expect(scanDeclaredObjects("// just a comment\n")).toEqual([]);
    });

    it("R418: finds every header after an emoji in a comment", () => {
      const src =
        'table 51050 "First Obj"\n{\n}\n\n// 😀😀\n/* a */ codeunit 51051 "Second Obj"\n{\n}\n';
      expect(scanDeclaredObjects(src)).toEqual([
        { type: "table", id: 51050, name: "First Obj" },
        { type: "codeunit", id: 51051, name: "Second Obj" },
      ]);
    });

    it("R418: emoji in a string do not leave a commented-out header standing (phantom header)", () => {
      // An emoji in a string used to shift every LATER blank
      // (the mask indexed a code-point array by UTF-16 offsets). With 30 emoji (measured red on
      // 4b7ba6bc) the block comment's blank missed its own `codeunit 51 "Old Impl"` line and
      // erased the real `codeunit 52 B` instead: the scan returned A plus a phantom, without B.
      // The same probe gave the phantom-without-B result for every count from 25 to 40.
      const src = `codeunit 50 A\n{\n    procedure P() begin Msg := '${"😀".repeat(30)}'; end;\n}\n/*\ncodeunit 51 "Old Impl"\n*/\ncodeunit 52 B\n{\n}\n`;
      expect(scanDeclaredObjects(src)).toEqual([
        { type: "codeunit", id: 50, name: "A" },
        { type: "codeunit", id: 52, name: "B" },
      ]);
    });

    it("R418: emoji in a ONE-object file's own header do not leave a commented-out header standing", () => {
      // The emoji need not be in a comment or a string, and the file need not hold two objects:
      // any non-BMP character before a later comment used to shift that comment's blank. Here 35
      // of them sit in the quoted object name (the R-418 run-001 review measured a phantom
      // `codeunit 51` on master's mask with this shape), so the mutants after the comment would
      // have been filed under "Old Impl".
      const name = `Real ${"😀".repeat(35)}`;
      const src = `codeunit 50 "${name}"\n{\n/*\ncodeunit 51 "Old Impl"\n*/\n    procedure P() begin end;\n}\n`;
      expect(scanDeclaredObjects(src)).toEqual([{ type: "codeunit", id: 50, name }]);
    });
  });

  // Boundary case a plain revert of `attributeHeader`'s loop condition cannot reach either
  // direction: `header.startIndex > spec.before.startIndex` breaks the loop, so a mutant sitting
  // at EXACTLY a header's own startIndex is the one input where `>` vs `>=` changes the answer.
  describe("attributeHeader", () => {
    const fakeSpecAt = (startIndex: number): MutationSpec =>
      ({ before: { startIndex } }) as unknown as MutationSpec;

    it("attributes a mutant sitting exactly at a header's startIndex to THAT header, not the previous one", () => {
      const headers: readonly ObjectHeader[] = [
        { type: "table", id: 1, name: "A", startIndex: 0 },
        { type: "codeunit", id: 2, name: "B", startIndex: 100 },
      ];
      const atSecondHeader = attributeHeader(headers, fakeSpecAt(100), "test.al");
      expect(atSecondHeader.id).toBe(2);

      // One offset earlier still belongs to the first (previous) object.
      const justBeforeSecondHeader = attributeHeader(headers, fakeSpecAt(99), "test.al");
      expect(justBeforeSecondHeader.id).toBe(1);
    });

    // R307: a site before every header is a per-file refusal, typed, with the site's lines.
    it("refuses a site before the first header with a typed site-before-header refusal", () => {
      const headers: readonly ObjectHeader[] = [
        { type: "codeunit", id: 2, name: "B", startIndex: 100 },
      ];
      const spec = {
        before: {
          startIndex: 5,
          startPosition: { row: 0, column: 5 },
          endPosition: { row: 1, column: 2 },
        },
      } as unknown as MutationSpec;
      let thrown: unknown;
      try {
        attributeHeader(headers, spec, "src/Early.al");
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(FileRefusedError);
      if (!(thrown instanceof FileRefusedError)) return;
      expect(thrown.message).toContain("sits before this file's first AL object header");
      expect(thrown.file).toBe("src/Early.al");
      expect(thrown.shape).toBe("site-before-header");
      expect(thrown.site).toBe("project.site-before-header");
      expect(thrown.objects).toBeUndefined();
      expect(thrown.lines).toEqual([1, 2]);
    });
  });

  // R307: the header rule finding no header is a per-file refusal, typed.
  describe("objectHeadersOf (through identityEntriesOf)", () => {
    it("refuses a file with no object header with a typed no-header refusal", () => {
      let thrown: unknown;
      try {
        const source = "// only a comment\n";
        const root = wrapRoot(parseAL(source));
        identityEntriesOf({ path: "src/NoHeader.al", source, root }, []);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(FileRefusedError);
      if (!(thrown instanceof FileRefusedError)) return;
      expect(thrown.message).toContain("file has no AL object header");
      expect(thrown.file).toBe("src/NoHeader.al");
      expect(thrown.shape).toBe("no-header");
      expect(thrown.site).toBe("project.no-header");
      expect(thrown.objects).toBeUndefined();
      expect(thrown.lines).toBeUndefined();
    });

    // R1513: every shape compiles with alc 18.1. The mutants of the second object were filed under
    // the first one, or under a "header" that is only text in a string.
    // Two assignments each: a header inside `value` can only take the one after it.
    const cu = (id: number, name: string, value: string) =>
      `codeunit ${id} ${name}\n{\n    procedure P(): Text\n    var\n        X: Text;\n    begin\n        X := ${value};\n        X := 'z';\n        exit(X);\n    end;\n}`;
    const ownersOf = (source: string): string[] => {
      const root = wrapRoot(parseAL(source));
      const specs = findAll(root, ALNodeKind.assignment_statement).map(
        (before) => ({ operatorName: "op.x", operatorVersion: "1.0.0", before }) as MutationSpec,
      );
      return identityEntriesOf({ path: "src/T.al", source, root }, specs).map(
        (e) => e.tuple.split("|")[1] ?? "",
      );
    };
    for (const [what, source] of [
      [
        "a /* in a multi-line string",
        `${cu(50100, "A", "@'a\n/* b\nc'")}\n${cu(50101, "B", "'b'")}`,
      ],
      [
        "a header line in a multi-line string",
        `${cu(50100, "A", "@'a\ncodeunit 50109 C\n'")}\n${cu(50101, "B", "'b'")}`,
      ],
      [
        "a second object on the line of the first one's }",
        `${cu(50100, "A", "'a'")} ${cu(50101, "B", "'b'")}`,
      ],
    ] as const) {
      it(`gives each mutant to its own object: ${what}`, () => {
        expect(ownersOf(source)).toEqual(["A", "A", "B", "B"]);
      });
    }

    it("gives each mutant to its own object: an unquoted non-ASCII name, and a third object", () => {
      const source = `${cu(50100, "A", "'a'")}\n${cu(50101, "Østlig", "'b'")}\n${cu(50102, '"C"', "'c'")}\n`;
      expect(ownersOf(source)).toEqual(["A", "A", "Østlig", "Østlig", "C", "C"]);
    });

    it("reads an unquoted name with a later non-ASCII letter whole", () => {
      const source = `${cu(50100, "Møller", "'a'")}\n${cu(50101, "Mærsk", "'b'")}\n`;
      expect(ownersOf(source)).toEqual(["Møller", "Møller", "Mærsk", "Mærsk"]);
    });

    it("adds the tree's missed object with its kind and id, and does not double a found one", () => {
      const source = `/* x */ codeunit 50100 A\n{\n} table 50101 "B b"\n{\n}\n`;
      const all = objectHeadersOf(source, "src/T.al", wrapRoot(parseAL(source)));
      expect(all.map((h) => [h.type, h.id, h.name])).toEqual([
        ["codeunit", 50100, "A"],
        ["table", 50101, "B b"],
      ]);
    });

    // R1054: alc accepts a quoted name glued to the id; a bare name still needs a space.
    it("lists an object whose quoted name is glued to its id, and not a glued bare name", () => {
      const glued = objectHeadersOf('codeunit 50100"Glued Name"\n{\n}\n', "src/G.al");
      expect(glued.map((h) => [h.type, h.id, h.name])).toEqual([["codeunit", 50100, "Glued Name"]]);
      expect(() => objectHeadersOf("codeunit 50100Bare\n{\n}\n", "src/B.al")).toThrow(
        /no AL object header/,
      );
    });
  });
});

/**
 * R193. The ordinal is the sixth identity component, and it is taken from SOURCE order so that a
 * run's report order (which R166 rightly refused to key on) cannot move it.
 */
describe("assignIdentityOrdinals (R193)", () => {
  const base = {
    file: "src/A.Codeunit.al",
    endIndex: 0,
    startLine: 1,
    operatorName: "lethal.flip-boolean-literal",
    operatorVersion: "1.0.0",
    astHash: "same",
    objectType: "codeunit",
    codeunitId: 1,
    codeunitName: "A",
    procedureName: "P",
    originalText: "true",
    mutatedText: "false",
  };
  const at = (mutantId: string, startIndex: number, over: Record<string, unknown> = {}) =>
    ({ ...base, mutantId, startIndex, ...over }) as Parameters<
      typeof assignIdentityOrdinals
    >[0][number];

  it("numbers twins in source order and leaves a singleton at 0", () => {
    const out = assignIdentityOrdinals([
      at("M0002", 200),
      at("M0001", 100),
      at("M0003", 300, { astHash: "other" }),
    ]);
    const byId = new Map(out.map((m) => [m.mutantId, m.identityOrdinal]));
    expect(byId.get("M0001")).toBe(0);
    expect(byId.get("M0002")).toBe(1);
    expect(byId.get("M0003")).toBe(0); // no twin: the key is unchanged from before R193
  });

  it("is independent of input order, because it is source order", () => {
    const a = assignIdentityOrdinals([at("M0001", 100), at("M0002", 200)]);
    const b = assignIdentityOrdinals([at("M0002", 200), at("M0001", 100)]);
    const pick = (xs: typeof a) => new Map(xs.map((m) => [m.mutantId, m.identityOrdinal]));
    expect(pick(a)).toEqual(pick(b));
    // And the returned array keeps the caller's order: it numbers, it does not sort.
    expect(b.map((m) => m.mutantId)).toEqual(["M0002", "M0001"]);
  });

  it("scopes twins to their procedure, operator and object, never across them", () => {
    const out = assignIdentityOrdinals([
      at("M0001", 100),
      at("M0002", 200, { procedureName: "Q" }),
      at("M0003", 300, { operatorName: "lethal.remove-not" }),
      at("M0004", 400, { codeunitName: "B" }),
      at("M0005", 500),
    ]);
    const byId = new Map(out.map((m) => [m.mutantId, m.identityOrdinal]));
    expect([...byId.values()]).toEqual([0, 0, 0, 0, 1]);
  });

  it("a trigger mutant's scope is its trigger name, as identityKeyOf reads it", () => {
    const out = assignIdentityOrdinals([
      at("M0001", 100, { procedureName: "", triggerName: "OnInsert" }),
      at("M0002", 200, { procedureName: "", triggerName: "OnInsert" }),
      at("M0003", 300, { procedureName: "", triggerName: "OnModify" }),
    ]);
    expect(out.map((m) => m.identityOrdinal)).toEqual([0, 1, 0]);
    expect(identityTupleOf(out[0] as never)).toContain("|OnInsert|");
  });
});

describe("GH-24: the manifest records each mutant's reach grain", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("a manifest entry carries the grain reachGrainOf returned", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-grain-"));
    try {
      const src = `codeunit 51907 "G" { procedure P(A: Boolean) var X: Integer; begin if A then Foo(); X := 1; end; local procedure Foo() begin end; }`;
      const root = wrapRoot(parseAL(src));
      const nodes: ALSyntaxNode[] = [];
      visit(root, (n) => {
        nodes.push(n);
      });
      const call = nodes.find((n) => n.kind === ALNodeKind.procedure_call);
      const assign = nodes.find((n) => n.kind === ALNodeKind.assignment_statement);
      if (call === undefined || assign === undefined) throw new Error("fixture shape");
      const mk = (before: ALSyntaxNode, after: string, operatorName: string): MutationSpec => ({
        operatorName,
        operatorVersion: "1.0.0",
        astNodeId: `${before.startIndex}`,
        before,
        after: { ...before, text: after } as never,
        parentContext: "statement-position",
      });
      const specs = [mk(call, "", "op.void"), mk(assign, "X := 2", "op.flip")];
      await writeInstrumentedProject(
        withRunIdentityOrdinals({
          targetDir: dir,
          files: [{ path: "G.Codeunit.al", source: src, root, specs }],
          selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
          artifactId: "0123456789abcdef0123456789abcdef",
          targetAppId: TARGET_APP_ID,
          operatorTiers: NO_TIERS,
        }),
      );
      const expected = new Map<string, string>();
      const ided = assignMutantIds(new Map([["G.Codeunit.al", specs]])).get("G.Codeunit.al") ?? [];
      for (const c of buildComponents(ided)) {
        for (const m of c.members) expected.set(m.mutantId, reachGrainOf(m, c.root, src));
      }
      // Both grains occur, so a manifest that wrote one constant for every entry fails here.
      expect([...expected.values()].sort()).toEqual(["enclosing", "statement"]);

      const manifest = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8"));
      const written = new Map<string, string>(
        manifest.mutants.map((m: { mutantId: string; reachGrain: string }) => [
          m.mutantId,
          m.reachGrain,
        ]),
      );
      expect(written).toEqual(expected);
      const out = await readFile(join(dir, "G.Codeunit.al"), "utf8");
      for (const [id, grain] of expected) {
        expect(out.includes(REACH_MARKER(id))).toBe(grain === "statement");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// C02-09: two procedures, one mutant in each, so the writer sees two distinct gap blocks.
function twoProcedureInput(
  src = `codeunit 51950 "Two" { procedure A() begin X := 1; end; procedure B() begin Y := 2; end; }`,
  assignments = 2,
): WriteInput {
  const root = wrapRoot(parseAL(src));
  const specs: MutationSpec[] = findAll(root, ALNodeKind.assignment_statement).map((a) => ({
    operatorName: "op.flip",
    operatorVersion: "1.0.0",
    astNodeId: `${a.startIndex}`,
    before: a,
    after: { ...a, text: "Z := 0" } as never,
    parentContext: "statement-position",
  }));
  if (specs.length !== assignments)
    throw new Error(`fixture shape: expected ${assignments} assignments`);
  const files = [{ path: "Two.Codeunit.al", source: src, root, specs }];
  return {
    targetDir: mkdtempSync(join(tmpdir(), "lethal-gapcollide-")),
    files,
    identityOrdinals: runIdentityOrdinals(files, NO_TIERS),
    selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
    artifactId: "0123456789abcdef0123456789abcdef",
    targetAppId: TARGET_APP_ID,
    operatorTiers: NO_TIERS,
  };
}

// R734: the clean set is redeployed after a compile failure with the ids it was first given.
describe("writeInstrumentedProject fixedIds (R734)", () => {
  beforeAll(async () => {
    await initParser();
  });

  const idsByStart = async (input: WriteInput): Promise<Map<number, string>> => {
    await writeInstrumentedProject(input);
    const manifest = JSON.parse(
      await readFile(join(input.targetDir, "mutant-manifest.json"), "utf8"),
    ) as { mutants: { mutantId: string; startIndex: number }[] };
    return new Map(manifest.mutants.map((m) => [m.startIndex, m.mutantId]));
  };

  it("a narrowed write keeps the ids of the full write; a spec with no fixed id is refused", async () => {
    const full = twoProcedureInput();
    const narrowed = twoProcedureInput();
    try {
      const original = await idsByStart(full);
      const [file] = narrowed.files;
      if (file === undefined) throw new Error("fixture shape");
      const second = file.specs[1];
      if (second === undefined) throw new Error("fixture shape");
      const key = identitySiteKey(
        file.path,
        second.before.startIndex,
        second.before.endIndex,
        second.operatorName,
      );
      expect(original.get(second.before.startIndex)).toBe("M0002");
      const onlySecond = { ...narrowed, files: [{ ...file, specs: [second] }] };
      const kept = await idsByStart({ ...onlySecond, fixedIds: new Map([[key, "M0002"]]) });
      // Without fixedIds the lone spec would be renumbered M0001: the bug this option closes.
      expect([...kept.values()]).toEqual(["M0002"]);
      await expect(
        writeInstrumentedProject({ ...onlySecond, fixedIds: new Map() }),
      ).rejects.toThrow(/no fixed id/);
    } finally {
      await rm(full.targetDir, { recursive: true, force: true });
      await rm(narrowed.targetDir, { recursive: true, force: true });
    }
  });
});

describe("writeInstrumentedProject fixedIds, one id twice (R734)", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("two specs given one fixed id are refused, never written as two mutants of one id", async () => {
    const input = twoProcedureInput();
    try {
      const [file] = input.files;
      if (file === undefined) throw new Error("fixture shape");
      const fixedIds = new Map(
        file.specs.map((s) => [
          identitySiteKey(file.path, s.before.startIndex, s.before.endIndex, s.operatorName),
          "M0001",
        ]),
      );
      await expect(writeInstrumentedProject({ ...input, fixedIds })).rejects.toThrow(/used twice/);
    } finally {
      await rm(input.targetDir, { recursive: true, force: true });
    }
  });
});

describe("gap ids (C02-09)", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("gapIdOf is G plus 12 hex, deterministic, and blind to path separators", () => {
    const a = gapIdOf("src\\Logic.Codeunit.al", 100, 200, "begin X := 1; end");
    expect(a).toMatch(/^G[0-9a-f]{12}$/);
    expect(gapIdOf("src/Logic.Codeunit.al", 100, 200, "begin X := 1; end")).toBe(a);
    expect(gapIdOf("src/Logic.Codeunit.al", 101, 200, "begin X := 1; end")).not.toBe(a);
    expect(gapIdOf("src/Other.Codeunit.al", 100, 200, "begin X := 1; end")).not.toBe(a);
  });

  it("an edit to the block's text gives a new id even when its offsets are unchanged (owner, Q1)", () => {
    // Same length, same position, one character different: the review's stale-id case.
    const before = gapIdOf("src/A.al", 100, 117, "begin X := 1; end");
    expect(gapIdOf("src/A.al", 100, 117, "begin X := 2; end")).not.toBe(before);
  });

  it("R276: a CRLF and an LF checkout of the same source give the same gap ids", async () => {
    const lf = [
      'codeunit 51950 "Two"',
      "{",
      "    procedure A()",
      "    begin",
      "        X := 1;",
      "    end;",
      "",
      "    procedure B()",
      "    begin",
      "        Y := 2;",
      "    end;",
      "}",
    ].join("\n");
    const idsOf = async (src: string): Promise<string[]> => {
      const input = twoProcedureInput(src);
      try {
        await writeInstrumentedProject(input);
        const manifest = JSON.parse(
          await readFile(join(input.targetDir, "mutant-manifest.json"), "utf8"),
        ) as { mutants: { gapId: string }[] };
        return manifest.mutants.map((m) => m.gapId);
      } finally {
        await rm(input.targetDir, { recursive: true, force: true });
      }
    };
    const fromLf = await idsOf(lf);
    expect(new Set(fromLf).size).toBe(2);
    expect(await idsOf(lf.replaceAll("\n", "\r\n"))).toEqual(fromLf);
  });

  describe("R1509: two equal blocks on one line", () => {
    const oneLine = (body: string): string =>
      `codeunit 51950 "Two"\n{\n    procedure A()\n    begin\n        ${body}\n    end;\n}`;
    // The gap ids of the assignments `keep` picks, by start offset, written by the real writer.
    const idsOf = async (
      src: string,
      keep = [0, 1],
      assignments = 2,
    ): Promise<(string | undefined)[]> => {
      const input = twoProcedureInput(src, assignments);
      try {
        const [file] = input.files;
        if (file === undefined) throw new Error("fixture shape");
        const specs = file.specs.filter((_, i) => keep.includes(i));
        await writeInstrumentedProject({ ...input, files: [{ ...file, specs }] });
        const manifest = JSON.parse(
          await readFile(join(input.targetDir, "mutant-manifest.json"), "utf8"),
        ) as { mutants: { gapId: string; startIndex: number }[] };
        return specs.map(
          (s) => manifest.mutants.find((m) => m.startIndex === s.before.startIndex)?.gapId,
        );
      } finally {
        await rm(input.targetDir, { recursive: true, force: true });
      }
    };
    const twins: Readonly<Record<string, string>> = {
      "if/else": oneLine("if A = 5 then X := 2 else X := 2;"),
      "case arms": oneLine("case A of 1: X := 2; 2: X := 2; end;"),
      "two procedures": `codeunit 51950 "Two" { procedure A() begin X := 1; end; procedure B() begin X := 1; end; }`,
    };

    for (const [name, src] of Object.entries(twins)) {
      it(`${name}: two ids, the same in a CRLF copy and in a write of the second block alone`, async () => {
        const [first, second] = await idsOf(src);
        expect(first).toMatch(/^G[0-9a-f]{12}$/);
        expect(second).toMatch(/^G[0-9a-f]{12}$/);
        expect(second).not.toBe(first);
        expect(await idsOf(src.replaceAll("\n", "\r\n"))).toEqual([first, second]);
        expect(await idsOf(src, [1])).toEqual([second]);
        expect(await idsOf(src, [0])).toEqual([first]);
      });
    }

    it("the first block keeps the id it had, and equal text that is no block does not count", async () => {
      const src = twins["if/else"] ?? "";
      expect((await idsOf(src))[0]).toBe(gapIdOf("Two.Codeunit.al", 5, 5, "X := 2"));
      // An equal block on an earlier line counts for nothing: the twins below it are 0 and 1.
      const above = oneLine("if B then X := 2;\n        if A = 5 then X := 2 else X := 2;");
      const [line5, line6, line6Twin] = await idsOf(above, [0, 1, 2], 3);
      expect(line5).toBe(gapIdOf("Two.Codeunit.al", 5, 5, "X := 2"));
      expect(line6).toBe(gapIdOf("Two.Codeunit.al", 6, 6, "X := 2"));
      expect(line6Twin).toBe(gapIdOf("Two.Codeunit.al", 6, 6, "X := 2", 1));
      // The first statement has the block's text on its line, but it belongs to the procedure's body.
      const [, afterStatement] = await idsOf(oneLine("X := 2; if A = 5 then X := 2;"));
      expect(afterStatement).toBe(gapIdOf("Two.Codeunit.al", 5, 5, "X := 2"));
    });
  });

  it("the WRITER refuses two blocks that hash to one id, never merges them", async () => {
    // Integration test of the call site, not of a helper: writeInstrumentedProject over a source
    // with two procedures, through the gapIdOf seam returning one constant id for every block.
    const input = twoProcedureInput();
    try {
      await expect(
        writeInstrumentedProject({ ...input, gapIdOf: () => "G000000000000" }),
      ).rejects.toThrow(/two blocks share gap id G000000000000/);
    } finally {
      await rm(input.targetDir, { recursive: true, force: true });
    }
  });
});

// R1049: a member's own `[NonDebuggable]` is read from the parse (its attribute run).
describe("isNonDebuggable (R1049)", () => {
  beforeAll(async () => {
    await initParser();
  });

  const SRC = `codeunit 51960 "ND"
{
    [NonDebuggable]
    procedure Secret()
    begin
        X := 1;
    end;

    [Obsolete('x', '1.0')]
    [NonDebuggable]
    procedure Both()
    begin
        X := 2;
    end;

    [Obsolete('x', '1.0')]
    procedure OtherOnly()
    begin
        X := 3;
    end;

    procedure Plain()
    var
        [NonDebuggable]
        Key: Text;
    begin
        X := 4;
    end;
}
`;
  const flagsByName = () => {
    const root = wrapRoot(parseAL(SRC));
    const out: Record<string, boolean> = {};
    for (const p of findAll(root, ALNodeKind.procedure)) {
      const name = procedureLikeNameNode(p)?.text;
      // The `procedure` keyword token is a node of the same kind, with no name.
      if (name !== undefined) out[name] = isNonDebuggable(p);
    }
    return out;
  };

  it("reads the attribute from the member's own run only", () => {
    expect(flagsByName()).toEqual({
      Secret: true,
      Both: true,
      OtherOnly: false,
      Plain: false,
    });
  });

  it("writes nonDebuggable on the manifest entry of a mutant inside such a member, and only there", async () => {
    const input = twoProcedureInput(
      'codeunit 51961 "ND2"\n{\n[NonDebuggable]\nprocedure A()\nbegin\nX := 1;\nend;\nprocedure B()\nbegin\nY := 2;\nend;\n}\n',
    );
    try {
      await writeInstrumentedProject(input);
      const manifest = JSON.parse(
        await readFile(join(input.targetDir, "mutant-manifest.json"), "utf8"),
      ) as { mutants: { procedureName: string; nonDebuggable?: boolean }[] };
      expect(manifest.mutants.map((m) => [m.procedureName, m.nonDebuggable])).toEqual([
        ["A", true],
        ["B", undefined],
      ]);
    } finally {
      await rm(input.targetDir, { recursive: true, force: true });
    }
  });
});
