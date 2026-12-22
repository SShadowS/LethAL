# R1427: on al-runner v3, a table trigger that no test reaches reads `no-coverage`

Status: BUILT 2026-12-15, reviewed together with the code. Draft 3 had 8 findings; each is answered here. The orchestrator agreed that condition 4 does not ask for the mutant's own line. The pinned facts landed first, as coord
task PR-889. It is built on R1431's `coverageSplitter`, which covers a mutant also by the tests that share a request with a first test that hit it.

## The problem
When no green test's coverage names a table, `coverageFilter` runs EVERY green test against each mutant in that table's triggers (fallback 2, attribution `all-green`). The rule was made for
BC, whose coverage once lost table triggers (R29). On the full partner-project run of PR-780, 260 such mutants in 11 tables took 14,668 of 76,744 s of lane time. All survived. `survived` tells the reader
"your tests run this and miss it"; here no test was seen to run it.

## The rule
In fallback 2, a mutant reads `no-coverage` with a note, and does not run, when ALL of these hold. Otherwise it runs every green test, as today.

1. **The backend is al-runner v3,** asked by name. BC runs do not change.
2. **Every baseline row of the run has a line-coverage answer,** whatever its outcome: pass, fail, error, timeout, skip, stopped. One row without an answer, and the old rule holds for every mutant of the
   batch. A reused row counts only under R926's condition, as for R975. At least one green test must have a line in the app: if every answer is empty, the old rule holds.
3. **No row that is not green has any line in the table, a refused test included.** A failed one gives `error`, as today (R140). A refused one leaves the mutant on the old rule.
4. **No row of any outcome has a naming gap or an entry without a line in the table.**

**Start lines count in 2 to 4.** A codeunit's first test that the session does not measure has no row. R1431 keeps its lines as the start lines of the rows after it. A start line in the table keeps the old rule for that table, and a start
that is not known keeps it for the whole batch.

The evidence is that no test has ANY line in the table. So the mutant's own line is not asked for: on a partner project 18 of the 260 mutants have none (their statement is known only by its enclosing block), and they sit in
the same triggers as the others.

This is R975's trust in line coverage, carried from "a green test touched the table, none hit the line" to "no test touched the table". A mutant that any passing test may reach still runs.

**An empty answer is an answer** (kraken, 2026-12-15): al-runner wrote an entry for the test, with no hit in the app. A green test with no entry, two entries or a malformed file already stops a v3 session. On a partner project 51 of
1,776 green tests are empty. Their sources were read one by one: none ran app code (`/coord/handoff/PR-882/login/empty-checked.md`; for three of them the demo data decides, and it holds no posted service document).

**Why tests that are not green count.** Login code and a test codeunit's own `OnRun` run before its first test, with the mutant active, and al-runner reports their lines under that FIRST test. Measured through LethAL
(`/coord/handoff/PR-882/login/run-1.txt`, `/coord/handoff/PR-882/onrun/run-1`):

| the first test of the codeunit | a trigger only login or `OnRun` reaches |
|---|---|
| green | its lines stand under that test: placed by `line` |
| refused; another codeunit's first test is green (login) | also under the green one: placed by `line` |
| refused in every codeunit that runs it | only under refused tests. **Condition 3 keeps the old rule.** In the `OnRun` case all 3 mutants were then KILLED by the second test |
| timed out in every codeunit (login) | nowhere: no answer. **Condition 2 keeps the old rule** |

## How the code asks it
One function takes the raw baseline rows and `lineEvidence`, and returns whether all rows answered and which objects a row that is not green touched, or any row touched without a line or with a naming gap.
The indexes `coverageFilter` gets today cannot answer this: `buildNonGreenIndex` drops rows without coverage, `unsupportedBaseline` holds only `fail` and `error`, and the split's index leaves refused tests out.
`coverageFilter` takes the result as an optional argument, off by default, so `verify-reach.ts` and BC do not change.

- **All four calls:** the split, the history split (`--skip-known-survivors`), the drift check's `splitOf` (over the whole EARLIER baseline), and the second call for uncovered mutants, which must NOT get these mutants: it
  would make them `error` for every failing test.
- **Recorded** from `uncovered` with its note, held in a map of its own, merged from both split calls. Never in `untargetedTriggerCount`.
- **Resume:** `no-coverage` is never carried (R621). A mutant with a KILL stored anywhere in the resume chain keeps the old rule. Limit: a stored survivor from a run before this rule still counts as
  touched by the drift check when some test flips.

## What the user sees
- **On each mutant,** after a fixed tag: `no passing test of this run reached this table (al-runner's line coverage). N baseline tests did not pass (R refused, F failed, O other): none had reached this table when it
  stopped, and what it would run after that is not known. Code that runs at install is not measured; a mutant is not active there.` The middle sentence is left out when N is 0. Never plain "no test reaches it".
- **In the summary:** the number of such mutants and tables, the same sentences, and how many green tests had an empty answer. Counted from the recorded rows by the tag, not from `coverage-split`, which counts only
  the first call.
- **`lethal confirm`** takes one such mutant PER TABLE, at most 12 tables, by the same seeded draw, in a group of its own, known by the tag and kept out of `settle`. With more tables it says how many were
  left out. `--confirm-noted only-alone` does not take them. If BC kills one:
  - by a test the v3 report names as not passed (`unsupportedTests`, `notRunAtBaseline`): told apart. This does not contradict the rule, unless BC's coverage also places a test there that is not so named. A test that failed in one v3 batch and passed in another is so named too: the report has no result per batch;
  - by any other test, also one that cannot be named: said first and loudly, naming R1427 and the table; the table's other rows of this kind are not to be trusted. Not decided from `baselinePassed`, which leaves out a pass
    whose flag state al-runner's daemon does not give (R949).
  If BC does not kill it, the final verdict stays `no-coverage`. The two AGREE only when BC's own coverage places no test in the table either (attribution `all-green`). When it does place one, that is said first and loudly too, unless
  the v3 report names each such test as not passed. A BC `no-coverage` is not a measurement.

## When it can be wrong
Only when al-runner loses the lines of a trigger that a passing test runs. Then a gap in the tests, or a kill, is called "not reached". It cannot make a false kill or a false `survived`.
- **Install code** has no lines (measured). A mutant is not active there, on v3 or on BC (R887), so no test can kill it through that code; the note says so.
- **An unknown loss** is what the pinned facts, `confirm` and the BC check are for.

## Measured (al-runner edge-c45721d7d)
- **Through LethAL's own requests, prediction first:** 8 of 8 tables placed by `line`: a direct call; a TryFunction and `if Codeunit.Run`, each succeeding and failing after the trigger;
  `asserterror`; a TryFunction inside the app; company open with a database write (`/coord/handoff/PR-882/common/lethal-1`). This was the stop rule.
- **Ways into a trigger:** every way tried in a passing test had its lines, except install code (`/coord/handoff/PR-882/table-3.txt`).
- **A partner project:** in PR-780's run none of the 1,971 tests with an answer has a line in the 11 tables. The 8 failed tests had no answer there, because that run is older than R1428. On current code all 8 have one, and none
  touches the tables (`/coord/handoff/PR-882/failed8/run-1`).

## Pinned facts in the v3 gate (leg C): the first step of the build
One invented app; a fixed list of trigger lines per test. Run one-shot AND through a serve batch of two codeunits, because DO's baseline comes from serve batches.
- **Routes:** Insert, Modify, Delete, Rename, Validate, Lookup, ModifyAll, DeleteAll, a RecordRef, a table extension, a page, an XMLport, an event subscriber; the swallowing routes above; company open; login and a test
  codeunit's `OnRun`, each with a green, a failed and a refused first test.
- **Empty against missing:** a test that runs no app code has an entry with no hit. An answer with an entry taken out must not read as empty.
- A missing line is a `gate-fail` and the build does not become `current`. Shown once by hand: one trigger's line is taken out of the answer, and the fact goes red.

## The v3 gates: no row moves
No leg of the full v3 gate has an `all-green` mutant: the log of 2026-12-14 (`/coord/handoff/PR-883/v3-gate.log`) holds no "could not be coverage-matched" warning. Every verdict, killing test and count must be as
committed, with the new facts. Any other move stops the change. A stored v3 campaign baseline that holds `all-green` survivors will differ and needs a re-freeze.

## Proof before landing
1. **Unit tests, each with a red check:** the rule applies, also without the mutant's own line; each condition missing in turn keeps the old rule (bcdev; a green row without an answer; a timeout; a skip; every answer empty; a
   refused test with a line in the table; a gap and a line-less entry, in a green and in a refused row); a failed test with a line still gives `error`; the second call; the history split (the test R1428 left out) and
   its summary count; the drift check with one flipped test that never touched the table; a stored kill; the note's forms; `confirm`'s group, cap and both kill messages.
2. **The probe, predictions first:** tables that nobody reaches read `no-coverage`; the login and `OnRun` tables whose first tests are all refused stay `all-green`; install reads `no-coverage`.
   DONE 2026-12-15 (`/coord/handoff/PR-882/rule/run-1.log`): 15 of 286 mutants moved, as predicted, and no other; the 3 `OnRun` mutants on the old rule were killed.
3. **The v3 gate** shows only that nothing else moves, not that the rule works: no leg has a table that no test reaches (scan: `/coord/handoff/PR-882/gate-scan/predicted.md`).

**After landing, on a partner project** (pre-commitment, lists by name and comparer: `/coord/handoff/PR-882/do/`): a scoped pair on the 11 tables' files and two control files, rule off and on, where exactly the 260 move; then one full run,
compared per mutant with PR-780's, where only listed mutants may move.

## The BC plan, before the partner project's score is published with this rule (kraken, 2026-12-15)
bc3 only, under one lease, nothing else of ours on it. No setup row is seeded: none of 1,261 stored tests has a line in the 11 tables with or without it.
1. **A small app first** (`/coord/handoff/PR-882/bcprobe`): does BC's coverage show a trigger after a swallowed error, and through an event subscriber? If the swallowed errors are not shown: one mutant per table, 11 in all, each
   with every green test.
2. **Else one pass** of all green tests with BC's own coverage. For a table that some test touches, its mutants run on BC with the tests that touch it.
3. **A kill by a test that was green on al-runner stops the change.** A kill by a refused or failed test is listed by test and mutant, and those mutants are counted beside the score. If it is more than a handful, the first
   report says so in its text.
4. **Limits the result must state.** Tests that fail or cannot run on BC are listed, with their number. BC's coverage starts after login, so it is no witness for login code: there that project rests on al-runner alone (110 first tests
   with an answer and no line in the 11 tables). This says nothing about other projects.
5. **Afterwards:** copy the files off, one `bc-restart` ask for bc3 ("PR-882 reset"), `bc-linux-setup.ts`, one gate with its frozen figures, and only then release. DO's tests commit company data, so that gate must prove
   that the server is clean.

## What changes for a user
On a partner project, 260 mutants go from `survived` to `no-coverage` (predicted offline), so the score goes up, because `no-coverage` is not in its base. The scores are written here only after the BC pass below. **No test got better and no killed
mutant moves.** The first report and the release note give both scores, the 260 and the 51, and say exactly that. Kraken has agreed to this change of meaning.

## Considered and not chosen
- **A check walk** (drafts 1 and 2): the instrumented guards themselves report whether a test asks them, in one extra run of all green tests. Two reviews found 18 and 9 faults. It needed `select` split in two, a
  second mutant loop with its own store, and an estimated 500 to 800 source lines. It gave a second witness on each run; the pinned facts watch the first witness on each al-runner update instead.
- **A static rule for install code:** following object names from a partner project's one install codeunit reaches 399 of 424 objects and all 11 tables, so it would keep all 260 on the old rule.
- **One mutant per table still runs on v3** (PR-764): a survivor there proves nothing about the table's other triggers.
