# PR-516 pre-commitment: leg C's keep apps hold only AL that BC's compiler accepts (R1251)

lethal-bugs, 2026-11-29. Written and pushed BEFORE the code change and before any gate run on it.

## The problem (R1251)

The `t10-refusals` keep app holds three cells that Microsoft's `alc` rejects. They were measured with AL 18.1 against
BC 28 symbols; alrunner confirms line 77 is AL0133 on BC 28 and 29, and AL0666 on BC 27.

| keep entry | cell | alc |
|---|---|---|
| `keyref-method-never-assigned` | `KR.FieldCount();` (a statement) | AL0192, the return value must be used |
| `page-run-recordref` | `Page.Run(Page::"T10 Page", RR);` with `RR: RecordRef` | AL0133, RecordRef to Table |
| `xmldocument-readfrom-not-instream` | `B := XmlDocument.ReadFrom(OutS, XD);` | AL0133, OutStream to Text |

al-runner main has refused line 77 at compile time since bea6186ff. From then on, the whole app returns no test row and
leg C's `serve-keep-reasons` reads `unmeasurable` (INFRA-FAIL; PR-515's private gate of 3f289662c).

## Measured before this pre-commitment (`/coord/handoff/PR-516/`)

Valid forms were tried on al-runner current e5176a9fd and on 3f289662c, with the same result on both.

- **`page-run-recordref`:** `V := RR; Page.Run(Page::"T10 Page", V);` (`V: Variant`, `RR` never opened). It compiles
  clean under alc and is refused with exactly `NotRun: out-of-scope: Page.Run with RecordRef as the record`. So the
  cell is REWRITTEN to this form. A Variant holding an OPENED RecordRef is not refused (`Unhandled UI: Page 51000`).
- **`keyref-method-never-assigned`:** BC accepts only the value form, `N := KR.FieldCount();`. al-runner fails it with
  a plain `NavKeyRef variable not initialized`, which is no refusal (as the cell list's own comment says). The statement
  form of `FieldIndex` is AL0192 too. So no valid AL reaches this entry, and its leg C case is RETIRED.
- **`xmldocument-readfrom-not-instream`:** a Variant is AL0196 (ambiguous between the Text and InStream overloads).
  No valid AL reaches this entry either, so its leg C case is RETIRED.
- The other ten keep apps compile clean under alc today.

## The change

1. **The cell:** `scripts/refusal-family.ts`, the t10 cell `Page/Run/RecordRef`, takes the Variant form above. Its
   id, place and state label are unchanged.
2. **The selection:** `scripts/pr363-legc-keep-apps.ts` drops the two retired selections.
   - `V3_KEEP_CASES` goes from 51 to 49; `V3_KEEP_APP_FAMILIES` stays 11.
   - The two entries stay in `V3_SERVE_SAFE_REFUSALS`. They are harmless, and no longer measured by leg C.
3. **The guard:** the generator takes `--alc <alc> --symbols <dir> --probing <dir>` and compiles every keep app it
   writes with alc. Any alc error throws, naming the family and the errors; this is not a reading.
   - Leg C passes alc, the itest's Microsoft symbols, and the container's `/coord/cache/bc28-service-windows` (for
     `Newtonsoft.Json`).
   - A unit test covers the guard's decision with an injected compiler.

## Expected readings (a difference is a BLOCK, except where it says "reported")

- **On current e5176a9fd (the pin):**
  - `serve-keep-reasons` reads `diverged`, exactly as today, with exactly today's three moved rows:
    `setfilter-boolean-language-words` (MOVED pass), `t10-refusals code-gl-to-biginteger` and
    `t12-refusals conversion-text-to-integer` (MOVED error, `setrange-other-type-convert`). `page-run-recordref`
    stays a refusal.
  - Every other leg C fact, and every other leg of the full v3 gate, is unchanged. `.gated`'s warn reading
    (`diverged`) still equals the measured one, so no pin moves.
- **On 3f289662c (private gate):** `serve-keep-reasons` is MEASURABLE (not `unmeasurable`), so leg C is no longer
  INFRA-FAIL on this cause. Its verdict and moved rows are REPORTED, not predicted: that build's own changes may move
  other rows, which is the update gate's business.
- **The guard's red check:** restore the old line-77 text, and the generator with `--alc` fails, naming `t10-refusals`
  and AL0133. Remove the guard, and its unit test goes red.

## Not in scope

The census (`scripts/keep-census.ts`) still builds whole families, which include other cells BC rejects: the KeyRef
statement cells and the XmlDocument OutStream cell. Its t10 run breaks on 3f289662c the same way. That's a
measurement tool, not a gate. It is noted in R1251, and changes there are for a later task.
