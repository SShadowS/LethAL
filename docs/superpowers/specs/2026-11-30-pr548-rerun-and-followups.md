# PR-548: every family re-run on main-652f16918, and the open follow-up cells, pre-commitment r1

lethal-preproc, 2026-11-30. Part 1 ran before this was written; its result is recorded here before part 2 is built.

## Part 1 (measured): every family with a stored BC join, re-run on `current` main-652f16918
- **The script:** `/coord/handoff/PR-548/rerun.ts`.
  - For each stored `joined.tsv` it finds the family whose BC-check cells carry the same descriptions at every id.
  - It rebuilds BC's tsv from the stored answers, runs the family on `current`, joins again, and compares the class per
    cell.
- **Coverage:** 22 joins (21 families) matched. 4 matched none: PR-26, PR-52 (twice) and PR-170, whose cells have changed
  since.
- **Newly different:** 16 cells, all NEW REFUSALS of `Format(V, Length)` (format-evaluate 15, dates-formulas 1).
  - The cause is upstream PR #8488, which refuses Format lengths no corpus case measures; issue #9511 is open.
  - Not a bug, so nothing filed. BC's answers for the 6 culture-free cells went as data (kraken
    q-20261130T100152-3012bc73).
  - The 10 language cells are Linux BC culture data and were not sent.
- **Newly equal to BC:** 151 cells over 9 families (format-evaluate 58, fieldref-convert 33, dates-formulas 29, zip-blob
  15, record-filters 7, json-text 5, value-semantics 2, numbers-text 1, transactions 1).
- **R1268:** the GetUrl `Current` cells under `--no-client` still differ on main (#9707 open).

## Part 2: the open follow-up cells, as one family `followups-1130`
Method as before: invented AL, contrast pairs, the Opus review before BC, BC 28.4 on a leased gate server.
- **R1236 (items 2, 5, 6):** the six Collect-scope cells that stopped early, rebuilt to store the payload, clear with
  `GetCollectedErrors(true)`, then exit (as `Collect.GetClear` did):
  - the KeepGoing count;
  - the count through Codeunit.Run;
  - Title and DetailedMessage through GetCollectedErrors;
  - RecordId, TableId and FieldNo through GetCollectedErrors;
  - nested Collect scopes;
  - a collectible error in a try in a scope.
- **R1260:** Join FullOuter, LeftOuter and RightOuter with unmatched rows on both sides and NO DataItemTableFilter on the
  outer side, so each type's own rows show. Control: Inner.
- **R1263 item 2:** CountApprox against Count on a large table (inserted rows, own key range).

## The R items (closed or restated after part 2)
- **R1236:** closed if the six cells are measured; otherwise restated.
- **R1260:** closed once the joins are measured. The DateAndTime-on-Windows item is restated: no Windows BC is available.
- **R1261:**
  - item 1 was already answered (R1262);
  - item 2 is read from the stored BC answer (`Intf.EnumUnknown`, equal on both);
  - item 3 is observed only, by design;
  - so the item is closed.
- **R1262:**
  - item 1 re-ran on main and is now equal (PR-542);
  - item 2, a two-session LockTable cell, is not worth its cost;
  - so the item is closed.
- **R1263:**
  - CountApprox is measured;
  - `Xfer.ToCopyBText` is still refused on main;
  - so the item is restated to wait on #7760 alone.
- **R1266:** restated. The two #8596-area shapes wait on al-runner's new corpus cells.
- **R1267:** stays closed. Its follow-up, two Message handlers, was answered by PR-531: the first handler named binds.
- **R1268:** stays open on #9707.
