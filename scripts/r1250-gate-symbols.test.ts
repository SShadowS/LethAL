/**
 * R1250 (PR-509): the update gate prepares a gate worktree's fixture `.alpackages` with that worktree's OWN
 * `prepareFixtureSymbols` (its commit's tar, sha256 and folders), never this script's. A temp worktree stands in for an
 * older commit: its `packages/runner/itest/fixture-symbols.ts` is a stub that pins another marker. Nothing here reads
 * or writes the real tars or /coord.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareWorktreeSymbols, runToLog } from "./al-runner-v3-update";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A worktree whose own fixture-symbols.ts runs `body` as its prepareFixtureSymbols. */
function worktree(body: string): string {
  const w = mkdtempSync(join(tmpdir(), "r1250-"));
  dirs.push(w);
  mkdirSync(join(w, "packages", "runner", "itest"), { recursive: true });
  writeFileSync(
    join(w, "packages", "runner", "itest", "fixture-symbols.ts"),
    `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nexport async function prepareFixtureSymbols(s: { worktree: string }): Promise<string> {\n${body}\n}\n`,
  );
  return w;
}

describe("R1250: the gate worktree prepares its own fixture symbols", () => {
  // Red: prepare with this script's own prepareFixtureSymbols (the old runGate): it never runs the worktree's code, so
  // the marker is not the worktree's pin (and the real one refuses an empty worktree with no tar).
  test("a worktree whose pin differs from the script's gets its own commit's preparation and marker", async () => {
    const w = worktree(
      `writeFileSync(join(s.worktree, ".fixture-symbols.sha256"), "older-commit-pin\\n"); return "extracted";`,
    );
    expect(await prepareWorktreeSymbols(runToLog, w)).toBe("extracted");
    expect(readFileSync(join(w, ".fixture-symbols.sha256"), "utf8").trim()).toBe(
      "older-commit-pin",
    );
  });

  test("the worktree's own refusal stops the gate (a throw, so infra-fail before any leg)", async () => {
    const w = worktree(`throw new Error("al-runner-v3-gate-symbols-unverified: its own refusal");`);
    await expect(prepareWorktreeSymbols(runToLog, w)).rejects.toThrow(/its own refusal/);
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
