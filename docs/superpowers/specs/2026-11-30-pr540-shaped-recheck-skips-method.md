# PR-540: the shaped-survivor recheck skips codeunits `auto` already ran under `method` — pre-commitment

Written 2026-11-30, before any gate run. Found by lethal-preproc on Microsoft PaymentPractices: PR-537's recheck
re-ran all 323 survivors under `method` for a shaped codeunit that `auto` had already switched to `method`. It found 0
kills (none possible: the same mode) and took 266 s, 16% of the session.

## The change
- **The filter.** `runShapedRecheck` reads the main pass's per-codeunit mode from the backend it is already given
  (`backend.isolationOf`, at the recheck: after `auto` chose). A shaped codeunit whose mode is `method` is dropped
  before the targets are chosen.
  - A survivor covered only by such codeunits is not a target.
  - A survivor that is also covered by a shaped codeunit still on `test` stays a target, through that one only.
  - A codeunit whose parsed id is not a number cannot be looked up, so it stays in (it is rechecked).
- **The report.** `shaped-recheck-finished` and `SessionReport.shapedRecheck` gain `onMethod` (the dropped codeunits'
  names) and `onMethodSurvivors` (the survivors not rechecked because of them). Both are present only when any
  codeunit was dropped. The banner line names them as skipped.
- Nothing else moves: no caveat, no row field, no orchestrator change (the backend is already passed).

## Predictions
- **Leg SR (al-runner-v3) does not move.** Its "Shaped Pair Tests" passes its baseline under both modes, so `auto`
  keeps it on `test`; no `onMethod` field. Its frozen baseline (4 killed by `B_ValueIsRight`) and its session figures
  (targets 4, killed 4, baselineTests 2) are unchanged.
- **No other frozen v3 figure moves.** RC and TC set `test` explicitly (the recheck is skipped as today). No other leg
  runs `auto` with a shaped codeunit.
- **PaymentPractices** (not re-run here): the shaped codeunit is in `onMethod`, its 323 survivors are counted in
  `onMethodSurvivors` and are not in `targets`, and the recheck's 266 s become about 0. No verdict moves: the dropped
  recheck could not kill.
- **The BC gates are untouched:** the recheck exists on v3 only.

## Red tests (both ways)
- A codeunit on `method` is not rechecked and is counted.
- A codeunit on `test` is rechecked as before, with no `onMethod` field.
- Mixed: only the codeunit still on `test` makes a survivor a target.
- The fold copies both fields.
