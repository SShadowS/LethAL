# PR-529: value and reference semantics as a generated BC differential, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code. Method: PR-527's (`scripts/refusal-family.ts`): invented AL, one test
codeunit per cell, contrast pairs per group (VACUOUS/REFUSED reported apart), the Opus review BEFORE the BC run, BC
results through `refusal-family.ts --bc-tsv`. Runs: al-runner `current`, and BC 28.4 on one leased gate server (bc1-bc3,
master's LethAL Control 1.0.0.32): doctor, id free, published, run, uninstalled with data, unpublished, read back
empty, doctor, released healthy.

## The neighbourhood
Two upstream classes live here: #8596 (a record handed by value to a table's own procedure: refused; BC hands the copy
no caller filters) and #9483 (ClearAll of a shared codeunit store), both CLOSED; #9483's still-open follow-ups are
#9292 and #8964. A cell whose shape one of these (or another open issue) covers is reported to that thread through
kraken as data, never as a new issue. A duplicate search runs before any filing.

## Deduplicated (not re-measured)
errors-temp (Temp.ByVar, ByValue, ByValueToRealParam, CopyShared, CopyNotShared, ClearShared, ClearSingle,
RealShareTemp); errors-temp-2 (Temp.RealToTempParam, TempReturn, TempReturnToReal, CopyShared SetRange/Reset);
interfaces-collections (List and Dictionary value semantics, List of [Interface], Variant holding them); record-ops
(Init, Clear, Reset incl. marks, TransferFields).

## Family `value-semantics` (new cells only)
- **record parameters:** a REAL record by value vs var: the callee's field change, SetFilter/SetRange, SetCurrentKey,
  Next (position), and Insert/Modify through the by-value copy (does the caller see the field, the filter, the key, the
  position, the row?); a record returned from a procedure (its filters and position);
- **record assignment:** `Rec2 := Rec1` and which of fields, filters, key, marks, FilterGroup filters, SetLoadFields carry;
  Copy against assignment on a real record; `Copy(Source, true)` on a temporary record only where errors-temp does not;
- **arrays:** an array of records and an array of codeunits, assigned and passed by value vs var;
- **codeunit variables:** `CU2 := CU1` (one instance or two: a global set through one, read through the other), a
  codeunit by value vs var, a codeunit held in an interface variable, SingleInstance against plain, `Clear(CU)` and
  `ClearAll` inside a codeunit with globals (a Text, an Integer, a record, a nested codeunit), a local codeunit
  variable's lifetime across two calls;
- **Clear on a record:** filters, key, the temporary flag after `Clear` (only shapes record-ops and errors-temp lack);
- **other reference types:** Text and Code by value vs var (control), JsonObject by value vs var (a reference type in BC:
  the callee's Add seen by the caller or not), InStream/OutStream handed by value (the position), BigText by value.

## Expected results, and what is filed
No count is predicted. Filed upstream (standing yes: bug issues only, one shape, an invented repro, a duplicate search
first; kraken told): one issue per class that differs in a way an AL test can observe, not covered by an open issue;
a shape #8596/#9483 (or their follow-ups #9292/#8964) cover goes to that thread as data via kraken. Not filed:
server-language text, Linux-BC culture answers, runner rendering, VACUOUS or REFUSED pairs. A new R item with the tally.

## Proof
Tests as PR-527's (place and ids, distinct cells, key ranges, Format checks, support ids in range, contract shapes,
contrast pairs per group, the Run/Try rules, ClearLastError first), planted-copy red checks, pinned app hash; alc 0
errors; the review before BC; VERIFY; CI.
