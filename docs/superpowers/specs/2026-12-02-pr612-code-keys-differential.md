# PR-612 pre-commitment: Code-type semantics and the sort order of Code keys as a generated BC differential (family `code-keys`)

Coord PR-612, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-612`.

## Why
- **The gap:** record-filters seeds Code keys that all start with a letter (`A001`, `B002`), and numbers-text covers
  IncStr on Text. No family covers how a Code key with numeric-looking values sorts.
- **Why it matters:** DO's document numbers and setup keys are Code fields. FindFirst, Next and range filters on them
  decide which record a test reads. A wrong order changes that record silently.
- **The open question:** the old NAV native database sorted an all-digit Code numerically. On SQL Server, BC may sort
  Code by the database's collation. This run measures which; no outcome is assumed.

## The family: 115 cells (after an Opus review of the first 90), BC-check number 48, invented identifiers only (`CK`)

| group | cells | what |
|---|---|---|
| Order | 24 | eight value sets (all digits; zero-padded; digits and letters; with inner spaces; 20-digit; signed; dotted, with `9.5`/`10.5`; `+1` and `1E3`), each seeded in a scrambled order: FindSet ascending, Ascending(false), FindFirst and FindLast |
| Temp | 14 | the eight sets in a temporary record, ascending; and on the all-digit set: descending, SetRange 2..10, SetFilter `1..20`, Find `=<` from 3, Next(2); Get(`09`) with `9` seeded |
| Collation | 4 | controls: `AA,B,AB` and `-1,0,1,A-B,AB`, on the database and in a temporary record |
| Range | 24 | SetRange 2..10 and SetFilter `2..10`, `1..20`, `<10`, `>9`, `..2`, `9|10|2`, and the wildcard `1*`, on the all-digit, zero-padded and mixed sets |
| Nav | 8 | Next(2); Get then Next; Find `>`, `<`, `=<` from 3, `=>` from 11 |
| SecKey | 6 | a secondary key on a Code field (ascending, descending, SetRange, SetFilter); a two-field key on Code fields (ascending, descending) |
| Lower | 6 | lowercase reaching a Code key: Get, SetRange, SetFilter `a*` and `@a*`, a FieldRef insert, Validate |
| Assign | 7 | uppercasing, trimming, inner spaces, from a Text, overlong (raised), overlong only by trailing spaces, CopyStr to fit |
| Compare | 10 | Code against a Text literal and a Text variable; Code against Code (`9`/`10`, `09`/`9`, `A`/`1`, `10`/`9A`, `09 = 9`, `+1`/`2`, two 20-digit values); Code against Text `<` |
| IncStr | 3 | lowercase, leading zeros, overflow of a Code[2] |
| FmtEval | 3 | Format 0/9 and with a length; Evaluate with spaces; Evaluate past the length |
| Dict | 3 | ContainsKey in the other case; Add in the other case; the Keys order |
| CaseStmt | 3 | CASE in the other case; a range; a zero-padded value |

- **The review's BLOCK: collation.** On SQL Server the database's collation can decide an order. So:
  - the mixed set avoids `AA`, which a Danish collation sorts as `Å`;
  - every cell over the signed set, and the four collation controls, are `locale`, because a culture compare ignores
    the hyphen;
  - **filing rule:** a database order or filter is filed only when BC's answer is numeric order, or when the
    temporary-record twin (in memory, so the runtime's own comparer and no SQL) gives the same answer on BC.
- **Errors** answer with `GetLastErrorCode()` and the text, so a wording-only difference is visible as one.
- **Not filed:** a Dictionary's Keys order (BC does not define it).
- **Isolation:** every cell starts with `Row.DeleteAll()` and seeds its own rows.
- **Build:** compiled against BC 28.4's System and System Application (the bc1 build).

## Method (as PR-611)
- al-runner `current` (edge-39aee3ead), on the 115-cell app: 115 answered, 0 refused. It walks Code keys in plain
  string order (`1,10,100,2,20,9`), also in a temporary record; comparing two Code variables gives `9 < 10` = Yes.
- The Opus review before BC is done: its BLOCK (collation) and every SHOULD are taken, plus five of its missing cells.
- A free bc1-bc3 under a lease (bc2 needs the setup script first): doctor, the id read absent, publish, run,
  uninstall with data, unpublish, read back, doctor, release.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer:** filed upstream under the standing yes, with a duplicate search first and an invented repro.
  A wrong record order is a silent wrong answer.
- **Wrong error:** filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **A difference the server's collation decides** (as the review marks it `locale`): recorded as Linux BC data, not
  filed unless Windows BC agrees.
- **Equal.**

No per-cell outcome is predicted.
