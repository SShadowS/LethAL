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

  // Red: drop the link check: the linked folder is removed (and through a link a recursive remove can reach outside).
  test("a linked folder is never cleared: it is left for the prepare's own refusal (R787)", async () => {
    const w = worktree(`throw new Error("al-runner-v3-gate-alpackages-symlink: refused");`);
    const outside = mkdtempSync(join(tmpdir(), "r1250-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "keep.app"), "keep");
    mkdirSync(join(w, "fixtures", "stub-tests"), { recursive: true });
    symlinkSync(outside, join(w, FOLDER));
    writeFileSync(join(w, ".fixture-symbols.sha256"), `${OTHER}\n`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /R1250: [\s\S]*symlink: refused/,
    );
    expect(readFileSync(join(outside, "keep.app"), "utf8")).toBe("keep");
    expect(existsSync(join(w, ".fixture-symbols.sha256"))).toBe(true);
  });

  test("the worktree's own refusal stops the gate, named (a throw, so infra-fail before any leg)", async () => {
    const w = worktree(`throw new Error("al-runner-v3-gate-symbols-unverified: its own refusal");`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(
      /R1250: the gate worktree's own prepareFixtureSymbols failed [\s\S]*its own refusal/,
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
