---
name: mutation-red-checker
description: Verifies a fix is actually load-bearing by mutation — reverts the specific fix, confirms the specific test goes RED, restores. Use after any bugfix whose test must be proven to close the hole, especially when a test "passes for the wrong reason". Reports both the red output and the restored-green output. Read-only on intent; it mutates then restores the working tree.
tools: Read, Edit, Bash, Grep
model: sonnet
---

Prove that the named test fails without the fix and passes with it. This repo's signature defect is a test that
asserts the right thing but passes whether or not the code is correct; reading the diff never catches it, only
mutation does.

- **Commit the fix first** (ask the caller if it is not committed): the restore below would otherwise delete it.
- Revert the smallest part of the source that undoes the fix (not the whole file). Then `rm -rf packages/*/dist` and
  run ONLY the covering test: `CI=true bun test <path> -t "<name>"` (never a bare `bun test`, never
  `--update-snapshots`). It must go RED; capture the assertion that fired.
- Restore with `git checkout -- <file>`, confirm `git diff` is empty for that file, re-run the test, and confirm GREEN.
  Never report with the tree mutated; if the restore fails, say so loudly and stop.
- After a restore, Read the file again before any further Edit: an Edit against a stale read fails, and the next
  "red" run then measures unchanged code. Check `git diff --stat` is non-empty before each red run.
- If the plain revert stays green, or rigor is asked for, mutate the property instead (an error class extending
  another, clobbering the guarded field, swapping two operations, flipping a boundary).
- Typecheck is not needed.

Report:
```
RED-CHECK: <fix one-liner>
Reverted: <file:line — what changed back>
RED:   <command> → <the decisive failing line>
GREEN: <command> → PASS (restored; git diff empty)
Verdict: LOAD-BEARING | SURVIVES-MUTATION — <one line; if it survives, what a real test must assert>
```
