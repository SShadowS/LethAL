# PR-622 pre-commitment: the shaped-survivor recheck gets the named shortfall and the scaled budget (R1313)

Two earlier changes covered only the withheld-kill recheck (PR-144):
- PR-596 ([[R1299]]) named a recheck's budget shortfall;
- PR-621 scaled that recheck's budget with its own baseline time:
  `docs/superpowers/specs/2026-12-02-pr621-recheck-budget-scales-with-baseline.md`.

The shaped-survivor recheck (PR-537, `shaped-recheck.ts`) uses the same nested runner and the same configured budget,
`alRunnerV3.recheckBudgetSeconds` (C). This change gives it both.

## What a shortfall means here

A shaped target is a main-pass `survived` row. The recheck turns a row into `killed` only on a reproduced nested
kill; every other target stays `survived` with no event. So a target the recheck never reached because its budget ran
out stays `survived`. That is the dangerous direction: a survivor claims a test gap that BC's per-method path might
close (R1269).

## The change

1. **The scaled budget.** The same formula as PR-621: min(2C, max(C, 2 × B + 2.5 s × T)), rounded up, started at 2C,
   set at each nested baseline's end. The `shaped-recheck` phase's detail prints it and its inputs.
   - **Why the inputs differ, and why the same formula is kept.** A shaped recheck's time is mostly its mutant phase,
     not its baseline. Each target runs the shaped codeunits' tests, so B under-represents its cost. The measured
     shaped rechecks, all on quiet hosts (PR-539 and PR-545 events):

     | run | targets | baseline B | mutant phase | total |
     |---|---|---|---|---|
     | `PR-545/sd-whole` | 78 | 36.7 s | 86.6 s | 187 s |
     | `PR-539/eu3-auto` | 61 | 13.6 s | 16.6 s | 49 s |
     | `PR-539/pp-auto` | 323 | 19.3 s | 225.9 s | 266 s |
     | `PR-539/sd-auto-line` | 9 | 33.2 s | 49.2 s | 93 s |
     | `PR-539/vat-auto` | 201 | 18.3 s | 539.2 s | 607 s |

   - The largest needs 607 s. At c8's 3.2× slowdown that is about 1,942 s, still under C = 3,600, so the formula's
     floor C covers every measured case.
   - The formula matters only for a shaped recheck that needs more than C. There, it can give up to 2C.
   - A shaped-specific term (per target × tests per target × B per test) would need a loaded shaped recheck to set
     it, and none has been measured. Kept the same formula for one rule across both rechecks. If a loaded shaped
     recheck ever runs out of budget, the shortfall below names it.
2. **The named shortfall.** When the nested session stopped on its own budget (`budgetSpent`, as PR-596 defines it),
   the targets it left with no nested row are counted.
   - The recheck emits the warning `recheck-budget-exhausted` once: "the shaped-survivor recheck's N s budget (...)
     ran out ...; K of T shaped survivor(s) were never rechecked and stay survived". The message names each one by
     mutant id and site, up to 20, then "and M more".
   - **Instead of a per-row note:** the shaped recheck has no per-row event for a survivor it does not kill. A note on
     each row would need a new event type and a new `SessionReport` row field. That is the full report ripple, with
     every committed sample report regenerated live, for a case not yet seen on any run. The warning's list carries
     the same information.
   - **The caveat:** the same warning code raises the existing `recheck-budget-exhausted` caveat. Its text widens to
     cover both rechecks: withheld kills stay `error`, shaped survivors stay `survived`, and neither is a measured
     verdict of the code. No new caveat value and no schema change.
   - A twin target (two nested rows) is not counted as the budget's, as in PR-596.

## Expected readings (a difference is a BLOCK)

- **The v3 gate on `current`:** every leg that ran passes as before, leg SR (the shaped recheck) included.
  - SR's shaped recheck finishes in seconds, so its budget is C after the baseline and never binds: no verdict, kill
    count or warning set moves.
  - SR's `shaped-recheck` phase detail gains the budget text. No gate figure reads that detail.
- **The DO gates on a quiet host:** no figure moves. The budget is never below C, and every measured shaped recheck
  uses under 17 % of C. c7 and c8 ran with isolation "test", where the shaped recheck is skipped.
- **Tests, each red-checked:**
  - the shaped runner scales its budget (2C start, the formula at the baseline's end);
  - a budget that ran out gives one warning, with the count and the named survivors;
  - no warning when the budget did not run out;
  - a twin is not counted;
  - the caveat fires from the shaped recheck's warning;
  - the detail carries the budget.
