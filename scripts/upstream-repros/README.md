# Upstream repros (R-996)

Every invented repro LethAL filed upstream at aldevtools/BusinessCentral.AL.Runner, as one regression set. Each folder is one
AL app with test codeunits and no corpus source text. `manifest.json` names, per repro, its issue, where BC's result comes from
(`bcEvidence`: measured on BC, or inferred from the issue), what to re-run when it flips (`rerun`: projects, roadmap items) and
BC's result per test (`tests`).

`bun scripts/upstream-repros.ts --candidate <al-runner> [--current <al-runner>]` runs every repro on both builds and reports per
test: `flipped` (now matches BC: re-run what it names), `regressed` (matched BC on current, not now: a finding), `still-differs`,
`still-matches`, or `error` (the repro did not run). The daily update (`al-runner-v3-update.ts`, `gateOne`) runs it for every new
candidate and logs the report; it never decides the gate.

Adding a repro: a folder `u<issue>-<topic>` with `app.json` (its own app id) and `src/`, an entry in `manifest.json`, then
`bun scripts/upstream-repros.ts --candidate /work/tools/al-runner-v3/current/al-runner` to see it run. A repro must run with
`al-runner test --bc-version 28 <folder>` alone (no package cache), as these do. A repro of several apps (an install order) keeps
each app in a subfolder and lists them, in the order `al-runner test` takes them, in the entry's `apps` (R-997: `u8056-install-order`).
A repro that needs an al-runner flag names it in the entry's `args`, a list of strings put before its apps (PR-05: `u8028-no-client`).

## Coverage (PR-05, R1013)

Seven entries added while settling the refusal ledger, one per issue, biggest first: #7775, #8028, #7934, #7586, #7850, #8117
(new), and #7778 as a guard behind a fixed ledger state. The set now holds 89 tests. Not here, with the reason in R1013: #7415 (added since, PR-13) and
#8002 (not filed by LethAL), #8001 (needs an assembly folder from a BC service), #7837 (a pin request; BC's result unknown).

## Coverage (PR-13)

#7415 is now in, as `u7415-platform-no-provider` (5 tests; with PR-03's `u7994-u7995-evaluate`, 96 in all): LethAL commented on it with a sweep of every platform table
(`scripts/refusal-family.ts` family `platform-table-read`), and its refusal is the largest open group in the refusal ledger.

## Coverage (PR-16)

Two entries from family `permission-denial` (99 tests in all): `u7854-system-table-denial` (a system-table read under a set that
does not grant it, under `asserterror`) and `u8032-permission-rows` (a read of Permission under a set that grants it, refused
through Permissions Mock's own `table * = X` grant). Both depend on Microsoft's Permissions Mock, as `u8038-published-app` does.

## Coverage (PR-17)

`u8028-run-request-page` (100 tests in all), from family `no-client`: `Report.RunRequestPage` with a RequestPageHandler bound,
run with `--no-client` like `u8028-no-client`.

## Coverage (PR-26 to PR-28)

39 entries, 134 tests in all.
- `u7586-geturl-forms` (PR-26, family `get-url`): three GetUrl forms; BC's answer is measured.
- `u8013-*` (PR-28): one entry per cause of #8013, six in all: ReadFromYaml shapes, a Company Triggers subscriber's writes,
  Find('=<>') with no match, a file named by a Guid, a SQL counter stored in a field, and an XmlPort's Unbound text element.
  BC's answers are inferred.
- `u8152-number-sequence-next` (PR-28, from family `number-sequence`, #8002): BC keeps Next across a rollback and undoes Restart,
  Delete and Insert. Measured.
- `u8154-noclient-handlers` (PR-28): under `--no-client` the bound UI handlers are never called. BC calls them in a web-service
  session. Measured; run with `--no-client`.

## Coverage (PR-31)

144 tests in all (with `u7837-table-connection` and `u7924-dotnet-exception`, which landed alongside). PR-17's BC check (lethal-bugs, bc2, 2026-11-15, `/coord/handoff/PR-17/bc-check/runs/`, `ws-run/`) measured
the families' cells on BC:
- Now measured, expectation unchanged: `u7760-untouched-handle`, `u8036-dotnet-no-object`, `u7415-platform-no-provider`,
  `u7854-system-table-denial`, `u8032-permission-rows`; `u8028-no-client` partly (CurrentClientType answers; "never Windows" is
  still inferred).
- **Flipped expectation:** `u8028-run-request-page` now expects a FAIL. In a session without a client BC fails
  `Report.RunRequestPage`, handler or not ("The report request page cannot be used in background or server sessions.").
  PR-17's inferred pass holds only in a client session.
- New: `u8157-xml-asxmlnode` (#8157: `XmlElement.AsXmlNode()` on an untouched element passes on BC) and `u8158-session-read`
  (#8158: a Session read under Permissions Mock fails on BC in a web-service session; run with `--no-client`).

## Coverage (PR-57)

`u8181-tablemetadata-relation` (179 tests in all): a field whose `TableRelation` targets `Table Metadata` is refused when validated
("relation target `Table Metadata.ID` is not declared in the workspace"); a direct read of `Table Metadata` runs. Without demo data
it stops every Base Application test on al-runner v3 (System Initialization Impl.InitCompany at company open); with the CRONUS demo
data loaded, PR-57's one Fixed Asset test ran and passed, so how many BaseApp tests it still stops is for PR-57's step 2 (a BaseApp
baseline) to measure. BC's results are inferred, not measured on a server.

## Coverage (PR-75)

`u8191-namespaced-relation-using`: a `TableRelation` naming a table of another namespace through `using` is
refused at Validate ("relation target `Repro Posting Group` is not declared in the workspace"); the namespace-qualified name and a
target in the field's own namespace run. PR-75's Base Application x Tests-Fixed Asset baseline (CRONUS demo data loaded): 53 passed,
0 failed, 407 not run, 383 of them by this refusal. BC's results are inferred, not measured on a server.

## Coverage (PR-80)

The other 24 refusals of PR-75's baseline, by family. New entries:
- `u8191b-relation-field-row-enum` (#8191, two more forms of its cause): the `Field` row of a conditional relation to an imported
  table ("the TableRelation is not understood"; Employee.City), and a condition on a field of an imported enum type ("has a shape
  that is not understood yet"; Gen. Journal Line."IC Account No."). 2 tests.
- `u8193-page-caption-procedure` (#8193): a page's own `procedure Caption()` called unqualified is refused with "too many
  arguments" (Service Comment Sheet). 2 tests.
- `u8194-request-page-queryclose` (#8194): a request page handler's `SetValue` that raises, under an `OnQueryClosePage` that can
  answer false, is refused ("close not pinned"; Date Compress Insurance Ledger). 1 test.
- `u8084-saveasxml-onprereport-error` (comment on #8084): an `OnPreReport` error under `TestRequestPage.SaveAsXml` is refused
  ("what the handler sees is not pinned"). 11 tests.

Counted on existing issues, no new entry (each is a known refusal awaiting a probe): #8066 (`m` on No. Series Line, 3 tests),
#7854 (System.ExportEncryptionKey, 2), #8011 (AutoFormatType 1 under Amount Auto Format, 2), #8002 (number sequence under
TestIsolation = Function, 1). All are refusals (not run), none a wrong answer; BC's results are inferred, not measured on a server.

## Coverage (PR-175)

Two wrong answers (not refusals), so the daily update flags their fixes; 240 tests in all.
- **`u8267-bare-insert-duplicate`** (#8267, [R1116]): a bare `Insert()` of an existing key raises nothing on al-runner.
  - BC raises "already exists" (documented; inferred, not measured).
  - When it flips, R1116's candidates are re-scored.
- **`u8333-session-app-areas`** (#8333, [R1126]): the test session starts with no application areas, so a TestPage finds a
  Premium-only control in an Essential company. BC reports it as not found (measured, from the issue body).
  - Two apps, `A` then `T`.
  - The issue's `Measure` test is left out: it fails on purpose on both sides, so it can never flip.

## Coverage (PR-213)

`u7995-null-value-type` (#7995, as #8268 reduced its Regex case; 244 tests in all): a never-assigned DotNet value passed where a
.NET parameter is a value type is refused. BC's answers are measured (bc3, PR-213): `new DateTimeOffset(DateTime, null)` and
`new Regex(String, RegexOptions, null)` fail with code `DotNetCreate:NullReference`, and `Convert.ToString(null Byte, 2)` returns
`0`. Three tests differ on current; the control matches. The daily scan's "#7995: no regression entry" becomes "entry still
differs from BC in 3 test(s)".

## Coverage (R1422, the folds into #9656)

Three entries, 249 tests in all, so the daily scan no longer says "no repro stored, check it by hand" for #9633 and #9635,
which upstream folded into the closed #9656. BC's figures are measured on BC 28.4 (in #9633 and #9635).
- `u9633-code-from-variant-integer` (#9633): an Integer in a Variant into a Code filter, 3 tests. All three match BC on
  edge-c45721d7d: a guard.
- `u9635-guid-text-filter` (#9635): `SetFilter(Guid, '%1', <Text literal>)`. It matches BC: a guard.
- `u10834-guid-filter-and` (#10834, the rest of #9635): `'<>%1&<>%2'` with two Text literals. al-runner does not run it yet.
- The two Guid shapes are separate apps: a refused test marks the later tests of its app ("ran after refused test"), and that
  would hide the guard.

## Coverage (R1522, R1535)

Two entries, 10 tests (259 in all). BC's result is measured for each.
- `u8721-modify-after-failed-insert` (#8721, closed): a record copied from another row, an `Insert` that fails because the key
  exists, then `Modify(true)` without a `Find`. 7 tests, each in its own codeunit. All seven match BC on edge-add508f78: a guard,
  because the old fault gave a wrong kill (R1522).
- `u10295-enabled-after-gotokey` (#10295, open): an action whose `Enabled` is a page variable that `OnAfterGetRecord` sets. After
  `GoToKey`, al-runner still has the old value, so `Invoke` does nothing. 3 tests, and all three differ on edge-add508f78.

## Coverage (R-997)

In the set (13 repros, 44 tests, about 50 s for both builds): #7811, #7812, #7818, #7819, #7853, #7854, #7922, #8006, #8027,
#8032 (two apps), #8036 (its nine named tests), #8038, #8056. These are the issues the open roadmap items cite as their own finding.
BC's result is measured only for #8006's values; every other expectation is inferred from its issue, and `bcEvidence` says so.
#7853 is closed and passes now: it stays as a guard.

Not in the set yet: issues an open item cites as related, without a repro of their own here: #7832, #7834, #7924, #7934, #7964
(R995, R946; some of their cases are tests in `u8036-refusals` that the manifest does not compare). Not in the set on purpose:
`/coord/handoff/R-982/repro-tenantset` (no open issue) and `/coord/handoff/R-985/repro2` (#7760, which no open item cites).

`u7853-system-grant` borrows Microsoft's Guided Experience app id, name and publisher, because the System package grants its
internals to that identity. It is a local al-runner repro only: never publish it to a BC server.
