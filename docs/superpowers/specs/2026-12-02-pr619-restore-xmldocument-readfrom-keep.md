# PR-619 pre-commitment: leg C's keep case `xmldocument-readfrom-not-instream` comes back (R1312)

PR-516 ([[R1251]], spec `2026-11-29-pr516-legc-keep-cells-valid-al.md`) retired this keep case, because its only cell
(`XmlDocument.ReadFrom(OutS, XD)`) is AL that `alc` rejects, and no legal form was known to reach the refusal.

PR-618 rewrote that t10 cell in place as legal AL:

```al
B := XmlDocument.ReadFrom(InS, XD);   // InS: InStream, never opened
```

- `alc` compiles it (BC 28 symbols).
- al-runner `current` (edge-39aee3ead) refuses it under this entry: "XmlDocument.ReadFrom of something that is not an
  InStream".
- **BC 28.4 on bc1** (measured 2026-12-02, `/coord/handoff/PR-619/bc-result.json`): no error; `ReadFrom` returns false
  and the document has 0 child nodes.

So legal AL reaches the entry, and BC answers where al-runner refuses. By PR-516's own rule, the case comes back.
Upstream: #10094 (filed under the standing yes).

## The change

1. `scripts/pr363-legc-keep-apps.ts`: the selection
   `["xmldocument-readfrom-not-instream", "t10-refusals", "XmlDocument", "ReadFrom", "untouched InStream"]` is back.
2. `V3_KEEP_CASES` goes from 52 to 53. `V3_KEEP_APP_FAMILIES` stays 12.
3. The tests: this cell selects the entry; `keyref-method-never-assigned` stays retired (its legal form now answers
   on al-runner instead of refusing, so nothing reaches it); the "no-valid-al-cell" reason names only the KeyRef entry.

## Expected readings (a difference is a BLOCK)

- **Full v3 gate on `current` (edge-39aee3ead):**
  - leg C `serve-keep-reasons` reads `diverged`, with exactly today's four moved rows:
    `setfilter-boolean-language-words` (MOVED pass), `t10-refusals code-gl-to-biginteger` and
    `t12-refusals conversion-text-to-integer` (MOVED error, `setrange-other-type-convert`), and
    `y2-xml xml-unassigned-node` (MOVED pass);
  - the restored case reads a refusal under its own entry, and the daemon stays kept: it is NOT a moved row, and NOT
    unkept;
  - the fact is not `unmeasurable` (so the generator gave 53 cases, as `V3_KEEP_CASES` requires). On `diverged` the
    measured text lists only the moved rows, so it names no case count (corrected before the run, after review);
  - every other leg C fact, and every other leg, is unchanged. `.gated`'s warn reading (`diverged`) still equals the
    measured one, so no pin moves.
- **Red check:** drop the selection again, and the new test goes red, and `V3_KEEP_CASES` 53 makes leg C read
  `unmeasurable` (52 of 53 cases).
