# PR-645 (R1330): a per-test coverage record in every fenced run

Status: spec (lethal-code, 2026-12-03). Nothing built.

## 1. The problem

R1328: DOTests' fenced runs disp3 and disp4 credited a green test (`ExportFolderOnly_Preview_LogsNoDelivery`) to no
mutant, and three kills became survivors. Five later runs credit it. Neither stored run can say where the test's
coverage was lost: BC returned no rows, the control app's filter dropped them, the transport lost them, LethAL's line
map placed them nowhere, or attribution never used them. The raw rows are written only when
`LETHAL_FENCED_COVERAGE_DUMP` is set, and no store column or event keeps even a count.

## 2. The record

One JSON object per fenced baseline test, in a new nullable column `test_results.coverage_evidence` (TEXT), on that
test's baseline row. The counts are read where they already exist; nothing new is asked of BC.

| field | meaning, exactly | where it is counted |
|---|---|---|
| `scanned` | rows of BC's Code Coverage table the control app read for this test, after its object-id filter | control app `CoverageArray` (`coverageScannedRows`); absent when the server reports no stats |
| `emitted` | of those, rows with at least one hit, which the control app sent | the same (`coverageEmittedRows`); absent likewise |
| `received` | rows LethAL parsed from the answer | `coverageRows.length` |
| `declared` | received rows on an object the instrumented artifact declares and does not refuse | `buildFencedCoverageMap` (`declaredRows`) |
| `refused` | received rows on a declared but refused object (R298) | `refusedRows` |
| `placed` | declared rows the line map placed in a named member | sum of `memberRows` |
| `gaps` | declared rows in no known span (R175 naming gaps, including R753's unnamed-member rows) | `gapRows.length` |
| `procedures` | the test's procedure-level coverage entries (distinct members credited; two overloads of one name count as two) | `entries` with a `procedure` |
| `objects` | its object-level entries (rule 2) | `entries` without one |

Reading a miss: `scanned` 0 means BC recorded nothing for the test; `emitted` < `received` or > `received` means rows
were lost or invented on the wire; `received` > 0 with `declared` 0 means the rows were all on other objects (the
filter, or the wrong build resident); `declared` > 0 with `procedures` 0 means the line map placed nothing; and
`procedures` > 0 while no mutant lists the test means attribution dropped it. That last step is already in the store
(`mutants.covering_tests`), so a query joins the two; the record does not repeat it. `declared` can exceed
`placed` + `gaps`: rows in trigger bodies, on line 0 or in var sections are declared but neither.

A `--resume` that reuses a baseline snapshot (R192) writes the snapshot's own record on the reused rows (found in
review); a snapshot recorded before PR-645 has none, so those rows read NULL.

## 3. Scope and size

- **Not the client path** (`client-fenced`, bcdev-client): it builds its maps per codeunit from the driver's
  download (`clientCoverageOf`), with no server stats, and no client run has shown an R1328-type miss. Left out of
  this item (found during the build); a later item if one does.
- **Only fenced baseline rows** (bcdev with `coverageMode: "fenced"`): those are the only rows that carry coverage.
  NULL on every other row, on every al-runner row, on a `procedure`/`none` run, and on every older store (added by
  the store's migration, like `own_duration_ms`).
- **Size:** one object of about 150 bytes per baseline test per batch (per test, never per row). A partner-project run of
  about 2,000 tests over a few batches adds well under 1 MB.
- **No verdict path reads it.** It is written beside the baseline row and read by nobody inside LethAL. No
  `SessionReport` field and no event, so CLAUDE.md's report ripple does not apply. A warning built on it ("a green
  test credited nothing") is left for later, once a run shows it is wanted.
- **Best-effort:** it is computed from values the map builder already has; it cannot throw on its own. The dump
  (`LETHAL_FENCED_COVERAGE_DUMP`) stays as it is and gains the same record.

## 4. Pre-commitment

1. **Unit, backend:** a fenced run whose rows are all on undeclared objects records `received` N and `declared` 0;
   one whose transport answer says `emitted` 542 but carries 0 rows records `emitted` 542, `received` 0; a normal run
   records counts equal to the rows' own split. Each red-checked (each count wired to the wrong value goes red).
2. **Unit, orchestrator and store:** a fenced baseline row in the store carries the record (JSON, the backend's
   values); a `none` run's rows carry NULL; red-checked by dropping the pass-through.
3. **No figure moves:** VERIFY; the full v3 gate is not run (no al-runner code changes); the bcdev live gates
   that run fenced (`itest:tables`, `itest:bcdev-names`, `itest:bcdev-wrapped`, `itest:lend`) plus `itest:bcdev` run
   after 01:00Z under the load rule, and every verdict, killing test and warning set stays as frozen. After each
   fenced gate, its store is read for a non-NULL record on every answered baseline row (a query, written down with
   the result), since no gate asserts it.
