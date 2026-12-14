# PR-858 (R1410, R1406): `--confirm-from` can send only the survivors whose every covering test ran alone

lethal-bugs, 2026-12-14, r1. Written before any code. Not reviewed yet.

## The problem
`lethal run --confirm-from <v3.json>` sends EVERY noted survivor to BC, every noted `no-coverage` mutant, and a sample. On one Document
Output report (U2; counts in `/coord/handoff/PR-858/`):

| group | mutants | test runs for one walk |
|---|---|---|
| noted survivors | 6,090 | 526,408 |
| of them, every covering test ran alone (R1406's mark) | 145 | 213 |
| noted `no-coverage` mutants | 1,019 | - |
| unnoted survivors (the sample draws 30) | 3,657 | 48,814 |

The 9 survivors of one codeunit that BC is known to refute are all among the 145 (R1406). That is one codeunit: the narrow choice is a
cheaper first look, not a proof that the other 5,945 are right.

## Part 1, first commit: R1410, a tag counts wherever it stands
- `isNotedSurvivor` uses `includes` for `[v3-refused-test-nearby]`, as it does for the other two tags. Counted in U2: 118 of the 6,090
  have a carry-walk note in front and are taken as unnoted today.
- **Effect on the default selection:** those move from the sample's pool to the noted group, so the sample draws from a smaller pool and
  can pick other keys.
- `isNotedNoCoverage` keeps `startsWith`: in U2 the lead stands first in all 1,019 rows, and never later.
- **Old report pairs:** `confirm-merge` recomputes the selection, so a pair made by an older build that holds such a survivor is refused
  (`confirm-merge-selection-mismatch`). The message gains: "bc.json may come from an older LethAL, which chose differently: run
  --confirm-from again with this one." No compatibility code before the release (ruled).
- The comments at `appendNote` and at PR-570's write stop giving `confirm.ts` as the reason for the order. The order itself stays: the
  itests' `tagged()` is to be read first, and changed only if it depends on it.

## Part 2: the choice
`--confirm-noted <all|only-alone>`, default `all`. It needs `--confirm-from`. Any other value, the empty string included, is refused.

| | `all` (today) | `only-alone` |
|---|---|---|
| noted survivors | every one | only those with `[v3-only-alone-tests]` |
| noted `no-coverage` mutants | every one | none |
| sample | unnoted survivors | the same pool, the same draw |

- **The sample's pool does not change with the choice.** A noted survivor that is left out is not "unnoted": putting it in the pool would
  change what the sample's bound says.
- **No mark in the report: refused** (`confirm-noted-none-marked`), before any generation. The run would otherwise send the sample alone
  and look like a confirmation. The message gives both causes: no survivor has the mark, or the report comes from a LethAL that did not
  write it yet (before R1406).
- **Recorded:** `ConfirmGiven.noted?: "only-alone"`, so it is in `run-configured.confirm` and in `SessionReport.confirm`. The default
  writes nothing, so a default run's report does not change.

## Part 3: the merge
- It reads `confirm.noted` from the BC report and recomputes the selection with it. Absent means `all`. A value it does not know is
  refused by name (`confirm-merge-noted-choice`), never read as `all`.
- **Every refusal of today stays.** The recorded choice must give exactly the recorded selection, and the BC rows must be exactly that
  selection.
- **What was not measured is said plainly:**
  - a mutant the choice left out gets its own group, `noted-left-out`, not `unconfirmed`. Its verdict and `measuredBy` stay al-runner's,
    and `v3Note` carries its note;
  - `totals.notedLeftOut: { survivors, noCoverage }`, present only with `only-alone`, also when both are 0;
  - `totals.provenance`, which is printed beside the score, and the banner say: "5,945 noted survivors and 1,019 noted no-coverage mutants
    were NOT sent to BC (--confirm-noted only-alone); their verdicts are al-runner's alone".
- `confirmationVersion` stays 2: version 2 is not released, and PR-856 added to it on the same ground.

## Red checks
Each is one change to the code and one named test that must go red.

| # | change | must go red |
|---|---|---|
| 1 | `includes` back to `startsWith` | a survivor with a carry-walk note in front is noted, and is not in the sample's pool |
| 2 | `only-alone` takes every noted survivor | the selection test |
| 3 | `only-alone` keeps the noted `no-coverage` mutants | the selection test |
| 4 | left-out noted survivors join the sample's pool | the pool test |
| 5 | no refusal when nothing is marked | `confirm-noted-none-marked` |
| 6 | the choice is not recorded | a pair made with `only-alone` merges |
| 7 | the merge ignores the recorded choice | the same test |
| 8 | the merge reads an unknown choice as `all` | `confirm-merge-noted-choice` |
| 9 | the left-out count or sentence is dropped | the totals test and the banner test |
| 10 | left-out rows are grouped `unconfirmed`, or lose their note | the row test |

And four merges that must be refused, each with its own test:
- the choice says `only-alone`, the recorded selection is another one;
- a narrow selection with no recorded choice;
- the choice says `only-alone`, the BC report measured fewer mutants than it names;
- the choice says `all` or nothing, the BC rows are the narrow ones.

## What checks this
- **No live gate runs `--confirm-from` or `confirm-merge`** (searched: no file under `itest/` or `docs/gates/` names them). The proof is the
  offline tests: `confirm.test.ts`, `cli.test.ts`, `schemas.test.ts`. No BC publish is needed for this work.
- The flag changes no verdict of a normal run. The v3 gate runs once on the final head, because part 1 touches comments beside the code
  that writes the notes; no figure may move.
- **Not shown by any of this:** that the narrow choice finds the false survivors of another codeunit. Only a BC run on Document Output can
  show that, and it needs its own go.

## Also changed
README, the agent guide, `--help`, the schemas (report, confirmation). R1410 is done with part 1. R1406 closes with PR-856, so the choice
gets its own roadmap item.

## Not done
- No automatic choice, and no change of the default.
- No way to send only the reader-noted survivors (`[v3-refused-reader-before-covering]`): nobody has asked.
