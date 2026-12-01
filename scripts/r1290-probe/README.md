# R1290 probe: which line BC's Code Coverage records per statement kind

PR-577's P1 (PR-578) found that BC does not record a loop statement's own first line, so a mutant's `reachLine` can
be missing from cold baseline coverage even though the statement ran ([[R1290]]). This probe measures it per
statement kind, on invented AL.

**How it is built.**
- `app/` (codeunit 91500 `R1290 Probe Kinds`): one procedure per statement kind. The kinds are `repeat`, `while`,
  `for` and `foreach` (each as a single statement and as a block), `if` (then, else and block), `case`, a multi-line
  assignment, and a call.
- `tests/` (codeunit 91550): one test per kind and variant. That includes zero-iteration loops and untaken branches,
  where the statement is reached but its body is not.

**How it runs.** It is ONE LethAL run with PR-578's build (`--backend bcdev`, fenced coverage), so the baseline keeps
each test's lines (`CoverageMap.lineEvidence`). Then, per mutant, the cold lines are compared with the warm reach
latch (`reachedBy`).
- The driver and the analysis are kept outside the repo, with the run (`/coord/handoff/PR-578/probe/`).
- The probe app and its test app are compiled with alc and published to the leased server BEFORE the run: the plain
  probe app first, then the tests.
- Symbols come from `fixtures/sandbox-tests/.alpackages`. The `.app` files are gitignored.

**PR-587 extension: codeunit 91501 and tests 91551.** It covers the kinds the first probe never had as a REACH
statement:
- calls: a plain statement call and a method call (`L.Add`), each as a statement and as a block's first statement;
- `foreach` as a block's first statement, including a survivor shape so the empty list runs too;
- `exit` in several shapes;
- `else if` chains, plain and with blocks;
- an `if` whose condition spans lines.

Results: `/coord/handoff/PR-587/` (`run-bc2/analysis.txt`, `run-bc2-v3/analysis.txt`). Across all runs the only
misses are the `repeat` reach lines.

Ids 91500–91599 stay clear of LethAL Control's 91000–91099.
