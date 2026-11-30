# PR-543: the shaped recheck skips a shaped codeunit with no green test, pre-commitment r1

lethal-preproc, 2026-11-30. Written before code.

## Why
PR-539 measured PR-537's recheck on four Microsoft apps. In VAT Group Management, one shaped codeunit (Mock Service Test)
had 0 of 9 tests green at the main baseline. A codeunit with no green test can kill nothing in either mode: the
recheck's nested session runs its tests under `method` against the same code. Yet its survivors were still targets.
PR-540 already skips shaped codeunits that `auto` ran under `method`. This adds the second skip.

## The rule
- **Green:** a shaped codeunit is green when at least one of its tests passed in the main pass's baseline (a
  `baseline-batch-finished` verdict with outcome `pass`).
- **Not live:** a shaped codeunit with none is no longer live. A survivor whose only shaped covering codeunits are
  not live is not a target.
- **Precedence:** a codeunit that is both on `method` and not green counts under PR-540's `onMethod`, not under the
  new field.
- **Reporting:** the event `shaped-recheck-finished`, the fold and `SessionReport.shapedRecheck` carry `noGreen` (the
  codeunits) and `noGreenSurvivors` (the survivors not rechecked because only those covered them). Both are present
  only when some codeunit is skipped this way and the recheck was not skipped as a whole, as for `onMethod`. The
  console line names the skip beside the on-method skip.

## Proof
- **Red tests, both ways:**
  - a no-green shaped codeunit is skipped and counted (red: drop the rule);
  - a shaped codeunit with one green test stays a target, with no `noGreen` field (red: skip every codeunit, or read
    any verdict as green);
  - a survivor covered by a no-green codeunit and a green one stays a target through the green one;
  - on-method wins over no-green;
  - the fold carries both fields.
- **No frozen figure moves.** Leg SR's pair codeunit is green, so it is still rechecked: 4 of 4 killed.
- The schemas regenerated; VERIFY; CI.

## Amendment 1 (2026-11-30): WITHDRAWN, not merged
Built on `lethal/pr-543` (4fdedc1f5; VERIFY passed, red checks done), then withdrawn after the Opus review.
- **The premise was wrong.** "A codeunit with no green test can kill nothing in either mode" was never measured. A
  codeunit at 0 green under `test` is exactly the R956 case: `auto` never runs it under `method`, so it could pass
  there.
- **The rule can never change a target either.** A test that is red at baseline is never run against a mutant, so it
  covers nothing, and a shaped codeunit with no green test never appears in a survivor's covering codeunits.
  - Measured on PR-539's VAT run: Mock Service Test covers 0 mutants. All 201 targets came from Representative
    Logic, which PR-540 now skips.
- **So the skip is dead code.** It would only add a `noGreen` list whose survivor count is always 0.
- **Mock Service Test under `method`** (baseline only): 9 of 9 are still refused, on an unrelated GetUrl refusal. So
  R956 lost nothing there. R956's general case stays unmeasured; R1269 records it.
