# PR-687 pre-commitment: FlowFields as DO writes them, as a generated BC differential (family `flowfields`)

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Coord PR-687, lethal-bugs, 2026-12-05. Written before any al-runner or BC run. Branch `lethal/pr-687`.

## Why
- **The pick (step 1, the orchestrator's choice):** the built-in census (PR-659) has no uncovered key with weight left,
  so areas were ranked by a partner project's weight against family depth. `Record.CalcFields` is reached by 331 of its c8 tests (297
  calls), `SetAutoCalcFields` by 44. Its source holds 66 lookup, 31 count and 4 exist FlowFields, with 124 FIELD() and
  64 CONST() links. The families hold 3 lookup, 4 count and 2 exist FlowFields, 20 FIELD() and 4 CONST() links.
- **What exists:** record-filters (PR-83) measures sum, count, exist, max and min over one key link with a Date
  FlowFilter; query, report and record-ops families hold a few sum and count FlowFields; pubapp-flowfield holds lookups
  over a system table (a refusal family). None holds a lookup over an app table, CONST() on an enum, an Option or a
  Boolean, FILTER(), FIELD() on a non-key field, UPPERLIMIT(), or temporary records on either side of a formula.
- **Why it matters:** a wrong FlowField value is silent. A test reads a name, a count or an existence flag and goes on.

## The family: 67 cells (60, then the Opus review), BC-check number 57, invented identifiers only (`FF`)

Support: an enum `FF Kind` (Open, Closed, Held); `FF Head` (Code key, a Code group, Date, enum and Code FlowFilters, 24
FlowFields); `FF Line` (key Head Code + Line No; a Code group, the enum, an Option A/B/C, a Boolean, a Text, a Decimal, a
Date, a Text[20] `Head Text`, and a FlowField looking up its head's group); `FF Mid` (Code key, a Name). The seed: heads H1 (G1), H2 (G2), H3 (G1, no lines), H4
(no group, no lines) and a blank code (G2); H1 has three lines (Open, Closed, Held), H2 one (Closed), the blank head
one (Open); Mid names G1 and G2.

| group | cells | what |
|---|---|---|
| Lookup | 16 | the first of three lines, one line, none, a blank-code head; with CONST() on the enum; each value type (Decimal, Date, enum, Boolean twice: Held true and Closed false, Option); a name lookup through a non-key Code field (G2, not the first Mid row; and blank); the same with SetLoadFields leaving out the link field; a line looking up its head's group (and the blank-code head's) |
| Count | 13 | CONST() on the enum (3 and 0 rows), the Boolean and the Option; FIELD() on a non-key field (two values, one blank); FIELD() on two fields; FILTER(Open\|Held), FILTER(<>Closed) and FILTER(<>'') on a Code field; a Text field linked to the Code key (lines hold `h1` and `H1`, `locale`); all lines of the blank head and of a head with none |
| FlowFilter | 10 | FIELD() on an enum FlowFilter (one value, unset, Open\|Held given as values); a FlowFilter filtering no rows (every head walked with its count); UPPERLIMIT() of a Date FlowFilter (the range 10..20 January, where UPPERLIMIT and a plain range differ; a single date; unset; an open-ended `d..`); FIELD() on a Code FlowFilter (`G*`, and lowercase `g1`, `locale`) |
| Exist | 4 | exist with CONST() on the enum (true, false) and on the Boolean, false and true over the same head |
| Read | 14 | CalcFields again after a line Modify; the stale value without it; a lookup after its line is modified, after the first line is deleted; Get without CalcFields; three FlowFields in one CalcFields; SetAutoCalcFields over FindSet and before Get; SetRange on a count, SetFilter on a lookup, SetRange on an exist; a FieldRef's CalcField; TransferFields and Copy carrying a calculated value |
| Temp | 9 | a temporary head over real lines (count, lookup, not inserted); a real head whose matching lines exist only in a temporary Line record; a temporary head over temporary lines only; SetAutoCalcFields and SetRange on a FlowField over a temporary head; a value assigned to a temporary head's FlowField, read before and after CalcFields; TransferFields from a real calculated head into a temporary one |
| Leftover | 1 | seeds nothing: counts the three tables after every other cell |

- **Isolation and cleanup (the orchestrator's rule):** every cell's data is in the app's own three tables, nothing
  company-level. Every seeded cell starts with `S.Seed()`, which empties all three tables, and every answer leaves
  through `Error()`, which rolls the test's writes back on every exit path; there is no Commit anywhere. The Leftover
  cell is the check: it runs last and reads the three counts.
- **No expected values are written for any cell, the temporary-record cells included.** The BC reading decides.
- **The Opus review** (before any run): three BLOCKs taken (UPPERLIMIT's range, the exist over a head with no lines,
  the Boolean lookup's CONST), every SHOULD (Group Name on G2, the two `locale` cells, enum filter values as
  arguments), the four missing cells it named (FlowFilter walk, SetLoadFields, FILTER(<>''), child-to-parent lookup),
  and its NITs (`Format(x, 0, 9)` everywhere, no cell name ending in a space).
- **Determinism:** several lookups match more than one line. BC's documentation says only "the first record"; in
  practice BC reads in primary-key order. These cells rest on observed behaviour, not a contract: a difference there
  is checked against that before it is filed.
- **Answers:** values through `Format(x, 0, 9)`; an enum by its ordinal; text as stored. No culture: no Format of a
  Decimal or Date without 9, no captions, no Evaluate.
- **Build:** compiled against BC 28's System symbols (no other dependency), alc 0 errors, 0 warnings.

## Method
- One al-runner run on `current` (through the orchestrator's slot; the hold until PR-688 merges sets echoDrop "off"
  for any session run; a family run is a plain `al-runner test`).
- An Opus review before BC.
- bc1 under a lease: doctor, the app id read absent, publish, run, uninstall with data, unpublish, read back by id,
  doctor, release only when healthy.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer** (al-runner returns a value BC does not): filed upstream under the standing yes, after a
  duplicate search, with an invented repro.
- **Wrong error** (an error on one side only, or a different error a test can observe): filed.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Leftover not 0|0|0 on either side:** a cleanup failure, reported to the orchestrator before anything else; the
  cells before it are not filed until it is understood.
- **A difference a collation decides** (the Text-to-Code link and the lowercase Code FlowFilter may be such): recorded
  as Linux BC data, filed only if the temporary-record path or Windows BC agrees.
- **Equal.**

No per-cell outcome is predicted.
