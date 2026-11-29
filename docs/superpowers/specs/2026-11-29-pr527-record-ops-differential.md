# PR-527: the shared BC-result converter, and record and RecordRef operations as a generated BC differential, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code.

## Part 1: the converter (first)
- **Today:** the bcdev test-run result is turned into the join's BC tsv by a converter outside the repo
  (`/coord/handoff/PR-500/to-tsv.ts`), which keys rows by codeunit only, so a two-test (`reader`) cell needs a hand
  converter (`/coord/handoff/PR-526/to-tsv-reader.ts`).
- **The change:** `scripts/refusal-family.ts --bc-tsv <bcdev_test_run result.json> <out.tsv>` (an exported, tested
  function). It keys each row by codeunit AND test method: `<id>` for a one-test cell (`Cell`), `<id>.A_SetLanguage` /
  `<id>.B_ReadLanguage` for a reader cell; it skips the codeunit-level copy rows (empty method); it REFUSES by name on a
  duplicate key and on an unknown method (never last-wins, never silently drops). Messages: tabs and line breaks become
  spaces, as today.
- **Red tests:** two tests in one codeunit stay apart; a duplicate key refuses by name; an unknown method refuses; the
  codeunit-level copy is skipped.
- The two hand converters are retired (each replaced by a pointer to the new mode).

## Part 2: family `record-ops` (PR-526's method: invented AL, contrast pairs per group, the Opus review before BC)
**Deduplicated (not re-measured):** record-filters (SetRange/SetFilter per type, Order (36 cells), FilterGroup 2 with
GetFilters/GetFilter/Reset/CopyFilters/CopyFilter/SetRecFilter, Count and IsEmpty, CalcFields, FlowField and one
SetAutoCalcFields/FlowFilter cell, CalcSums, ModifyAll and DeleteAll without triggers, Mark/MarkedOnly/ClearMarks);
fieldref-convert (FieldRef SetRange/SetFilter/Value/Validate across types); pubapp-flowfield; errors-temp and
errors-temp-2 (Rename ok/bad, trigger cells on bad rows, temporary-record cells).

**New cells:**
- **bulk with triggers:** ModifyAll and DeleteAll with RunTrigger true and false on a table with OnModify/OnDelete
  triggers and a table subscriber (what ran, how often, the rows after);
- **rename and transfer:** Rename of a row a second table refers to (TableRelation: the referring field after);
  TransferFields with and without InitPrimaryKeyFields, across tables whose same-numbered fields differ in type;
- **filter groups:** FilterGroup -1 (the "cross-column" group) and 3..10, filters in two groups at once, CopyFilters
  carrying them;
- **order:** SetCurrentKey with ties on the key and descending keys (only where record-filters' Order cells do not
  already have the shape), Ascending(false) then FindSet;
- **navigation:** Next(n) for n past the end and negative n, Find('-'), Find('+'), Find('='), Find('<'), Find('>'), with
  and without a match, FindFirst/FindLast on an empty filter;
- **counting:** CountApprox against Count on a filtered set (the answer records both; CountApprox may differ on BC);
- **flowfilters:** SetAutoCalcFields with a FlowFilter set before and after, and CalcSums under a FlowFilter (only shapes
  record-filters does not have);
- **RecordRef and KeyRef:** Open/GetTable/SetTable, KeyCount, KeyIndex(n).FieldCount and FieldIndex, CurrentKeyIndex,
  RecordRef.Count and Find, Duplicate and Copy between RecordRefs, the RecordId of a row;
- **reset family:** Init (defaults kept and primary key kept), Clear (all), Reset (filters, key, marks) and their
  differences;
- **xRec:** xRec in OnModify and OnRename triggers and in a table subscriber, after Modify and after Validate.

## Expected results, and what is filed
No count is predicted. Filed upstream (standing yes: bug issues only, one shape, an invented repro, a duplicate search
first; kraken told): one issue per class that differs in a way an AL test can observe, not covered by an open issue.
Not filed: server-language text, Linux-BC culture answers (R1210), runner rendering, VACUOUS or REFUSED pairs, and
CountApprox differences (an approximation by definition) unless al-runner's answer is impossible on BC.
A new R item with the tally.

## Proof
Part 1's red tests. Part 2's tests as PR-526's, planted-copy red checks, pinned app hash; alc 0 errors; the review
before BC; VERIFY; CI.
