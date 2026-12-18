# PR-570 (R1285): the refused-reader survivor note — pre-commitment

lethal-code, 2026-12-01. Coord task PR-570, from PR-569's proposal (R1285). Related: [[R1285]], [[R586]] (I1/I3 notes),
[[R-435]], hybrid spec amendment 1 item 3 (G2's allow-list), confirm (R1122).

## What R1285 measured (PR-569)
- v3 can report a SURVIVOR that BC kills: covering test T0 changes state under the mutant; a NON-covering test X, green at
  baseline, reads it and is refused (or fails) part-way; a later covering test T passes on X's leftovers. BC's walk never
  runs X, so T fails there (probe, pinned main-652f16918, /coord/handoff/PR-569/probe-main-652f16918.txt).
- No note marks it. A v3 store keeps only covering rows, so X's refusal leaves no trace.
- On a partner project's unseeded data: 629 survivors structurally exposed, 0 observed wrong survivors attributable.

## The change (no verdict moves, no extra run)
1. **The v3 backend** (`runRow`), on a covering test's PASS under the mutant, reads the earlier rows of the same entry
   (`call.rows`, run order). It sets `readerNote` on that pass when one of them belongs to a test that:
   - does not cover this mutant (not in the mutant's covering budgets, `plan.budgets`);
   - passed at baseline (its codeunit's baseline rows);
   - did not pass under the mutant (refused, failed, error or timeout).
   Text: `[v3-refused-reader-before-covering] <X> (<refused|fail|error>) ran before covering test <T> in the same v3
   codeunit run under the mutant without covering it, and passed at baseline, so state it left may be what <T> passed
   on; BC's walk never runs it (R1285)`. Pure core: `refusedReadersBefore` (al-runner-v3-backend.ts).
   - A test not found in the baseline, or not green there, is left out: its failure needs no mutant.
   - With no plan for the active mutant (no budgets set), nothing is noted: the note can be missing, never wrong (as
     the I1 state note).
2. **The orchestrator** collects the passes' notes (deduplicated) and writes them into the row's `failureNote` only when
   the final verdict is `survived`, BEFORE the I3 survivor note, so `[v3-refused-test-nearby]` keeps the first place
   that confirm reads (`appendNote` prepends).
3. **The hybrid gate:** no code. G2's allow-list is empty, so any note holds the row (amendment 1 item 3). A test pins
   that the new note holds a row.
4. **Confirm:** `isNotedSurvivor` also selects a survivor whose note INCLUDES the new tag, so it is always confirmed on
   BC, never sampled away.

## Predictions
- **Unit tests, red each way:**
  - the probe's sequence (covering, non-covering refused under the mutant and green at baseline, covering) notes the
    later covering pass;
  - a refused non-covering test AFTER every covering test notes nothing;
  - a non-covering test red at baseline notes nothing;
  - a covering test that did not pass before T notes nothing (that is I1's case, on kills);
  - the orchestrator writes the note on a survivor only, after the I3 note (the nearby tag stays first);
  - `isNotedSurvivor` picks a row with the new tag in any position; the hybrid gate holds such a row.
- **Gates:** no figure, note set or warning set moves. The note is new, appears only on v3 survivors with the sequence,
  and no gate fixture is known to have one; the full v3 gate runs early. If any leg shows the note on a mutant, that is
  a BLOCK until pre-committed per leg (and R332 for a frozen baseline), never a re-record.
- **The count:** on DO's unseeded data, either offline (impossible: non-covering rows are not stored) or by one v3
  re-run of an area in a heavy slot with the build, the number of survivors that carry the note, recorded in R1285. Not
  claimed in advance; PR-569's structural upper bound is 629 survivors.

## Amendment 1 (2026-12-01, the Opus build review, before any gate): what the build adds
- **No BLOCK.** The review found no path where the note reaches a kill, an error, a non-v3 backend, a report field or a
  snapshot, and none where it moves a verdict.
- **S4, taken:** the note is written only when the codeunit's baseline rows were recorded under the mode this call runs
  in (`baselineRowsMatch`: `baselineSource`'s mode against `modeOfCall`). Isolation auto can move a codeunit between
  modes, and a test green under one mode can be red under the other with no mutant.
- **NITs, taken:** only rows of the same codeunit are read; a timed-out reader is labelled "timed out", as I1's state note
  labels it.
- **S2, taken:** every v3 gate leg now asserts that no row carries the new tag (`al-runner-v3.itest.ts`, the per-leg
  run). This turns the gate prediction above into a check. A leg that shows the note fails by name; pre-commit it per
  leg, never relax the check.
- **S1, stated, not fixed:** `baselineRows` is kept only on the serve-entries transport, so a one-shot run (and every
  serve fallback to it) never gets the note, although it runs the whole codeunit under the mutant. Missing, never wrong.
  DO's runs use serve-entries.
- **S3, stated:** confirm has no cap on its noted group, so every noted survivor is confirmed on BC. The count below
  sizes that cost before any DO confirm uses it.
- **Missing by design:** alone, tail (PR-297, PR-344), after-stop (PR-256) and cut (R895) re-runs run one test per call,
  as BC does, so no note is correct there; a resumed walk (`rw.cur`) loses the earlier segment's notes.
