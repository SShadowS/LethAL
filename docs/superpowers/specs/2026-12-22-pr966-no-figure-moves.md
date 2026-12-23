# Pre-commitment: no gate figure moves (PR-966, R1513)

Written 2026-12-22, before any gate ran on the branch.

**The change.** `maskAlNonCode` reads a multi-line string `@'...'` to its closing quote, and no string or `/*` in `#region` text. Object headers that
the line scan missed are taken from the parse tree, and unquoted names are read in any letters.

**The scheme stays at 50.** R1513 says why.

**Expected: no change in any baseline, on any gate.** The change acts on a file only if its masked text or its header list differs.
- In every AL file under `fixtures`, `examples`, `extensions`, `scripts` and `packages`, old and new code give the same masked text, the same headers and the same tests.
- In the partner checkout of legs D1 and D1c one file's masked text differs. The project's mutants and keys are the same, all of them.

**Any changed figure, warning set, verdict, killing test, key or text hash is a BLOCK:** stop, and tell the orchestrator.
