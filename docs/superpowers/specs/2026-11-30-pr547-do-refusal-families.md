# PR-547: DO's refusal families by coverage cost, the top 6 still refused on main-652f16918, pre-commitment r1

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

lethal-preproc, 2026-11-30. Written before any family is re-measured.

## The ranking
- **The source:** PR-546's `scripts/v3-refusal-cost.ts` output for a partner project's c6 (43,486 v3 mutants, no BC join), in
  `/coord/handoff/PR-546/c6-costs.json`. c7 is added when lethal-code says its run is done.
- **Coverage cost:** a family's error mutants plus its cascade errors (the mutants v3 cannot score because of it).
  Ties go to the number of tests it refuses at baseline. Kills lost need a BC join, which c6 lacks.
- **Excluded:**
  - by design: outbound HTTP with no handler (ADR-027), and File.DownloadFromStream, which needs a client;
  - #8002 (a number sequence across tests): an isolation choice, measured by R1269 and PR-534;
  - #8024 (XmlPort import with no SetSource): BC's answer already sent (PR-543).
- **The top 6 by that rule, with c6 errors + cascade:**

  | issue | family | errors + cascade | state now |
  |---|---|---|---|
  | #8592 | Field.RelationFieldNo, no-field TableRelation | 77 | closed completed |
  | #8254 | RecordRef methods on a RecordRef that is not open; Page.Run with RecordRef | 21 | open |
  | #8219 | JsonTextWriter exceptions; Boolean/Code to BigInteger | 20 | open |
  | #8172 | GoToKey on a list opened on the last row of a descending view | 14 | closed as duplicate |
  | #8486 | an error inside SaveAs with a layout or extension; FieldRef.CalcField of a non-FlowField | 12 | open |
  | #8213 | SetFilter value expected after `..` | 12 | open |

## Per family
1. **Is it still refused on main-652f16918** (`current` since 2026-11-30T05:54Z)? Each is checked with an invented
   repro: the issue's own where it has one, else written from the refusal text. If main answers it, the family is
   reported as fixed on main, and nothing more is done.
2. **If still refused:** BC's answer on a leased gate server, through LethAL's own path (as PR-531 and PR-543 did),
   plus the dev endpoint where cheap.
3. **Route:**
   - an open issue: BC's answer goes to it as data, through kraken;
   - closed as completed but still refused: a new bug issue (standing yes; one shape, an invented repro, a duplicate
     search first; kraken told);
   - closed as duplicate: follow its target and route by that;
   - closed as not planned: an R item for code (a keep or a LethAL-side workaround).

## Reporting
Counts and issue numbers only outside `/coord`: no DO source, object or test name. An R item records the tally.
