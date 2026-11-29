# PR-523: Query objects and report data items as two generated BC differentials, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code. The owner's priority: dig out al-runner bugs. Neither object kind is
covered by any generated differential so far (PR-83, PR-86, PR-87, PR-373, PR-374, PR-375, PR-487, PR-488, PR-489,
PR-500).
- **Method:** PR-487..PR-500's (`scripts/refusal-family.ts`). The cells are invented AL, one test codeunit each, each
  answer written as text the join compares.
- **Runs:** al-runner `current` (the build `.gated` names), and BC 28.4 on one leased gate server (bc1-bc3, master's
  LethAL Control 1.0.0.32 pin) under its own coord lease: published, run, uninstalled with data, unpublished, read back
  empty; doctor before and after; released healthy.

## Checked first, so nothing is filed twice
- **Open upstream issues** a cell could meet (al-runner, searched 2026-11-29), among them: #8371, #7827, #8747, #7434,
  #9475, #8574, #8548, #5199, #8075, #7674, #7637, #7401 (queries). Report-run issues are searched by subject before
  filing. A cell that lands in an open issue is "known", never re-filed.
- **The roadmap:** no item measures queries or report data items against BC.

## Family `queries`
- **Support:** an invented header table and line table (own id and key ranges), FlowFields on the header (Sum, Count,
  Exist over the lines), and invented Query objects.
- **The cells:**
  - the lifecycle: Open, Read to the end, Close, Read after Close, a second Open;
  - each column Method (Sum, Count, Min, Max, Average) over rows and over no rows;
  - a DataItemLink join for each SqlJoinType (InnerJoin, LeftOuterJoin, RightOuterJoin, FullOuterJoin, CrossJoin),
    including unmatched rows on each side;
  - filters: ColumnFilter, DataItemTableFilter, SetFilter and SetRange on a column and on an aggregate (a HAVING-like
    filter), filters set before and after Open;
  - TopNumberOfRows, and the OrderBy property (ascending, descending, on an aggregate);
  - a query column over a FlowField, and a filter over it;
  - a query over a temporary-looking state is out of scope (a query reads the database only).
- Every cell counts and reads its own key range, never DeleteAll; numbers through `Format(x, 0, 9)`; row order is part
  of the answer only where OrderBy (or the join) fixes it, otherwise the answer is sorted in the cell.

## Family `report-items`
- **Support:** invented ProcessingOnly reports (no layout, so no rendering can differ) whose triggers write what each
  data item reads into a SingleInstance capture codeunit, plus at most a few non-processing reports answered by
  `Report.SaveAsXml` read back for VALUES only (never the raw XML text).
- **Each cell runs one report with the request page off** (`Report.Run(id, false, false)` or `Report.Execute`), then
  reads the capture.
- **The cells:**
  - DataItemTableView (SortingKey, ascending/descending, a WHERE filter);
  - DataItemLink parent/child, with a child that has no rows;
  - PrintOnlyIfDetail on the parent;
  - CalcFields on a data item (CalcFields property) and in OnAfterGetRecord;
  - OnPreDataItem filtering (SetRange, SetFilter, SetCurrentKey);
  - CurrReport.Skip and CurrReport.Break in OnAfterGetRecord, Break in OnPreDataItem, and CurrReport.Quit;
  - a temporary data item (UseTemporary) fed from code in OnPreDataItem, and an Integer data item driven by
    SetRange(Number);
  - MaxIteration;
  - a report run twice in one test (state carried over or not).
- The same key-range and number rules as `queries`.

## Expected results, and what is filed
- **Prediction:** most cells equal; queries and report runs are less exercised in al-runner than the families before, so
  more differences than R1236/R1238's 131 of 132 are expected. No count is predicted; the tally is the result.
- **Filed upstream** (standing yes: bug issues only, one shape, an invented repro, a duplicate search first; kraken is
  told the number): one issue per class that differs in a way an AL test can observe, not covered by an open issue.
- **Not filed:** error text that differs only by the server's language; a culture-dependent answer measured only on
  Linux BC (R1210); a difference only in the test runner's rendering.
- **The roadmap:** a new R item with the tally (cells, equal, different by class, filed, known).

## Proof
- The tests in `refusal-family.test.ts`: place and ids; distinct cells; no real-table DeleteAll; distinct key ranges;
  every Format checked; the support objects' ids inside the app's range. The emitted apps' hashes pinned, as PR-500's.
  Red checks as PR-500's (planted-copy tests).
- alc compiles both apps with 0 errors. The runs above. Then the join, an Opus review, VERIFY, CI.
