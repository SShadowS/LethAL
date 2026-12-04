# PR-654: Session.LogMessage, Page.SetTableView and XmlNode.AsXmlText as a generated BC differential, pre-commitment r1

lethal-bugs, 2026-12-04. Written before any run of the family. Method: PR-652's (`scripts/refusal-family.ts`): invented
AL (prefix `LX`), one test codeunit per cell, each answering through `Error('V:[...]')`. An Opus review comes before
any run.

## Why these groups
These are the next groups of PR-652's typed census on DO (c8) that do not depend on the server. Each count is the
number of c8 tests that reach a call:
- `Session.LogMessage`: 21 tests, 19 sites. They are all DO's own direct calls. Calls through a dependency's
  telemetry codeunit are not counted.
- `Page.SetTableView`: 16 tests, 13 sites.
- `XmlNode.AsXmlText`: 10 tests, 1 site. DO writes `.Value` through it.

The orchestrator chose one family for all three.

## Family `log-page-xmltext`: 50 cells (BC-check number 54)
| group | cells | what |
|---|---|---|
| Log | 17 | `Session.LogMessage` call shapes: the dictionary overload (filled, empty, 200 entries) and the one- and two-pair overloads; the same key twice; an empty or spaced event id; an empty message, a 40,000-character message, an empty dimension name; Verbosity Critical and Verbose; CustomerContent; TelemetryScope All; after a caught error; inside a TryFunction |
| Pg | 18 | `Page.SetTableView` on a list page over a scratch table with rows A (N 3), B (N 1), C (N 2). The answer is read through a ModalPageHandler: the visible filter on K, then the keys of the shown rows in page order. Cells: no SetTableView (the control), no filter, a range, a filter expression, a filter on a non-key field, a filter in FilterGroup 2, SetCurrentKey (ascending and descending), SetTableView twice, the record changed after the call, MarkedOnly, a temporary record, the record passed to RunModal instead (the control), a non-modal Run, where the page opens (the current row, and SetRecord afterwards), LookupMode with a pick and GetRecord, and GetRecord without running the page |
| Xt | 15 | `XmlNode.AsXmlText`: read the value; write through it, and through an XmlText variable it returned; read again; IsXmlText on text and element nodes; AsXmlText on an element and on CDATA (the answer is only whether it raised); escaping on write; entity read; an empty write; the second text node of mixed content; a created XmlText (does the original variable see the write); a whitespace-only node under PreserveWhitespace |

- **The answers carry no server-language text:**
  - each Log cell answers `ok` and the last error text (the AfterAsserterror cell asks whether LogMessage clears it);
  - each Xt cell that expects an error answers only `err`.
- **Rows:** every Page cell seeds rows A, B and C first (`if Insert then;`), so a cell never relies on what another cell
  left. A test pins this.
- **Compile:** `alc` gives 0 errors and 0 warnings.

## Runs
As PR-652:
1. **al-runner `current`.**
2. **BC 28.4 on one leased gate server**, two ways:
   - **A, LethAL's own route** (`lethal run --backend bcdev` against PR-531's stub; the stock runner, one method per
     `Codeunit.Run`, as DO's tests run). A's answers count.
   - **B, `bcdev_test_run`.**

**The runner-dependent bucket:**
- The 17 Page cells that open the page are PR-531 path cells: a UI call, with a handler bound.
- A Page cell whose A and B answers differ is runner-dependent. It is recorded as such, and is never filed as an
  al-runner difference.
- If route A refuses every page that is opened (its session is non-GUI), that is a LethAL path fact. It is recorded
  for LethAL, not filed upstream.

## Expected results, and what is filed
- **No count is predicted.**
- **Filed upstream**, under the standing yes (bug issues only, one shape, an invented repro, a duplicate search first,
  kraken told): one issue per class where al-runner differs from BC route A, or from B for a cell outside the
  runner-dependent bucket, in a way an AL test can observe, and no open issue covers it.
- **Not filed:**
  - runner-dependent cells;
  - Linux-BC culture answers;
  - error text in the server's language;
  - a pair of refusals.
- A new roadmap item holds the tally.

## Proof
- Family tests:
  - its place and BC-check id;
  - 50 distinct cells, counted by group;
  - every Page cell seeds first;
  - Xt error cells answer `err`.
- The pins: `pathCells` (17), the full-app hash, and the unswept list.
- A red check on each new test.
- `alc`: 0 errors.
- The Opus review, then VERIFY, then CI.

## Revision 2 (after the Opus review, before any run)
The review found 2 BLOCKs and 5 NOTEs. The changes, all made before any run:

- **BLOCK 1: the last error from another cell.**
  - **The problem:** route A runs every cell in one session, and each cell ends in `Error('V:[...]')`. So a Log cell
    could read the previous cell's error text.
  - **The change:** every Log cell now calls `ClearLastError()` first. A test pins this.
- **BLOCK 2: a handler that never ran.**
  - **The problem:** in `OpensAt` and `SetRecordAfter` the handler wrote only the page's value. So a handler that never
    ran and a page that opened empty both answered `V:[]`.
  - **The change:** their handler now writes `'h|'` first. A test pins that every Page handler writes a fixed mark.
  - **The join rule:** a Page cell answering a bare `V:[]` counts as "not measured" on that side, never as equal.
- **NOTE 1: if route A refuses every page.**
  - If route A refuses all 17 path cells with one and the same refusal, the Pg group is compared between al-runner and
    route B. That one refusal is recorded once, for LethAL.
  - Otherwise the runner-dependent rule above stands.
- **NOTE 2: `AsXmlTextElement` and `AsXmlTextCData`.** These now answer `Format(TryAsText(N), 0, 9)`, so a call that
  does not raise is an answer, not a failure worded in the server's language.
- **NOTE 3: a control for the whitespace cell.** A new cell, `Xt.WhitespaceDefault`, reads the same XML with the default
  read options. The family has **51 cells**: Log 17, Pg 18, Xt 16.
- **NOTE 4: what a Log cell can show.** The test app has no telemetry connection string, so a Log cell can show only
  whether a call shape raises. The tally says "does not raise", never "validated".
- **NOTE 5:** the controls hold; no change.
