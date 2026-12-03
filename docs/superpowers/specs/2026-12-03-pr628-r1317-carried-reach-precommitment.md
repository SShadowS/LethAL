# PR-628 pre-commitment (R1317): a carried survivor keeps its measured reach, with the run that measured it

Written 2026-12-03 by lethal-bugs, before any code. Container-only.

## The change
- **Store:** one nullable column `mutants.reach` (JSON: `guardReached`, `reachedBy`, and `run`, the run that measured
  it). It is written whenever the row has a decided reach (GH-24). A carried row writes the reach it carried, with
  the run that first measured it, so a chain of resumes keeps the first measurement's run.
- **Old stores:** the column is added by the migration, and old rows read NULL: no reach, exactly as today.
- **Resume:** the reach rides with the carried verdict, only when THIS run's manifest gives the mutant the
  `"statement"` grain (GH-24: only that grain carries a marker). Otherwise it is dropped, never guessed.
- **A different build:** a resume across a different BC build or LethAL Control version carries nothing at all
  (R1280, unchanged). Every carry chain is therefore on one build, and the reach rides on the same footing as the
  verdict. The reach is also MARKED with the run that measured it, so a reader can look that run's build up in the
  store.
- **Event:** `mutant-carried` gains optional `guardReached`, `reachedBy` and `reachMeasuredInRun` (all three or
  none).
- **Report:** `MutantOutcome` gains optional `reachMeasuredInRun`, present exactly on a carried row with
  `guardReached`. The fold copies it. Schemas regenerated.
- **Explain:** a carried survivor with `reachMeasuredInRun` gets its reach decided as a fresh one would (GH-24's
  rules), and the survivor entry carries `reachMeasuredInRun`. A carried row with `guardReached` but no
  `reachMeasuredInRun` is still refused (GH-24b's rule), and a non-carried row with `reachMeasuredInRun` is refused.

## What moves, and what does not
- **No verdict moves:** no carry decision reads the reach. No `killingTest`, count or score moves.
- **No gate figure moves:** no committed `*.baseline.json` holds `guardReached` or `reachedBy`, no gate reads them,
  and al-runner-v3 never measures reach (it cannot attest).
- **What moves:** in a resumed bcdev run, a carried row now has `guardReached`, `reachedBy` and
  `reachMeasuredInRun` in its event, its report row and its store row. In `lethal explain`, a carried survivor whose
  measuring run decided its reach reads that reach (`reached-unnoticed`, `covered-but-unreached` or
  `unreached-and-uncovered`) instead of `not-decided`.
- **Not retroactive:** rows written before this change have no reach, so half B's 254 (R1317's measurement) stay
  `not-decided` in its existing store. The offline check (step 4 of PR-628) replays half B's real store, copied, with
  the measured reach of its `mutant-scored` events written into a copy's rows. The prediction, counted from those
  events: of the 254, **245 read a decided reach** (155 `reached-unnoticed`-side `guardReached: true`, 90 `false`), and
  **9 stay `not-decided`** (their grain is `enclosing`, so no marker exists). 0 verdict moves.

## Amendment 1 (2026-12-03, after the Opus review, before any gate)
- **Survivors only, over this run's covering tests.** R646 carries a survivor when the tests it faced include every
  test covering it now, so a faced test can have stopped covering it. The carried `reachedBy` is therefore kept to
  this run's covering tests, and `guardReached` is decided from that list (a survivor's reach is complete over what
  it faced, so this is exact). A kill's reach is partial and explain never reads it: it is no longer carried.
- **Premise corrected: al-runner-v3 does decide reach**, from baseline line coverage (R926). So a resumed v3 report's
  carried survivors gain the reach too. On v3, "another build carries nothing" is the runner-build match of
  `--resume` and `--resume-run`, not R1280.
- **What moves, corrected:** the event, report and store rows above also on a resumed v3 run. Still no gate figure:
  no committed baseline holds `guardReached` or `reachedBy`. The v3 gate (planned) and `itest:lend` (a real bcdev
  resume) are the gates that exercise a resume; lend asserts no reach field.
- **Half B's check, run (offline, on copies):** the store opened with this build, gained the column and read all 5
  runs unchanged. With each carried survivor's reach set from its measuring segment's events: of the 295 carried
  survivors, 179 `reached-unnoticed`, 107 `covered-but-unreached`, 9 `not-decided`; the 254 of the prediction split
  245 decided / 9 not, as predicted. Report verdicts equal; 0 moves.
