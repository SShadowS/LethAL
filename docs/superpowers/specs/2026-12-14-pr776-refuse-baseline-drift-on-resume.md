# A resume refuses when a baseline test turned red under verdicts it carries (R1298, PR-776)

Draft r1, 2026-12-14. Nothing is built. Written against `lethal/pr-857` (2364a8a3c), whose carry loop this changes.

**The owner's ruling (2026-12-02, option A):** measure how often drift happens, then refuse by default, with `--accept-baseline-drift`.

**The orchestrator's ruling (2026-12-14):** refuse only when the changed test touches a mutant. The message names the test, both grades, the number of
mutants touched, and both ways on.

## Words
- **Grade:** green (the test passed at baseline, so its coverage counts) or red (anything else).
- **Flip:** a test whose grade now differs from its grade in an earlier run of the resume chain, in the same batch and for the same instrumented tree.
- **Prior run:** the run `--resume` or `--resume-run` names. Verdicts are read from that run's rows only.

## What happens today (PR-595)
Each batch compares its baseline with every earlier run of the chain. A flip gives a warning, the caveat `resume-baseline-drift`, and the field
`resumeBaselineDrift` with the tests and the mutants. The run goes on.

## The measurement
Script and output: `/coord/handoff/PR-776/drift-rate.ts`, `drift-rate.out`. 2,026 stores, a copied run counted once.

| resumed runs | 76 |
|---|---|
| stored no baseline of their own (they reused one, or ended before it) | 51 |
| had no earlier baseline of the same tree and test app | 3 |
| could be compared | 22 |
| **had a flip** | **1** (c8) |

In c8 the test covers at least 87 mutants in the stored rows. 22 fresh repeats of the same tree and test app had no flip.
So on what we have stored a refusal is rare, and the one case is a case it should catch. Limits: 22 is a small number, and these are mostly our own two apps.

## Which flips change a verdict?
`T` is the flipped test, `m` a mutant of the batch.

**T was green and is red now.** `m` was covered by T in the newest earlier run that has T green with stored coverage.

| `m` in this resume | what changes | counts |
|---|---|---|
| has no carried verdict: it is scored now, or settled without a test (`no-coverage`, `error`) | T no longer runs against it, so a kill can be missed. This is c8. | **yes** |
| carried kill, and T is the killer | this baseline could not give that kill | **yes** |
| carried verdict, but no green test covers it now | the carried verdict is not used; `m` becomes `no-coverage` or `error` | **yes** |
| carried kill by another test, which covers it and is green now | nothing | no |
| carried survivor, still covered by a green test | nothing: it survived T and the others, so it survives the others | no |

**T was red and is green now.** No row keeps a verdict that the new grade contradicts:
- a carried survivor that T covers now never faced T, so it is run again (R646);
- a stored `no-coverage` is never carried (R621), and a mutant scored now faces T;
- a carried kill stays a kill, whatever else covers it.

**So only green to red can refuse.** This is narrower than "the changed test touches a mutant": red to green can touch many mutants, but the resume already
corrects those rows. It still gives the warning and the field. **For the orchestrator to confirm.**

## The rule
In each batch of a resume, after the covering sets are known and before any row of the batch is recorded:

1. Find the flips, as today.
2. Count the mutants that count by the table above. Call them the **touched** mutants.
3. Refuse if there is at least one touched mutant, or if a test turned red and no run stored its green coverage (`coverageUnknown`): then nobody can say that it touches none.
4. Do not refuse on `unknownRuns` or `chainCut`. There is no flip to name. They stay in the report as now.
5. Do not refuse a batch in restart mode (PR-456) whose fresh baseline differed. It carries nothing, so all its rows rest on today's baseline.
6. A batch where no test is green now refuses too when it has a flip: every mutant of it is touched.

**Coverage mode "none":** T covered every mutant, so every mutant in the first three rows of the table counts.

**The killer's name.** A stored killer can be a bare method name. A bare name equal to T's method counts as T.

### One decision, used twice
The check must know what the carry loop will do. Today the loop decides and records in one pass. The decision moves into one pure function (carry, or run again and why), in this
order: `carriedVerdictFor`, the restart rule, "faced every covering test", R1409's newer verdict. The loop and the check both call it. No rule in it changes.

## The refusal
A typed error, `ResumeBaselineDriftError`, extending `Error`; exit code 1, as the other resume refusals. The drift event and the warning are emitted first, so the events file has every flip.

> resume-baseline-drift-refused: batch 0: 1 baseline test changed grade since run 2, whose verdicts this resume would carry: Codeunit.Method was green in run 1, red now. 142 mutants
> depend on it, so the report would mix two baselines. Run without the resume flag to score everything on today's baseline, or pass
> `--resume-run 2 --accept-baseline-drift` to go on: the report then lists the 142 mutants (R1298).

It shows five tests at most and says how many more there are.

**What a refusal leaves behind, and why the message names the run id:**
- Earlier batches of the refused run keep their rows. The refused batch has none.
- A later plain `--resume` takes the newest unfinished run that has a usable verdict. With one batch that is the prior run. With several it can be the refused run, and a resume reads
  only the named run's rows. The prior run's verdicts for the refused batch and the later ones would then be scored again. So the message names the prior run. Its cost: what the refused run
  scored in earlier batches is scored again.
- **The refused run's baseline snapshot stays stored.** If it were dropped, the next resume on bcdev could reuse the older snapshot with T green. T would then run against mutants although it fails
  without one, and every mutant it covers would read as killed.

## `--accept-baseline-drift`
- It takes no value and allows every flip of that run, in every batch. It skips the refusal and nothing else: which rows are carried does not change.
- It is refused without `--resume` or `--resume-run`, before anything is built or leased.
- It is not part of the run's configuration fingerprint. The first run could not have had it.
- It is not inherited: the next resume in the chain needs it again if the flip is still there.

## What the report says
- **`resumeBaselineDrift.tests`:** every flip, as today, both directions.
- **`resumeBaselineDrift.mutants`:** only the touched mutants. Today it also lists rows that cannot change (the last two rows of the table, and red to green).
- **The caveat `resume-baseline-drift`:** only when a mutant is touched or `coverageUnknown` is not empty. Its text says that the user accepted the drift. With no touched mutant the flip is in the
  field, the warning and the console line.
- No new field. A report with this caveat can only come from an accepted resume.

## Known limits
- **Between batches.** A run that never scored a batch is not compared there. If a test turned red between batch 0 (run 1) and batch 1 (run 2), each batch is consistent in itself and nothing is said.
- **Only the grade is compared.** A test that still passes but covers other code now is R646's matter for survivors and is not seen for kills.
- **A reused snapshot is not a new grade.** On bcdev a resume that reuses the stored baseline does not run the tests, so it sees no flip. R1131 runs the baseline again when the start date changed.
- **A flaky test.** On bcdev its red baseline is reused by the next resume, so trying again does not help. A fresh run does.
- **`--skip-known-survivors`, `--confirm-from` and campaign compare** are not changed.

## Tests (each red before its fix)
Session tests beside the ones for PR-595 in `r619-one-lend.test.ts`:
1. c8's shape (the test alone covers the mutants, green then red): refused. The text has the test, both grades, the count, the prior run id and both ways on. No row of the batch is recorded.
2. The same with the flag: it finishes, the same mutants are listed, and the caveat is there.
3. A carried kill whose killer turned red: refused. A carried kill by another test, nothing else touched: not refused, no caveat, the flip still in the field.
4. A carried survivor that keeps another green cover, nothing else touched: not refused.
5. Red to green: not refused, and the survivor it covers is run again.
6. A test turned red with no stored green coverage: refused, and the text says that the mutants cannot be counted.
7. Unknown runs and a cut chain alone: not refused (today's tests, unchanged).
8. All red: refused.
9. Two batches, the flip in the second: the first batch's rows stay. `--resume-run <prior> --accept-baseline-drift` carries the second batch's verdicts.
10. After a refusal the refused run's snapshot is still there, and the next resume sees the same flip.
11. The flag without a resume flag: refused before the backend is asked for anything.
12. Restart mode with an unequal baseline: not refused.
13. The carry decision alone, as a table test: every outcome the loop has today.

Today's drift tests that expect a finished report after green to red need the flag. They keep their other assertions, except where `mutants` becomes shorter.

**Gates:** no fixture has a flip, so no figure should move. The full v3 gate and `itest:lend` run because the carry loop moves.

## Order
After PR-857 is merged. PR-863 also changes a resume refusal's text (`KillLedgerResumeError`), not this code.
