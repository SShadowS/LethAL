# A resume refuses when a baseline test turned red under verdicts it carries (R1298, PR-776)

r4, 2026-12-14: r3 after two rounds of adversary review, approved by the orchestrator, with the three additions asked for. Written against `lethal/pr-857` (2364a8a3c), whose carry loop this changes.

**The owner's ruling (2026-12-02, option A):** measure how often drift happens, then refuse by default, with `--accept-baseline-drift`.

**The orchestrator's ruling (2026-12-14):** refuse only when the changed test touches a mutant. The message names the test, both grades, the number of
mutants touched, and both ways on.

## Words
- **Grade:** green (the test passed at baseline, so its coverage counts) or red (anything else).
- **Flip:** a test whose grade now differs from its grade in an earlier run of the resume chain, for the same instrumented tree.
- **Prior run:** the run `--resume` or `--resume-run` names. Verdicts are carried from that run's rows only.
- **Usable verdict:** a verdict of the prior run that the carry rules would carry, or would carry if a green test still covered the mutant.

## What happens today (PR-595)
Each batch compares its baseline with every earlier run of the chain. A flip gives a warning, the caveat `resume-baseline-drift`, and the field
`resumeBaselineDrift` with the tests and the mutants. The run goes on.

## The measurement
Stored runs only, a copied run counted once: `/coord/handoff/PR-776/drift-rate.ts` and `.out`.

| resumed runs | 76 |
|---|---|
| ran a baseline that could be compared | 22 |
| recorded that they reused an earlier run's baseline (17 v3, 9 bcdev); compared with the older runs | 26 |
| ran a baseline, with no earlier one of the same tree and test app | 3 |
| left neither a baseline snapshot nor a record of a reuse: cannot be compared this way | 25 |
| **met a flip** | **2, both in c8** |

- c8's run 3 ran its baseline again and found the test red. Its run 4 reused run 3's red baseline, and the rule must see that too.
- A separate count by batches (`measurement.md`, the same stores) found 1 changed grade in 21 compared batches. Over any two neighbouring baselines, resumed or not, it found 10 in 374: c8, a probe that writes a
  company, and 8 from al-runner's first months.
- So a refusal is rare on what we have stored. Limits: the numbers are small, and nearly all of it is one app.

## Which mutants does a flip touch?
`T` is a test that was green in an earlier run of the chain and is red now. "T covered `m`" is read from the newest earlier run that has T green with stored coverage.

| `m` in this resume | why | touched |
|---|---|---|
| no verdict is carried, and T covered it | it is scored without T, so a kill can be missed. This is c8. | **yes** |
| no verdict is carried, a green test covered it in that earlier run, and none does now | it lost its cover when T turned red, perhaps in an accepted resume in between | **yes** |
| has a usable verdict, but no green test covers it now, whatever T covered | it becomes `no-coverage` or `error` | **yes** |
| carried kill, and T is the killer, whatever T's stored coverage says | this baseline could not give that kill | **yes** |
| carried survivor that T covered, but its row does not name T among the tests it faced | an earlier resume scored it after T had turned red | **yes** |
| carried survivor that faced T | it survived T and the others, so it survives the others | no |
| carried kill by another test | it stays a kill | no |
| skipped by `--skip-known-survivors` | it faced every test that covers it now (R644) | no |

The second and third rows do not ask for T's coverage, because a red T can change how other tests cover a mutant: the line rule holds only when every green test has line coverage.

The fifth row is the case r1 missed. Run 1 scores with T green. Run 2 goes on with T red, so some mutants never face T. Run 3 carries both kinds.

### Red to green: the carry already handles it
The danger: a mutant survived while T was red, so it never met T. T is green now and might kill it. Carried, it would be a false survivor.

**It is not carried. It runs again, against T too.** Each survivor's row holds the tests it ran against. `facedEveryCoveringTest` (R646) carries it only when every test that covers it now is in that list. A test that was red is not.

| the earlier row of a mutant that T covers now | what the resume does |
|---|---|
| `survived`, scored while T was red | runs again; named and counted in the warning `resume-tests-not-faced` |
| `survived`, with no list of tests (an old row) | runs again; `resume-survivor-no-record` |
| `no-coverage` | never carried (R621); runs against T now |
| `killed` by another test | carried: a kill needs one test only |
| skipped through `--skip-known-survivors` | the same rule (R644): runs again, `history-tests-not-faced` |

- The list stays true over several resumes: a carried survivor keeps the list from the run that scored it.
- Existing tests hold this: `r644-source-baseline-lend.test.ts` has this very case ("M scored while the killer was red; the resume's baseline has it green: M re-runs, killed"), and `pr456-restart.test.ts` has it for a server restart.
- **In the stored resumes it did not happen:** of the 22 that ran a comparable baseline and the 26 that reused one, none has a red-to-green flip. Both flips found are green to red.

So red to green does not refuse. The flip still gives the warning and the field. This is narrower than "the changed test touches a mutant". The orchestrator confirmed it (2026-12-14).

## The rule
In each batch of a resume, after the covering sets are known and before `select` records a row:

1. Find the flips, but only against runs whose rows can be in the report. Walk the chain from the prior run back, and stop after the first run that carried no row in this batch: all its rows are its own, so nothing older is
   in the report. A run's rows of this batch are found by the tree hash (its snapshot, or the one it recorded reusing), never by this run's batch number: another `--max-guards-per-batch` gives the same tree another number. When the
   run's number is not known, the walk goes on. (Today every run of the chain is compared.) The R904 stop (some tests red while the demo data is off) still comes first.
2. **If the prior run has no usable verdict for any mutant of the batch, do not refuse.** All its rows then rest on today's baseline. The same holds for a restart-mode batch (PR-456) whose fresh baseline differed.
3. Refuse if at least one mutant is touched, or if a test turned red and no run stored its green coverage (`coverageUnknown`): then nobody can say that it touches none.
4. Do not refuse on `unknownRuns` or `chainCut`. The flip comparison has nothing to read there. They stay in the report as now.

**Coverage mode "none":** T covered every mutant.

**The killer's name.** A stored killer can be a bare method name. A bare name equal to T's method counts as T. A kill with no stored killer counts as T's where T covered the mutant: nobody can say that it was another test.

### One decision, used twice
The check must know what the carry loop will do. Today the loop decides and records in one pass. The decision moves into one function, in today's order: `carriedVerdictFor`, the restart rule, "faced every covering test",
R1409's newer verdict. No rule in it changes. Two things must not leak from the check:
- `carryRecord` adds a refused key to a set that feeds the `carry-refused-renumbered` warning. The check passes an index with a set of its own, so only the loop adds to the session's.
- The set of mutants skipped by history is decided before the check, and recorded after it.

Seeding the kill ledger and the counters stay in the loop.

## The refusal
A typed error, `ResumeBaselineDriftError`, extending `Error`; exit code 1, as the other resume refusals. The drift event and the warning are emitted first, so the events file has every flip.

> resume-baseline-drift-refused: batch 0: 1 baseline test is red now and was green in an earlier run: Codeunit.Method (green in run 1, red now). 142 mutants depend on it, so a report that carries
> run 2's verdicts would mix two baselines. Run without the resume flag to score everything on today's baseline, or pass `--resume-run 2 --accept-baseline-drift` to go on: the report then lists the 142
> mutants (R1298).

- It shows five tests at most and says how many more there are.
- A batch where no test is green is not decided here, but by the next rule.

## A separate rule: no green test (the orchestrator's rulings, 2026-12-14)
This is not drift: it needs no flip and no earlier baseline.

**On a resume, a batch with no green test is refused when an earlier run of the chain has a kill or a survivor for one of its mutants.** With the flag or without it, with a stored baseline or without one, and after a server restart too.
- **Why:** every mutant of the batch would become an `error`, and a newer error keeps the earlier verdict from being carried later (R1409). Good verdicts would be lost. The flag accepts a changed test; it cannot make a batch
  without a green test say anything.
- **If no earlier run has such a verdict,** nothing can be lost: the run goes on and records the errors, as before.
- **Which verdicts count:** `killed`, `timeout-killed`, `survived`, `known-survivor`, in any run of the chain, matched with R1409's own key (syntax, object, procedure, operator). A row of a lost batch or a degraded window counts as an error.
- **The error:** `ResumeNoGreenBaselineError`, with its own text: no baseline test passes, the note with the cause (`noGreenBaselineNote`, with the backend's line, such as missing demo data), how many mutants have an earlier verdict, that those are kept, fix the cause, then resume.
  The drift event and warning still come first when there are flips. The refused run is abandoned as below.
- **The text names the run that holds the verdicts:** the newest run of the chain that has one. When that is not the prior run, it says that resuming the prior run scores the batch again and that `--resume-run` with the named run can carry them, where no newer run or server restart prevents it, at the cost of what the prior run scored itself.
- **The run's own red baseline is dropped** on every batch with no green test, refused or not. **A stored baseline in which none of this session's tests is green is never reused:** the baseline runs again (`resume-baseline-not-reused`). So a cause that is gone is seen at once.
  The other run's row stays: with another `--tests-only` it can hold green tests that a later resume must compare with.
- **Accepted:** a refusal where a newer run already keeps the held verdict from being carried. It is loud, and fixing the cause ends it.

## After a refusal, either kind

**What a refusal leaves behind**
- `select` has recorded no row for the refused batch. Rows from before it can exist: skipped stranded mutants and compile errors, all `error`.
- **The refused run is marked abandoned** (`store.abandonRun`, as R786 does). Otherwise a plain `--resume` would pick it, because its earlier batches have usable rows. A resume reads only the named run's rows, so the
  prior run's verdicts for the later batches would be lost without a word. Marked, `--resume` finds the prior run again.
- `--resume-run <refused run>` is refused with its own reason: that run was stopped for baseline drift or because no test passed, and which run to resume. Today's text would wrongly say that it was scoped differently.
- The cost: verdicts the refused run scored itself in earlier batches are scored again. The message gives that number when it is not zero (killed, timeout-killed and survived rows), and the guide names this cost.
- **Can that happen on a full DO run?** On al-runner-v3, no: every stored full DO run has one batch (c8's four runs, T1, T3, do1), so a refusal comes before any scoring. On bcdev it depends on `--max-guards-per-batch`. Without it there is
  one batch. With the runbook's 800 for a partner project, the 43,511 mutants make at least 55 batches, and a refusal can come after hours. In the stores, only four runs have more than one batch, all with 10 mutants.
- **Its baseline snapshot is not deleted** (except when no test is green, above). The next resume normally reuses it and meets the same flip. It is not always usable: a run with a closed test app stores it as pending, and a baseline with a test LethAL stopped
  stores none. Then the baseline usually runs again.
- If an older green snapshot is reused while T is really red, no flip is seen. That exists today. It gives no false kill on bcdev or al-runner-v3: a kill counts only after its test passed again without the mutant (checked in the code for every kill path, not run). Those rows
  become errors. A flaky test can pass that check by chance, as today.

## `--accept-baseline-drift`
- It takes no value and allows every flip of that run, in every batch that has a green test. It skips the refusal and nothing else: which rows are carried does not change.
- The campaign fence denies it, beside `--allow-large-run` and `--retry-stranded`: accepting drift is a person's decision about one run (the orchestrator's ruling, 2026-12-14).
- It is refused without `--resume` or `--resume-run`, before anything is built or leased.
- It is not part of the run's configuration fingerprint. The first run could not have had it.
- It is not inherited: the next resume needs it again while a touched mutant is there. The fifth row of the table is what makes this true.

## What the report says
- **`resumeBaselineDrift.tests`:** every flip, as today, both directions.
- **`resumeBaselineDrift.mutants`:** the touched mutants. Today's list is made from T's coverage alone: it has rows that cannot change, and it can miss rows two, three and four of the table.
- **The caveat `resume-baseline-drift`:** only when a mutant is touched or `coverageUnknown` is not empty, and the batch has a usable verdict. Its text says that the user accepted the drift. Any other flip is in the field,
  the warning and the console line.
- No new field.

## Known limits
- **Between batches.** A run that never scored a batch is not compared there. If a test turned red between batch 0 (run 1) and batch 1 (run 2), each batch is consistent in itself and nothing is said.
- **Never compared, so never refused and no caveat:** runs with `--isolate-tests`, method or auto isolation, or the batching switch off, which store no baseline snapshot; and a batch whose instrumented tree changed.
- **A reused baseline is not a new grade.** On bcdev the tests do not run again, so a test that turned red since is not seen. On al-runner-v3 the daemon checks every test's outcome first. R1131 runs the bcdev baseline again when the start date changed.
- **A flaky test.** On bcdev its red baseline is normally reused by the next resume, so trying again does not help. A fresh run does.
- **Only the grade is compared.** A test that still passes but covers other code now is R646's matter for survivors and is not seen for kills.

## Tests (each red before its fix)
Session tests beside the ones for PR-595 in `r619-one-lend.test.ts`:
1. c8's shape (the test alone covers the mutants, green then red): refused. The text has the test, both grades, the count, the run where it was green, the prior run and both ways on. `select` recorded no row.
2. The same with the flag: it finishes, the same mutants are listed, and the caveat is there.
3. **Three runs:** green, then red and accepted, then a plain resume with T still red, every mutant with another green cover. Refused, and the list holds exactly the survivors that never faced T.
4. A carried kill whose killer turned red: refused, also when T's stored coverage does not show the mutant. A carried kill by another test, nothing else touched: not refused, no caveat, the flip still in the field.
5. Carried survivors that all faced T and keep another green cover: not refused.
6. Red to green: not refused, and the survivor it covers runs again.
7. A red T switches the line rule on, and a mutant T never covered loses its cover: refused, and that mutant is listed.
8. A test turned red with no stored green coverage: refused, and the text says that the mutants cannot be counted.
9. Unknown runs and a cut chain alone: not refused (today's tests, unchanged).
10. All red: refused with its own text, with the flag too, also when the flag was given for a partly red batch 0 and batch 1 is all red; the snapshot is gone, and once the cause is fixed the next resume goes on. With the demo data off and some tests red: R904's stop, as today.
11. Two batches, the flip in the second: the refused run is abandoned, plain `--resume` finds the prior run, and with the flag its second-batch verdicts are carried.
12. A prior run with no usable verdict for the batch: not refused. **Four runs:** run 1 scores part of batch 1 with T green, run 2 crashes before batch 1, run 3 scores part of it with T red, run 4 resumes run 3 with T red: not refused, no caveat.
13. After a refusal the next resume reuses the red snapshot and sees the same flip (open test app).
14. The flag without a resume flag: refused before the backend is asked for anything.
15. Restart mode with an unequal baseline: not refused, no caveat.
16. `--skip-known-survivors` with a resume: the skipped mutants are not counted.
17. `--resume-run` of a refused run: refused, and the text names drift and the run to resume.
18. Three runs where the line rule took a mutant's cover in the accepted second run: the third run counts it.
19. The carry decision alone, as a table test: every outcome the loop has today. And the check adds nothing to the renumbered warning.
20. Another batch size between the runs, so the same tree has another number: a flip is not missed, and a run that scored the batch itself causes no refusal. The same when the middle run reused its baseline under another number.
21. All red with no flip to see: no stored baseline; after a server restart (in `orchestrator.test.ts`); and only an older run of the chain has the verdict. Each is refused, and the next resume carries the verdicts.
22. All red and no earlier verdict: goes on as before, and no run keeps its red baseline. A stored baseline with no green test is not reused, and stays with the run that stored it.

Numbers 7, 15 and 18 are tests of the pure rule and of the carry decision, not sessions: the line rule and the restart have their own session tests.

Today's drift tests that expect a finished report after green to red need the flag. They keep their other assertions, except where the mutant list changes.

**Gates:** no gate fixture should have a flip, so no figure should move. The full v3 gate and `itest:lend` run because the carry loop moves.

## Order
Built on top of `lethal/pr-857` (the orchestrator's go, 2026-12-14). It merges after PR-857. If `itest:lend` finds something there, this branch is rebuilt on the fix.
