# PR-690 pre-commitment: field validation as a generated BC differential (family `field-validation`)

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Coord PR-690, lethal-bugs, 2026-12-05. Written before any al-runner or BC run. Branch `lethal/pr-690`.

## Why
- **The pick:** PR-687's candidate A, the orchestrator's next family after FlowFields. A partner project's weight: `Record.Validate`
  is reached by 69 of its c8 tests (160 calls) and `TestField` by 73 (115 calls). Its source holds 288 Validate calls,
  377 OnValidate triggers, 204 TableRelations (63 conditional, 7 with ValidateTableRelation = false), 33 NotBlank and
  49 MinValue/MaxValue properties.
- **Family depth:** `TableRelation` appears in 4 family lines, NotBlank in 1, MinValue/MaxValue in none, TestField in
  2, ValidateTableRelation in none.
- **Why it matters:** a Validate that accepts what BC refuses (or the reverse) changes whether a test's setup succeeds;
  a TestField that passes where BC fails hides a test's guard. Both are silent until a value goes wrong.

## The family: 79 cells, BC-check number 58, invented identifiers only (`FV`)

(67 cells as first written; the Opus review found no BLOCK and added 12: see "The review" below.)

Support: an enum `FV Kind` (Open, Closed, Held); `FV Ref` (Code key, the enum, a Name); `FV Other` (Code key); `FV Row`
(Integer key; `Ref Code` with a plain TableRelation and an OnValidate that copies the related Name; `Ref Open` with a
`where(Kind = const(Open))` relation; `Ref NoCheck` with ValidateTableRelation = false; `Cond Code` with an
`if (Mode = const(Ref)) "FV Ref" else if (Mode = const(Other)) "FV Other"` relation; a NotBlank Text; an Integer with
MinValue 0 and MaxValue 10; a Decimal with MinValue 0; a Boolean, the enum, an Option, a Date; `A`, whose OnValidate
records `A<CurrFieldNo>` and validates `B`, which records `B<CurrFieldNo>`; `Guarded`, whose OnValidate errors above 5;
and an OnInsert trigger recording `INS`). The seed: Ref R1 (Open) and R2 (Closed), Other O1, no Row.

| group | cells | what |
|---|---|---|
| Relation | 21 | plain relation: present, missing, blank, lowercase, assigned directly, overlong; `where`: match, other kind, missing; unchecked missing; `if`/`else`: each branch with a value in each table; after the related row is deleted; a related row only in a temporary record; Insert(true) of a directly assigned missing value; a temporary Row (missing, present); a FieldRef (present, missing) |
| NotBlank | 6 | Validate blank, spaces, a value; Insert with it blank; Modify to blank; a FieldRef Validate blank |
| MinMax | 9 | Validate -1, 0, 10, 11; assigned directly; Insert with 11; a Decimal -0.5 (`locale`: the number is in the error text) and 0; a FieldRef Validate 11 |
| TestField | 20 | Text blank, set, other case; Integer 0, 3 against 5, 5 against 5; Decimal 0; Boolean false, false against true, true; enum first and second value, Open against Closed; Option first and second; Date 0D; Code blank; a FieldRef blank, set, against another value |
| Trigger | 10 | Validate A (the chain to B, CurrFieldNo); A assigned directly; Validate with the same value; Validate with no value; a FieldRef Validate; an error inside OnValidate (the value read after `asserterror`); no error; Insert(true) and Insert(false) (the OnInsert trigger); a temporary Row |
| Leftover | 1 | seeds nothing: counts the three tables after every other cell |

## The review (Opus, before any run): no BLOCK; all taken
- **NotBlank (SHOULD):** BC may enforce NotBlank only on a primary-key field at Insert, so all six cells might not
  separate a runtime that ignores it. Added a fourth table, `FV Keyed` (a NotBlank Code key), and two cells: Insert
  blank, Insert a value. `Seed` empties it; Leftover counts it (`Row|Ref|Other|Keyed`, four counts).
- **FieldRef relation (SHOULD):** the two FieldRef relation cells also read `Ref Name`, which only the field's
  OnValidate fills, so a FieldRef.Validate that skips the trigger shows.
- **Locale (SHOULD):** `TestField.Boolean false vs true` is `locale` (its error text writes Yes/No in the session's
  language). With `Relation.non-key relation, other case` (below), three cells are `locale`.
- **Leftover (SHOULD):** the emitter places it last. On a runtime that starts each test codeunit from an empty
  database, `0|0|0|0` proves nothing about cleanup: an al-runner `0|0|0|0` is never read as proof; only BC's is.
- **NITs:** `Relation.lowercase` measures a Code field's upper-casing, not the lookup (kept, commented); added
  `TestField.enum Closed vs Closed` (the equal path).
- **Added relation shapes:** a relation filtered by a field of the same record (`where(Kind = field(Kind))`, match and
  no match); a `filter(<> Closed)` relation (match and no match); a relation to a non-key field (`"FV Ref".Name`: match,
  no match, and other case, `locale` since collation decides it).
- **Added triggers:** an OnModify trigger recording `MOD`; Validate then Modify(true) and Modify(false).
- Final counts: Relation 28, NotBlank 8, MinMax 9, TestField 21, Trigger 12, Leftover 1.

- **No expected values.** Each cell is a plain call: its answer is the value it reads, or the error it raised (its
  text). Only `Trigger.error inside keeps value` uses `asserterror`, because what it reads is the field after the error.
- **Isolation and cleanup:** the app's own three tables only, nothing company-level. Every seeded cell starts with
  `S.Seed()`, which empties all three; every answer leaves through `Error()`, which rolls back the test's writes; no
  Commit anywhere. The Leftover cell runs last and reads the three counts.
- **Exclusions:** xRec (#9498, filed), Evaluate and formatted text (culture; the one cell whose error text holds a
  Decimal is `locale`), user accounts.
- **Build:** compiled against BC 28's System symbols (no other dependency), alc 0 errors, 0 warnings.

## Method
- An Opus review before any run.
- The pre-commitment pushed (WIP, `[skip ci]`) before any reading.
- One al-runner run on `current` and one bc1 reading under a lease (doctor; the app id read absent; publish; run; the
  Leftover readback; uninstall with data; unpublish; read back by id; doctor; release only when healthy), each through
  the orchestrator's slot.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer** (a value one side accepts and the other refuses, or a different value): filed upstream under
  the standing yes, after a duplicate search, with an invented repro.
- **Wrong error** (an error on one side only, or a different error a test can observe): filed.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only** (the same error, different words): filed only if a test could tell.
- **Leftover not 0|0|0|0 on either side:** a cleanup failure, reported to the orchestrator first; nothing is filed
  until it is understood.
- **The three `locale` cells:** recorded as Linux BC data, filed only if Windows BC agrees (and, for the collation
  cell, only if also clean in a non-collation reading).
- **Equal.**

No per-cell outcome is predicted.
