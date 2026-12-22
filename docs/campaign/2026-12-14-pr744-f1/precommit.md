# PR-744 step 2, f1 only: pre-commitment

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Written 2026-12-14, before the run. Roadmap item: R1282. Evidence: `/coord/handoff/PR-744/` (private DO data; counts and names only
here).

**Question.** al-runner now runs 141 of the 419 tests of a partner project that it refused for a number sequence. Do its verdicts on f1 match BC's?

- **f1** is a partner codeunit, 1,703 mutants.
- **BC side:** PR-427's stored bcdev runs `tm7-a` and `tm7-b`. No server is needed.
- **Old al-runner side:** PR-551's email run (main-652f16918, with demo data).

**The run.** LethAL master at the run's commit, al-runner `current` = edge-c45721d7d, PR-427's app and tests, PR-551's config except the
binary path and a cache filled with the BC 29 demo data, `--only` f1, `--tests-only "src/Features/Email/**"`, a fresh store. The join
is on the full site key.

**The rule scored (R1282).** A verdict is TRUSTED unless al-runner says `error`, or a test that covers the mutant on BC's baseline is
red at al-runner's baseline.

## Before (from the stored runs)
- Same verdict as BC: 1,507 of 1,703.
- BC kills that al-runner missed: 155. For 147 the cause was a number sequence and BC's killing test runs now; for 7 that test is
  still refused; 1 had another cause.
- Mutants that al-runner kills and BC calls survived: 3.
- Trusted: 520, with 0 missed kills and 0 extra kills.

## Expected now
- At least 140 of the 147 kills come back. The 7 stay missed, unless another test kills them.
- Same verdict as BC: 1,640 to 1,660 of 1,703.
- Trusted: about 1,096 (1,050 to 1,150), with 0 missed and 0 extra kills.

## What counts as a disagreement
1. **Missed:** BC killed the mutant; al-runner says survived, no-coverage or error.
2. **Extra (the wrong direction):** al-runner killed it; BC says survived, no-coverage or error. For each one, al-runner's killing
   test is looked up at BC's baseline:
   - red on BC (the headless session): BC could not have seen the kill. Counted apart, not a fault;
   - green on BC, and it covers the mutant there: **a false kill, a BLOCK**, also outside the trusted part;
   - BC gave `error`: not judgeable, counted apart.
3. **Survived against no-coverage**, either way: counted, not a fault of the verdict.

The 3 known extra kills are expected again and get the same reading.

## What the results mean
- **al-runner's verdicts can be trusted on f1:** 0 missed and 0 unexplained extra kills among the trusted, and at least 1,050 trusted.
  It says something about f1 under this rule, not about the whole project.
- **Not trusted:** 1 or more missed kills, or 1 or more false kills, among the trusted. Each is named, with its cause.
- **The upstream fix did not reach the verdicts:** fewer than 140 of the 147 come back. Each one that does not is traced first.
- **Void until explained:** a heat stop, a `test data is off` note, or BC sites missing from the join. A suspend of server1 voids the
  timing, not the verdicts.

## Cost
Estimate 1.8 h (1.2 to 2.1) on 8 cores, from the old run's 4.6 s per covered mutant. It is stopped at 2 h with one SIGTERM and then
resumed. After a resume, each of the 1,703 site keys must appear exactly once before anything is scored.
