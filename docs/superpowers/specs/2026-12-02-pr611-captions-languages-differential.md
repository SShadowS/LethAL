# PR-611 pre-commitment: captions, labels and languages as a generated BC differential (family `captions-languages`)

Coord PR-611, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-611`.

## Why
- **The trigger:** PR-610 found #10054 (a Variant holding an Option field gives the member name; BC gives the
  caption).
- **The gap:**
  - format-region and language-region already cover Format of dates, decimals and booleans under each language.
  - No family covers captions (table, field, option, enum), labels, translation files, or switching
    `GlobalLanguage` mid-test against captions.
- **Why it matters:** DO's tests compare captions and messages built from them.

## The family: 60 cells (after an Opus review of the first 47), BC-check number 47, invented identifiers only (`CL`)

The app carries a da-DK translation file (`Translations/CL.da-DK.xlf`, 12 units; its ids match alc's generated
ones). Most cells run twice: once under GlobalLanguage 1033 and once under 1030. Every cell sets its language first.

| group | cells | what |
|---|---|---|
| Control | 2 | under 1030, first: `TableCaption` (did BC load the XLIFF?) and the CaptionML field's caption (the second Danish text source) |
| Caption | 11 | TableCaption (a captioned table, an uncaptioned one); FieldCaption of five fields (captioned, uncaptioned, option, enum); `RecordRef.Caption` and `FieldRef.Caption`; the CaptionML field on its own; FieldName; a FieldRef held across a language switch |
| Option | 14 | Format 0/1/9 of a captioned option field; a Variant holding it; `FieldRef.Value`, `OptionCaption`, `OptionMembers`; a Variant holding `FieldRef.Value`; Evaluate from the English caption, the Danish caption and the member name |
| Enum | 12 | Format of an enum with captions, and in a Variant; `FieldRef.OptionCaption`, `GetEnumValueCaption`, `GetEnumValueCaptionFromOrdinalValue`, one per cell; Evaluate from the English and Danish caption |
| Label | 8 | a label with a Comment, a Locked label and one with MaxLength; StrSubstNo and Error text of a label; a MaxLength 3 label translated to 6 characters; a translated label filled with a translated caption |
| Text | 8 | StrSubstNo and Error text built from captions; FieldError and TestField texts |
| Lang | 5 | switching GlobalLanguage mid-test (captions, formats); an untranslated language (1031); an invalid code (9999, answered only as whether it raises); WindowsLanguage |

- **Culture (PR-417):** the cells whose answer is the platform's own language or culture data on Linux BC are
  marked `locale` and are never filed upstream unless Windows BC agrees: FieldError and TestField under Danish,
  formats switched mid-test, and WindowsLanguage. The untranslated language (1031) is NOT `locale`: its answer is
  the app's fallback text.
- **Not covered:** an Option variable with its own OptionCaption (a local variable cannot carry one); CaptionClass
  (it goes through Base App code).
- **Build:** compiled against BC 28.4's System and System Application (the bc1 build).

## Method (as PR-610)
- al-runner `current` (edge-39aee3ead), on the 60-cell app: 51 answered, 9 refused. Five of the refusals are
  "translations are not supported".
- The Opus review before BC is done: its BLOCK (no control proved the XLIFF loaded) and all four SHOULDs are taken.
- bc1 under a lease: doctor, the id read absent, publish, run, uninstall with data, unpublish, read back, doctor,
  release.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer:** filed upstream under the standing yes, with a duplicate search first and an invented repro.
- **Wrong error:** filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **A `locale` cell that differs:** recorded as Linux BC culture data, not filed.
- **Translation not loaded on BC:** if `Control.Xliff` answers `CL Row Cap` on BC, the translation did not load.
  No Danish translation difference is then filed; those cells are reported as unmeasured.
- **Equal.**

No per-cell outcome is predicted.
