# R1427: on al-runner v3, a table trigger that no test reaches reads `no-coverage`

Status: DRAFT 3, for its one review. It replaces the check walk of drafts 1 and 2 (last section). **No build while the open point is open.**

**Open point:** kraken's condition says that "empty" coverage stays as today. On the DO run 51 of 1,776 green tests have a coverage answer with no line of the app in it. This draft reads
that as an answer ("ran nothing of the app"), not as a missing one. Read the other way, the rule never applies on DO.

## The problem
When no green test's coverage names a table, `coverageFilter` runs EVERY green test against each mutant in that table's triggers (fallback 2, attribution `all-green`). The rule was made for
BC, whose coverage once lost table triggers (R29). On the full DO run of PR-780, 260 such mutants in 11 tables took 14,668 of 76,744 s of lane time. All survived. `survived` tells the reader
"your tests run this and miss it"; here no test was seen to run it.

## The rule
In fallback 2, a mutant reads `no-coverage` with a note, and does not run, when ALL of these hold. Otherwise it runs every green test, as today.

1. **The backend is al-runner v3,** asked by name. BC runs do not change.
2. **Every baseline test of the run, green or not, has a line-coverage answer** (`lineComplete` for the green ones; the same question for the others). One test without an answer, for example a
   timeout, and the old rule holds for every mutant of the batch. A reused baseline row counts only under R926's condition, as for R975.
3. **No baseline test that is not green has any line in the table, a refused one included.** A failed one gives `error`, as today (R140). A refused one leaves the mutant on the old rule.
4. The table has no naming gap and no entry without a line (R975's conditions), and the mutant's line is known.

This is R975's trust in line coverage, carried from "a green test touched the table, none hit the line" to "no test touched the table". A mutant that any passing test may reach still runs.

**Why 2 and 3 ask about tests that are not green.** Login code runs before the first test of every codeunit, and al-runner reports its lines under that FIRST test. A mutant is active
there, so a kill is possible. Measured (`/coord/handoff/PR-882/login/run-1.txt`), with a trigger that only a login subscriber reaches:

| the first test of the codeunit | where the trigger's lines are |
|---|---|
| green, in both codeunits | under it: the mutants are placed by `line` |
| failed or refused in one, green in the other | also under the green one: placed by `line` |
| refused in EVERY codeunit | only under the refused tests: `all-green` today. **Condition 3 keeps it there** |
| timed out in EVERY codeunit | nowhere: the timed-out tests have no answer. **Condition 2 keeps the old rule** |

LethAL refuses the two runs with a never-ending test by name at the warm-up, so for those only the baseline was read.

**Missing and empty are different.** On v3 a green test without exactly one coverage entry, or a coverage file with a wrong shape, already stops the session. So an empty answer is an entry that al-runner
wrote and that holds no hit in the app.

## What the user sees
- **On each mutant:** `no passing test of this run reached this table trigger (al-runner's line coverage). N baseline tests could not be asked (R refused, F failed). Code that runs at install is not
  measured; a mutant is not active there.` The second sentence is left out when N is 0. Never plain "no test reaches it".
- **In the summary:** the number of such mutants and tables, with the same two sentences. They are counted in `noCoverageCount`, not in `untargetedTriggerCount`.
- **`lethal confirm`** takes one such mutant PER TABLE, at most 12 tables, chosen by the same seeded draw and listed under its own group. With more tables, the report says how many were left out. If BC
  kills one, the confirmation says so first, names this rule (R1427) and the table, and says that the table's other `no-coverage` rows are not to be trusted.

## When it can be wrong
Only when al-runner loses the lines of a trigger that a passing test runs. Then a gap in the tests, or a kill, is called "not reached". It cannot make a false kill or a false `survived`.
- **Install code** has no lines (measured). A mutant is not active there, on v3 or on BC (R887), so no test can kill it through that code; the note says so.
- **An unknown loss** is what the pinned facts, `confirm` and the DO check on BC are for.

## Measured (al-runner edge-c45721d7d, invented apps)
- **Through LethAL's own requests, prediction written first:** 8 of 8 tables placed by `line`: a direct call; a TryFunction and `if Codeunit.Run`, each succeeding and failing after the trigger;
  `asserterror`; a TryFunction inside the app; company open with a database write (`/coord/handoff/PR-882/common/lethal-1`). This was the stop rule: one lost line would have ended the idea.
- **Ways into a trigger:** every way tried in a passing test had its lines, except install code (`/coord/handoff/PR-882/table-3.txt`).
- **DO, stored run:** all 195 refused tests have an answer with lines. The 8 failed ones have none, because that run is older than R1428, which keeps a failed test's coverage. No test of any kind has
  a line in the 11 tables. **Not yet shown:** that all 8 failed tests have an answer today. If one has not, condition 2 keeps the old rule for all of DO.

## Pinned facts in the v3 gate (leg C)
One invented app, one coverage run, a fixed list of trigger lines per test: a direct Insert, Modify, Delete, Rename and Validate; a RecordRef; a table extension; a page; the swallowing routes above; company
open; a login-only trigger whose first test is green, failed and refused. A missing line is a `gate-fail` and the build does not become `current`. Shown once by hand: one trigger's line is taken out of the
answer, and the fact goes red.

## The v3 gates: no row moves
No leg of the full v3 gate has an `all-green` mutant: the log of 2026-12-14 (`/coord/handoff/PR-883/v3-gate.log`) holds no "could not be coverage-matched" warning. Every verdict, killing test and count must be as
committed, with one new fact. Any other move stops the change. A stored v3 campaign baseline that holds `all-green` survivors will differ and needs a re-freeze.

## Proof before landing
1. **Unit tests, each with a red check:** the rule applies; each condition missing in turn keeps the old rule (bcdev; a green test without line coverage; a timed-out test; a refused test with a line in the
   table; a naming gap; a line-less entry); a failed test with a line still gives `error`; the mutant is not handed to the second `coverageFilter` call, which would make it `error` for every failing test; the
   `--skip-known-survivors` split takes the same path (the test R1428 left out); the note with N = 0 and N > 0; the summary; resume; `confirm`'s group, its cap and its loud line.
2. **The probe, predictions first:** tables that nobody reaches read `no-coverage`; the login table whose first tests are all refused stays `all-green`; install reads `no-coverage` with the sentence.
3. **Two full DO runs,** same al-runner build and request code, without and with the rule: the 260 move, every other verdict and killing test is equal, lane time falls by about the first run's all-green share.
4. **BC, before DO's score is published with this rule:** one mutant per table, 11 in all, on one of bc1 to bc3 under a lease. One killed stops the change, and kraken is asked again. Document Output is
   not yet known to run there. Whether its tests may run there at all is open, because some of them commit company data. No setup row is needed: with and without it, none of 1,261 tests has a line
   in the 11 tables (`/coord/handoff/PR-882/seed-reach.ts`).

## What changes for a user
On DO, 260 mutants go from `survived` to `no-coverage`, and the score goes from 41.1 % to 41.7 % (7,953 of 19,332, then of 19,072), because `no-coverage` is not in its base. **No test got better and no killed
mutant moves.** The first report and the release note say exactly that. Kraken has agreed to this change of meaning.

## Considered and not chosen
- **A check walk** (drafts 1 and 2): the instrumented guards themselves report whether a test asks them, in one extra run of all green tests. Two reviews found 18 and 9 faults. It needed `select` split in two, a
  second mutant loop with its own store, and an estimated 500 to 800 source lines. It gave a second witness on each run; the pinned facts watch the first witness on each al-runner update instead.
- **A static rule for install code:** following object names from DO's one install codeunit reaches 399 of 424 objects and all 11 tables, so it would keep all 260 on the old rule.
- **One mutant per table still runs on v3** (PR-764): a survivor there proves nothing about the table's other triggers.
