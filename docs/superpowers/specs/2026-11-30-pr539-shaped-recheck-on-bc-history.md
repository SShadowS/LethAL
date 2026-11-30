# PR-539: PR-537's shaped-survivor recheck on a Microsoft test app, pre-commitment r1

lethal-preproc, 2026-11-30. Written before the run is read.

## What
PR-537 (R1269 (b)) re-runs, under isolation `method`, each v3 `auto` survivor whose covering codeunits include a
test codeunit that keeps state across its tests. A nested kill turns the survivor into `killed`. DO gave it nothing to
do (PR-534: 47 shaped survivors, 0 flips). Microsoft's suites are where the exposure is: 1,260 of 1,955 test codeunits
there have an Initialize guard.

## The run
- **The app:** Microsoft's PaymentPractices from BC.History (R-882's copy), the whole app with its test app.
  - Its one test codeunit, `Payment Practices UT` (36 tests), has an Initialize guard.
  - R-890 used the same packages (28.4.53241.56646).
- **The runtime:** v3 `auto`, LethAL master (with PR-537), al-runner `current`. Offline; one heavy slot. No BC.

## What is reported
- The shaped survivors (the recheck's targets).
- The flips (survived → killed), each with its killing test and failure.
- The recheck's cost (its `elapsedMs` and baseline tests) against the main pass.
- **A spot check of at least 5 flips, by reading the test and the mutant.** Does the killing test really observe the
  mutated behaviour once its setup runs again? Or does it fail for a reason the mutant does not cause, such as an
  isolation artefact? Only the first is a true kill.
- **A false flip is a false kill:** reported to the orchestrator at once and filed.
- **If no flip:** the shaped survivors are read for why the recheck does not kill them. Either the tests do not observe
  the setup, or they would on BC too.
- An R1269 note with the tally.
