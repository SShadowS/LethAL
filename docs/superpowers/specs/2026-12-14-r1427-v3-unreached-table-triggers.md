# R1427: on al-runner v3, a table trigger no test reaches reads `no-coverage`, after one check pass

Status: DRAFT, for review. No code before the orchestrator's go and kraken's answer on the change of meaning.

## The problem
When no green test's coverage names a table, `coverageFilter` runs EVERY green test against each mutant in that table's triggers (fallback 2, attribution `all-green`). The rule was made for
BC, whose coverage once lost table triggers (R29). On the full DO run of PR-780, 260 such mutants in 11 tables took 14,668 of 76,744 s of lane time (19.1 %). All survived. `survived` tells
the reader "your tests run this and miss it"; here no test runs it.

## The rule
**al-runner v3 only, with a line-complete green index** (`CoverageIndex.lineComplete`). The CANDIDATES of a batch are the mutants that the split gives `all-green`. Before any mutant runs,
the batch makes one CHECK PASS (below).
- **The pass ends with no hit:** every candidate is recorded `no-coverage`, with a note (below). No candidate runs.
- **Anything else:** every candidate keeps today's rule and runs every green test.

It is all or nothing for the batch, on purpose: see "Why one hit puts all tables back".

BC runs do not change. Their index is never line-complete, their selector is another one (`emitMutationSelector`), and its output's hash is pinned.

## The check pass
Every mutated statement already calls `Selector.Active('M...')` on the normal path, also when no mutant is active. So the guard itself is the witness, and the instrumented text does not change.

1. **Request.** All green tests run once, as one mutant's walk does, with the selector's resource text `CHECK:,M1,M2,...,` in place of a mutant id.
2. **Selector.** `emitResourceSelector` gets one branch. When its text starts with `CHECK:` and the asking id is listed, it remembers the id and raises `LETHAL-REACHED <id>`. Once an id is
   remembered, every later guard in the same test codeunit raises it again. Its codeunit is `SingleInstance`, and al-runner keeps that state between the tests of one codeunit (measured).
3. **Reading the result.** For each green test:

| In the pass the test | Means |
|---|---|
| passes | no listed guard was seen |
| does not pass, and its message CONTAINS `LETHAL-REACHED M...` | **hit** (contains, not starts with: a page wraps the text, measured) |
| fails in any other way | **hit, unnamed** (below) |
| is refused, times out, is not run, or has no row | the pass is **not complete** |

**Hit or not complete: the batch keeps today's rule.**

**A failure without our text counts as a hit.** The orchestrator proposed "proves nothing". The probe shows it can be reach: a test wrapped the trigger in `asserterror`, swallowed our error and
then failed its own check (`Raises_Runs`). Nothing but the check differs from the baseline, so the safe reading is a hit. The cost is that one flaky test loses the saving for that run, never
a verdict.

## Why one hit puts all tables back
A raise ends the test, so a second table that the same test reaches later is never asked. And the remembered hit is raised again by later tests of the codeunit, so their own hits are hidden.
After one hit, "no hit" on another table means nothing. Sending back only the named table would need the pass to be repeated until it is clean. A hit should never happen (none in the 260),
so the simple rule is enough.

## What switches it on, and what proves it off
- The text is per entry: each test codeunit of a request carries its own resource. `CHECK:` goes only into the pass's own entries. Mutant ids are `M` and digits and `NONE` is the baseline's
  text, so neither can start with `CHECK:`. A unit test pins that, and that the branch is the only place that raises.
- The pass uses its own request. The entries after it carry their own text, as today. The existing echo entries (a test that reports what the selector reads) are asked for right after the
  pass, before the first mutant's verdict counts. A mismatch is handled as today.
- One-shot transport bakes the id into the selector, so there is no per-entry text. **The rule is off there**, and today's rule holds.

## Order, stop, resume
- The pass runs after the split and before any row of the batch is written. If it cannot end (stop signal, time budget, lost daemon), no candidate is marked.
- `--resume`: a row written as `no-coverage` is carried as any other. Candidates still open are checked again in the new session. No result of the pass is stored for reuse.
- `--skip-known-survivors`: its candidates go through a second split. Their `all-green` mutants are in the same list and the same pass. (This split also gets the unit test R1428 left out.)
- Several lanes: the pass is one walk, on one lane, before the lanes start on the batch's mutants.

## Tests that could not be asked
Baseline tests that al-runner refused, that timed out or that failed are not in the pass. On DO that is 195 refused and 8 failed of 1,979. A failed test that touched the table already makes the
mutant `error` (R1428), and a refused one that touched it up to its refusal is named by R609's note. The rest are unknown, so the mutant's note gives their number and never says that no test
reaches it:

> no passing test reaches this table trigger: al-runner reported no line in the table, and a check pass over N passing tests saw no guard. M baseline tests could not be asked.

The last sentence is left out when M is 0.

## The report
- A count of the mutants that got `no-coverage` this way, the number of tests asked and the number not asked, in the banner and in a field of `SessionReport`.
- When the pass found a hit or did not end: a warning. It names the test and, for a hit with our text, the mutant. **The named test can be the wrong one:** after the first hit in a codeunit,
  later tests raise the same id. The text says "this test or an earlier one in its codeunit".
- `untargetedTriggerCount` keeps its meaning: mutants that DID run every test.

## When it can still be wrong
A wrong `no-coverage` needs **both** to fail for the same trigger: al-runner reports no line in the table for any green test that runs it, AND no guard is seen. It hides a survivor or a kill
under "no test reaches this". It can never make a false kill or a false `survived`.

Ways for the check to miss:
1. **A swallowed error with no later guard in the codeunit** (`asserterror`, a TryFunction, `if Codeunit.Run(...)`), in a test that still passes. Measured: both swallowing tests are missed
   when alone; with a later guard in the codeunit the hit is reported. On DO 77 of 1,776 green tests (4.3 %) swallow in their own body, 80 counting helpers of the test app. This is a count
   over the source text, not a parse. The app has 32 TryFunctions and 3 `Codeunit.Run` used as a condition.
2. **Install and upgrade code.** The selector answers false outside a normal session (R887), so the pass does not see it. A mutant is not active there either, so today's rule cannot kill it
   through install code. Upgrade is not measured.
3. **A second session** (`StartSession`): refused under test isolation, so such a test is not green.
4. **A mutant whose guard is not asked although the trigger runs**, for example in an `if` branch not taken. Then the mutant's statement did not run, and the answer is right for it.

Coverage alone was right on 39 of 40 ways; the fortieth is the install codeunit.

## Measured (al-runner edge-c45721d7d, invented probe)
`/coord/handoff/PR-882/raise/` (`out-*`, `stage.ts`, `run.sh`) and `/coord/handoff/PR-882/mark/`.
- **Every way raises by itself.** 38 ways into a trigger: OnInsert, OnModify, OnDelete, OnRename, OnValidate, OnLookup; the table extension ones with Before and After; RecordRef, DeleteAll,
  ModifyAll, a temporary record, a related table, pages, an XMLport, a subscriber, `Codeunit.Run`. Each raised an id of its OWN trigger (selector without memory, so no echo of an earlier hit).
- **No false alarm.** With only the unreached tables' 25 ids listed, all 55 tests read exactly as with none listed.
- **Cost.** The pass takes the time of one run of the suite (0.11 to 0.12 s on the probe, with and without a list). On DO one all-green mutant costs about 56 s of lane time (14,668 s over
  260), so the pass should cost about that, once per batch. It was not timed on DO.
- **The 14,668 s include requests that LethAL threw away and sent again** (the echo drop, coord PR-884; `/coord/handoff/PR-780/requests-sent-twice.md`). All of it is prefetch time, timed
  around the whole call, second sends included. Over the run 16,019 s of first sends were thrown away; which mutants they belong to is not stored. At the run's average share (about 21 %) PR-884
  alone would take some 3,100 s of the 14,668. If every all-green request was sent twice, it would take about 7,100 s. So after PR-884 this rule saves between about 7,600 and 14,600 s on DO,
  and the DO proof must compare runs that both have PR-884, or both lack it.
- **Void and not used:** the first run (most raises were echoes of one remembered hit, and 11 ways were not instrumented) and the second (22 files missing from the staged app).

## The v3 gates: no row moves
No leg of the full v3 gate has an `all-green` mutant: the log of 2026-12-14 (`/coord/handoff/PR-883/v3-gate.log`) holds no "could not be coverage-matched" warning, and
`untargetedTriggerCount` is 0 on the tables baseline. So every verdict, killing test and count must be as committed, and any move stops the change. It also means that no gate can see this
rule work. The proof is unit tests with red checks, the probe, and one DO run. Report fields are new, so the committed sample reports are regenerated.

## Proof before landing
1. **Unit tests, each with a red check:** clean pass; named hit; wrapped text; failure without our text; refused, timed-out and missing rows; stop during the pass; one-shot; a bcdev session makes
   no pass; the note with M = 0 and M > 0; the `--skip-known-survivors` split; the selector text.
2. **The probe through LethAL itself,** predictions committed first: every unreached table reads `no-coverage`. A second probe hides one table's lines, so that coverage is wrong and the pass must
   hit.
3. **One full DO run:** the 260 move to `no-coverage`, every other verdict and killing test is equal to a run without the rule on the same al-runner build and the same request code,
   and lane time falls by that run's all-green share less one pass.

## What changes for a user
On DO, 260 mutants go from `survived` to `no-coverage` and the score goes from 41.1 % to 41.7 %, because `no-coverage` is not in the score's base. No killed mutant moves. This change of
meaning is put to kraken before the build.

## Considered and not chosen
- **One mutant per table as the check** (PR-764): 11 walks on DO instead of one, and a survivor proves nothing about the table's other triggers.
- **A mark in a single-instance codeunit, read by LethAL:** the mark lasts over tests, a failure and a rollback, but is cleared between test codeunits. LethAL's own reader would see nothing.
- **An added `Error` at the top of each trigger:** the guards are there already.
