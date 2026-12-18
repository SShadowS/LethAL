# PR-637 pre-commitment: views, positions, marks and ranges of Record and RecordRef as a generated BC differential (family `record-views`)

Coord PR-637, lethal-bugs, 2026-12-03. Written before any BC run. Branch `lethal/pr-637`.

## Why: picked by data
- **The tool:** `scripts/census-builtin-use.ts` (new on this branch). It parses a partner project's cloud app (589 files) and keys every
  built-in call by receiver type and method. A call counts only if al-runner's own `docs/language-catalog.json` names it,
  so project and dependency procedures never count. It runs the same keying over the 42 families' emitted apps, and
  weights each call by the c8 tests that reach its procedure.
- **The result:**
  - 10,218 built-in calls, 289 keys; the families cover 407 keys; 81 of the partner project's keys are not covered;
  - the table (key names and counts only) is in `/coord/handoff/PR-637/ranking.md`.
- **The top uncovered group** forms one family:
  - RecordRef: FindLast (105 tests), FieldExist (87), LockTable (62), SetView (45), GetPosition (43), SetPosition (29),
    Mark and MarkedOnly (29-30), GetView (24), SystemIdNo, GetBySystemId;
  - Record: GetView (456 call sites in 74 files), GetRangeMin (45 sites), ChangeCompany, SetView, GetBySystemId.
- **Why it matters:** DO builds views as text and carries them between a Record and a RecordRef, and stores and
  restores positions. A wrong view, position or range minimum changes which records a test reads, with no error.

## The family: 43 cells, BC-check number 50, invented identifiers only (`RV`)
Every cell runs in its own test codeunit (`TestPermissions = Disabled`) and starts with `Row.DeleteAll(); H.Seed();`:
six rows (K, Grp, N) = R1 A 4, R2 B 2, R3 A 6, R4 B 1, R5 A 5, R6 B 3. Secondary key `ByGrp` = (Grp, N).

| group | cells | what |
|---|---|---|
| RRView | 7 | RecordRef GetView text (fresh, after SetView, UseNames false); SetView walks (key + order + filter, lowercase keywords, `FieldN` names); SetView '' after a filter; SetView then SetTable to a Record |
| RecView | 8 | Record GetView text (fresh, SetRange, key desc filter, UseNames false); a view carried to another Record, directly and through a RecordRef; ORDER only; a wildcard; SetView after SetRange (replace or combine) |
| Range | 6 | GetRangeMin after SetRange, a filter range, one value, no filter, an open filter `>3`, a Code field |
| Pos | 6 | GetPosition (names, numbers, on a secondary key); SetPosition by numbers and by names, a round trip, a missing key |
| RRNav | 10 | FindLast (plain, filtered, secondary key descending, empty); LockTable (a smoke cell: it shows only that the call does not raise); FieldExist (own fields, 0, 99, the system fields); SystemIdNo; GetBySystemId on RecordRef (found, missing) |
| RecNav | 1 | Record GetBySystemId |
| Mark | 3 | marks and MarkedOnly walk; MarkedOnly with none marked; Reset clears marks |
| Company | 2 | ChangeCompany to the own company (then Count), to a company that does not exist |

- **The Opus review before BC** found 3 BLOCKs and gave 6 SHOULDs. All were taken but its optional 9th:
  - **BLOCK:** two FindLast cells could not tell a filter or a key from none. They were re-seeded so each outcome gives a
    different record.
  - **BLOCK:** ReadPermission/WritePermission were dropped. Under `TestPermissions = Disabled`, BC answers from the
    server login's own permissions, so the answer belongs to the server, not the runtime.
  - **SHOULD:** the wildcard cell was changed so honoured and literal differ; LockTable is labelled a smoke cell; three
    cells were added (a secondary-key position, SetView then SetTable, system-field FieldExist).
- **Not in it:** malformed views (#9990, fixed upstream on main, R1321).
- **Server state:** every write is to the app's own table; there is no Commit; each cell ends in an Error, which rolls
  back. ChangeCompany only reads.
- **Culture:** no cell formats a date or a decimal (integers go through `Format(x, 0, 9)`), so no cell is `locale`.

## Method
- **al-runner `current`** (edge-39aee3ead): 43 answered, 0 refused. The answers are in
  `/coord/handoff/PR-637/v3-answers.txt` and are pinned here by that file.
- **BC 28.4 W1:** a free bc1-bc3 under a lease, only while load1 ≤ 100. The steps:
  1. lease; doctor;
  2. read the app id and confirm it is absent;
  3. publish; run the 43 cells;
  4. uninstall with data; unpublish; read back absent;
  5. doctor; release.
- **Join:** `--bc-tsv`, then `--join`. The family joins SWEEP_JOINS.

## Pre-committed classification
- **Silent wrong answer:** a walk, FindLast, position, range minimum, mark count or Boolean that differs. Filed upstream
  under the standing yes, with a duplicate search first and an invented repro.
- **View or position TEXT that differs** (GetView, GetPosition): filed only when a test can observe it. That holds when
  the text round-trips to a different selection, or when a test is likely to store or compare it (a stored view or
  position is a common pattern). If only the text differs and the round-trip cells are equal, it is filed as a lower
  priority, with that stated.
- **Wrong error or no error:** filed when a test can observe it (GetRangeMin without a range, ChangeCompany to an
  unknown company).
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Equal.**

**Watched, not predicted:** v3's `ORDER(1)` in `GetView(false)`; GetRangeMin over `>3` giving 3; GetPosition on a
secondary key naming the primary key only. No per-cell outcome is predicted.
