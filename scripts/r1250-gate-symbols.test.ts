/**
 * R1250 (PR-509): the update gate prepares a gate worktree's fixture `.alpackages` with that worktree's OWN
 * `prepareFixtureSymbols` (its commit's tar, sha256 and folders), never this script's. A temp worktree stands in for an
 * older commit: its `packages/runner/itest/fixture-symbols.ts` is a stub with its own pin. Nothing here reads or writes
 * the real tars or /coord.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareWorktreeSymbols, runToLog } from "./al-runner-v3-update";

const OWN = "a".repeat(64); // the stub commit's pin
const OTHER = "b".repeat(64); // another tar's sha (as master's 431354.. was for 73fdb1fc5)
const FOLDER = "fixtures/stub-tests/.alpackages";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A worktree whose own fixture-symbols.ts pins OWN and runs `body` as its prepareFixtureSymbols. */
function worktree(body: string): string {
  const w = mkdtempSync(join(tmpdir(), "r1250-"));
  dirs.push(w);
  mkdirSync(join(w, "packages", "runner", "itest"), { recursive: true });
  writeFileSync(
    join(w, "packages", "runner", "itest", "fixture-symbols.ts"),
    `import { existsSync, mkdirSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const FIXTURE_SYMBOLS_TAR_SHA256 = "${OWN}";\nexport const GATE_ALPACKAGES = ["${FOLDER}"];\nexport const SYMBOLS_MARKER = ".fixture-symbols.sha256";\nexport async function prepareFixtureSymbols(s: { worktree: string }): Promise<string> {\n${body}\n}\n`,
  );
  return w;
}

/** The stub's prepare: refuses another tar's marker (as the real one does), else extracts and marks with OWN. */
const REAL_LIKE = `
  const mk = join(s.worktree, ".fixture-symbols.sha256");
  if (existsSync(join(s.worktree, "${FOLDER}")) && existsSync(mk)) throw new Error("the marker names another tar");
  mkdirSync(join(s.worktree, "${FOLDER}"), { recursive: true });
  writeFileSync(join(s.worktree, "${FOLDER}", "own.app"), "own");
  writeFileSync(mk, "${OWN}\\n");
  return "extracted";`;

/** Folders and a marker left by ANOTHER tar (a checkout from a commit with another pin). */
function leftByOtherTar(w: string): void {
  mkdirSync(join(w, FOLDER), { recursive: true });
  writeFileSync(join(w, FOLDER, "other.app"), "other");
  writeFileSync(join(w, ".fixture-symbols.sha256"), `${OTHER}\n`);
}

describe("R1250: the gate worktree prepares its own fixture symbols", () => {
  // Red: prepare with this script's own prepareFixtureSymbols (the old runGate): it never runs the worktree's code, so
  // the marker is not the worktree's pin (and the real one refuses an empty worktree with no tar).
  test("a worktree whose pin differs from the script's gets its own commit's preparation and marker", async () => {
    const w = worktree(REAL_LIKE);
    expect(await prepareWorktreeSymbols(runToLog, w)).toBe("extracted");
    expect(readFileSync(join(w, ".fixture-symbols.sha256"), "utf8").trim()).toBe(OWN);
  });

  // Red: drop the clearing: the stub's prepare refuses "the marker names another tar", as the real one does.
  test("folders another tar left (a reused worktree moved by checkout) are cleared, then filled from its own tar", async () => {
    const w = worktree(REAL_LIKE);
    leftByOtherTar(w);
    expect(await prepareWorktreeSymbols(runToLog, w)).toBe(`extracted after clearing ${OTHER}`);
    expect(existsSync(join(w, FOLDER, "other.app"))).toBe(false);
    expect(readFileSync(join(w, FOLDER, "own.app"), "utf8")).toBe("own");
    expect(readFileSync(join(w, ".fixture-symbols.sha256"), "utf8").trim()).toBe(OWN);
  });

  // Red: clear whenever a marker exists: the worktree's own verified folders would be removed.
  test("folders of the commit's own tar are kept as they are", async () => {
    const w = worktree(`return "verified";`);
    mkdirSync(join(w, FOLDER), { recursive: true });
    writeFileSync(join(w, FOLDER, "own.app"), "own");
    writeFileSync(join(w, ".fixture-symbols.sha256"), `${OWN}\n`);
    expect(await prepareWorktreeSymbols(runToLog, w)).toBe("verified");
    expect(readFileSync(join(w, FOLDER, "own.app"), "utf8")).toBe("own");
  });

  // Red: check only whether the leaf `.alpackages` is a link (r2's guard): the recursive remove goes through the linked
  // parent and deletes the other checkout's real folder.
  test("a linked parent folder is never cleared through: the folder outside the worktree is kept", async () => {
    const w = worktree(`throw new Error("al-runner-v3-gate-alpackages-symlink: refused");`);
    const outside = mkdtempSync(join(tmpdir(), "r1250-outside-"));
    dirs.push(outside);
    mkdirSync(join(outside, ".alpackages"), { recursive: true });
    writeFileSync(join(outside, ".alpackages", "keep.app"), "keep");
    mkdirSync(join(w, "fixtures"), { recursive: true });
    symlinkSync(outside, join(w, "fixtures", "stub-tests")); // the PARENT is the link; .alpackages is real, outside
    writeFileSync(join(w, ".fixture-symbols.sha256"), `${OTHER}\n`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /R1250: the gate worktree's own prepareFixtureSymbols refused .*symlink: refused/,
    );
    expect(readFileSync(join(outside, ".alpackages", "keep.app"), "utf8")).toBe("keep");
    expect(existsSync(join(w, ".fixture-symbols.sha256"))).toBe(true);
  });

  // Red: drop the `fixtures/` and `..` test: a commit's list entry outside fixtures/ is removed.
  test("a folder list entry outside fixtures/ (or with ..) clears nothing", async () => {
    const w = worktree(`throw new Error("refused: unexpected list");`);
    const src = join(w, "packages", "runner", "itest", "fixture-symbols.ts");
    writeFileSync(
      src,
      readFileSync(src, "utf8").replace(`["${FOLDER}"]`, `["${FOLDER}", "packages/keep"]`),
    );
    mkdirSync(join(w, "packages", "keep"), { recursive: true });
    writeFileSync(join(w, "packages", "keep", "x"), "x");
    leftByOtherTar(w);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(/unexpected list/);
    expect(existsSync(join(w, "packages", "keep", "x"))).toBe(true);
    expect(existsSync(join(w, FOLDER, "other.app"))).toBe(true);
  });

  // Red: let the refusal go to stderr only: runToLog keeps its last 400 characters, so a long message loses its name.
  test("the worktree's own refusal comes back whole and named, however long (so infra-fail before any leg)", async () => {
    const long = `al-runner-v3-gate-symbols-unverified: ${"x".repeat(900)} its own refusal`;
    const w = worktree(`throw new Error(${JSON.stringify(long)});`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /R1250: the gate worktree's own prepareFixtureSymbols refused in .*: al-runner-v3-gate-symbols-unverified: x+ its own refusal/,
    );
  });

  // Red: replace only \n in the eval: the outcome regex stops at the \r and the tail is cut.
  test("a refusal with \\r\\n line breaks comes back whole", async () => {
    const w = worktree(`throw new Error("line1\\nline2\\r\\nline3 end");`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /refused in .*: line1 line2 line3 end$/,
    );
  });

  // Red: accept any fixtures/ path: `fixtures/./<x>` normalises to a folder that is not a .alpackages copy.
  test("a list entry not of the form fixtures/<name>/.alpackages clears nothing", async () => {
    const w = worktree(`throw new Error("refused: odd list");`);
    const src = join(w, "packages", "runner", "itest", "fixture-symbols.ts");
    writeFileSync(
      src,
      readFileSync(src, "utf8").replace(`["${FOLDER}"]`, `["${FOLDER}", "fixtures/./stub-tests"]`),
    );
    leftByOtherTar(w);
    writeFileSync(join(w, "fixtures", "stub-tests", "tracked.al"), "tracked");
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(/odd list/);
    expect(existsSync(join(w, "fixtures", "stub-tests", "tracked.al"))).toBe(true);
  });

  test("a commit with no fixture-symbols.ts (before R614) fails by name", async () => {
    const w = worktree(`return "extracted";`);
    rmSync(join(w, "packages"), { recursive: true, force: true });
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /R1250: the gate worktree's own prepareFixtureSymbols failed .*R614 or later/,
    );
  });

  test("an answer with no outcome line is refused by name, never taken as prepared", async () => {
    const w = worktree(`return "something else";`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(/R1250: .*no outcome line/);
  });

  test("it runs in the worktree, and passes no environment of its own", async () => {
    const seen: { argv?: string[]; env?: Record<string, string>; cwd?: string } = {};
    const out = await prepareWorktreeSymbols(async (argv, env, cwd) => {
      seen.argv = argv;
      if (env !== undefined) seen.env = env;
      if (cwd !== undefined) seen.cwd = cwd;
      return "noise\nR1250-prepared verified\n";
    }, "/w");
    expect(out).toBe("verified");
    expect(seen.cwd).toBe("/w");
    expect(seen.env).toEqual({});
    expect(seen.argv?.slice(0, 2)).toEqual(["bun", "--eval"]);
  });
});
