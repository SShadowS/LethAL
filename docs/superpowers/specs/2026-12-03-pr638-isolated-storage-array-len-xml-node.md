# PR-638 pre-commitment: isolated storage, ArrayLen, and XPath from an XmlNode as generated BC differentials

Coord PR-638, lethal-bugs, 2026-12-03. Written before any BC run. Branch `lethal/pr-638`.

## Why
PR-637's census (R1324) ranked DO's built-in calls that no family makes. This task takes the next three picks:
- **IsolatedStorage:** Contains, Set, SetEncrypted, Get and Delete (17-30 c8 tests each).
- **ArrayLen:** the top uncovered key (274 c8 tests).
- **XPath on an XmlNode:** `XmlNode.SelectSingleNode`/`SelectNodes`, and a chained `AsXmlNode()` (43-46 tests). The
  xml-dom family calls these only on an XmlDocument or an XmlElement.

## What runs
Every cell uses invented identifiers only.

| family | BC-check | cells | groups |
|---|---|---|---|
| `isolated-storage` (new, `IS`) | 51 | 28 | Basic 10, Scope 6, Txn 3, Enc 8, Zz 1 |
| `array-len` (new) | 52 | 17 | one, two and three dimensions; a variable dimension (in range, and three out of range, answered as raised or not); Text, Code (by `var`), Record arrays; two loops |
| `xml-dom` (revision) | 33, as before | 127 + 15 | NodeXPath, appended so the 127 cells keep their ids |

**NodeXPath** covers, from a node context:
- relative, absolute and `.//` paths, and a position predicate;
- `..` from an element, a text node and an attribute (the owning element, with its name and id);
- `following-sibling`, `@id` from a list item, a no-match that keeps the node, and an invalid path;
- a chained `AsXmlNode()`, and a namespace with and without a manager.

## Server state (the shared server)
- al-runner keeps isolated storage outside the rollback (R890). What BC does is unmeasured, and the Txn cells measure it.
- So every IS cell deletes all its keys, in all four scopes, before its final Error. Either way no key stays:
  - if BC rolls back, the write and the clean are undone together;
  - if it does not, both stay.
- The long key is cleaned only in its own cell.
- `Txn.CodeunitRunRollback` writes nothing before `Codeunit.Run`. It reads first, and answers `dirty|` if a key was
  left over.
- The last cell, `Zz.FinalClean`, cleans after all the others. The family runs in one batch, in id order.
- Uninstalling the app with its data removes any key in any scope, because isolated storage belongs to the app.
- There is no Commit. Table rows go to the app's own table and are rolled back.

## Server configuration and SetEncrypted (the task's question)
`Enc.Config` reads `EncryptionEnabled()|EncryptionKeyExists()`. It is a readout of the server, never filed. The rule:
- **Config reads `true|true`:** keep RoundTrip, Contains, ThenPlain, Scope and Delete. They measure storage, and
  encryption does not show in their answers.
- **Config reads anything else:** drop all the other Enc cells. Reason: on-prem SetEncrypted may refuse, or store
  unencrypted, without a key, so the answer would measure the server's configuration.
- **Len215 and Len216:** data only, never filed from Linux BC. The limit follows the encryption key and method;
  al-runner's own refusal of Len215 calls 215 "a Linux suspect". They are filed only if a Windows BC that reads
  `true|true` agrees (the Linux BC rule).
- **Basic.KeyCase:** data only, never filed. Key case may follow the database collation.

## The review before BC
An Opus review found 4 BLOCKs and 6 SHOULDs. All were taken:
- **BLOCKs:**
  - the in-range variable dimension added;
  - `.//b` moved to a context where it differs from `b`;
  - `..` from an attribute now names the element;
  - KeyCase made data only.
- **SHOULDs:**
  - the long key cleaned in its own cell only;
  - a final clean cell;
  - out-of-range dimensions answered as raised or not;
  - the no-match node checked before it is read;
  - a namespace cell without a manager;
  - an isolated-storage-only asserterror cell.

## Method
- **al-runner `current`** (edge-39aee3ead) has answered. The answers are in `/coord/handoff/PR-638/v3-answers-<family>.txt`.
  It refused 5 cells: the 4 ArrayLen cells with a variable dimension ("not a constant") and Enc.Len215. xml-dom's 4
  earlier refusals are unchanged.
- **BC 28.4 W1:** a free bc1-bc3 under a lease, only while load1 ≤ 100. The steps:
  1. doctor; the three app ids read absent;
  2. publish and run each app (isolated-storage in one batch);
  3. uninstall with data; unpublish; read back absent;
  4. doctor; release.
- **Join:** `--bc-tsv` and `--join` per family. xml-dom's join covers all 142 cells and replaces PR-608's in SWEEP_JOINS.

## Pre-committed classification
- **Silent wrong answer:** a different count, node, value, Boolean or length. Filed upstream under the standing yes,
  with a duplicate search first and an invented repro.
- **Txn:** if BC rolls back an isolated storage write and al-runner does not (or the reverse), it is filed. It is also
  recorded against R890, because a kill can rest on it.
- **Wrong error or no error:** filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Data only (above):** recorded, never filed.
- **xml-dom's 127 earlier cells:** a verdict that moved since PR-608 is reported, not re-filed when an open issue
  covers it.

No per-cell outcome is predicted.
