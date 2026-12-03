# PR-609 pre-commitment: hashing, HMAC, Guid, RecordId and Variant as a generated BC differential (family `hash-guid-recordid`)

Coord PR-609, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-609`.

## Why
- **The gap:** no family covers hashing, Guid or RecordId formatting. io-streams covers Base64 only. Elsewhere Guid
  appears only as an inserted key, and RecordId only in comparisons and in ErrorInfo.
- **Why it matters:** DO's E-Documents and integrations hash and sign payloads, and format Guids and RecordIds into
  text.

## The family: 116 cells, BC-check number 45, invented identifiers only (`GH`)

| group | cells | what |
|---|---|---|
| Hash | 20 | `Cryptography Management.GenerateHash` (hex): MD5, SHA1, SHA256, SHA384, SHA512 × `abc`, empty, `æøå€`, 1,000 × `x` |
| HashBase64 | 15 | `GenerateHashAsBase64String`: the 5 algorithms × the first 3 inputs |
| Hmac | 16 | the keyed `GenerateHash` (HMAC-MD5 to HMAC-SHA512) × a key, an empty key and a non-ASCII key; one non-ASCII text |
| HmacBase64 | 5 | the keyed `GenerateHashAsBase64String` |
| HashStream | 6 | `GenerateHash(InStream)` after writing `æøå` in UTF8, UTF16, Windows and MSDos; an empty stream; ASCII in UTF8 |
| Guid | 22 | CreateGuid's shape (length, braces, hyphens, case); two CreateGuids differ; Format numbers 0, 1, 2, 3, 4 and 9; Evaluate with braces, without, lowercase, no hyphens, too short, empty, padded; IsNullGuid (empty, zeros, created); equality; two ordering cells; Format inside text |
| RecordId | 16 | Format (a simple key, a composite key, a key with a comma, a colon, empty, a record not inserted, format 9); TableNo; GetRecord (present and deleted); Evaluate (its own format, by number, an unknown table, no key, empty); equality |
| Variant | 16 | one per kind (Integer, BigInteger, Decimal, Text, Code, Boolean, Date, Time, DateTime, Char, Option, Guid, RecordId, Record, RecordRef, Duration): the 16 Is…() tests as 1/0, then `Format(V, 0, 9)` |

**Build facts:**
- The keyed (HMAC) overloads take and return `SecretText` on BC 28.4 and 29. So the cells build their inputs with
  `SecretStrSubstNo`, and read the result with `.Unwrap()`.
- `Unwrap` needs an OnPrem app, so the family's target is `OnPrem`, as the DotNet families' already is.
- It is compiled against BC 28.4's System Application (the bc1 build), not 29's.

**Culture:**
- Numbers, Booleans and Variant formats are in format 9.
- The two code-page stream cells (Windows, MSDos) are marked `locale`, per PR-417's rule: their bytes are Linux BC's
  code-page data. They are filed upstream only if Windows BC agrees.

## Method (as PR-607)
- al-runner `current` (edge-39aee3ead): 116 answered, 0 refused.
- An Opus review before BC.
- bc1 under a lease, after setup: doctor, the id read absent, publish, run, uninstall with data, unpublish, read
  back, doctor, release.
- `--bc-tsv`, then `--join`.

## Pre-committed classification
- **Silent wrong answer** (two values that differ): the top priority. Filed upstream under the standing yes, with a
  duplicate search first and an invented repro. A `locale` cell is filed only when Windows BC agrees.
- **Wrong error** (one side raises, the other returns): filed when a test can observe it.
- **Refusal:** mapped in `v3-refusal-cost.ts`.
- **Error text only:** filed only if a test could tell.
- **Equal.**

No per-cell outcome is predicted.
