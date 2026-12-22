# PR-858 (R1410, R1406): `--confirm-from` can send only the survivors whose every covering test ran alone

lethal-bugs, 2026-12-14, r3. Part 1 is built (ruled before this spec); parts 2 to 4 are not. The spec-adversary reviewed r1, r2 and part 4's
rule; r3 takes every finding. Its last word: safe to implement with these in, and a review of the build's diff is enough.
**Order of commits:** part 1; points 1 and 2 of part 4; then the choice. If the choice drags on, the first two are submitted without it.

## The problem
`lethal run --confirm-from <v3.json>` sends EVERY noted survivor to BC, every noted `no-coverage` mutant, and a sample. On one Document
Output report (U2; counts in `/coord/handoff/PR-858/`):

| group | mutants | test runs for one walk |
|---|---|---|
| noted survivors | 6,090 | 526,408 |
| of them, every covering test ran alone (R1406's mark) | 145 | 213 |
| noted `no-coverage` mutants | 1,019 | - |
| unnoted survivors | 3,657 | 48,814 |
| the default sample, 30 of those | 30 | about 400 |

- The sample costs more than the 145. `--confirm-sample 0` leaves it out.
- The 9 survivors of one codeunit that BC is known to refute are all among the 145 (R1406). That is one codeunit: the narrow choice is a
  cheaper first look, not a proof that the other 5,945 are right.
- U2 predates the mark; the 145 were recomputed. A first real use needs a new v3 run.

## Part 1, first commit (built): R1410, a tag counts wherever it stands
- `isNotedSurvivor` looks for all three tags anywhere in the note. In U2, 118 of the 6,090 have a carry-walk note in front and were taken as
  unnoted. The reach-prune note can stand in front too; it gets its own test row.
- **Effect on the default selection:** those move from the sample's pool to the noted group, so the sample can pick other keys.
- `isNotedNoCoverage` keeps `startsWith`: in U2 the lead stands first in all 1,019 rows, and never later.
- **Old report pairs** that hold such a survivor are refused (`confirm-merge-selection-mismatch`), and the message says to run the confirm
  again. No compatibility code before the release (ruled).
- The itests' `tagged()` looks anywhere too: a "no such note" check could miss a tag behind another note.
- Still to correct: the comment at `survivorNoteShared` that names `confirm.ts` as the reason for the order, and the README's "can start with".
- **Known and accepted:** a carry-walk note quotes up to 120 characters of a test's own error text. A test whose error holds a tag literally
  would select its mutant: one BC row too many.

## Part 2: the choice
`--confirm-noted <all|only-alone>`, default `all`. It needs `--confirm-from`. Any other value, the empty string included, is refused.

| | `all` (today) | `only-alone` |
|---|---|---|
| noted survivors | every one | only those with `[v3-only-alone-tests]` |
| noted `no-coverage` mutants | every one | none |
| sample | unnoted survivors | the same pool, the same draw |

- **The sample's pool does not change with the choice.** A noted survivor that is left out is not "unnoted".
- **No `survived` row holds the mark: refused** (`confirm-noted-none-marked`), before any generation. The run would otherwise send the sample
  alone and look like a confirmation. The message lists possible causes and states none as the cause: no survivor is in that position; the
  report comes from a LethAL older than R1406; the run used `isolateTests`, method isolation or `refusedCutTail: false`, which mark none; or it
  used `--skip-known-survivors`: a known survivor carries no mark and is never sent.
- **Recorded:** `noted?: "only-alone"` in `ConfirmGiven` AND in `ConfirmRecord` (flattened on purpose: the schema generator reads no
  heritage). The default writes nothing, so a default run's report does not change.
- **The wiring:** `cli.ts` copies the confirm options twice by hand, and a forgotten optional field compiles. The second copy becomes a small
  exported function with its own test, which also pins the sample and the seed.

## Part 3: the merge reads the choice
- It recomputes the selection with the recorded choice. Absent means `all`. Any other recorded value than `only-alone` (`"all"`, `null` and
  `""` included) is refused by name, `confirm-merge-noted-choice`, before the selection is recomputed.
- **Every refusal of today stays.** The recorded choice must give exactly the recorded selection, and the BC rows must be that selection.

## Part 4: the merged report says what BC did not measure
Points 1 and 2 are holes of today's merge too, with `all`. They are fixed for either choice, in their own commit, before the choice.
No verdict and no score moves.

**Evidence, PR-171's stored pair** (a partner project, 2026-11-18, joined on LethAL's own key: `/coord/handoff/PR-858/pr171-keyed.ts`). Of 35
noted survivors sent: 8 killed; 7 survived and settled; 17 survived and NOT settled (a named test failed at BC's baseline for 16, was skipped
for 1); 2 `error`, 1 `no-coverage`. The merged report says only "55 survivors, 52 of them measured on BC".

1. **A BC `survived` is settled only when both hold.** It applies to every `noted` row:
   - every test the `[v3-refused-test-nearby]` note names is in the BC report's `baselinePassed`;
   - every test in the v3 row's `coveringTests` is in the BC row's `coveringTests`. Without this, a test that covered the mutant on v3
     could be red or left out on BC, and nobody would have run it on the mutant there.

   A walk the reach prune stopped (`prune.stopped`) settles nothing: `coveringTests` still lists what it skipped. (r3 compared
   `prune.prunedTests`, whose names are `<codeunit id>.<method>` and match nothing; the build's review found it.)

   Names are compared whole, without case; never by prefix, never split at a dot. A row with only the reader tag names no tests, so only the
   second condition applies. A BC kill settles, other than an R1121 stub kill, which stays in `bcStubKills`.
2. **Every noted row that BC did not settle is counted, with one reason.** The first that applies, in this order:

   | reason | when |
   |---|---|
   | `bc-error` | BC `error` |
   | `bc-no-coverage` | BC `no-coverage` |
   | `bc-walk-pruned` | BC `survived` and `prune.stopped` |
   | `not-recorded` | the BC report has no `baselinePassed`; a row has no `coveringTests`; or the nearby tag stands more than once, or no name can be read from it |
   | `no-v3-covering-test` | a `nocov-noted` row BC scored `survived`: v3 has no covering test to compare |
   | `refused-test-failed-on-bc` | a named test is in the BC report's `unsupportedTests` and not in `notRunAtBaseline` |
   | `refused-test-not-run-on-bc` | a named test did not pass there for any other reason |
   | `covering-test-not-run-on-bc` | the second condition fails |

   - `totals.noted: { sent, killed, stubKilled, survivedRefusedTestRan, survivedRefusedTestDoesNotReach, survivedNoRefusedTest,
     notSettled: { <reason>: n }, notRunOnV3NotPassedOnBc? }`. All but the last add up to `sent`, the `noted` and `nocov-noted` rows.
   - The settled survivors are split on purpose. "BC's coverage says the refused test does not reach it" is weaker than "it ran": a green
     test whose coverage is missing on BC reads the same. All 7 in the evidence are of that kind.
   - Each such row carries `notSettled: <reason>`. Provenance gives the count; a console line of its own gives every part and reason.
   - **The "check first" sentence keeps the unsettled rows whose final verdict is `survived`.** A BC `no-coverage` row is not a survivor in the
     final verdicts, so it is only in the count per reason.
   - **Tests v3 did not run that did not pass on BC either**, one figure for the run: v3's `notRunAtBaseline` that are not in BC's
     `baselinePassed`. A refused test in a codeunit with no covering test, and a timed-out one, stand in no note. Absent on either side:
     "not recorded". Nothing is printed at 0.
   - The note's names are read by a parser beside the writer (`refusedNearbyNote`), with shared constants and a write-then-read test.
3. **What the choice left out:**
   - its rows get their own group, `noted-left-out`, not `unconfirmed`. Verdict and `measuredBy` stay al-runner's; `v3Note` carries the note;
   - `totals.notedLeftOut: { survivors, noCoverage }`, present only with `only-alone`, also when both are 0;
   - provenance and the console say: "5945 noted survivors and 1019 noted no-coverage mutants were NOT sent to BC (--confirm-noted only-alone);
     their verdicts are al-runner's alone". Raw numbers, as `notRunSentence` prints them.

The left-out count and the not-run sentence's nearby count need not be equal: the latter also holds BC `error` rows and known survivors.
`confirmationVersion` stays 2: no release holds a confirmation schema.

## Places to change
- `confirm.ts`: `ConfirmGiven`, `ConfirmRecord`, `ConfirmPlanInput`, `planConfirm`, the merge, the totals, the groups, the rendering.
- `cli.ts`: `RUN_FLAGS`, `FLAG_OWNERS`, the dry-run refused list, `RunCliConfig.confirm`, `--help`. `SessionConfig.confirm`.
- The BC run's own report, in `report.ts`: the `NARROWED (--confirm-from)` line and `scopeText` name the choice.
- `CAVEAT_INTERPRETATIONS["survivors-beside-unrun-tests"]` ("together with the other noted survivors") and the guide ("it cannot run only
  these") become false. Snapshots of that text move with them.
- Schemas: report, stream (`run-configured` holds the block), confirmation.
- README, the agent guide. `explain.ts` and `hybrid-gate.ts` need nothing: they read neither the choice nor the artifact.
- The guide also says: a resumed v3 report can be partly marked, because rows carried from a build before R1406 have no mark.

## Red checks
Each is one change to the code and one named test that must go red.

| # | change | must go red | the fixture must hold |
|---|---|---|---|
| 1 | nearby tag read with `startsWith` (done: red) | the selection test | a row with ONLY the nearby tag behind another note |
| 2 | `only-alone` takes every noted survivor | the selection test | a noted, unmarked survivor |
| 3 | `only-alone` keeps the noted `no-coverage` mutants | the selection test | one such row |
| 4 | left-out survivors join the sample's pool | the pool test, and `sample.unnotedSurvivors` after a merge | a sample at least as large as the pool |
| 5 | no refusal when nothing is marked | `confirm-noted-none-marked` | a sample above 0 |
| 6 | the choice is not recorded | an `only-alone` pair merges | a left-out row |
| 7 | the merge ignores the recorded choice | the same test | a left-out row |
| 8 | an unknown recorded choice is read as `all` | `confirm-merge-noted-choice` | each of the values in part 3 |
| 9 | the left-out count or sentence is dropped | the totals and the console test | also the case 0 and 0 |
| 10 | left-out rows are grouped `unconfirmed`, or lose their note | the row test | a left-out row |
| 11 | the CLI does not pass the choice on | the wiring test | - |
| 12 | a named test that failed on BC is read as passed | the settled test | `notRunAtBaseline: []` on BC |
| 13 | `no-coverage` or `error` counts as settled | all noted rows `no-coverage`; all `error` | a measured sample beside them |
| 14 | the covering-tests condition is dropped | the settled test, with the nearby tag and with only the reader tag | named test green, a v3 covering test not run on BC |
| 15 | an empty or unreadable name list settles | `not-recorded` | the tag with no names; the tag twice |
| 16 | a missing `baselinePassed` is read as all passed | `not-recorded` | a BC report without the field |
| 17 | names are compared by prefix | the settled test | `T.Post` named and not passed, `T.PostTwice` passed |
| 18 | `no-coverage` rows join the "check first" sentence | its survivors exceed the final survivors | one such row |
| 19 | the order of the reasons changes | the reason test | a row that meets two reasons |
| 20 | a stopped walk settles | `bc-walk-pruned` | `prune.stopped`, with names as a report writes them (`79100.B`) |

**Merges that must be refused, each with its exact error:**

| pair | error |
|---|---|
| `only-alone` recorded, another selection recorded | `ConfirmMergeSelectionMismatchError` |
| a narrow selection, no recorded choice | `ConfirmMergeSelectionMismatchError` |
| `only-alone`, fewer BC rows than selected | `ConfirmMergeMissingKeyError` |
| no choice, the full selection, narrow BC rows | `ConfirmMergeMissingKeyError` |

## What checks this
- **No live gate runs `--confirm-from` or `confirm-merge`** (searched: no file under `itest/` or `docs/gates/` names them). The proof is the
  offline tests. No BC publish is needed for this work.
- The v3 gate runs once, in full, on the final head, because part 1 changed the itests' `tagged()`. No figure may move.
- **Not shown by any of this:** that the narrow choice finds the false survivors of another codeunit. Only a BC run on Document Output can
  show that, and it needs its own go.

## Roadmap
R1410 is done with part 1. R1406 closed with PR-856. The two holes of part 4 get one new item, which names the choice as the reason they matter.

## Not done
- No automatic choice, and no change of the default.
- No way to send only the reader-noted survivors (`[v3-refused-reader-before-covering]`): nobody has asked.
- A BC `no-coverage` still becomes the final verdict and leaves the score's denominator (chosen in PR-169). Part 4 makes it visible.
