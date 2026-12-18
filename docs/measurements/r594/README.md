# R594 reports: the R546 CDO slice measured live on bc3

**The default operator set, measured 2026-11-19 for R1139 (coord PR-229).** `bc3-A.default.report.json` and
`bc3-B.default.report.json` hold the slice under the default set, with `condition-true` and `blank-argument` on (PR-209
head `b452b65b0`). They ran on bc3, BC 28.4.53241.56646, with the LethAL Control build the setup script pins (`lethal doctor` read it as the
version in `extensions/lethal-control/app.json`).
- **Results:** A 63 killed / 15 survived over 78; B 63 / 11 / 4 no-coverage over 78. The 65 rows below plus 13 new ones in
  `CDORecipientMgt.Codeunit.al`: `condition-true` at lines 15, 28, 34, 36, 44, 60, 64, 70, 78 and 85, and
  `blank-argument` at 36, 40 and 42. The new rows are 10 killed and 3 survived (`condition-true` at 44, 78, 85).
- **The 65 old rows:** joined on the full site key, every verdict equals `bc3-A`/`bc3-B` below, and leg B's covering tests
  are equal. Every killing test is equal too, except 3 rows per leg:
  - line 34 `negate-conditional`, line 34 `toggle-blank-string` and line 35 `remove-assignment` now name
    `AddRecipientsFromTable_WhenMultipleToRecipients_ShouldOnlySetFirstContactNo`;
  - the cause is the kill ledger (`test-order.ts`): the new line-34 `condition-true` mutant's kill promotes that test
    ahead of R594's killer in the same procedure.
  - Measured offline from the legs' events, before anything landed.
- **v3:** all 13 new rows equal v3's row, verdict and killing test.
- **Pre-commitment:** `docs/superpowers/specs/2026-11-19-pr229-r1139-cdo-slice-default-set.md`, with its amendment 1.
- The files below (`bc3-A`, `bc3-B`) stay unchanged, as the record of the 65-mutant slice.

**Re-measured 2026-11-07 for R855.** `bc3-A.report.json` and `bc3-B.report.json` now hold a run on bc3 at `lethal/r855` 3882eba6, identity scheme 45, BC 28.4, control app as the branch pins it: A 53 / 12 / 0 and B 53 / 8 / 4 over 65. Joined on procedure, line and operator, the old 63 rows are equal on verdict, killing test and covering tests in both legs. The 2 added rows are `delete-logical-left` and `-right` at line 60 of `MoveRecipientFromHeaderToTable`, both killed. Pre-commitment: the addendum in `docs/superpowers/specs/2026-11-07-r855-operator-batch-precommitment.md`. The two partner apps were published for the run and removed after it. Everything below describes the first measurement, 2026-10-21.

**Builds.**
- **Server.** bc3: BC 28.4 on Linux, W1, company `CRONUS International Ltd.`.
- **Microsoft apps.** All 11 of R546's packagesDir are at 28.4.53241.56646: Any, Application Test Library, Application, Base Application, Business Foundation, Library Assert, Permissions Mock, System Application Test Library, System Application, Test Runner and Tests-TestLibraries. `System` is 28.0.54946.56477.
- **Continia apps.** These are the sha256-pinned R396 addendum 2 files, published in **Dev** scope over the dev endpoint: System Application 28.5.0.336834, Core 28.5.0.336883, Connector App 28.5.0.336834, Delivery Network 28.5.0.336910 and Core Internal Activation 28.0.0.218906. R546's Cronus28 had the same versions in **Global** scope.
- **LethAL Control.** Resident on bc3 as measured 2026-10-21: 1.0.0.22.
- **LethAL.** `ef0e54ea` (branch `lethal/r586`), identity scheme 40. alc is 18.0.43.1464.
- **CDO.** `5f2a71d`, corpus fingerprint `aa47c61c1fcbb7e3`. The CDO target (28.4.0.0) and the test app (28.4.0.0) were published uninstrumented first. The test app's 104 `.al` files equal the local `Test` sources by sha256.
- **Compile symbols.** bc3's own Microsoft packages, plus the 5 pinned Continia packages (`scripts/r594/cdo-publish.ts`).

Pre-commitment: `docs/superpowers/specs/2026-10-21-r594-bc3-cdo-oracle-precommitment.md` (2fa33241). Roadmap: `docs/roadmap/R594.md`.

| File | Leg | bcdev `coverageMode` | Result | Compared with |
|---|---|---|---|---|
| `bc3-A.report.json` | A | `none` | 51 killed / 12 survived | `../r546/bc-A.report.json`: 63 of 63 equal on verdict and killing test |
| `bc3-B.report.json` | B | `fenced` | 51 killed / 8 survived / 4 no-coverage | `../r546/bc-B.report.json`: 63 of 63 equal on verdict, killing test and covering tests |

Both legs: baseline 21 of 21 green with the same 21 names as the oracle, 63 mutants (the dry run's deployed count), normal exit, no quarantine. Compared with `scripts/r594/compare.ts` (R546's `bucket`) and `scripts/report-diff.ts` (IDENTICAL, 0 differences). Every key joined, even though the identity scheme moved from 36 to 40.

**Redacted.** This is Continia Document Output, whose source is not public. Every field that held verbatim AL source was replaced by `scripts/redact-campaign-report.ts`'s marker, and both files pass its `--check`. Under the 2026-08-09 ruling, file paths, procedure names, test names and `killingTestFailure` are kept.
