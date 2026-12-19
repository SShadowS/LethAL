# Published JSON Schemas

Machine-readable descriptions of what LethAL prints, for a consumer that wants to validate a file or
generate types rather than discover a shape change by crashing on it. Draft 2020-12.

| File | Describes | Version constant |
|---|---|---|
| [`explain-v39.schema.json`](explain-v39.schema.json) | `lethal explain <report.json>` on stdout | `EXPLAIN_SCHEMA_VERSION` = 39 |
| [`explain-v38.schema.json`](explain-v38.schema.json) | the same, from builds before R1478; kept so a stored v38 document stays checkable (v39 added the cause `completion-unread`) | `EXPLAIN_SCHEMA_VERSION` = 38 |
| [`explain-v37.schema.json`](explain-v37.schema.json) | the same, from builds before PR-479; kept so a stored v37 document stays checkable (v38 added the caveat `client-no-coverage` and three client causes) | `EXPLAIN_SCHEMA_VERSION` = 37 |
| [`explain-v36.schema.json`](explain-v36.schema.json) | the same, from builds before PR-472; kept so a stored v36 document stays checkable (v37 added the caveat `kill-ledger-off`) | `EXPLAIN_SCHEMA_VERSION` = 36 |
| [`explain-v35.schema.json`](explain-v35.schema.json) | the same, from builds before PR-456; kept so a stored v35 document stays checkable (v36 added the caveat `resumed-across-restart`) | `EXPLAIN_SCHEMA_VERSION` = 35 |
| [`explain-v34.schema.json`](explain-v34.schema.json) | the same, from builds before PR-381; kept so a stored v34 document stays checkable (v35 added the caveat `survivors-beside-unrun-tests` and the optional `score.survivorsBesideUnrunTests`) | `EXPLAIN_SCHEMA_VERSION` = 34 |
| [`explain-v33.schema.json`](explain-v33.schema.json) | the same, from builds before PR-307; kept so a stored v33 document stays checkable (v34 added the caveat `session-kind-mismatch`) | `EXPLAIN_SCHEMA_VERSION` = 33 |
| [`explain-v32.schema.json`](explain-v32.schema.json) | the same, from builds before PR-212; kept so a stored v32 document stays checkable (v33 added the cause `left-out-test-reach`) | `EXPLAIN_SCHEMA_VERSION` = 32 |
| [`explain-v31.schema.json`](explain-v31.schema.json) | the same, from builds before PR-196; kept so a stored v31 document stays checkable (v32 added the cause and the caveat `workdate-changed`) | `EXPLAIN_SCHEMA_VERSION` = 31 |
| [`explain-v30.schema.json`](explain-v30.schema.json) | the same, from builds before PR-144; kept so a stored v30 document stays checkable (v31 added the caveat `isolated-recheck-kills`) | `EXPLAIN_SCHEMA_VERSION` = 30 |
| [`explain-v29.schema.json`](explain-v29.schema.json) | the same, from builds before PR-116; kept so a stored v29 document stays checkable (v30 added the caveat `withheld-kills`) | `EXPLAIN_SCHEMA_VERSION` = 29 |
| [`explain-v28.schema.json`](explain-v28.schema.json) | the same, from builds before PR-45; kept so a stored v28 document stays checkable (v29 added the caveat `nondebuggable-no-coverage`) | `EXPLAIN_SCHEMA_VERSION` = 28 |
| [`explain-v27.schema.json`](explain-v27.schema.json) | the same, from builds before PR-36; kept so a stored v27 document stays checkable (v28 added the caveat `tests-restrictive-default-at-risk`) | `EXPLAIN_SCHEMA_VERSION` = 27 |
| [`explain-v26.schema.json`](explain-v26.schema.json) | the same, from builds before R975; kept so a stored v26 document stays checkable (v27 added the attribution value `line`) | `EXPLAIN_SCHEMA_VERSION` = 26 |
| [`explain-v25.schema.json`](explain-v25.schema.json) | the same, from builds before R922; kept so a stored v25 document stays checkable (v26 added the caveat `al-runner-v3-serve-default-fallback`) | `EXPLAIN_SCHEMA_VERSION` = 25 |
| [`explain-v24.schema.json`](explain-v24.schema.json) | the same, from builds before R912; kept so a stored v24 document stays checkable (v25 added the caveat `time-budget-reached`) | `EXPLAIN_SCHEMA_VERSION` = 24 |
| [`explain-v23.schema.json`](explain-v23.schema.json) | the same, from builds before R907; kept so a stored v23 document stays checkable (v24 added the caveat `al-runner-v3-coverage-off`) | `EXPLAIN_SCHEMA_VERSION` = 23 |
| [`explain-v22.schema.json`](explain-v22.schema.json) | the same, from builds before GitHub #49; kept so a stored v22 document stays checkable (v23 added the caveat `stop-answer-400`) | `EXPLAIN_SCHEMA_VERSION` = 22 |
| [`explain-v21.schema.json`](explain-v21.schema.json) | the same, from builds before R844; kept so a stored v21 document stays checkable (v22 added the caveat `some-errors`) | `EXPLAIN_SCHEMA_VERSION` = 21 |
| [`explain-v20.schema.json`](explain-v20.schema.json) | the same, from builds before R786; kept so a stored v20 document stays checkable (v21 added the caveat `al-runner-v3-serve-default-fallback-warmup`) | `EXPLAIN_SCHEMA_VERSION` = 20 |
| [`explain-v19.schema.json`](explain-v19.schema.json) | the same, from builds before R688; kept so a stored v19 document stays checkable (v20 added the cause `test-discovery-failed`) | `EXPLAIN_SCHEMA_VERSION` = 19 |
| [`explain-v18.schema.json`](explain-v18.schema.json) | the same, from builds before R658; kept so a stored v18 document stays checkable (v19 added the cause `confirm-stopped` and the caveat `baseline-test-stopped`) | `EXPLAIN_SCHEMA_VERSION` = 18 |
| [`explain-v17.schema.json`](explain-v17.schema.json) | the same, from builds before R631; kept so a stored v17 document stays checkable (v18 added the caveat `project-symlink-skipped`) | `EXPLAIN_SCHEMA_VERSION` = 17 |
| [`explain-v16.schema.json`](explain-v16.schema.json) | the same, from builds before R577; kept so a stored v16 document stays checkable (v17 added the cause `kill-not-reproduced`) | `EXPLAIN_SCHEMA_VERSION` = 16 |
| [`explain-v15.schema.json`](explain-v15.schema.json) | the same, from builds before R534; kept so a stored v15 document stays checkable (v16 added the causes `runner-test-error` and `runner-refused`) | `EXPLAIN_SCHEMA_VERSION` = 15 |
| [`explain-v14.schema.json`](explain-v14.schema.json) | the same, from builds before R516; kept so a stored v14 document stays checkable (v15 added the cause `timeout-unconfirmed`) | `EXPLAIN_SCHEMA_VERSION` = 14 |
| [`explain-v13.schema.json`](explain-v13.schema.json) | the same, from builds before R514; kept so a stored v13 document stays checkable (v14 added the cause `reused-budget-stale`) | `EXPLAIN_SCHEMA_VERSION` = 13 |
| [`explain-v12.schema.json`](explain-v12.schema.json) | the same, from builds before R-204b; kept so a stored v12 document stays checkable (v13 added the cause `stop-outcome-unconfirmed`) | `EXPLAIN_SCHEMA_VERSION` = 12 |
| [`explain-v11.schema.json`](explain-v11.schema.json) | the same, from builds before R443; kept so a stored v11 document stays checkable (v12 added `survivors[].mark`, and a mark with `markKey` alone is now refused) | `EXPLAIN_SCHEMA_VERSION` = 11 |
| [`explain-v10.schema.json`](explain-v10.schema.json) | the same, from builds before R307; kept so a stored v10 document stays checkable (v11 added the caveat `files-refused`) | `EXPLAIN_SCHEMA_VERSION` = 10 |
| [`explain-v9.schema.json`](explain-v9.schema.json) | the same, from builds before R403; kept so a stored v9 document stays checkable (v10 added the caveats `tests-compiled-out` and `test-symbols-unverified`) | `EXPLAIN_SCHEMA_VERSION` = 9 |
| [`explain-v8.schema.json`](explain-v8.schema.json) | the same, from builds before R214; kept so a stored v8 document stays checkable (v9 added the caveat `preproc-files-refused`) | `EXPLAIN_SCHEMA_VERSION` = 8 |
| [`explain-v7.schema.json`](explain-v7.schema.json) | the same, from builds before R252; kept so a stored v7 document stays checkable (v8 added the attribution value `not-measured`) | `EXPLAIN_SCHEMA_VERSION` = 7 |
| [`explain-v6.schema.json`](explain-v6.schema.json) | the same, from builds before R265; kept so a stored v6 document stays checkable (v7 added the required `survivors[].markKey` and `markIdentityScheme`, and `markKeysStale`) | `EXPLAIN_SCHEMA_VERSION` = 6 |
| [`explain-v5.schema.json`](explain-v5.schema.json) | the same, from builds before R-236c; kept so a stored v5 document stays checkable (v6 added the caveat `tests-testpage-refused`) | `EXPLAIN_SCHEMA_VERSION` = 5 |
| [`explain-v4.schema.json`](explain-v4.schema.json) | the same, from builds before GH-24; kept so a stored v4 document stays checkable (its value sets drifted, see `docs/roadmap/R233.md`) | `EXPLAIN_SCHEMA_VERSION` = 4 |
| [`cli-envelope-v1.schema.json`](cli-envelope-v1.schema.json) | every `--json` stdout (R870): the bc-toolbox CLI envelope, `@sshadows/bc-toolbox-envelope` 0.1.0's `schema/cli-envelope.schema.json` byte for byte; the documents below are its `data` | `CLI_ENVELOPE_SCHEMA_VERSION` = "1" |
| [`campaign-compare-v2.schema.json`](campaign-compare-v2.schema.json) | the `data` of `lethal campaign compare --json` (R357, R870); a coverage-mode mismatch is a refusal and prints an error envelope | `CAMPAIGN_COMPARE_SCHEMA_VERSION` = 2 |
| [`campaign-compare-v1.schema.json`](campaign-compare-v1.schema.json) | the same, from builds before R556; kept so a stored v1 document stays checkable (v2 added `identity` and widened `identical`) | `CAMPAIGN_COMPARE_SCHEMA_VERSION` = 1 |
| [`doctor-v1.schema.json`](doctor-v1.schema.json) | the `data` of `lethal doctor --json` (R870) | `DOCTOR_SCHEMA_VERSION` = 1 |
| [`verify-v10.schema.json`](verify-v10.schema.json) | `lethal verify` on stdout | `VERIFY_SCHEMA_VERSION` = 10 |
| [`verify-v9.schema.json`](verify-v9.schema.json) | the same, from builds before PR-650; kept so a stored v9 document stays checkable (v10 changed what `results[].invalidBaseline` means: those tests are left out and the mutant runs on the rest, so a `killed` row may carry it) | `VERIFY_SCHEMA_VERSION` = 9 |
| [`verify-v8.schema.json`](verify-v8.schema.json) | the same, from builds before PR-212; kept so a stored v8 document stays checkable (v9 added the `excludedTests[].reason` value `company-write`) | `VERIFY_SCHEMA_VERSION` = 8 |
| [`verify-v7.schema.json`](verify-v7.schema.json) | the same, from builds before R259; kept so a stored v7 document stays checkable (v8 added `results[].sameProcedure`) | `VERIFY_SCHEMA_VERSION` = 7 |
| [`verify-v6.schema.json`](verify-v6.schema.json) | the same, from builds before R-260; kept so a stored v6 document stays checkable (v7 added the refusal reason `test-project-nested`) | `VERIFY_SCHEMA_VERSION` = 6 |
| [`verify-v5.schema.json`](verify-v5.schema.json) | the same, from builds before R-427; kept so a stored v5 document stays checkable (v6 added the `newTests[].state` value `not-rerun`) | `VERIFY_SCHEMA_VERSION` = 5 |
| [`verify-v4.schema.json`](verify-v4.schema.json) | the same, from builds before R-425; kept so a stored v4 document stays checkable (v5 added `reachFilter` and `results[].reachNarrowed`) | `VERIFY_SCHEMA_VERSION` = 4 |
| [`verify-v3.schema.json`](verify-v3.schema.json) | the same, from builds before R-371; kept so a stored v3 document stays checkable (v4 added the refusal reasons `too-many-new-tests` and `dependency-unreadable`) | `VERIFY_SCHEMA_VERSION` = 3 |
| [`verify-v2.schema.json`](verify-v2.schema.json) | the same, from builds before R354; kept so a stored v2 document stays checkable (v3 added the refusal reason `coverage-mode-changed`) | `VERIFY_SCHEMA_VERSION` = 2 |
| [`verify-v1.schema.json`](verify-v1.schema.json) | the same, from builds before C02-09; kept so a stored v1 document stays checkable (v2 added the refusal reasons `unknown-gap` and `gap-has-no-survivor`) | `VERIFY_SCHEMA_VERSION` = 1 |
| [`report-v3.schema.json`](report-v3.schema.json) | the JSON report written with `--out` | `REPORT_SCHEMA_VERSION` = 3 |
| [`report-v2.schema.json`](report-v2.schema.json) | the same, from builds before R231; frozen so an archived v2 report stays checkable (v3 writes each run-level mutant list entry as `<batchIndex>/<mutantCode>` and adds `batchIndex` to reader-mark entries, because mutant codes restart per batch) | `REPORT_SCHEMA_VERSION` = 2 |
| [`stream-v1.schema.json`](stream-v1.schema.json) | one line of the NDJSON stream written with `--progress-out` | `STREAM_SCHEMA_VERSION` = 1 |

**Of the fifty-three files, forty-eight are hand-written and five were generated, and the split is about SIZE
rather than principle.** `explain` (a few dozen leaves; v39 and the kept v38, v37, v36, v35, v34, v33, v32, v31, v30, v29, v28, v27, v26, v25, v24, v23, v22, v21, v20, v19, v18, v17, v16, v15, v14, v13, v12, v11, v10, v9, v8, v7, v6, v5 and v4), `doctor` (8) and
`verify` (small, like `doctor`; v10 and the kept v9, v8, v7, v6, v5, v4, v3, v2 and v1) are hand-written; explain v39, `doctor` and
verify v10 are pinned against their declarations, and verify v9, verify v8, explain v38, explain v37, explain v36, explain v35, explain v34, explain v33, explain v32, explain v31, explain v30, explain v29, explain v28, explain v27, explain v26, explain v25, explain v24, explain v23, explain v22, explain v21, explain v20, explain v19, explain v18, explain v17, explain v16, explain v15, explain v14, explain v13, explain v12, explain v11, explain v10, explain v9, explain v8, explain v7, explain v6, explain v5, explain v4,
verify v7, verify v6, verify v5, verify v4, verify v3, verify v2 and verify v1 are frozen as they were published.
Verify v5 bumped for two ADDED fields, which this page's rule alone would not do: their absence
means "not decided" only from v5 on, while in a v4 document it means the document predates the
record, so a reader needs the version to tell an older report (unknown) from a v5 refusal that
stopped before deciding (not decided). Verify v8 bumped for an added field by the same rule:
`results[].sameProcedure` is present on every row killed by a new test, so its absence there means
"not measured" only from v8 on. `report`, `stream` and `campaign-compare` are generated; report v2 is frozen as the
generator last wrote it.
`SessionReport` walks out to 130 leaves and the stream is a union of 23 event shapes; at that size a
hand-written file stops being a guarantee and becomes a second copy of the type that someone
forgets, so `bun scripts/generate-schemas.ts` emits them, and `--check` fails when a committed file
no longer matches the type.

Two caveats worth reading before you validate against these:

- The stream schema describes one EVENT line. The first line of a `--progress-out` file is a header
  the sink writes itself (`ndjsonHeader: true`, no `seq`), and it deliberately does NOT validate.
- The report schema describes the shape THIS build writes. Required fields have been added without
  bumping `schemaVersion`, so an archived report of the same version can lack a property the schema
  requires — see `docs/roadmap/R157.md`, which pins both halves of that.

## What keeps these true

`packages/runner/tests/schemas.test.ts`, three ways, because a published schema that has drifted is
worse than no schema at all — it calls a correct document invalid, at every consumer that validates.

1. **Shape.** Each schema's leaf paths are asserted equal to the leaves walked out of the TypeScript
   declaration (`ExplainOutput`, `DoctorJsonOutput`, `VerifyOutput`), in both directions. A field added to the type
   with no schema entry fails; a schema property with no field fails.
2. **Value domains.** Every `enum` is asserted equal to the runtime constant it copies, so a value
   added to `Caveat` or `MutantErrorCause` cannot leave the schema behind. Every `enum` in the
   current explain schema is ALSO pinned against a literal list (R233), so a value added without a
   version bump fails.
3. **Real data.** The projection of a committed campaign report is validated against
   `explain-v39.schema.json`, capped and uncapped.

The validator in that test is small on purpose — type, const, enum, required, properties,
additionalProperties, items, minItems, local `$ref`. It is not a JSON Schema implementation and must
not become one. A schema here that needs a keyword it does not support is a signal to add a real
validator as a dependency.

## Versioning

A version bumps when a field is renamed or removed, when a field changes meaning, or when a value
domain changes **in either direction** — growing one is not free, because a consumer branches on the
value and an unrecognised one lands in whatever its else-branch says. **Adding a field does not
bump it**, so a consumer must tolerate properties it does not know. The one exception: a field
whose ABSENCE must mean something (verify v5's `reachFilter`: absent means "not decided") bumps,
because without the bump a reader cannot tell that absence from an older document that never
recorded the field.

A new version means a new file. `explain-v4.schema.json` stays as it is when a v5 arrives, so a
stored document remains checkable against the schema it was written under.
