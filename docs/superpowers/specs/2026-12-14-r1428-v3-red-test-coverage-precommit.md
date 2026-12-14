# R1428: keep a failing baseline test's coverage on al-runner v3 — pre-commitment

Written before the code and before any run with it.

## The change

On v3, a baseline row keeps its per-test coverage when it passed, or when al-runner refused it part-way (R609). From now on also when it plainly failed:
`status: fail`, not `notRun`, and no refusal marker in its message. Nothing else changes.

| Row | Today | After |
|---|---|---|
| pass | coverage; none in the answer stops the session | the same |
| refused part-way | coverage, for the note only | the same |
| **plain fail** | none | **coverage; none in the answer means no coverage, never a stop** |
| fail after a refused step (`ranAfterRefused`, R1322) | decoded as refused, so as above | the same |
| timeout | none | the same: where the test stood when it was stopped is not a result |
| any row whose message holds the refusal marker, and not refused part-way | none | the same |

Both places that read a baseline row's coverage take the same rule: `run`, and the re-check of a stored baseline (PR-21).

## What moves for a user

Only in a run where a baseline test fails, and only for a mutant that no passing test reaches:
- in a table trigger, when no passing test touches the table: `survived` becomes `error`, and the note names the failing test (R140);
- elsewhere: a plain `no-coverage` becomes `error` with the same note.

Killed mutants do not move. A mutant that a passing test reaches keeps its tests and its verdict. BC runs do not change.

## A stored baseline from before the change

It has no coverage for the failing test. The re-check compares it with this session's answer, sees the difference, names the test, and runs the baseline again. It re-checks coverage
for three codeunits only, so a failing test outside them is not seen: the stored baseline is then used, and its mutants read as before the change.

## The v3 gates: no row moves

Which legs have a baseline test that did not pass, from the gate code and the log of 2026-12-14 (`/coord/handoff/PR-868/v3-gate.log`):

| Leg | Non-green baseline tests | Why nothing moves |
|---|---|---|
| T | 3, refused | refused rows do not change |
| RC | 2, refused | the same |
| TC | 1, not run | the same |
| X (d) | three stopped by the time limit | timeouts do not change; its 5 mutants all have a green covering test |
| all others | none found | nothing to keep |

So every verdict, killing test and count of the full v3 gate must be as committed. **Any move is a finding, and stops the change.** It also means that no gate can see this fix work. The
proof is the unit tests, with a red check each, and the invented probe (`/coord/handoff/PR-882/probe`).

## The probe's prediction (al-runner edge-c45721d7d)

Against `probe-3`'s result, with LethAL built from this change:
- "Red After" (a red test ran the trigger): its 5 mutants go from `survived`, `all-green`, to `error`, each note naming `RedAfter_Runs`;
- every other mutant of the 44 ways keeps its verdict and killing test. That includes "Session", "Upgrade" and "Install" (5 each, `survived`): those red tests never ran the trigger;
- the count of `all-green` mutants goes from 20 to 15;
- a new way, an ordinary procedure that only a red test calls: `no-coverage` before the change, `error` after it, with the note.

## Amendment 1 (2026-12-14, after the review of the first build, before the second build's runs)

**The first build was wrong in one case (F1).** Table T has OnInsert and OnDelete. A green test and a red test both only insert. No test runs OnDelete, so its mutants are `no-coverage`,
and right. The first build made them `error` and named the red test, because the rule asked only whether the red test touched the table. The same held for a page or a report.

**The rule now:** a red test is named for a trigger mutant only when its coverage hit the mutant's own line. Where the coverage cannot tell (no lines, as on BC; a hit that has no line; a
naming gap; a mutant with no line of its own) the whole-object rule stays. R140's decline reads the red tests the same way, so a red test that touched the table elsewhere leaves a
trigger nobody ran as it was (`survived`, `all-green`; R1427 is about those). A test v3 refused keeps the object rule in its note, which says so: it might have gone on to the trigger.

This changes one deliberate expectation of R975's tests: "a failing test that touched the table" gave `error`. It was never live on v3, where a failing test had no coverage.

**Moves the first text left out:**
- A mutant that a refused test AND a failing test reach, and no passing one, goes from `no-coverage` with R609's note to `error`. That is R609's own rule for a mutant "also reached by
  another non-passing test". `lethal confirm` then no longer picks it.
- A resume of an older run, when its baseline runs again and an unrelated test turned red, can name one more mutant as touched, and so refuse where it went on before
  (`--accept-baseline-drift` goes on). It errs on the safe side.
- A failing row's coverage that breaks al-runner's contract (a file the index does not know) now stops the session, as a passing row's does.

**Corrected:** leg T has 0 refused tests on the gated build, not 3 (3 is the figure for a build with no pin). The prediction stands: no gate row moves.

**Predictions for the second build** (the probe has two more tables):

| Case | Before the change | After |
|---|---|---|
| the 8 mutants of "Red After" and "Red Only" | `survived` (5), `no-coverage` (3) | `error`, naming the test |
| "Two Way": a green and a red test insert; OnInsert | scored by the green test | the same |
| "Two Way": OnDelete, which nobody runs (5) | `no-coverage` | **`no-coverage`, no note** |
| "Red Elsewhere": only a red test inserts; OnInsert (5) | `survived`, `all-green` | `error`, naming the test |
| "Red Elsewhere": OnDelete, which nobody runs (5) | `survived`, `all-green` | **the same** |
| every other mutant | | the same; `all-green` goes from 30 to 20 |

## Amendment 2 (2026-12-14, after the second review; no run of the second build was made)

**Amendment 1 went too far (D1).** Only a red test runs OnInsert, and it fails at the trigger's first line. The mutants below that line were never hit, so the second build did not decline them:
they read `survived` against green tests that never touch the table. That is the fault R140 exists for.

**The rule now, which replaces Amendment 1's:**
- **No green test touched the object:** R140's whole-object rule, unchanged and the same as on BC. Any red test that touched the object is named, and the mutant is `error`.
- **A green test touched the object, and none hit the mutant's line:** a red test is named only when it hit that line itself (F1). Otherwise the mutant is `no-coverage`.
  (When the mutant has no line of its own, or the green coverage has a naming gap there, the line rule does not apply: the green tests are run by object, as before the change.)
- A refused test keeps the object rule in its note, as in Amendment 1.

**Known limits, all on the side of leaving a mutant out of the score:**
- In the first case a red test can be named for a trigger it did not run. BC runs have always done this.
- In the second case, a red test that failed inside the trigger above the mutant is not named: `no-coverage` with no note, as before the change.
- One red test's naming gap in an object puts all red tests of that object back on the whole-object rule.

**Predictions, which replace Amendment 1's table** (the probe has one more table, "Red Partway": only a red test inserts, and OnInsert raises at its first statement):

| Case | Before the change | After |
|---|---|---|
| the 8 mutants of "Red After" and "Red Only" | `survived` (5), `no-coverage` (3) | `error`, naming the test |
| "Two Way" OnInsert | scored by the green test | the same |
| "Two Way" OnDelete, which nobody runs | `no-coverage` | `no-coverage`, no note |
| "Red Elsewhere", OnInsert and OnDelete | `survived`, `all-green` | `error`, naming the test |
| "Red Partway", every mutant | `survived`, `all-green` | `error`, naming the test |
| every other mutant | | the same; `all-green` ends at 15 |

**Measured (2026-12-14, 55d4a1207 against 10d8bb565, al-runner edge-c45721d7d): as predicted.** 286 mutants, all matched; 27 moved (3 "Red Only", 5 "Red After", 10 "Red Elsewhere",
9 "Red Partway"), each to `error` with the right test named. "Two Way" OnDelete stayed `no-coverage` with no note. `all-green` went from 39 to 15.
