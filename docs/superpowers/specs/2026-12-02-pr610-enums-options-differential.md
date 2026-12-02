# PR-610 pre-commitment: enums and options, plus read isolation and locking, as a generated BC differential (family `enums-options`)

Coord PR-610, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-610`.

## Why
- **The gap:**
  - interfaces-collections covers the interface lookup of an enum, its default and its unknown value.
  - transactions covers reading `ReadIsolation` back, plus `LockTable` and `SelectLatestVersion(table)` against
    another session's writes.
  - Nothing covers the enum API itself, enum extensions, options with captions, or reads under each isolation level.
- **Why it matters:** DO uses enums and options everywhere: status fields, document types and extensible enums.

## The family: 86 cells (before the review), BC-check number 46, invented identifiers only (`EO`)

| group | cells | what |
|---|---|---|
| Enum | 38 | Format 0/1/2/9 and `AsInteger` of base values, a value with no caption, an extension value, an unassigned enum, a second app's enum and its extension value, a non-extensible enum; `FromInteger` valid, extension, gap, negative, a non-extensible enum, the second app's gap; `Names` and `Ordinals` (three enums, and the instance form); Evaluate from name, caption, ordinal text, lowercase, prefix, unknown, empty, an extension's name and caption, the second app's caption; the interface of an explicit value, the default, an extension value, an unknown value; `=`, `<>`, `<`, `>`; CASE |
| Field | 11 | an enum field after Init; an extension value and a second app's value stored and read back; an out-of-range ordinal through `FieldRef.Value` and stored; `FieldRef.Validate` with an out-of-range, a valid and an extension ordinal; `OptionMembers`, `OptionCaption` and `Type` of three enum fields; a Variant holding an enum |
| Option | 23 | a variable's Format; out of range; a field with captions; a blank member; a blank middle member; out of range stored; option to integer; Evaluate from name, caption, integer text, lowercase, prefix, unknown, empty, space, a blank middle member, a variable; `OptionMembers` and `OptionCaption`; `FieldRef.Value`; `FieldRef.Validate` with text; a Variant holding an option |
| Iso | 14 | a read under each `IsolationLevel` (found, count, Format 0 and 9); a temporary record; a RecordRef; ReadIsolation after Reset and Copy; LockTable then a read; `LockTable(true, true)`; ReadIsolation then LockTable; `SelectLatestVersion()`; `SelectLatestVersion(table)` after ReadIsolation |

- **The second app's enum:** System Application's extensible "Email Recipient Type" (To 0, Cc 1, Bcc 3) is
  extended by the family's app, so the base values come from another app.
- **Build:** compiled against BC 28.4's System Application (the bc1 build).
- **Isolation:** every cell starts with `Row.DeleteAll()`.
- **Culture:** captions are invented text, so no answer depends on the session's language beyond the run's ENU.

## Method (as PR-609)
- al-runner `current` (edge-39aee3ead): 84 answered, 2 refused (`FieldRef.Validate` with an option's text;
  `LockTable(true, true)`).
- An Opus review before BC. Cells it changes or adds are named in the roadmap item.
- bc1 under a lease: doctor, the id read absent, publish, run, uninstall with data, unpublish, read back, doctor,
  release.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer:** filed upstream under the standing yes, with a duplicate search first and an invented repro.
- **Wrong error:** filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Equal.**

No per-cell outcome is predicted.
