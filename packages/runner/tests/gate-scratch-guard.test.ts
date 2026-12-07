/**
 * R1370 (PR-721): every BC itest keeps its scratch root on failure through the shared helper (`itest/gate-scratch.ts`).
 * Read by parse (the TypeScript AST), never by a line grep:
 * - the root comes from `gateRoot(...)`, and no `mkdtemp(...)` is made under `tmpdir()` by hand;
 * - no `rm`/`rmSync` takes a root (only `finishGateRoot` may remove it, and only on a pass);
 * - `finishGateRoot(<root>, ...)` is called for every root.
 * A BC itest is one that reads a fixture's BC config (`readFixtureConfig(`): the 15 of R1370 plus bcdev-prune. It is
 * out-of-use.test's set (`itestConfigPath(`) plus envtool, which names its own config file.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";

const ITEST = join(import.meta.dir, "..", "itest");

const calleeName = (c: ts.CallExpression): string | undefined =>
  ts.isIdentifier(c.expression)
    ? c.expression.text
    : ts.isPropertyAccessExpression(c.expression)
      ? c.expression.name.text
      : undefined;

const unwrapAwait = (e: ts.Expression): ts.Expression =>
  ts.isAwaitExpression(e)
    ? unwrapAwait(e.expression)
    : ts.isParenthesizedExpression(e)
      ? unwrapAwait(e.expression)
      : // A replayable gate's `REPLAY_ROOT ?? (await gateRoot(...))`: the live root is the right side.
        ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ? unwrapAwait(e.right)
        : e;

const mentionsTmpdir = (n: ts.Node): boolean =>
  (ts.isCallExpression(n) && calleeName(n) === "tmpdir") ||
  (ts.forEachChild(n, (c) => mentionsTmpdir(c) || undefined) ?? false);

/** The problems in one itest's source, `[]` when it follows the rules; the red-check tests below call it directly. */
function scratchProblems(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const roots = new Set<string>();
  const calls: ts.CallExpression[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      const init = unwrapAwait(n.initializer);
      if (ts.isCallExpression(init) && calleeName(init) === "gateRoot") roots.add(n.name.text);
    }
    if (ts.isCallExpression(n)) calls.push(n);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  const problems: string[] = [];
  if (roots.size === 0) problems.push(`${file}: no root from gateRoot(...)`);
  for (const c of calls) {
    const name = calleeName(c);
    const first = c.arguments[0];
    if (
      name === "finishGateRoot" &&
      c.arguments[1] !== undefined &&
      c.arguments[1].kind === ts.SyntaxKind.TrueKeyword
    )
      problems.push(`${file}: finishGateRoot with a literal true removes the root on every run`);
    if (
      (name === "mkdtemp" || name === "mkdtempSync") &&
      first !== undefined &&
      mentionsTmpdir(first)
    )
      problems.push(`${file}: a root made by hand with mkdtemp under tmpdir()`);
    if (
      (name === "rm" || name === "rmSync") &&
      first !== undefined &&
      ts.isIdentifier(first) &&
      roots.has(first.text)
    )
      problems.push(`${file}: removes its root ${first.text} by hand`);
  }
  for (const r of roots) {
    const finished = calls.some(
      (c) =>
        calleeName(c) === "finishGateRoot" &&
        c.arguments[0] !== undefined &&
        ts.isIdentifier(c.arguments[0]) &&
        c.arguments[0].text === r,
    );
    if (!finished) problems.push(`${file}: root ${r} never reaches finishGateRoot`);
  }
  return problems;
}

const bcItests = readdirSync(ITEST)
  .filter((f) => f.endsWith(".itest.ts"))
  .filter((f) => /readFixtureConfig\(/.test(readFileSync(join(ITEST, f), "utf8")))
  .sort();

describe("R1370: every BC itest keeps its scratch root on failure through gate-scratch", () => {
  test("the set is R1370's 15 BC gates plus bcdev-prune", () => {
    expect(bcItests.length).toBeGreaterThanOrEqual(16);
    expect(bcItests).toContain("envtool.itest.ts");
  });

  test("each follows the rules", () => {
    const problems = bcItests.flatMap((f) =>
      scratchProblems(f, readFileSync(join(ITEST, f), "utf8")),
    );
    expect(problems).toEqual([]);
  });
});

describe("the guard turns red on each way of getting it wrong", () => {
  const good = `const root = await gateRoot("g");\ntry { run(root); } finally { await finishGateRoot(root, passed, "g"); }`;

  test("a gate that follows the rules has no problem", () => {
    expect(scratchProblems("g.itest.ts", good)).toEqual([]);
  });

  test("a replayable gate's `REPLAY ?? gateRoot(...)` root counts, and is still held to the rules", () => {
    const replay = `const root = REPLAY_ROOT ?? (await gateRoot("g"));\ntry { run(root); } finally { if (REPLAY_ROOT === undefined) await finishGateRoot(root, passed, "g", "cmd"); }`;
    expect(scratchProblems("g.itest.ts", replay)).toEqual([]);
    expect(
      scratchProblems("g.itest.ts", `${replay}\nawait rm(root, { recursive: true });`),
    ).toEqual(["g.itest.ts: removes its root root by hand"]);
  });

  test("removing the root by hand is refused (the orchestrator's red check)", () => {
    const byHand = `${good}\nawait rm(root, { recursive: true, force: true });`;
    expect(scratchProblems("g.itest.ts", byHand)).toEqual([
      "g.itest.ts: removes its root root by hand",
    ]);
    expect(
      scratchProblems("g.itest.ts", `${good}\nrmSync(root, { recursive: true });`),
    ).toHaveLength(1);
  });

  test("a root made by hand under tmpdir() is refused", () => {
    const byHand = `const root = await mkdtemp(join(tmpdir(), "lethal-g-"));\nawait finishGateRoot(root, passed, "g");`;
    expect(scratchProblems("g.itest.ts", byHand)).toEqual([
      "g.itest.ts: no root from gateRoot(...)",
      "g.itest.ts: a root made by hand with mkdtemp under tmpdir()",
    ]);
  });

  test("finishGateRoot with a literal true, and mkdtempSync under tmpdir(), are refused", () => {
    expect(
      scratchProblems(
        "g.itest.ts",
        `const root = await gateRoot("g");\nawait finishGateRoot(root, true, "g");`,
      ),
    ).toEqual(["g.itest.ts: finishGateRoot with a literal true removes the root on every run"]);
    expect(
      scratchProblems("g.itest.ts", `${good}\nconst t = mkdtempSync(join(tmpdir(), "x-"));`),
    ).toEqual(["g.itest.ts: a root made by hand with mkdtemp under tmpdir()"]);
  });

  test("a root that never reaches finishGateRoot is refused", () => {
    expect(scratchProblems("g.itest.ts", `const root = await gateRoot("g");\nrun(root);`)).toEqual([
      "g.itest.ts: root root never reaches finishGateRoot",
    ]);
  });

  test("a sub-directory under the root, and removing it, are fine", () => {
    const sub = `${good}\nconst a = await mkdtemp(join(root, "store-a-"));\nawait rm(a, { recursive: true });`;
    expect(scratchProblems("g.itest.ts", sub)).toEqual([]);
  });
});
