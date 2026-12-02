# PR-616 pre-commitment: closing dates and 0D in Date keys, and the dates-formulas re-run (family `date-keys`)

Coord PR-616, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-616` (4d228d891).

## Why
- **Most of the task already exists.** PR-86 built `dates-formulas` (R1089, 334 cells, measured on bc2 on 2026-11-16).
  It covers CalcDate, DateFormula, DMY2Date, Date2DMY, Date2DWY, ClosingDate arithmetic, Time, DateTime, Duration and
  WorkDate. The orchestrator agreed to the narrow scope below.
- **The gap:** no family puts closing dates or 0D in a table. DO's period logic filters and sorts posting dates that
  include closing dates. A wrong filter there silently changes which entries a test finds.

## Part 1: dates-formulas re-run on `current` (done; no BC)
al-runner edge-39aee3ead, joined with PR-86's bc2 answers (`/coord/handoff/PR-616/rerun/`):
- **The figures:** 328 of 334 cells equal BC, up from 300. 0 differ in value, 0 differ in error text, 6 are refused.
- **What changed since 11-16:**
  - **Fixed:** cell 51278 (`ClosingDate(d) - d` now raises, as BC does; #8199 is still open, because cell 51293 is
    still refused).
  - **Fixed:** 22 language cells (#8200, closed as completed), and 4 error texts that are now in Danish or German.
  - **Newly refused:** 51141 and 51142, `Format(DateFormula, length)`. 51141 was a wrong value (#8198) and 51142 was
    equal. #8198 was folded into #8389, whose plan is to refuse a length with no measured rule. So this is the intended
    refusal, not a regression, and nothing is filed.

## Part 2: the family `date-keys`, 44 cells, BC-check number 49, invented identifiers only (`DK`)
**Seed rows.** Every table cell empties the table, then seeds six rows in a scrambled order:

| key | date |
|---|---|
| R1 | 31-12-2024 |
| R2 | ClosingDate(31-12-2024) |
| R3 | 1-1-2025 |
| R4 | 0D |
| R5 | 30-12-2024 |
| R6 | ClosingDate(30-12-2024) |

**The cells.**

| group | cells | what |
|---|---|---|
| Order | 3 | walk a key on D ascending and descending, FindFirst/FindLast |
| Temp | 5 | the same order, and three ranges, in a temporary record (al-runner's own comparer) |
| Range | 18 | SetRange on 31, C31, 31..C31, 30..31, 0D, 0D..30, reversed; SetFilter 30..C30, C30.., ..C30, ..30, <>0D, >31, <C31, C30\|C31, `<>C30&<>C31`; GetRangeMax keeps the closing flag; 0D against a stored 1-1-1753 |
| Modify | 1 | a closing date changed to its normal date and written back, then filtered |
| Find | 4 | `=>`, `<`, `>` on the D key; FindLast up to a date |
| Compare | 1 | C30 < 31 |
| Invalid | 2 | DMY2Date(30, 2, 2024) without asserterror; a failed Evaluate leaves D or resets it |
| ISO | 8 | Date2DWY day, week and year (option 3) on seven dates across year ends; DWY2Date of week 53 |
| Fmt | 2 | `'<Closing><Year4>-<Month,2>-<Day,2>'` of a closing date and of 0D |

**Rules for the cells.**
- **No culture outside Fmt:** every Format outside Fmt is format 9, and every answer is text. A test pins this.
- **Cells PR-86 already measures were dropped**, after an Opus review: closing-date compares, invalid DMY2Date days and
  DWY2Date edges.
- **al-runner `current` answers all 44** and refuses none. Notably, it will not store 1-1-1753 in a Date field.

## Method (as PR-612)
1. Wait until server1's 1-minute load is under 100 (the owner's rule tonight).
2. Lease a free server from bc1-bc3 (bc2 needs the setup script first).
3. Run doctor, then read the app id to check it is absent.
4. Publish, run, uninstall with data, unpublish, and read the id back.
5. Run doctor again, then release the lease.
6. Run `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer:** filed upstream under the standing yes, after a duplicate search and with an invented repro.
  - A wrong set of rows or a wrong order counts.
  - So does a 1753 cell where BC stores the date and al-runner refuses: a refusal is safe only if al-runner refuses
    honestly, and an error is not a refusal.
- **Wrong error:** filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Fmt cells:** no culture enters them. A Fmt difference is still recorded as Linux BC data, and filed only if the
  difference is in the closing flag itself.
- **Equal.**

No per-cell outcome is predicted.
