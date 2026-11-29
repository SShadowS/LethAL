# PR-533 pre-commitment v1: keep rows for c6's four largest keepable daemon-closing refusal families

Coord PR-533 (lethal-code, 2026-11-29), on the orchestrator's word. Written before any build, cell or DO check.
- **Method:** PR-93's, PR-105's, PR-411's and PR-431's (`docs/superpowers/specs/2026-11-25-pr431-r1214-edge-keep-families.md`).
- **Measured first,** offline, from c6 (`/coord/handoff/PR-520/c6`: full DO, al-runner edge-e5176a9fd, master
  7bfd12e7f). The texts and counts are in `/coord/handoff/PR-533/c6-texts.txt` and `texts.ts`.
- DO's own names stay under /coord. Every row below is written with slots or BaseApp names only.

## Why these four
- **Cost.** c6 paid 32 after-refusal warm-ups, 2,371 s of wall (10.9% of its 21,680 s mutant phase; `restarts-c6.txt`).
  These four families are the ones with more than one close that are candidates by nature: 20 mutant-phase closes plus
  1 baseline close, about 1,445 s of warm-up wall (about 6.7%).
  - The "earlier test" texts are not candidates (R1205), and the one-close texts stay on R1162.
- **Why SaveAs-Pdf survived PR-105 and PR-411.** It did not exist at PR-105 (first seen on c3, R1188). PR-411 left it
  out on purpose: its text ends in upstream corpus paths with line numbers ("Nearest measured rows differ in: ...
  [reports/...al:852]; ..."), so an EXACT row would break on any corpus edit (R1205). A bounded slot for that diagnostic
  tail removes the reason. The tail names the nearest corpus rows; it carries no state of the run.

| family (c6 closes) | text on c6 | refusing mutants in c6's store |
|---|---|---|
| SaveAs as Pdf, data items "another tree" (10 + 1 at baseline) | `Report.SaveAs as Pdf of report "<BaseApp report>": not measured on BC. Never measured: data items = another tree (measured: one; three top-level; two top-level). Nearest measured rows differ in: <3 corpus diffs>.` | 7 mutants, 4 test codeunits, 1 baseline row |
| event bound by publisher id (4) | `event getprintername: codeunit "<DO codeunit>".<subscriber> subscribes to its publisher by the id 2000000005; that BC binds it as it binds the name is measured for other publisher kinds and events only (al-runner issue 8470)` | 2 mutants, 2 codeunits |
| the missing-object error text (4) | `The test result of an error whose text is not pinned (probe wanted: the missing-object text: it ends with the emit version of the run's BC build, which is not known (the run has no BC build to read it from), docs/probes-needed.md)` | 3 mutants, 3 codeunits |
| IncludeCaption on a computed column (2) | `report column <column>: IncludeCaption on a column that is not one field (not pinned)` | 2 mutants, 1 codeunit |

## The rows (`PR56_KEPT`; each anchored at both ends; any other wording still closes)
- `saveas-pdf-tree`:
  `Report.SaveAs as Pdf of report "%QUOTED%": not measured on BC. Never measured: data items = another tree (measured: one; three top-level; two top-level). Nearest measured rows differ in: %CORPUSDIFF%.`
  - New slot `%CORPUSDIFF%`: one to four `; `-joined items, each `<words> (row: <words>) [<path>.al:<line>]`.
    - `<words>`: `[A-Za-z0-9 -]{1,40}`.
    - `<path>`: `[a-z0-9_/-]{1,80}` plus `[A-Za-z0-9_]{1,60}` (the file name).
    - `<line>`: `\d{1,5}`.
  - No other character is allowed. The "measured:" list stays exact: if upstream measures a new tree, the text changes
    and the daemon closes again, the safe direction.
- `event-bound-by-id`:
  `event getprintername: codeunit "%QUOTED%".%IDENT% subscribes to its publisher by the id 2000000005; that BC binds it as it binds the name is measured for other publisher kinds and events only (al-runner issue 8470)`.
  - The event and the publisher id are exact, as DO met them. Another event or id closes.
- `missing-object-error-text`: exact, no slot.
- `report-column-includecaption`: `report column %COLUMN%: IncludeCaption on a column that is not one field (not pinned)`.
  - New slot `%COLUMN%`: `[A-Za-z][A-Za-z0-9_]{0,59}` (DO's column is 24 characters, plus the house margin).

## Evidence each row needs before it lands (a row missing any of these is not kept)
1. **Leg C, a new family `c6-refusals`.** At least one invented cell per row, refused on edge-e5176a9fd with exactly the
   row's text. Its census class must be CLEAN: nothing crosses requests on a kept daemon. That is R-967's and PR-54's
   strict reading, run as PR-431 ran it.
   - If no invented cell produces a row's text, that row is not kept. R1103's "no cell produced it" rule applies.
2. **The DO kept-vs-fresh check** (PR-411's kit, as in PR-431), in c6's isolation mode (`test`), on edge-e5176a9fd
   (sha256 9b0e90bd), with heavy slots on CPUs 0-11.
   - **Plan A** (across requests) and **Plan A2** (`[refusing entry, NONE]` in one request), per family and per test
     codeunit, using the refusing mutants c6's store names (no census is needed: every family has some).
   - **Floor per row:** the row's own text is seen under at least one refusing mutant in the kept run.
   - **Pass:** 0 stops and 0 row differences between kept and fresh, including every NONE request and NONE entry after
     a refusal. The planted-difference self-test must catch its plant.
3. **The baseline close** (SaveAs, 1 row): the DO check includes the refusing test's baseline request on a kept
   daemon, with a NONE request after it, compared with fresh.

## Guards and gates
- **Unit tests** (`al-runner-serve-rule.test.ts` against `tests/pr56-measured-refusals.json`) pin each row with c6's
  measured text (DO names replaced by invented ones of the same shape). Red checks:
  - each row kept;
  - each slot's bound refused one character over, and an out-of-class character refused;
  - a reworded text (another event, another publisher id, another "measured:" list) still closes.
- **Counts that move:** `V3_KEEP_APP_FAMILIES` 11 to 12, `V3_KEEP_CASES` plus the new cells, and `KEEP_SELECTIONS`
  plus 4.
- **The v3 update gate:** the keep list is a gate input (R1258), so the update script re-gates current. Leg C's MOVED
  set must be unchanged except the new family's cells.
- VERIFY, CI on the final head, and the BC legs `selectLegs` names.

## Predictions for the next full DO run on edge (not measured here)
- 0 daemon closes on the four rows' texts (c6: 20 in the mutant phase, 1 at baseline).
- Refusal restarts at most 12 (c6: 32), outside load named.
- No verdict moves against c6 except by a named cause. A keep changes only which daemon serves a request, never a
  verdict.
