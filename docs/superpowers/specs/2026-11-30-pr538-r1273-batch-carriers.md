# PR-538 (R1273): which session state crosses the methods of one batched op — pre-commitment

Written 2026-11-30, before any lease or run. Task: measure, then propose the smallest fix with its DO cost, and wait for
the orchestrator's ruling before building.

## What is already known (code, not measured here)
- The baseline runs every test as its own call (`BcDevMcpBackend.runMany` refuses a baseline). Batched
  `RunMutantMany` ops run only a mutant's covering tests and the warm confirmation's unmutated replay.
- A batched op always stops at its first failing method (`stopAtFirstFailure: true`, `run-mutant-transport.ts`). So a
  test that FAILS between `BindSubscription` and `UnbindSubscription` cannot reach a later method of the same op: the
  op ends. Only a test that PASSES can leave state for the next method. R1273's carrier 1, as written ("a test that
  fails between the two"), cannot cross methods inside one op; a passing test that leaves a binding can.
- Each method is its own `Codeunit.Run` under the stock runner (`LC Run Many`), so the test codeunit's own globals are
  fresh per method.

## The probe (invented, `scripts/r1273-carrier-probe/` on branch `lethal/pr-538`)
- Target "LethAL R1273 Carrier Target" (ids 91772-91789): `R1273 Touch` with seven inert procedures `T1`..`T7`
  (`exit(7)`, never asserted), the ONLY mutation sites (`--only src/Touch.Codeunit.al`); the carriers' code under test
  (a committing `Marker`, an integration event `OnProbe`, a SingleInstance `R1273 State`).
- Tests "LethAL R1273 Carrier Tests" (ids 91790-91799): one test codeunit per carrier, each with `A_Write` (leaves the
  carrier behind, passes) and `B_Read` (passes unless the carrier reached it; then fails `CARRIED Ck ...`). Both call
  the same target procedures, so they cover the same members and, with `--no-kill-ledger`, R197's order runs `A_Write`
  first in every batch. A mutant of `Tk` is covered by exactly carrier k's pair.
  - C1: a manual binding through a LOCAL subscriber variable, never unbound.
  - C2: a manual binding held by a SingleInstance codeunit, never unbound.
  - C3: a Commit in the code under test.
  - C4: a SingleInstance global in the code under test.
  - C5: `GlobalLanguage(1030)`.
  - C6: `WorkDate(2003-03-03)`.
  - C7: a number sequence (not transactional; the reader deletes it).

## How it runs
- One lease on one of bc1-bc3, doctor before and after. Publish the plain target, then the tests app, over the dev
  endpoint. Then `lethal run --backend bcdev --only src/Touch.Codeunit.al --no-kill-ledger` with ids
  91789/91788/91787 for the selector, control and table. Then uninstall with data and unpublish both apps (tests
  first). Release only when healthy.
- **Alone** = the baseline's single-method calls (`baseline-batch-finished` verdicts). **Batched** = each mutant's
  `RunMutantMany` op, read per method from the run's store (op kind and outcome per method, and `B_Read`'s message).
- al-runner: the same two apps through `lethal run --backend al-runner-v3` on `current`, isolation `test` and
  `method` (`auto` equals `test` here: no baseline passes more tests under `method`). Offline, one heavy slot each.

## Predictions (BC 28.4, LethAL's bcdev path)
| carrier | `B_Read` alone (baseline) | `B_Read` batched after `A_Write` |
|---|---|---|
| C1 local binding | pass | pass (the binding ends with the method's local variable) |
| C2 held binding | pass | **fail, CARRIED C2** (the holder lives for the session) |
| C3 Commit | pass | pass (the runner's rollback includes committed rows, as PR-531 measured at test end) |
| C4 SingleInstance | pass | **fail, CARRIED C4** |
| C5 GlobalLanguage | pass | pass (PR-531: back to 1033 after a test) |
| C6 WorkDate | pass | **fail, CARRIED C6** (low confidence: nothing found that resets it per method) |
| C7 number sequence | **fail, CARRIED C7** (not transactional, so it crosses calls too) | not batched: `B_Read` is not green, so `T7`'s mutants are covered by `A_Write` alone |

- A difference between "alone" and "batched" for C2, C4 or C6 confirms that batched methods share one session, and
  names the carrier.
- Every `A_Write` passes alone and batched; every mutant of T1, T3 and T5 survives.
- al-runner: not predicted; measured and reported per carrier and mode.

## After the measurement
A table per carrier (alone, batched, al-runner `test`, al-runner `method`), then the smallest fix that closes the
carriers that cross, with its cost on DO (from PR-427's stores: how many batched ops and methods a fix would add or
reset), sent to the orchestrator for a ruling. Nothing is built before the ruling.
