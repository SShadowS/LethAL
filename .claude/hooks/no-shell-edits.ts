#!/usr/bin/env bun
/**
 * PreToolUse(Bash) hook: refuse shell edits of files (owner, 2026-11-13; widened by PR-684, owner
 * q-20261205T173745-af1e0657, 2026-12-05).
 *
 * CLAUDE.md says to edit files with the Edit and Write tools, never with an inline script, because
 * hand-written find-and-replace fails often while the Edit tool checks the match. Blocked:
 * - `sed` with an in-place flag (`-i`, `-i.bak`, `--in-place`, `-ni`, `-Ei`), on any file (2026-11-13);
 * - a write into a TRACKED tree (`packages`, `scripts`, `docs`, `fixtures`, `extensions` or `.claude`
 *   directly below a directory holding `.git`) by redirect, heredoc, `tee` or `perl -i` (PR-684).
 * Each is seen at ANY command position, on any line of the command (R1348: a `sed -i` after a newline
 * or a heredoc's terminator was missed). Scratch (`/tmp/claude-*`, `/coord/handoff`) and every other
 * path stay with the advisory hook (shell-write-advisory.ts, whose parser this hook shares).
 *
 * Every block is logged, one line per write, so a false block can be found: `<ISO time>\t<session>\t<kind>
 * \t<tree, or the place for an untracked sed -i>\tline <n>\t<path>`. The command's text is never logged.
 * Log: `$SHELL_WRITE_BLOCK_LOG`, else `/coord/logs/shell-write-block.tsv`. Tests always set the variable.
 *
 * Exit 2 blocks the call and shows the reason to Claude. Anything unexpected exits 0: a hook that
 * cannot parse its input must not be able to halt a session.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type ShellWrite, shellWrites } from "./shell-write-advisory.ts";

/** The writes this hook blocks. Exported for the test. */
export function blockedWrites(command: string, cwd: string): ShellWrite[] {
  return shellWrites(command, cwd).filter((w) => w.kind === "sed -i" || w.place === "tracked");
}

/** True when `command` runs `sed` with an in-place flag (any line, any file). Exported for the test. */
export function isInPlaceSed(command: string): boolean {
  return shellWrites(command, "/").some((w) => w.kind === "sed -i");
}

if (import.meta.main) {
  let input: { tool_input?: { command?: unknown }; cwd?: unknown; session_id?: unknown } = {};
  try {
    input = JSON.parse(await Bun.stdin.text());
  } catch {
    process.exit(0);
  }
  const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  if (command === "") process.exit(0);
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  let blocks: ShellWrite[] = [];
  try {
    blocks = blockedWrites(command, cwd);
  } catch {
    process.exit(0);
  }
  if (blocks.length === 0) process.exit(0);
  const where = (w: ShellWrite) => w.path ?? (w.word === "" ? "(no file named)" : w.word);
  const session = typeof input.session_id === "string" ? input.session_id : "-";
  const log = process.env.SHELL_WRITE_BLOCK_LOG ?? "/coord/logs/shell-write-block.tsv";
  try {
    mkdirSync(dirname(log), { recursive: true });
    const at = new Date().toISOString();
    appendFileSync(
      log,
      blocks
        .map(
          (w) =>
            `${at}\t${session}\t${w.kind}\t${w.tree ?? w.place}\tline ${w.line}\t${where(w).replace(/[\t\n\r]/g, " ")}\n`,
        )
        .join(""),
    );
  } catch {
    // logging must never decide the block
  }
  console.error(
    [
      "Refusing a shell edit of a file (owner rules: 2026-11-13 for `sed -i`; q-20261205T173745-af1e0657",
      "for writes into a tracked tree). CLAUDE.md: edit files with the Edit and Write tools, never with an",
      "inline script.",
      "",
      ...blocks.map(
        (w) =>
          `  ${w.kind} on line ${w.line} -> ${where(w)}${w.tree ? ` (tracked: ${w.tree})` : ""}`,
      ),
      "",
      "Use the Edit tool (exact old_string -> new_string) or Write for a whole file.",
      "Reading is fine (`sed -n`), and so are writes under /tmp/claude-* and /coord/handoff.",
      "A wrong block? It is logged (shell-write-block.tsv): say so to the orchestrator.",
    ].join("\n"),
  );
  process.exit(2);
}
