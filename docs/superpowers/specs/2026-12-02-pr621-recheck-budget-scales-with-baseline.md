# PR-621 pre-commitment: the withheld-kill recheck's budget scales with its own baseline time (R1299, option 2)

The ruling (orchestrator, 2026-12-02) picks option 2 of `/coord/handoff/PR-596/design.md`. Under PR-596 the withheld-kill
recheck (PR-144) has a fixed budget, `alRunnerV3.recheckBudgetSeconds` (default 3,600 s). On a loaded host that turns
load into errors: c7 left 0 targets unreached, c8 left 36. PR-596's named shortfall (the per-row note, the
`recheck-budget-exhausted` warning and caveat) stays as the fallback. Option 3 (a resume of the recheck) is not built.

## The measured figures (the nested session's `phase-left recheck` detail)

| run | targets | generate | deploy | baseline B | mutant phase | total | scored |
|---|---|---|---|---|---|---|---|
| c7 (`/coord/handoff/PR-546/c7/`) | 419 | 13.5 s | 25.3 s | 528.3 s | 973.4 s | 1,546 s | 419 |
| c8 (`/coord/handoff/PR-572/c8/`) | 419 | 49.8 s | 127.6 s | 1,674.8 s | 1,757.3 s | 3,651 s | 383 |

- The quiet per-target mutant cost is 973.4 / 419 = 2.32 s (c7).
- The loaded per-target mutant cost is 1,757.3 / 383 = 4.59 s (c8).
- c8 needed about 3,651 + 36 × 4.59 = **3,816 s** to score all 419, that is 2.28 × its baseline.

## The formula

With C the configured `recheckBudgetSeconds`, T the recheck's target count, and B the nested session's baseline time so
far in seconds (the sum of its `phase-left baseline` events):

```
budget = min(2 × C, max(C, 2 × B + 2.5 × T))
```

- **k = 2.** The time before and around the mutant phase grows with load as the baseline does. In c8, generate +
  deploy + the load share of the mutant phase come to about 1.3 × B; the 2.5 s per target covers the rest. With k = 2,
  c8's budget clears its need by 582 s (15 %). The budget is rounded up to whole seconds.
- **perTarget = 2.5 s.** This is c7's quiet per-target mutant cost (2.32 s), rounded up. It is the floor of what each
  target costs on a quiet host.
- **The hard upper bound is 2 × C** (7,200 s by default). A recheck never takes more than twice what its config
  allows; c8 needs 1.22 × C. It is tied to the knob the user already sets, so no new config field is added.
- **When it applies.** The nested session starts with the upper bound as its budget, because B is not known until a
  baseline ends. At each nested `phase-left baseline` the budget is set by the formula. A budget at least C, from
  max(C, ...), means a recheck that fit before still fits.
- **Only the withheld-kill recheck.** The shaped-survivor recheck (PR-537) shares the nested runner but keeps its fixed
  budget; the follow-up is [[R1313]].
- **The fallback.** When even the scaled budget runs out, PR-596's note, warning and caveat appear as before. They
  name the scaled budget and its inputs.

## Where it shows

- The main run's `phase-left recheck` detail gains the budget and its inputs, for example
  `budget 4398 s = min(7200, max(3600, 2 × 1674.8 + 2.5 × 419))`. A recheck whose session never ended a baseline
  shows `budget 7200 s (no baseline ended: the upper bound)`.
- The `recheck-budget-exhausted` warning line carries the same text.
- No new event type, no new `SessionReport` field and no new config field.

## Expected readings (a difference is a BLOCK)

- **c8's figures in the formula** (a unit test feeds them): budget = min(7,200, max(3,600, 3,349.6 + 1,047.5)),
  rounded up, = **4,398 s**. That is at least the 3,816 s c8 needed, so its 36 unreached targets would have fit.
- **c7's figures:** max(3,600, 1,056.6 + 1,047.5 = 2,104.1) = **3,600 s**, the configured value. c7 does not change.
- **The DO gates on a quiet host:** no figure moves. A quiet recheck finishes well under C (c7: 1,546 s of 3,600), and
  the formula never gives less than C. A budget that never binds moves no verdict.
- **The v3 gate on `current`:** no figure moves. Its two recheck legs set C = 1,800 s and finish in seconds.
- **Tests, each red-checked:**
  - a slow baseline scales the budget up;
  - a fast baseline keeps C;
  - the upper bound 2 × C holds;
  - when even the scaled budget runs out, PR-596's note and warning still appear, naming the scaled budget.
