import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "..", ".claude", "hooks", "no-shell-edits.ts");

// PR-684: a fake checkout (a directory holding `.git`) in the test's temp dir, never under /tmp/claude-* (scratch).
const REPO = mkdtempSync(join(tmpdir(), "nse-repo-"));
writeFileSync(join(REPO, ".git"), "gitdir: elsewhere\n");
const NOREPO = mkdtempSync(join(tmpdir(), "nse-norepo-"));
mkdirSync(join(NOREPO, "scripts"));
// A checkout INSIDE scratch (a lane's scratch master worktree is one): scratch wins, so a redirect there is not blocked.
const SCRATCH_REPO = mkdtempSync("/tmp/claude-pr684-test-");
writeFileSync(join(SCRATCH_REPO, ".git"), "gitdir: elsewhere\n");
afterAll(() => rmSync(SCRATCH_REPO, { recursive: true, force: true }));

/** Runs the hook; the block log goes to a fresh temp dir, never under /coord. */
function run(command: string, cwd = "/work/lethal-wt/some-worktree") {
  const log = join(mkdtempSync(join(tmpdir(), "nse-log-")), "block.tsv");
  const r = spawnSync("bun", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd, session_id: "s-1" }),
    encoding: "utf8",
    env: { ...process.env, SHELL_WRITE_BLOCK_LOG: log },
  });
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  const rows = text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.split("\t"));
  return { status: r.status ?? -1, stderr: r.stderr, log: text, rows };
}

function runHook(command: string): number {
  return run(command).status;
}

describe("no-shell-edits hook (owner, 2026-11-13)", () => {
  test.each([
    "sed -i 's/a/b/' file.ts",
    "sed -i.bak 's/a/b/' file.ts",
    "sed --in-place 's/a/b/' f",
    "sed -Ei 's/a/b/' f",
    "cd x && sed -i 's/a/b/' f",
    "mv a b; sed -i 's|r943|r944|' /dev/null",
    "find . -name '*.ts' | xargs sed -i 's/a/b/'",
  ])("refuses %s", (cmd) => {
    expect(runHook(cmd)).toBe(2);
  });

  test.each([
    "sed -n 1,20p file.ts",
    "free -g | sed -n 2p",
    "grep -n 'sed -i' docs/x.md",
    "echo used sed earlier",
    "git log --grep=sed",
  ])("allows %s", (cmd) => {
    expect(runHook(cmd)).toBe(0);
  });

  test("unparseable input never blocks", () => {
    const r = spawnSync("bun", [HOOK], { input: "not json", encoding: "utf8" });
    expect(r.status).toBe(0);
  });
});

// R1348: a newline was not a command position, so these passed.
describe("sed -i on a later line (R1348, PR-684)", () => {
  test("after a newline", () => {
    const r = run("cd /x\nsed -i.bak 's/a/b/' f");
    expect(r.status).toBe(2);
    expect(r.rows.map((x) => [x[2], x[4]])).toEqual([["sed -i", "line 2"]]);
  });
  test("after a heredoc's terminator (the pr-606 and pr-679 shape)", () => {
    const r = run(
      `cat > /tmp/claude-1000/s/t.txt <<EOF\nhi\nEOF\nsed -i.bak 's/a/b/' ${REPO}/scripts/a.test.ts`,
    );
    expect(r.status).toBe(2);
    expect(r.rows.map((x) => [x[2], x[3], x[4], x[5]])).toEqual([
      ["sed -i", "scripts", "line 4", `${REPO}/scripts/a.test.ts`],
    ]);
  });
  test("behind do", () => {
    expect(runHook("for f in a b; do sed -i 's/a/b/' $f; done")).toBe(2);
  });
  test.each([
    "cd /x\nsed -n 1,5p f.ts",
    "cat > /tmp/claude-1000/s/x.sh <<EOF\nsed -i 's/a/b/' f\nEOF",
    "echo 'line one\nsed -i s/a/b/ f'",
  ])("still allows %s", (cmd) => {
    expect(runHook(cmd)).toBe(0);
  });
});

// PR-684, owner q-20261205T173745-af1e0657: block shell writes into the tracked trees.
describe("writes into a tracked tree are blocked, each kind (PR-684)", () => {
  test.each([
    ["echo x > scripts/a.ts", "redirect", "scripts", `${REPO}/scripts/a.ts`],
    [`echo x >> ${REPO}/docs/x.md`, "redirect", "docs", `${REPO}/docs/x.md`],
    ["cat > packages/p/a.ts <<EOF\nbody\nEOF", "heredoc", "packages", `${REPO}/packages/p/a.ts`],
    [
      "cat <<'EOF' > .claude/hooks/x.ts\nbody\nEOF",
      "heredoc",
      ".claude",
      `${REPO}/.claude/hooks/x.ts`,
    ],
    ["printf a | tee -a fixtures/f/x.al", "tee", "fixtures", `${REPO}/fixtures/f/x.al`],
    [
      "perl -pi -e 's/a/b/' extensions/e/x.al",
      "perl -i",
      "extensions",
      `${REPO}/extensions/e/x.al`,
    ],
    ["perl -i.bak -pe 's/a/b/' docs/y.md", "perl -i", "docs", `${REPO}/docs/y.md`],
    ["sed -i 's/a/b/' scripts/a.ts", "sed -i", "scripts", `${REPO}/scripts/a.ts`],
  ])("blocks %s", (cmd, kind, tree, path) => {
    const r = run(cmd, REPO);
    expect(r.status).toBe(2);
    expect(r.rows).toEqual([[expect.any(String), "s-1", kind, tree, "line 1", path]]);
    expect(r.stderr).toContain("Edit tool");
    expect(r.stderr).toContain("Write");
  });

  test("a redirect on a later line, after a cd", () => {
    const r = run(`true\ncd ${REPO}\necho x > docs/z.md`);
    expect(r.status).toBe(2);
    expect(r.rows.map((x) => [x[2], x[4], x[5]])).toEqual([
      ["redirect", "line 3", `${REPO}/docs/z.md`],
    ]);
  });

  test("every blocked write is logged, one line each, never the command text", () => {
    const r = run("TOKEN=hunter2 && echo $TOKEN > docs/a.md; echo y | tee scripts/b.ts", REPO);
    expect(r.status).toBe(2);
    expect(r.rows.map((x) => x[5])).toEqual([`${REPO}/docs/a.md`, `${REPO}/scripts/b.ts`]);
    expect(r.log).not.toContain("hunter2");
    expect(r.log).not.toContain("echo");
    for (const row of r.rows) expect(row).toHaveLength(6);
  });

  test.each([
    ["echo x > /tmp/claude-1000/s/out.txt", REPO],
    ["cd /coord/handoff/PR-1 && echo x > scripts/a.ts", REPO],
    ["perl -pi -e 's/a/b/' /tmp/claude-1000/s/f.txt", REPO],
    ["cat > /coord/handoff/PR-1/docs/n.md <<EOF\nx\nEOF", REPO],
  ])("a scratch write is not blocked: %s", (cmd, cwd) => {
    const r = run(cmd, cwd);
    expect(r.status).toBe(0);
    expect(r.log).toBe("");
  });

  test("a checkout inside scratch is scratch: a redirect into its scripts/ is not blocked, an in-place sed still is", () => {
    expect(run("echo x > scripts/a.ts", SCRATCH_REPO).status).toBe(0);
    const r = run("sed -i 's/a/b/' scripts/a.ts", SCRATCH_REPO);
    expect(r.status).toBe(2);
    expect(r.rows.map((x) => [x[2], x[3]])).toEqual([["sed -i", "scratch"]]);
  });

  test.each([
    ["echo x > out.txt", REPO],
    ["echo x > src/a.ts", REPO],
    ["echo x > scripts/a.ts", NOREPO],
    ["perl -ne 'print' scripts/a.ts", REPO],
    ["cat scripts/a.ts > /dev/null 2>&1", REPO],
    ["bun scripts/x.ts 2>/dev/null", REPO],
    ["echo x > $UNKNOWN_PR684/scripts/a.ts", REPO],
  ])("not a tracked-tree write, not blocked: %s", (cmd, cwd) => {
    expect(run(cmd, cwd).status).toBe(0);
  });
});
