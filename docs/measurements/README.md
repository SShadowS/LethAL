# Measurements

Probe sources kept so a claim can be re-checked rather than re-argued. A measurement nobody can
re-run is barely better than a guess.

## `refusal-ledger.json` — every al-runner v3 refusal cause met, and what is known of it (R-995)

One entry per cause: the normalised text (`scripts/refusal-ledger.ts`'s `normaliseRefusal`: quoted
names and literals, digits, GUIDs, a cascade's earlier test and its quoted failure masked, so no
source text), its `state` (`open`, `fixed`, `by-design`, `unexamined`), the upstream `issue`, a
`repro` path where one exists, and a `note`. Seeded on 2026-11-14 from R-983's 131 causes (all
3,459 error mutants of 166 BC.History stores match), those stores' refused baseline tests, the
2026-11-14 BC.History stores (R-975, R-982, R-985, R-993) and the issues filed that day; the
seeding scripts are in `/coord/handoff/R-995/`. End every v3 corpus run with
`bun scripts/refusal-ledger.ts <stores>`: only the NEW causes need reducing, and each one reduced
is added here.

## Corpora on this machine — identified by hash, not by path (R187)

Read this before choosing a corpus for a cross-check. Two of the paths below are ONE corpus.

| path | what it is | `.al` files parsed | sha256 (first 16) |
| --- | --- | ---: | --- |
| `U:/Git/do-rel2/Cloud` | Continia Document Output. **The reference corpus** R013's admission bar is calibrated on | 417 | `9a8e8831449208cc` |
| `U:/Git/do-lethal/Cloud` | **THE SAME CORPUS.** A second worktree of the same repository at the same commit (`5f2a71d3`), on a different branch. Byte-identical today; will diverge the moment either branch moves | 417 | `9a8e8831449208cc` |
| `U:/Git/DC/Cloud` | Continia Document Capture. Same vendor, different product. Genuinely distinct | 475 | `dcad155c4ecdb38e` |
| `U:/Git/BusinessCentral.Sentinel` | Different vendor, small. Genuinely distinct | 67 | `9363656ed52020e0` |

Rows cite both DO paths for different purposes (R174's probe ran on `do-lethal`; R13, R159 and R181
ran on `do-rel2`), and read together they look like two projects. They are not, and on 2026-08-31 a
rule calibrated on one was about to be "validated" against the other — which would have returned the
same figures to the digit and read as corpus-independence. Measured on `DC/Cloud` instead, the same
rule failed its own refutation test (R181's third correction).

**The identity is the hash, and every corpus-taking instrument should print it first.**
`scripts/corpus-fingerprint.ts` computes it over exactly the files the instruments parse (`.al`,
excluding `.dependencies`), and `scripts/r181-effect-grain-retrodiction.ts` prints it as its first
line. Two runs that print the same hash measured the same corpus, whatever their paths say. A figure
offered against a rule calibrated on a named corpus should carry that corpus's hash beside it.

```
bun scripts/corpus-fingerprint.ts <corpus-dir>
```

## `object-kind-selector-var-probe.al` — which AL object kinds can carry the selector var

Answers R40. `canCarryMutationSelectorVar` (`packages/schemata/src/compile.ts`) refuses every
object kind but codeunit and table, stating that no other kind can carry
`var MutationSelector: Codeunit "Mutation Selector";` and that a guard in one "cannot compile
(AL0118)". On Continia Document Output that refusal costs 41% of the app's mutation sites.

This probe declares that exact var inside a `page`, a `pageextension`, a `tableextension` and a
`report`, each with the var placed AFTER the kind's structural sections.

**Result (2026-07-27, `alc 17.0.29.44223`, platform/application 28.0.0.0, runtime 17.0):**
exit 0, zero errors, artifact produced. All four kinds accept the declaration.

So the stated reason is wrong. The real constraint is anchor POSITION within the object — the
same thing R38 turned out to be for codeunits, where the var had to follow the object's
properties. Recovering the 41% is anchor work plus operator coverage of those bodies, not a
language limitation.

Re-run:

```sh
alc /project:<this dir's parent copy> /packagecachepath:<symbols> /out:probe.app
```

Note the probe compiles only; it does not prove the guard EXECUTES correctly in those kinds, which
is a separate live question.

## `tableextension-coverage-probe.al` — where BC attributes an extension's coverage

Answers the blocker that keeps the extensions half of R40 open. `coverageFilter` keys on
`(objectType, objectId)`; if a `tableextension`'s code were reported under the BASE table's id,
keying its mutants on the extension id would find no coverage and report every one as
`no-coverage`, while keying them on the base id would merge two objects' coverage. Guessing wrong
is the R29 failure — the one that produced 10 false survivors out of 20.

The probe declares a base table with `BaseBump()`, a tableextension with `ExtBump()`, a driver
codeunit calling both, and one `[Test]` exercising them, then reads the coverage BC returns.

**Result (2026-07-27, hosted Continia BC 28, `coverage: "procedure"`):**

```
Table:79480      base table       seen
Codeunit:79482   driver           seen
15:79481         tableextension   seen, under its OWN object id
```

Two findings:

1. **Extension code IS attributed to the extension's own id**, not the base object's. Keying
   extension mutants on the extension id is therefore correct.
2. **`objectType` arrives as the raw numeric `15`** (BC's TableExtension object-type enum), not a
   name. LethAL's manifest writes `"tableextension"`, so the two keys would not match and every
   extension mutant would silently become `no-coverage`. That — not the attribution question — is
   the real work remaining: `buildCoverageMap`/`normalizeObjectType` must map BC's numeric
   extension types, and it must be a mapping that FAILS LOUDLY on an unknown type rather than
   defaulting, since a silent mismatch is indistinguishable from "nothing covered this".

`procedure` came back `undefined` for all three objects, i.e. object-level attribution only, so an
extension mutant would additionally depend on `coverageFilter`'s object-level fallback.

### `reportextension` — object type **22** (R254, 2026-10-05)

Probe: `scripts/r254-probe/` (README inside holds the raw strings). Measured on Cronus28 (BC 28):

- **Fenced (`Code Coverage`):** the extension's rows are Object Type **22**, Object ID = the
  extension's own id, at the extension's own source lines; the base report keeps `3:<report id>`.
- **Hub (`coverage: "procedure"`):** `22:<extension id>` with the extension's own method ids, which
  `SymbolReference.json`'s `ReportExtensions` array names (alc writes the same
  `{Id, Name, Methods, Target}` shape as the other extension arrays).
- **Fenced session:** a processing-only report runs with `RunModal` (`UseRequestPage(false)`), also
  after an uncommitted write. A fixture test must never call `Code Coverage Mgt.` (nested-coverage
  refusal).
- **al-runner (c39ad5de):** the extension is its own Cobertura `<class>`, keyed by its file, source
  line frame, no type integer, so the line map's kind entry is the whole requirement there.

## `session-capability` — why two runners disagree (R57)

`fixtures/sandbox-probes/src/SessionCapabilityProbe.Codeunit.al` reports `GuiAllowed`,
`CurrentClientType`, `CompanyName` and `UserId` from inside a `[Test]` body, so whatever the runner
did to the session is what gets reported.

It exists because R55 measured that 12 of 56 Continia Document Output tests fail through the
bc-dev-mcp hub and pass through LethAL's fenced `RunMutant`, order-independently, and the most
informative failure is `Unhandled UI: Confirm ... has not been activated` raised in test codeunits
that declare no handler functions at all. BC raises `Unhandled UI` for a `Confirm` only in a session
it treats as INTERACTIVE; a non-GUI session returns the default silently and the caller takes the
other branch. Session capability is therefore the prime suspect — and unlike the alternatives it can
be measured directly instead of argued about.

Run it by pointing a session's `--tests` at `fixtures/sandbox-probes` and running the same target
twice, changing only `bcdev.coverageMode`:

- `"procedure"` routes the BASELINE through the hub
- `"none"` routes it through the fence

The probe raises its values as an `Error`, so the test shows as FAILED — that is the transport, not
a broken probe. Compare the two messages.

It lives in `sandbox-probes` deliberately: that fixture is published and driven separately and is
not part of any frozen mutation baseline, so adding a test to it cannot move `itest:bcdev` or
`itest:tables`. Adding it to `sandbox-tests` would have.

## `gui-guard-probe.al` — the positive control for `measure-gui-guarded.ts` (R60)

`scripts/measure-gui-guarded.ts` counts mutation sites sitting behind a `GuiAllowed`/`Confirm`
guard. **Run it against this file before trusting any run that reports a low number.** It must
report `1` guarded of `3` sites (the `exit(A + 1)` inside the guarded branch) and `3` in a
GUI-mentioning procedure:

```
bun scripts/measure-gui-guarded.ts <a project dir containing gui-guard-probe.al>
```

The control exists because the script reported a confident **0.0% twice** before it was correct,
for two independent reasons, and neither is visible by reading the output:

1. `children[0]` of an `if_statement` is the `if_keyword` (text `"if"`), not the condition — so no
   condition ever matched the GUI pattern.
2. `MutationSpec` carries **no** `startIndex`. Position lives on `spec.before` (whose `astNodeId`
   is literally `"<start>-<end>"`). Reading `spec.startIndex` yields `undefined`, so every
   containment test is false.

A zero produced by a broken predicate is indistinguishable from a zero meaning "this project has no
such code" — and the second reading is the reassuring one, which is how it would have been believed.

Measured on Continia Document Output (554 `.al`, 20,032 sites): **66 guarded (0.3%)** lower bound,
**1,149 (5.7%)** in procedures mentioning an interactive construct. `fixtures/sandbox-app` reports
0/0, correctly — it contains no interactive AL.

## `r58-coverage-feasibility-probe.al` — can the fenced path collect its own coverage? (R58)

**Yes.** Compiles clean (3,342-byte artifact) against `LethAL Control`'s existing symbol set, whose
only declared dependency is Microsoft's `Test Runner`. **No new dependency is required.**

Resolved, all of it:

| API | Verdict |
|---|---|
| `Codeunit "Code Coverage Mgt."` | available |
| `.StartApplicationCoverage()` / `.StopApplicationCoverage()` | available — the start/stop shape `RunMutant` needs around a test invocation |
| `Record "Code Coverage"` | available |
| `"Object Type"` (an **Option**, not an enum — no `AsInteger()`), `"Object ID"`, `"Line No."`, `"No. of Hits"` | available — `(objectType, objectId)` plus per-line granularity and a hit count, which is what `buildCoverageMap` keys on |

Two guesses were wrong and are recorded because the next person will make them too: `"Line Type"`
has no `Function` member, and `"Object Type"` is an Option, so `.AsInteger()` does not compile.

### What this does and does not establish

It establishes that the API is REACHABLE and shaped correctly. It does **not** establish that
coverage collected inside a `RunMutant` OData session is *complete* — the fenced path runs as
`GuiAllowed=No`, `ClientType=ODataV4` (R57), and nothing here proves the platform records the same
observations there as it does on the hub. That is the next measurement, and it should be made
before any protocol work: an R58 built on an assumption would repeat R55's first framing.

Line-level coverage is also finer than the current `procedure` granularity, so mapping
`"Line No."` back to a procedure needs the compiled artifact's symbol data the way
`app-package.ts` already does for the hub payload.

## `sandbox-coverage-probe` — does the FENCED session record coverage? (R58)

**Yes, identically to the hub.** `fixtures/sandbox-coverage-probe` starts application coverage,
exercises a procedure it owns, stops, and reports what the `Code Coverage` table holds. Run through
both paths on Cronus281, same target, same config, only `bcdev.coverageMode` differing:

```
procedure (HUB)  :  coverageRows=262  totalHits=67  ownObjectRows=44
none      (FENCE):  coverageRows=262  totalHits=67  ownObjectRows=44
```

Byte-identical, including the 44 rows for the probe's own codeunit 79320. R57 independently
established that these are genuinely different sessions — `GuiAllowed=Yes/Web` on the hub versus
`No/ODataV4` on the fence — so this is not the same path measured twice.

This was R58's last open unknown, and it was a real one: the fenced session differs from the hub in
ways that DO change behaviour (R55's 12 failing tests), so "the API compiles" did not imply "the
API works there".

### What remains implementation, not feasibility

`Code Coverage` is LINE-level (`"Line No."`), while the hub returns procedure-level. Mapping lines
back to procedures needs the compiled artifact's symbol data, which `app-package.ts` already does
for the hub payload — so the machinery exists, but it is work, not a question.

The probe lives in its own app rather than `sandbox-probes` because that fixture declares
runtime 13.0 with no platform/application, so the `Test Runner` symbol carrying
`Codeunit "Code Coverage Mgt."` does not resolve there — and it is published for the frozen
`itest:bcdev` gate, which is not worth perturbing for a probe.

## The unfiltered fenced-coverage payload does not return — R58 unknown #4, ANSWERED

`RunMutantWithCoverage` as first shipped (control app 1.0.0.8) serialized the WHOLE `Code Coverage`
table. Measured 2026-07-28 on Cronus281 against `fixtures/sandbox-app`, whose entire test body is
three lines:

| control app | object filter | headers returned | payload |
|---|---|---|---|
| 1.0.0.8 | none | **never within 300 s** | — |
| 1.0.0.9 | `79000..79199` (the artifact's `idRanges`) | **126 ms** | **1,546 bytes** |

The failure was not "slow", it was indistinguishable from a hung container: the client's fetch gave
up, `RunMutantTransport` classified it `in-flight-unknown`, and the baseline test was recorded
`error` — a durable tier quarantine. The whole session then reported `killed=0 survived=0
noCoverage=0`, i.e. the mechanism looked configured and produced nothing.

The cost is not the target's code. Inside `RunMutant` the platform records every line it executes,
which is the entire Test Runner + Test Suite Mgt + Base App machinery, so a three-line test and a
large one produce comparable tables. That is why the fix is filtering rather than a bigger client
timeout: the payload does not shrink with the work.

`RunMutantWithCoverage` therefore takes a `CoverageObjectIdFilter` (an AL `SetFilter` expression
over `"Object ID"`, built from the artifact's own `idRanges` — see `coverageObjectIdFilterOf` in
`bcdev-backend.ts`). It throws away nothing usable: only rows for objects the artifact DECLARES can
be attributed at all, and the client re-checks every row against the compiled package's
`SymbolReference.json` regardless, so a too-wide filter costs only bytes. A manifest with no
`idRanges` is REFUSED rather than sent as an empty filter — the empty filter is the hang.

The action also reports `coverageRunMs` / `coverageSerializeMs` / `coverageScannedRows` /
`coverageEmittedRows`. Those exist because the two costs behind the timeout — the platform RECORDING
and the control app SERIALIZING — look identical from the client, and only one of them is fixable by
filtering.

## Fenced vs hub coverage, per test and per mutant (R58's differential gate)

`scripts/probe-r58-differential.ts` runs one fixture through `runSession` twice, identical except
`bcdev.coverageMode`, and dumps per-test coverage sets, per-mutant verdicts, covering-test sets and
attribution. `scripts/probe-r58-compare.ts` applies the gate rules (blocking: any `killed` ->
`survived`, any `mutantCode` identity mismatch, a fenced baseline red where the hub's was green).

Measured 2026-07-28, control app 1.0.0.9:

| fixture | verdicts | covering-set changes | attribution changes | identity mismatches | member entries the fence named |
|---|---|---|---|---|---|
| `sandbox-app` (Cronus281) | 3/10/3 both | 0 | 0 | 0 | 4, matching the hub |
| `sandbox-data` (Cronus283) | 64/9/2 both | 0 | 0 | 0 | **1**, and it is LethAL's own selector |

The per-test oracle found **no member-level entry the fence produces and the hub does not** — the
signal a wrong line -> procedure mapping would show up as. Every difference was the opposite
direction and object-level: the HUB emits `Codeunit:71002` (LethAL's own control app) and, on the
table fixture, fifteen more object-level entries for Base App / test-framework objects
(`Codeunit:198`, `Codeunit:423`, `Codeunit:2000000002`, `Table:5330`, …). Those come from
`buildCoverageMap`'s object-level fallback firing on objects that are not in the target's symbol
reference at all; the fenced path drops them by scope. They changed no mutant's covering set, which
is why they had never been visible. Filed as R61.

**Read the last column before trusting the table.** `sandbox-data` passing proves less than it
looks: the fenced run named exactly one member (`Codeunit:79199::Active`, the emitted selector
codeunit; `sandbox-data`'s selector moved to `79399` in R169, so a rerun today reads
`Codeunit:79399::Active`) plus two object-level entries, and its verdicts matched because table-trigger mutants
take `coverageFilter`'s `byObject` fallback, which object-level entries satisfy. The hub is equally
memberless there — `SymbolReference.json` records no trigger — so the comparison is honest, but it
exercises almost none of the line -> procedure mapping. Only `sandbox-app` does, on four members.

### Continia Document Output — the differential runs, and the news is mixed

Both modes on `U:/Git/do-rel2/Cloud`, one codeunit in scope, 56 baseline tests each:

| | baseline | killed | survived | no-coverage | error |
|---|---|---|---|---|---|
| `procedure` (hub) | **12 fail / 44 pass** | 16 | 86 | 15 | 21 |
| `fenced` | **56 pass** | 4 | 8 | 92 | 1 |

The hub column reproduces the R37 benchmark exactly, so the reference is sound, and the fenced
baseline being fully green is R55's premise confirmed on one run pair.

Per-mutant, over the 105 mutants the fenced run reached (identity verified on `mutantCode` + file +
line + operator, **0 mismatches**):

```
  0 x killed -> survived        <- the blocking criterion. HOLDS.
  0 x killed -> no-coverage
  4 x error  -> killed          <- gain: mutants the hub could only score through a red test
  7 x error  -> survived        <- gain, same cause
 77 x survived -> no-coverage   <- the open question
```

**The line map is NOT the cause, and that was measured rather than argued.** The instrumented
`Codeunit 6175297` is 3,177 lines (the original is 364; instrumentation injects a guard per site),
and BC's rows for that object carry `lineNo` 30..3171 — so the lines ARE in the instrumented frame,
settling unknown #6 properly this time. Bucketing the 410 real rows against the instrumented
procedure ranges names exactly the five procedures the run attributed
(`SendPeriodStatements`, both `ChangeAut*ToManual`, `CreateStatement`, `IsCustomerStatementReport`);
bucketing them against the ORIGINAL frame names eleven, none of which match what the run produced.
The map is doing precisely what the payload supports.

**The 77 are discriminated (2026-07-28), and the answer was already in the dumps — the fence is
RIGHT, the hub's covering sets were false.** Inverting the hub dump's per-mutant `coveringTests`
into per-test procedure sets shows the five `ChangeAutomaticToManual_*` tests sharing ONE IDENTICAL
11-procedure set — the `CreateOrSendAutStatements` call tree plus the two `ChangeAu(t)omaticToManual`
they genuinely execute. An identical set across five tests with different bodies is not genuine
per-test coverage, and it is proven false for `...WhenNoLastDate...`: it calls
`ChangeAuatomaticToManual('CUST001', 0D, ...)`, whose callee's first statement is
`if LastDate = 0D then exit;`, and its setup library only INSERTs records — so nine of the eleven
are unreachable from it on ANY runner. The client-side mechanism is precise:
`buildCoverageMap` (bcdev-backend.ts) selects the payload entry with
`wireCoverage.find(e => e.testObjectId === testCodeunitId)` and never matches `testMethodId`,
though the wire protocol keys coverage entries per method — so with a multi-entry payload the
requested test is credited with another method's coverage (filed as R63).

So the two readings collapse: the hub's 77 `survived` verdicts were **vacuous** — mutants scored on
the fence against tests that never executed the mutated code — and fenced `no-coverage` is the
correct verdict. DO's suite genuinely never executes those nine procedures on either runner: every
test that tries flips the customer to Manual at the `ChangeAuatomaticToManual` early-exit or stops
at the negative-balance guard. The 77 are a Document Output test-gap finding, not a LethAL defect.
The fence's per-test attribution is precise everywhere it can be checked: its 13 covered mutants
are exactly `SendPeriodStatements` (12) plus one object-level entry — the only procedures with
mutants that any green fence test reaches.

**The discriminating experiment previously named here would have been misread, and that is worth
recording.** The plan was to run mutant M0120 through the fence against its five covering tests and
read `attestation.observedAny` as mutant-specific: `false` = never executed, `true` = executed.
But `observedAny` is set by ANY guard (`ControlState.IsActive` sets it before the mutant-id check),
and M0120's hub-mode runs already carry `guardObserved: true` — because the five tests execute
`ChangeAutomaticToManual`'s guards whether or not `CalcBalance` runs. Had that experiment been run
first, `true` would have "confirmed" the fence-loses-collections hypothesis and sent the
investigation after a defect that does not exist. The call-tree proof above is stronger and was
cheaper.

**A methodological note worth keeping.** A `--resume` run was briefly used as a gate input and
appeared to show three lost kills (`M0017`, `M0132`, `M0137`). It showed nothing of the sort:
`--resume` carries prior verdicts while recomputing attribution, so the two halves of each row came
from different runs. Resumed runs are not valid differential inputs. Caught only because the numbers
disagreed with the fresh run.

**Why a clean, COMPLETE fenced DO run does not exist:** mutant M0013 does not terminate (stranded at
both the 30 s and 120 s budgets, R53's class), and each strand latches the session unsafe, so the
tail of the mutant loop is never recorded — 105 of 138. Each strand also leaves an op marker that
quarantines the tier until an environment recycle + `force-reset-lease` + `clear-quarantine`.

### Diagnostics added because none of the above was visible

- **`LETHAL_FENCED_COVERAGE_DUMP=<path>`** — spec decision 3's raw-row artifact (JSONL, one record
  per test), which the first implementation skipped. It is the only thing that can distinguish the
  two remaining explanations.
- **A per-test warning** naming the two ways fenced coverage comes back useless while every layer
  reports success: rows arrived but NONE for a declared object (blame the object-id filter), versus
  declared-object rows arrived but no line resolved to a member (blame the line map's base frame).
  Silent on DO, which is itself the finding — the failure there is narrower than either.

### Two blockers that were not what they looked like

- The hub reference first failed with an Azure-token error. **The NST does not require Entra:**
  `Microsoft.Dynamics.Nav.Service.Dev.dll`'s `DevHostStartup` registers the shared
  `NavAuthentication` scheme, and `WebServiceCredentialsHelper.ValidAuthenticators`
  (`Microsoft.Dynamics.Nav.Service.dll`) adds `WebServiceBasicAuthenticator` whenever
  `ClientServicesCredentialType` is `NavUserPassword`/`AccessControlService`, adding Bearer only
  when `AppIdUri` **and** `WSFederationMetadataLocation` are both set. On these servers Bearer is
  never constructed. The real cause: bc-dev-mcp merges `.vscode/launch.json` first, and
  `U:/Git/DO/Cloud`'s configurations[0] is a Microsoft cloud sandbox (`Sandbox`/`TestAct`) while
  LethAL never overrides `environmentType`/`environmentName`. `do-rel2` has one OnPrem-shaped
  portal config and takes Basic.
- Mutant **M0013** does not terminate (stranded at both 30 s and 120 s budgets, R53's class). Each
  strand leaves an op marker that quarantines the tier, needing an environment recycle +
  `force-reset-lease` + `clear-quarantine` to clear.

## R63 — why the hub credited tests with procedures they cannot execute

Filed first as "`buildCoverageMap` matches coverage by codeunit, never by method" and **measured
wrong before any fix was written** — the standing warning applied to the roadmap's own hypothesis.

**Probe** (`packages/runner/scripts/probe-r63-hub-payload.ts`, raw `bcdev_test_run` payloads,
sandbox fixture on Cronus281 and Document Output's codeunit 68929 on the BC28 environment):

- A single-method run returns exactly ONE coverage entry, keyed by a STABLE per-method
  `testMethodId` (`ClampPercentRuns` = -853933102 across calls and across single/multi-method
  runs), with per-method-correct content. No multi-entry payload, no cross-call accumulation.
- On DO, `ChangeAutomaticToManual_WhenNoLastDate_ShouldReturnFalse` — a test that provably exits
  at its callee's first statement — is credited by the SERVER with 67 procedures, but its
  target-codeunit (6175297) subset is exactly `ChangeAuatomaticToManual` + one unresolved
  methodId: correct. The server's per-method attribution is fine.
- The 11-procedure sets from the differential are EXACTLY `{the one genuinely-executed public} ∪
  {all ten LOCAL procedures of 6175297}`. The expansion in `buildCoverageMap` — credit EVERY local
  in the object when one methodId fails to resolve — manufactured them.

**Why locals are unresolvable:** DO's compiled `SymbolReference.json` lists exactly the 5 public
methods of 6175297 with hash-like ids (`ChangeAuatomaticToManual` = -1870514509). Locals carry the
same hash-shaped ids (`ChangeAutomaticToManual` = 1921874138, pinned empirically — it is the only
other 6175297 member in the test's entry) but appear NOWHERE in the symbol file, and the hash did
not yield to java/djb2/fnv/crc32/dotnet-classic candidates (recorded so nobody re-tries blindly).

**The fix and its own measured trap:** deleting the expansion (emit object-level instead) moved
the fixture's three `LogAudit` mutants `survived -> no-coverage` live — a frozen-gate failure,
because `coverageFilter`'s object-level fallback is trigger-only and `LogAudit` IS executed
(weakly — the fixture's designed survivors). So the manifest now carries `procedureScope` and the
fallback covers local-procedure mutants at object grain, gated on `=== "local"` so public
procedures (whose member-miss means genuinely-unexecuted) are never widened. The un-gated version
went red on three tests including the pre-existing doctrine pin "an ordinary procedure mutant is
NOT credited by an object-level-only entry". Frozen gates re-verified per-mutant on the shipped
code: `itest:bcdev` 3/10/3, `itest:tables` 64/9/2 (`untargetedTriggers` 0), `itest:alrunner` 3/13/0.

---

## R59 — the unsafe direction of the runner disagreement, reproduced live (2026-07-31)

R59 predicts a **false kill**: a test the hub passes and the fence fails enters the green set, then
"fails against every mutant it covers on the verdict path, and each of those reads as a KILL".

**Built the case and ran it.** A throwaway `[Test]` on `fixtures/sandbox-tests`
(`if not GuiAllowed then Error(...)`, then a call into `Sandbox Pricing.DiscountedPrice`, which no
other test touches) published to Cronus281, run with `coverageMode: "procedure"`. It is hub-green by
construction (hub = `GuiAllowed=Yes`/`ClientType=Web`, R57) and fence-red (`GuiAllowed=No`/
`ClientType=ODataV4`), and it is the SOLE covering test of that procedure's three mutants.

| | measured |
|---|---|
| the three `Sandbox Pricing` mutants | **`error`, `cause=unstable`** — never `killed` |
| score line | `killed 3, survived 10, no-coverage 0, error 3 [unstable 3]` |
| session report | `RUNNER DISAGREEMENT: 1 test(s) …`, `runnerDisagreement.tests` = the test |

**So the entry's hazard does not exist**, and it has not since Layer 5C-A: a kill requires the
kill-confirmation rerun — `activate(null)` then the FENCED transport — to PASS, so a fence-red test
cannot produce one. What was real is the DIAGNOSIS: the run said only "unstable", which reads as
flakiness in the user's own suite.

**Control, same container, same fixture with the throwaway test removed:** `coverageMode: "procedure"`
returns **3 killed / 10 survived / 3 no-coverage**, per-mutant identical to the fenced gate across
all 16 mutants (0 differing), with no disagreement diagnosis emitted — the detector is silent when
the two runners agree. `itest:bcdev` 3/10/3 and `itest:tables` 69/9/6 both re-verified afterwards.

---

## R69's go/no-go — how many mutants are covered ONLY by TestPage tests? **2.30%**

`scripts/measure-testpage-exclusive.ts` (denominator + census) plus the two live coverage runs
described below. The threshold — **>= 5% continues R69, < 5% closes it** — was written into
`ROADMAP.md` at `49c2ec0` **before the number existed**, because this row had already produced five
retracted over-generalisations and a pre-commitment is the only thing that stops a result being
rationalised afterwards.

**Measured 2026-08-02** on Continia Document Output (`U:/Git/do-rel2`, Cloud at 28.4.0.0 — the
version the environment actually runs), through the hub (`bcdev_test_run`, `coverage: "procedure"`),
on the `lethal-do-trial` Continia environment `f19aca88`:

| | mutants | share of 19,081 |
|---|---|---|
| covered by a TestPage test (generous bound) | 980 | 5.14% |
| covered by some other test | 5,975 | 31.31% |
| covered by no test at all | 12,667 | 66.39% |
| **covered EXCLUSIVELY by TestPage tests** | **439** | **2.30%** |

Variants, none of which reach 5%: excluding the 137 `.dependencies` files whose objects belong to
other apps, **370 of 15,331 = 2.41%**; adding every mutant of the one page whose TestPage test could
not run (below), **452 = 2.37%**.

### Method

1. **Denominator** — `generateMutationSet` then `writeInstrumentedProject`, the same path a real run
   takes, so the count is post-dedup: **19,081 deployable mutants** over 554 `.al`
   (codeunit 7,328 · page 5,556 · table 3,908 · pageextension 1,228 · report 572 ·
   tableextension 489).
2. **Numerator** — two hub runs, one MCP session per test codeunit: the 19 TestPage tests, then
   every other test (1,197 executed). Coverage classified with `coverageFilter`'s own precedence
   (public procedure = member hit only; local = member else object-with-unresolvable-member;
   trigger = member else object-touched), so the figure means what a run would report.
3. Exclusive = covered by (1) and not by (2).

### What bounds it, stated because it bounds the result rather than decorating it

- **The suite is not complete.** One of 76 test codeunits (68961) died with `Connection closed`, so
  its tests contributed no coverage. That can only make the exclusive set LOOK BIGGER — the missing
  direction is safe for a "close it" decision.
- **One of the 19 TestPage tests does not exist on the server.** The environment runs test app
  29.0.0.0 while the source tree is 28.4-era, and `EMailJobsPage_QueueScheduleNotEditable_WhenFlagOn`
  is absent from the server's codeunit 68945 (24 methods, none of them that one). Bounded above by
  giving it every mutant of the page it drives (`page 6175294`, 13 mutants) — 2.37%, still below.
- **Locals are invisible at member level** (R63): 219,904 of 227,143 coverage rows could not resolve
  to a name. Handled by mirroring the byObjectUnnamed fallback rather than ignored.
- A first attempt at the non-TestPage run was **invalid and looked fine**: one long-lived MCP client,
  whose first call timed out, after which every call returned instantly with an empty payload. That
  reads downstream as "these 1,200 tests cover nothing" — indistinguishable from a real zero. It was
  caught only because `covered by some other test: 0 (0.00%)` is impossible. Hence one session per
  codeunit, and a per-codeunit `ran N, coverage entries M` line in the log.

### Reproducing

```sh
# denominator only
bun scripts/measure-testpage-exclusive.ts U:/Git/do-rel2/Cloud
```

The live half needs a running environment with the app under test published, credentials from
`continia env users <id> --json`, and `bc-dev-mcp` spawned with `BC_DEV_USER`/`BC_DEV_PASSWORD`
(see `env-tool-session.ts`'s `startEnvToolSession`). Its per-test coverage feeds the same script.

### A side finding worth keeping

**R76's "cannot be reproduced against any checkout on this machine" was wrong.** The
"9 of 104 test files" figure reproduces EXACTLY against `U:/Git/do-rel2/Test`
(`grep -rl TestPage` = 9, `.al` files = 104) — R76 was looking at `U:/Git/DO`, a different and much
smaller checkout (38 files, 146 tests). The figure was still misleading, but for a different reason
than "unreproducible": only **5** of those 9 files contain a TestPage TEST; the other 4 mention
`TestPage` elsewhere. Per test, it is 19 of 1,287 — **1.5%**, not 9%.

---

## R72 — what BC actually does when `Codeunit.Run` is called in a write transaction

`fixtures/sandbox-probes/src/WriteTxnProbe.Codeunit.al` (+ `WriteTxnTarget.Codeunit.al`). Three
tests, not one: the first attempt used a single test and produced a message at an AL-callstack line
that maps ambiguously onto the source, so the failing statement could not be named. Decoding AL's
line numbering would have been a guess; isolating the variable by A/B is cheaper and conclusive.

**Measured 2026-08-02, Cronus281, BC 28, both runners:**

| test | shape | result |
|---|---|---|
| `WriteOnly` | write, no `Codeunit.Run` | reaches its own `Error` — the write alone is fine |
| `RunOnly` | `Codeunit.Run`, no preceding write | `ran=Yes` — the call alone is fine |
| `WriteThenRun` | write, then `Codeunit.Run` | **aborts**, `An error occurred and the transaction is stopped. Contact your administrator or partner for further assistance.` |

Identical text on the HUB (`bcdev_test_run`) and on the FENCED `RunMutant` path — the per-runner
pin R72 asked for, and the two agree.

### Three findings, two of which change the detector R72 proposed

1. **The refusal is real.** BC does stop the transaction when `Codeunit.Run` is called with a write
   open. That much of R72's premise holds, and it had never been observed on this platform.
2. **It is NOT catchable, and that REFUTES half the stated hazard.** `Ran := Codeunit.Run(...)` does
   not return `false` — the error escapes and the test dies before the next statement. So the
   adversarial hole R72 was written to survive — `if not Codeunit.Run(...) then Error(PostFailedErr,
   GetLastErrorText())` re-wrapping the artifact in the caller's own message — **cannot occur for
   this artifact**: the caller never regains control to re-wrap anything.
3. **The text is BC's GENERIC transaction message**, not a specific "cannot run a codeunit in a
   write transaction". It names neither `Codeunit.Run` nor the rule. A detector keyed on that string
   alone would therefore fire on any platform-stopped transaction, and would mislabel genuine kills
   as platform noise — the unsafe direction for a diagnosis whose whole purpose is to tell the two
   apart.

### What the detector must therefore be

Condition on the OPERATOR, not on the text alone: for a `lethal.remove-commit` mutant whose deleted
`Commit()` precedes a `Codeunit.Run`, this message is strong evidence of the platform artifact; for
anything else it is not evidence at all. Verdict stays `killed` regardless (design §6.7's timeout
precedent: a diagnosis must not move a verdict), and the note is worded best-effort.

That detector cannot be PROVEN until a `remove-commit` mutant exists in a gate, which is R73's job —
no fixture has ever generated one. So R73 comes first, and R72's detector is written against a real
mutant rather than a constructed string.

---

## R73 — does a committed write survive a later uncaught error? **Yes**, and that is `RemoveCommit`'s kill mechanism

`fixtures/sandbox-probes/src/CommitProbe.Codeunit.al`. Measured 2026-08-02, Cronus281, identical on
the hub and the fenced path:

| test | shape | result |
|---|---|---|
| `CommittedWriteSurvivesLaterError` | write, `Commit`, raise | `committedWriteSurvived=Yes` |
| `UncommittedWriteIsRolledBack` | write, raise (no `Commit`) | `uncommittedWriteSurvived=No` |

The control is the point: the second shape is exactly what a `remove-commit` mutant produces, so a
transaction-boundary test that asserts the row survived CAN kill one. Measured before the fixture
was written, because if the isolation runner had rolled back committed writes too, that fixture
would have failed unmutated and the red baseline would have been blamed on the wrong thing.

Live result: `fixtures/sandbox-data`'s `Data Commit Ops.CommitThenFail` now carries the first
`lethal.remove-commit` mutant any gate has **killed** (`itest:tables`, killed by
`Data Tests.CommittedWriteSurvivesFailure`).

### The surprise, and it contradicts R72

The SECOND site — `CommitThenRun`, a `Commit()` immediately before a `Codeunit.Run` — was predicted
to die of the platform's write-transaction refusal measured under §R72. **It SURVIVED.**

The two measurements are both real and they disagree because the SHAPE differs:

| where the write and the `Codeunit.Run` sit | refused? |
|---|---|
| both in a `[Test]` method (`sandbox-probes`) | **yes** — "An error occurred and the transaction is stopped." |
| both in an ordinary codeunit called from a test (`sandbox-data`) | **no** — the call goes through, the callee flags the row, both assertions pass |

So R72's premise — "deleting a `Commit()` before a `Codeunit.Run` makes the platform refuse the
call" — is TRUE in one shape and FALSE in another, and the probe's shape did not generalise. That is
the same over-generalisation pattern this file exists to catch, caught this time by a fixture
disagreeing with a probe rather than by review.

**Consequence: R72's detector is still not built, and should not be.** There is no reproduction of
the artifact in a mutant a gate generates, so a detector would again be proven only against a
constructed string. What is needed first is a measurement of WHICH shape triggers the refusal —
call depth, `TableNo`, the test runner's own transaction, or something else — because a diagnosis
that fires on the wrong shape mislabels genuine kills as platform noise.

### ANSWERED 2026-08-08: it is the RETURN-VALUE FORM, not the shape either row guessed

`scripts/r72-probe/` — a 2 x 2 x 2 over prior `Commit()`, call frame and `Codeunit.Run` form,
measured on **Cronus281** (BC 28.0.46665.49944, `LethAL Control` 1.0.0.16) through the fenced path.
Full table and controls in that directory's README.

| | value form `Ran := Codeunit.Run(X)` | statement form `Codeunit.Run(X);` |
| --- | --- | --- |
| write opened in the `[Test]` body | **ABORT** | survives |
| write opened in a callee, called from the test | **ABORT** | survives |

Both rows hold with and without a prior `Commit()` in the test, so eight cells collapse onto ONE
factor. Controls: the value form with no write open succeeds and returns `Yes`; the write alone with
no `Codeunit.Run` succeeds.

**The frame is measured IRRELEVANT.** That is the variable the table above and R72's own row both
named, and it is not the one. What actually differs between the two prior measurements is that every
aborting arm consumed `Codeunit.Run`'s Boolean return value (`Ran := Codeunit.Run(...)`) and
`Data Commit Ops.CommitThenRun` calls it as a bare statement.

**Consequence for the detector.** The trigger is a syntactic property of the call site, visible
before anything runs: a `lethal.remove-commit` whose following `Codeunit.Run` CONSUMES its return
value. That is much sharper than the operator-plus-corroborating-text rule below, which was written
when the trigger was unknown. It is still not buildable against anything real, for an unchanged
reason: no fixture holds a `remove-commit` site in the value form, so the artifact cannot be
produced by a mutant any gate generates.

### The GUARD form measured too, 2026-08-08, same container and same day

"Consumes its return value" covers a second AL shape the 2x2x2 never varied, and it is the one R72's
row named as the adversarial hole: `if not Codeunit.Run(X) then Error(SomethingErr,
GetLastErrorText())`. Two more arms on the same probe:

| arm | write open first | form | outcome |
| --- | --- | --- | --- |
| B1 | yes | `if not Codeunit.Run(X) then Error(...)` | **ABORT** |
| B2 | no | `if not Codeunit.Run(X) then Error(...)` | survives, `ranFalse=No` |

B1 answers with BC's generic transaction message and a callstack naming the `if` line itself, so the
guard's `then` branch never ran and the caller never regained control. No arm in either pass has ever
reported `ranFalse=Yes`. The re-wrap hole is therefore closed by measurement rather than by
mechanism, and a detector phrased as "the return value is consumed" is measured on both shapes it
claims rather than on one plus an inference.

---

## R13 — can a `Permissions` property refuse anything, and is a `LockTable` deletion observable?

`fixtures/sandbox-probes/src/Tier3{Probe,RestrictiveProbe,RestrictiveGranted,PermReduced,PermGrant,PermNone}.*.al`.
Measured 2026-08-02 on **Cronus281** (BC 28.0.46665.49944, `LethAL Control` 1.0.0.14, probes
1.0.12.0) through the **fenced** path — `LethALControl_RunMutant` at baseline (`mutantId: ""`), one
call per method, which is where every verdict this tool issues is produced.

Both questions decide whether a sketched Tier-3 operator can ever kill a mutant.

### `PermissionReduce` — seven arms, one variable each

The operator weakens an object's `Permissions` property. It can only kill if that property can
REFUSE something. R1 had already measured that the fenced runner's user is SUPER and that a test
declaring `TestPermissions = Disabled` writes freely; what nobody had measured is whether a
PRODUCTION object's own reduced grant refuses anyway.

| arm | test codeunit | the called object's `Permissions` | result |
|---|---|---|---|
| A1 | `TestPermissions = Disabled` | `tabledata 79201 = r` (a `PermissionReduce` mutant) | **inserted** |
| A2 | `TestPermissions = Disabled` | `tabledata 79201 = rimd` (the unmutated form) | inserted |
| A3 | `TestPermissions = Disabled` | none at all | inserted |
| A4 | omits `TestPermissions` (→ Restrictive) | `= r` | refused — `(TableData 79201 Rec XRec Probe **Insert**: …)` |
| A5 | Restrictive | `= rimd` | refused — `(TableData 79201 Rec XRec Probe **IndirectInsert**: …)` |
| A6 | Restrictive | none | refused — `…Insert: …` |
| A7 | Restrictive, declaring `Permissions = tabledata 79201 = rimd` **on itself**, writing directly | — | refused — `…IndirectInsert: …` |

Verbatim refusal text, all four refusing arms:
`Sorry, the current permissions prevented the action. (TableData 79201 Rec XRec Probe <op>: LethAL Sandbox Probes)`.

**Two findings from these seven arms — and a third mode they do not cover, measured below.**

1. **Under `TestPermissions = Disabled` with a SUPER session the property is inert.** A1, A2 and A3
   are indistinguishable. That is the mode real suites declare — Continia Document Output: **76 of
   76** test codeunits (the 77th object matching `Subtype = Test` is a `TestRunner`, which declares
   no `TestPermissions`; `ROADMAP.md` R1's "77 of 77" is off by that one).
2. **Under Restrictive the property IS read — and it still cannot produce a kill.** A5 differs from
   A4/A6 in one token: BC demands `IndirectInsert` instead of `Insert`, which is the object's grant
   doing real work (an object property grants *indirect* rights; the caller must still hold at least
   indirect permission). But every restrictive arm is refused, mutated or not, so such a suite fails
   at BASELINE and its mutants never reach a verdict.

### The third mode — the suite lowers its OWN session, and there the mutant KILLS

The seven arms above supported the sentence *"there is no third mode"*, which an adversarial review
of the R13 decision refuted by pointing at the censused project itself:
`U:/Git/do-rel2/Test/Src/E-Seal/CDOESealSetupTests.Codeunit.al` declares `TestPermissions =
Disabled` — so it is inside finding 1's evidence — and then calls
`LibraryLowerPermissions.SetO365Basic()` in its own `Initialize()`. Permission checks are then ON
and the session is not SUPER while production code runs.

`scripts/r13-probe/` (a standalone probe app, ids 71500–71510, depending on `Tests-TestLibraries`
and `Permissions Mock`) reproduces exactly that shape. The table is Microsoft's `Item` (27), not a
probe-owned table: a table this probe invented would sit outside every stock permission set and all
arms would be refused for a reason unrelated to the variable. Measured on Cronus281, fenced:

| arm | what runs the write | callee's `Permissions` | result |
|---|---|---|---|
| A8-direct **(control)** | the test body itself | — | **refused** — `(TableData 27 Item Modify: LethAL R13 Probe)` |
| A8-grant | callee 71500 | `tabledata Item = rm` | **`modified=Yes`** |
| A8-reduced | callee 71501 | `tabledata Item = r` | **refused** |
| A8-none | callee 71502 | none | refused |
| A9 | caller 71503 grants `rm`, callee 71501 grants `r` and performs the write | — | **refused** |

**A8 is decisive: reducing `rm` to `r` — exactly what a `PermissionReduce` mutant emits — turns a
succeeding write into a refusal.** The operator IS killable. The A8-direct control is what makes
that readable: the same lowered session cannot write from the test body, so the grant arm's success
is the property doing work rather than the lowering silently failing (R26's "probe measures itself"
mistake, written as an arm instead of assumed away).

**A9 answers a second question: a caller's grant does NOT cover a write performed by a callee.** The
grant is scoped to the object whose own code performs the operation. So routing a write through a
shadow object carrying a reduced grant genuinely reduces — which is why the R13 decision refuses
`PermissionReduce` on cost and on the reachability figures below, rather than on an impossibility
claim about the emit path.

**Reachability, which is what bounds the operator's value:** a kill needs both a grant at the site
and a covering test that lowers permissions. In Continia Document Output that is **10 of 1,290
tests (0.78%), in 2 of 104 test files**, against **423** `tabledata` grants in 38 `Permissions`
properties.

A3 and A6 exist because without them A1 succeeding would only show that nothing in this fixture can
be refused, and A4 failing would only show that restrictive tests fail. The pair of pairs is what
separates "the property did it" from "the mode did it".

**A7 also refines R1.** R1's rule — "a test codeunit that does not declare `TestPermissions =
Disabled` cannot write, on any runner" — stands, and now has a mechanism: declaring the needed
permissions ON THE TEST CODEUNIT does not rescue it, it only converts the demanded permission from
`Insert` to `IndirectInsert`, which the restrictive session also lacks. Worth knowing before telling
a user with a refused suite to "add the permissions".

### `IsolationLevelSwap` — `LockTable()` alone opens a write transaction

| arm | shape | result |
|---|---|---|
| M2a | `LockTable()`, `FindFirst`, then `Codeunit.Run` | **"An error occurred and the transaction is stopped. Contact your administrator or partner for further assistance."** — the test dies and never reaches its own `Error` |
| M2b | the same read and the same call, **no** `LockTable()` (the shape a deletion leaves) | `ran=Yes` |

So a `LockTable` deletion **is** observable in a single session — through R72's platform artifact,
and only through it. In THIS frame the artifact appears on the unmutated side, so a site shaped like
M2a fails at baseline and never yields a verdict.

**Read the scope of that carefully.** Both arms sit in the `[Test]` method's own frame, and LethAL
instruments the target app, never the test app — so this is not the frame mutants occupy. R73
already measured the same artifact NOT appearing when the write and the `Codeunit.Run` sit in an
ordinary codeunit called from a test. Nothing here measures a `LockTable` deletion at a
production-frame site, and no claim is made about one.

**One thing this does add to R72's open question** (§R73: *which* shape triggers the refusal): the
opener need not be a WRITE. A bare `LockTable()` — no insert, no modify — is enough in the `[Test]`
frame. R13 varied the opener; it did not vary the frame, so the frame remains a **candidate**
variable, not the established one, and R73's question stays open.

### What this does NOT establish

- **Not** that `LockTable`'s removal is unobservable in general, and specifically not at
  production-frame sites, where nothing was measured. One single-session observable was looked for
  and found in the `[Test]` frame; the search was not exhaustive. What IS established is that the
  operator's textbook mechanism — contention between concurrent transactions — is unreachable here,
  because the platform test runner refuses a test's `StartSession` outright (*"Sessions can only be
  started in tests that are run by a TestRunner that has TestIsolation set to Disabled"*).
- **Not** anything about the operator's *strengthening* direction. A swap that ADDS a transaction
  opener (`ReadIsolation := …UpdLock`) would put the abort on the MUTATED side — baseline green,
  mutant aborts, scored `killed`, an R72-class false kill. Only deletion was measured.
- **Not** a statement about `InherentPermissions`. The additivity finding is about `Permissions`.
  `InherentPermissions` constrains rather than grants and applies irrespective of the user's
  permission sets, so it is the one object-level permission property that could refuse a SUPER
  session — a different mutation target, untouched here. Continia Document Output carries 2 of them
  across 554 files.
- **Not** a kill *rate*. 0.78% is the share of a suite's tests that lower permissions — an upper
  bound on reachability, not its intersection with the sites carrying grants.
- One BC 28 container, two tables (79201 and `Item`), one company, one SUPER OData user before
  lowering.

## R82 — how many call sites admit a type-safe argument swap? **340 provable, 893 by the looser rule**

R13 refused `EventPublisherSignature` as sketched and re-filed the observable half as R82
(`SwapCallArguments`), with the general footprint explicitly UNMEASURED — only the event-scoped
slice (44 raise sites reaching a two-same-typed-param publisher, 21 of them subscribed anywhere)
had been counted, by a name census. This is the general count, and it needs the semantic layer:
a call's arguments carry no declared types at the site.

**Counting rule pre-committed at `ef28f58`, before this ran** (R13's discipline at `349901a`).
Script: `scripts/census-swap-call-arguments.ts`. Corpus: `U:/Git/do-rel2/Cloud` — Continia Document
Output 28.4.0.0, 417 `.al` files after excluding `.dependencies/` and `Mutation*`. Denominator
19,132, R13's shipped-mutant count on the same project.

### The funnel

| step | sites |
|---|---|
| call sites with >=1 argument | 9,798 |
| call sites with >=2 arguments | 4,573 |
| ...where >=2 arguments TYPE at all through `buildTypeTable` | 1,884 (41.20%) |
| ...with a same-typed pair whose members differ in text | 893 |
| ...and `isMutableSite` (has an enclosing statement) | **893** |
| excluded: same-typed pair but IDENTICAL text — a no-op swap | 43 |
| dropped as non-executable (page/report property position) | 0 |

893 is **4.67%** of 19,132, against bar (a)'s >= 13. The zero in the last row is worth naming: unlike
`NegateConditional`, which R40 measured claiming 154 declarative page-property sites, every
argument-swap site is already executable — the operator inherits none of that problem.

### 893 is the LOOSE number, and 135 of those would not compile

`buildTypeTable`'s `extractType` keeps only the first whitespace-delimited token of a declaration,
so `Record "Sales Header"` and `Record "Purchase Header"` both answer `Record`. Re-checking each
chosen pair against its FULL declared type:

| | sites |
|---|---|
| both members declared, full declared type EQUAL | **340** (38.07%) |
| both members declared, full types DIFFER — the head matched, the type does not | **135** |
| at least one member is a literal or expression, so has no declaration to read | 418 |

The 135 break down as 118 `Record`, 9 `Codeunit`, 4 `List`, 2 `Option`, 2 `Enum` — every
subtype-bearing AL type. **An operator built on `buildTypeTable` as it stands would emit an
artifact that does not compile at 15% of its sites.** Filed as R84: nothing shipped reads the type
table today (`ctx.types` has no consumer outside its own tests), so this is a precondition of the
first operator that does, not a live defect.

### Type safety provable from source alone: **yes, for 340 sites, with no callee resolution**

R82 asked whether a same-typed swap can be proven type-safe from source. It can, and the argument
is about the ARGUMENTS rather than the callee: if the call compiles today, argument A fits
parameter *i* and B fits *j*; when A and B have the same declared type, A fits *j* and B fits *i*
too. The one hazard the arguments cannot settle is a **`var` parameter**, which AL matches by exact
type and refuses for a non-lvalue — and whether parameter *i* is `var` is the callee's business.

That hazard disappears when both members are bare variable references, since both are then lvalues
of one exact type:

| | sites |
|---|---|
| both pair members are bare identifiers | 475 (53.19%) |
| at least one is a literal or expression — a callee `var` parameter there is a compile error | 418 |
| **both bare variables AND equal full declared type — provable without resolving the callee** | **340** = 1.78% of 19,132 |

340 is 26x bar (a). **The footprint question is settled: R82 is not refusable on cost**, on the
strictest reading available, on this project.

### What is being swapped, and the equivalence risk

Of the 893: Text 416, Record 126, Integer 96, **Boolean 86**, Label 50, Date 38, `Code[20]` 24,
RecordRef 15, InStream 13, Codeunit 9. Within the provable 340, Boolean/Boolean is **40 (11.76%)** —
the slice carrying `swap-modify-flag`'s equivalence problem, where a callee frequently cannot
distinguish its two Boolean arguments. It is a minority, which is the news: the event-scoped census
could not say this, and the fear that an argument swap is mostly Booleans is measured false.

### Overlap with a shipped operator is NOT subtracted, and that is a difference from `IsolationLevelSwap`

441 of the 893 sit in statement position, where `lethal.void-method-call` already emits. R13
subtracted the equivalent overlap for `IsolationLevelSwap` (25 of 36) because a `LockTable()`
DELETION emits byte-identical text to that operator's. A swap does not: dedup identity is
`kind:start:end:after.text` (`packages/schemata/src/dedup.ts`'s `identityOf`) and `emitDispatch` chains multiple
mutants per component, so both mutants survive at one site. **Marginal == gross here.**

### What this does NOT establish

- **Not killability.** Whether a swapped call changes a verdict is unmeasured, and it is now the
  only gate left on R82. A callee that ignores the distinction between its two arguments yields an
  equivalent mutant, exactly as `swap-modify-flag` does at a smaller site count.
- **Not a measurement any current fixture can extend.** `fixtures/sandbox-data` has 3 loose sites
  and **0** provable ones; `fixtures/sandbox-app` has none at all. A live kill measurement needs a
  new fixture site, the way R30, R70 and R78 each grew the table fixture.
- **A lower bound, and the bound is large.** 2,689 of 4,573 two-argument call sites (58.80%) have
  fewer than two arguments the type table can type at all — member expressions (`Rec."No."`), call
  results, and anything declared outside `symbols.objects`. The true footprint is larger than 893
  by an unknown amount; nothing here estimates it.
- **One project.** Document Output is one codebase with one house style. Argument-heavy call sites
  are a style artifact as much as a language one.
- **The pair choice is deterministic, not exhaustive.** One mutant per site, on the first qualifying
  (i, j). A site with three same-typed arguments admits more swaps than are counted here.

## R82 live — the operator measured through the pipeline: **30 of 30 predicted verdicts, exactly**

The census (§R82 above) settled cost. This settles the mechanism. Every per-mutant verdict was
pre-committed in `docs/superpowers/specs/2026-08-03-r82-swap-call-arguments-design.md` §5 and
committed as `f9e055c` BEFORE the run, so the run could contradict its author — R73's
`remove-commit` prediction was contradicted by its run, and that contradiction was the finding.

`LETHAL_ITEST_TABLES=1 bun run itest:tables`, Cronus283, 2026-08-03. The gate moved from
84 killed / 12 survived / 10 no-coverage over 106 deployed to **109 / 17 / 10 over 136**
(148 raw specs), `untargetedTriggerCount` 0, and the session ran TWICE with identical verdicts (R9).

| arm | site | predicted | measured |
|---|---|---|---|
| A — `var` writeback, statement position | `DataSwapOps:46` | killed | **killed**, by `SwapRedirectsTheAccumulatorWriteback` |
| B — EXPRESSION position | `:69` | killed | **killed**, by `SwapReversesTheRangeComparison` |
| C — equivalent survivor (`or` is commutative) | `:92` | survived | **survived** |
| D — undertested survivor | `:116` | survived | **survived** |
| E — false kill (length overflow) | `:146` | killed by a platform error | **killed**, by `NarrowParameterOverflowsUnderTheSwap`, which asserts nothing |
| F — R84 refusal (two different record types) | `:178` | NO swap mutant | **no swap mutant**; the site's `void-method-call` is killed |

The 24 collateral Tier-1 mutants also matched, one for one. Nothing was reconciled after the fact.

### What that proves, stated narrowly

- **The two-point edit survives the pipeline.** A swap is the first mutation in this product that
  moves two spans, collapsed into one `before`/`after` pair whose replacement text carries the
  bytes between the arguments through untouched. It emits, compiles, deploys and scores.
- **Both mutants live at one site.** `:46`, `:92`, `:116` and `:146` each carry a swap AND a
  `void-method-call` mutant, and both were scored. R82's "marginal == gross" is now measured, not
  argued — it is what makes the census's 340 an addition rather than a reshuffle.
- **The compile-safety argument holds against a real compiler.** Arm A's swapped call puts a
  different variable into a `var` parameter and `alc` accepts it, as the argument in the spec
  §2.2 says it must. A hand-swapped copy of the whole fixture also compiled with zero warnings.
- **Both survivor flavours are distinguishable in the report.** C is unkillable; D is a test gap.

### Arm E — the false kill, with its artifact text

Measured directly, because the product does not record it (see the gap below). A target carrying
ONLY arm E's swap was published (1.0.20669.0) and the two tests run through `bcdev_test_run`:

```
The length of the string is 18, but it must be less than or equal to 10 characters.
Value: LONGCODE1234567890
AL Callstack:
"Data Swap Ops"(CodeUnit 79311).StampWithNarrow line 2 - LethAL Sandbox Data by LethAL version 1.0.20669.0
"Data Tests"(CodeUnit 79310).NarrowParameterOverflowsUnderTheSwap line 14 - ...
```

`WeakStampAssertionMissesTheSwap` PASSED on that same publish, which is the control: the failure is
arm E's shape, not a broken deployment. The clean target was republished afterwards (1.0.20670.0)
and all five R82 tests pass again.

One property of that text is worth keeping for whoever builds the detector R72's discipline defers:
the message is prose that WILL localise — R66 already measured that BC translates this class of
message while a structural parenthetical survives, so a detector matching the English sentence would
be another English-only detector.

An earlier version of this section also offered "the top callstack frame is in the TARGET app
(`Data Swap Ops.StampWithNarrow`), not the test" as a discriminator. **That is false, and it is
falsified by this very run** — see the correction below. Three ordinary kills in the same run have a
target-app top frame.

### The gap arm E found, which was not what it was aimed at

**Not one of the 109 kills records WHY it died** in `mutants.failure_note` — it is `NULL` for every
one — so in that record, arm E's platform overflow is indistinguishable from arm A's genuine
assertion kill. The distinction exists here only because the fixture was constructed to make it
inferable (arm E's test asserts nothing). On a real project nobody can infer it. Filed as **R86**,
the precondition for R85's "split kills by cause".

**Two corrections to that paragraph, both found by an adversarial review of the landed work and
re-measured independently. They are recorded rather than silently fixed, because each was written
here as measured and neither was.**

1. **The text is NOT missing — it is unread.** `test_results.failure_message` is NOT NULL for
   **110 of 110** failing rows in the same run, carrying the message plus a `;`-separated AL
   callstack, written by `RunMutantTransport.failureTextOf` on the fenced path and stored against a
   `mutantRowId`. The gap is one JOIN into `MutantOutcome`, not a capture to re-plumb from the
   backend. The first version of this section sent the reader to the wrong layer.
2. **"The top callstack frame is in the TARGET app" does NOT discriminate a false kill**, and that
   sentence appeared below as though it did. Classifying all 109 mutant-attributed failing rows by
   the top frame: **4 are in the target app, and only one is arm E.** The other three are ordinary
   kills where the target's own validation raised — M0059 *"Category must have a value in Data
   Main"*, M0062 and M0066 *"The Data Main does not exist"*. That is a **75% false-positive rate**
   on the only run the rule has been checked against, and it misfires on exactly the class §4 of the
   spec says must be read apart from arm E, since production validation catching a bad state is a
   REAL kill. A candidate the data supports — the failing frame's statement is not the mutated
   statement, and the message is a platform-class error — needs its own measurement, and there are
   three ready-made counterexamples in `test_results` to red-check it against.

   Worth knowing before anyone builds on this fixture: all 22 of its tests raise via bare
   `Error(...)`, so every assertion kill here puts the TEST app on top. Continia Document Output's
   suite uses Microsoft's Library Assert ~1,886 times, which puts a THIRD app on top. The fixture is
   structurally blind to the shape real assertion kills have.

### What this does NOT establish

- **Not a rate.** Six arms on a fixture written for them cannot say how often a real suite notices a
  real swap. That is R85, and its instrument must not be this fixture. Note for whoever runs it: the
  population is **390** — what `swapCallArguments.targets` actually claims on `do-rel2/Cloud` — not
  the census's 340. The census pairs over all arguments and then checks whether the chosen pair was
  two identifiers; the operator filters to identifiers first and then pairs, so it finds pairs the
  census skipped. Sampling 340 would describe something the product does not emit.
- **Not that the survivors generalise.** C and D are one commutative callee and one weak assertion,
  chosen to be readable apart. Their RATIO on a real project is unmeasured.
- **Not equivalence detection.** Nothing here tags arm C's mutant as equivalent; a reader still has
  to work that out. The operator deliberately sets no `equivalenceHint`.
- One container, one company, one BC 28 server.

## al-runner v3 — the Rust al-runner, measured on 3.0.0-alpha.2 (R586)

Measured 2026-10-21 on `alrunner 3.0.0-alpha.2 (91253f2d6)` (binary sha256 `b23f8315…5d45`), Linux,
in this container. The raw measurements are under `/coord/handoff/R-586/` (`measure.md`,
`plan-measure/`, `contract-alpha2/`). LethAL re-measures the contract every session
(`packages/runner/src/al-runner-v3-contract.ts`; leg C reads 36 facts since PR-114a) and gates the pin with
`itest:alrunner-v3`. **`current` moves only through the update gate (`bun scripts/al-runner-v3-update.ts`), so
which build it names is `readlink /work/tools/al-runner-v3/current`, not this page** (on 2026-12-01: `edge-a71594324`,
`3.0.0-alpha.16+edge.20261130`). The first builds after alpha.2 were alpha.5 (`07342060e`, from 2026-10-24) and its
edge build (`dcdf9e821`, from 2026-10-25). Each build runs under a per-build pin of the readings that differ from
this section (R586c, R756; table and costs in `docs/gates/alrunner-v3.md` §"Per-build pins"). Read the facts below
as alpha.2's: on alpha.5 (and its edge build) the
#5602 compile hole, the #5613 exit shape and the #5610 cascade are fixed, a duplicate-key insert is
refused (#5788), and the virtual clock counts toward the time limit (#5793, guarded). The plan is `docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md`;
the figures are pre-committed in `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment.md`.

- **Command line.** `al-runner test --output-json --isolation test --test-timeout-secs N --codeunit
  <id> --package-cache <dir> --bc-version <build> --no-download [--define S] --coverage-json <f>
  <app> <tests>`. An unknown flag exits 2 with no document. Exit codes: 0 all passed, 1 a test
  failed, 7 a test not run, 8 not run for a missing .NET helper, 6 the selection matched nothing
  (with NO document, #5613).
- **Rows.** `tests[]` with `codeunit`, `codeunitName`, `method` (the AL name, quotes removed), `name`
  (`Codeunit<id>.<method>`), `status` (`pass`, `fail`, `error`), `durationMs`, and `message` and
  `notRun` when present. A test v3 does not run is `error`, `notRun: true`, with
  `NotRun: out-of-scope: <reason>`. A test stopped by the time limit is `error`, `notRun: true`,
  `Test exceeded <N>s timeout.`.
- **Selection.** A selected test's whole codeunit runs (#5611); only the selected tests are
  reported. A quoted test name cannot be selected by `--test` or `--test-exact` (exit 6, #5572),
  and `--test X --test-exact X` selects the union (#5612). `--codeunit` reports every test under
  its AL name. On `edge-6bb821b98`: `--test-exact 'Codeunit<ID>.Space Step'` selects a quoted test,
  `--run-selected-only` runs it alone, and in `serve` an entry's `test` selects by text, so
  `Codeunit1.Alpha` also picks `AlphaTwo` unless `excludeTests` names it. `coverage` with `entries`
  is refused by name (R857).
- **Time limit.** `--test-timeout-secs N` stops a test after N seconds of CPU time. Machine load
  does not count; a test that waits without computing is stopped at 10 x N of wall time.
- **`Sleep` returns at once on a VIRTUAL clock** (#5605): `Sleep(600000)` takes no wall time, with or
  without a time limit, and moves `CurrentDateTime()` forward by 600000 ms (r6, c7c505e6). A test that
  reads the clock after a Sleep behaves as on BC, but a wait never costs time and is never stopped.
  `CurrentDateTime()` does not follow wall time either, so a loop on the clock is not a CPU burn (r4's
  wall-clock `timeout-is-cpu` probe failed on exactly that).
- **The clock starts at noon** (#8161; measured 2026-11-15 on edge 5a58a0f16, PR-34): a test reads
  `Time()` 12:00:00.028 and `CurrentDateTime()` 12:00:00.03Z of the run's day, then the clock steps
  forward. Code that falls back to the current time therefore equals a test's noon constant: 2 Filter
  Tokens mutants survive on v3 that BC kills. Upstream will move the start off a round value.
- **Code that does not compile runs** (#5602): a target with an AL0118 error ran, and its test passed.
- **Duplicate key.** A statement-form duplicate-key `Insert()` does not raise (#5603).
- **Isolation.** `Commit()` is refused under `--isolation test` (#5607), and `--isolation disabled`
  refuses every test (#5609). One refusal turns the codeunit's later failures into not-run (#5610).
- **Coverage.** `--coverage-json` has two parts:
  - a top-level `coverage` that lists the files in the CALLED codeunit's static reach, each with every
    statement, zero-hit ones included. It does NOT list every compiled file. Measured:
    - `contract-alpha2/cov.json`, `--codeunit 50652` on `scripts/r586-probe`, lists 3 of the 10 compiled
      files: `ProbeCoverage` (the called codeunit), `ProbePair` (6 of 7 statements hit) and `ProbeLogic`
      (all 11 at 0 hits, reached by nothing). `ProbeCard`, `ProbeRow` and the five other test files are
      absent;
    - the Q23 CDO call (`--codeunit 68933` on D1c's `active/`) lists 478 of the 658 compiled `.al` files
      (554 target including `.dependencies`, 104 test), 477 of them with zero-hit statements, among them
      two files no test reaches (`6175274`, all 251 statements at 0 hits; `6175335`, all 120).
  - `perTestCoverage`, which lists only the statements each test hit, with correct per-test hit counts,
    one-shot and on `serve`.

  Paths are absolute with forward slashes. Statement lines are FILE-relative. LethAL sends v3 the
  `realpath` of the target and test folders and builds its Sleep index under the same real paths.
  Whether a file reached only by a DYNAMIC call (a variable `Codeunit.Run`, an unnamed subscriber, an
  interface) is listed is unmeasured ([[R610]]).
- **Predefined symbols.** No arm is active over CLEAN, CLEANSCHEMA, CLEANSCHEMA1..40 or BC1..40.
- **Target precedence.** The positional target folder wins over a higher-version `.app` of the same
  app in the test app's `.alpackages`.

## al-runner v2 — the CLI and wire contract, measured against the released binary

> **Retired 2026-10-22 (R654).** LethAL no longer has a .NET al-runner backend: R654 S3 (35f3c67f)
> deleted it, its contract probe and its gate (`itest:alrunner`). This section, and the two
> "server mode" sections after it, are kept as history and as the evidence behind closed roadmap
> items. Nothing in them describes a backend LethAL runs today. The Rust al-runner's measured
> contract is §"al-runner v3" above.

### A test row's name is BC's C# name for the AL method (measured 2026-10-09, c5bbaf89 and 43f76177; R557)

al-runner names each row `Codeunit<id>.<CLR method>`, and the CLR method is the C# identifier BC's
compiler emits for the AL method name, not the AL name. `--test`, `--test-exact` and
`--exclude-test` all select by that name, and `--server`'s rows and `perTestCoverage[].test` carry
it. The rule, walking UTF-16 code units (`alRunnerMethodName`, `al-runner-transport.ts`):

1. a space or `"` becomes `_`;
2. a C# identifier-part unit (Unicode L, Nl, Nd, Mn, Mc, Pc, Cf) is kept, with a `_` before a
   FIRST unit that cannot start an identifier (a digit, a combining mark);
3. any other unit becomes `a` + its decimal code (`-` `a45`, `.` `a46`, `(` `a40`, NBSP `a160`, a
   surrogate pair two codes);
4. when the result, with `ſ` read as `s`, is ASCII and its upper case is a Roslyn reserved keyword
   (`GetReservedKeywordKinds`, so `__arglist` and friends too) or `FINALIZE`, a `_` goes before it.
   Contextual keywords (`Record`, `Var`) are not prefixed, and neither are `Claß`, `ﬁxed` or `ınt`
   (JS `toUpperCase` would wrongly make them `CLASS`, `FIXED`, `INT`);
5. every Cf unit (ZWJ, soft hyphen, BOM, LRM) is deleted, after step 4.

Measured on 58 names (R557's measure, Q2 and M3, and its review's u1 and u2), identical on both
builds: all in `al-runner-transport.test.ts`. Steps 1 to 4 are al-runner's own port,
`RunnerPageInstance.EmittedIdentifier` (`AlRunner/Patches/RunnerPageInstance.cs`), of BC's
`Utilities.StringExtensions.MangleIdentifierName`; step 5 is not in that port but is what BC's
emitter does. Two AL names that map to one CLR name are refused by al-runner's compiler (AL0757) and
never reach row pairing. The AL name never reaches a row (`TestExecutor.TestAlName` reads it only for
test-runner events); upstream al-runner #5572 asks for it on the row.

A selection by the AL name selects nothing: exit 6 with an empty envelope on c5bbaf89, exit 0 with
zero rows when `--exclude-test` empties it on 43f76177. LethAL stops the session by name on either
(`AlRunnerTestNameError`) rather than reading a baseline `error`. The R123 contract probe checks the
rule once per session (fact `test-name-mangling`): one `--test Codeunit50012.` run over eleven
probe methods, one per step, whose row set must EQUAL the rule's names, both directions.

### `--test-exact NAME` (measured 2026-10-09, c5bbaf89 and 43f76177; R551)

On `v2.12.0-main.c5bbaf89`, `--test-exact NAME` selects the WHOLE qualified name, case-insensitively.
It is repeatable, it intersects `--test` (same name: that test alone; disjoint: nothing), and it exits
6 when nothing is selected. It is refused with `--server` (exit 2 at startup). On `43f76177` and
earlier it is an unknown option (exit 2, `Unknown option '--test-exact'`).

LethAL's session probe (`--output-json --test-exact Codeunit0.LethalR551NoSuchTest <empty dir>`) shows
only that a build PARSES the flag: exit 6 on an empty bundle comes from al-runner's selection audit,
not the executor. The whole-name guarantee is `--test` kept in the argv plus the refusal of any other
test's row. The R123 contract probe's argv deliberately does not carry the flag; the fields it reads
were measured identical with and without it (R551 plan review, M3). The plan
(`docs/superpowers/plans/2026-10-09-r551-test-exact-probe.md`) summarises the measurements.

### A bundle's `.al` files must all sit at one directory level (measured 2026-09-08, v2.11.0)

**al-runner does not compile a root-level `.al` together with one in a subdirectory of the same
bundle.** Two files in one package, one at the bundle root and one under `src/`, and the emit fails:

```text
flat     Helper.Codeunit.al + Tests.Codeunit.al at the root   ->  1P/0F/0E, 0 errors
nested   Helper.Codeunit.al at root, src/Tests.Codeunit.al    ->  EMIT-ZERO - 0 sources emitted
                                                                  AL0185: Codeunit 'Probe Helper' is missing
                                                                  emit-crash: Unexpected value 'None' of
                                                                  type NavTypeKind
```

Reproduced with a three-file project and the binary alone, no LethAL code involved: one `app.json`,
one helper codeunit, one test codeunit that calls it, differing ONLY in whether the test sits at the
root or one directory down. `alc` 18.0.2668733 compiles the same nested tree at 0 errors, so this is
al-runner's source discovery rather than AL.

**Why it is written down here.** It is the constraint that keeps `writeInstrumentedProject` writing
its emissions flat. The flattening looks arbitrary in the code, costs a duplicate-basename refusal a
real project can hit, and blocks the fix for issue #8, where a `controladdin` resolves its scripts
relative to the file that declares them. An attempt to remove it compiled fine offline and produced
a byte-identical manifest, then took `itest:alrunner` red on exactly this. See
`docs/superpowers/specs/2026-09-08-issue-8-instrumented-layout-precommitment.md`.

The `emit-crash` line is the same shape in both the probe and the real gate failure, so it appears
to be a downstream symptom of the missing object rather than a second fault.

**Not reported upstream at the time of writing.** It should be: the repro is three files.

Answers R93, and corrects three roadmap claims that had drifted. Every line below was produced by
running `C:/Users/SShadowS/.dotnet/tools/al-runner.exe` on this Windows machine on **2026-08-07**,
against **`al-runner v2.0.0.0`** (the NuGet release, not a local build of `main`). Earlier
measurements in R93-R101 were taken against a local Release build of upstream `main` plus PR #1657;
where the two disagree, this section is the one that describes the binary a gate would actually run.

**Re-verified against `al-runner v2.3.1.0` on 2026-08-20** and unchanged. That bump skipped 2.2
entirely (NuGet publishes no 2.2.x) and made the **parity-verified bundled mode the default**, with
`--per-suite` demoted to "Legacy per-Compilation path" and `--bundled` a deprecated no-op alias — the
kind of change that could have moved every verdict and moved none: all 17 per-mutant verdicts on
`itest:alrunner` are identical, R129's `[bc]` runtime announcement still parses, R147's platform-app
pin still parses, and R149's pinned contract re-measurement ran without refusing, so all five wire
facts below still hold under `--package-cache`.

2.3.1 ADDS surface this section does not describe and no gate exercises: `--precompile`,
`--emit-app`, `--guide`, `--print-cache-key`, `--watch`, and `--cache`/`--no-cache` for a new
AL-output cache. None is on any path LethAL uses; the cache tree it implies is [ROADMAP R168](../roadmap/R168.md).

**Re-verified against `al-runner v2.7.0.0` on 2026-08-28**, a FOUR-minor jump (2.4, 2.5, 2.6, 2.7 —
the gate had seen none of them). **All 19 per-mutant verdicts on `itest:alrunner` are identical**,
3 / 16 / 0, and R129's `[bc]` announcement still parses (`28.1.49838.50794`). But two contract
facts moved, and one of them broke the gate:

1. **`--auto-provision` is now ON BY DEFAULT** (the help cites upstream issue #2024). The flag is
   "kept for explicit scripts/back-compat", so LethAL's argv still parses and behaves, and a new
   `--no-auto-provision` turns it off. There is also now a first-class `provision [<bundle-dir>]`
   subcommand, described as "the supported way to obtain artifacts on a fresh machine". LethAL still
   does NOT use it, for the reason recorded in `provisionOnce`: it resolves the test toolkit at the
   BINARY's version rather than the project's, so the first mutant downloads one anyway. Re-checked
   on 2.7.0 and still true — `[provision] test toolkit already present at .../28.1.49838.50794/test-apps`
   while the platform apps resolve to `28.0.46665.53952`.
2. **A WARM cache prints a different sentence, and LethAL could not read it.** R147 pins the
   platform-app directory by parsing `[provision] Downloaded <N> app(s) ... to <dir>`. On a warm
   cache 2.7.0 prints instead:

   ```
   [provision] platform apps already complete at C:\Users\...\artifacts\28.0.46665.53952\platform-apps.
   ```

   **This was a LethAL defect, not an al-runner regression**, and the version bump only exposed it:
   the pin could be established ONLY on a run that actually downloaded, so R147's optimisation
   switched itself off exactly when the cache was healthy. The refusal message had named the
   possibility all along ("the cache was already complete and the runner said nothing") and nothing
   ever acted on it. Fixed and red-checked; the gate now prints
   `platform apps pinned at: ...` on a warm cache. Two sibling sentences in the SAME output are the
   traps the parser must not fall into, and both are pinned by test:
   `[provision] BC <build> engine artifacts already complete at <dir>.` (same phrasing, the ENGINE
   directory) and `[provision] test toolkit already present at <dir>/test-apps.`

**Re-verified against `al-runner v2.10.0.0` on 2026-09-03**, prompted by al-runner's author reading
LethAL's docs and finding claims that were no longer true. The claims that had gone stale were
user-facing prose, not code: `README.md`, the EMEA runbook and the agent guide all still said
"its `asserterror` never fails a test", a v1 finding (R7) that v2 fixed and that
`runAlRunnerCanary` has reported `defect-not-reproduced` on since 2.0.0.0. The canary on 2.10.0.0:
`asserterror` and `tableGlobalVar` both `defect-not-reproduced`, `transactionRollback` still
`defect-confirmed` (the `Codeunit.Run` residual in the table under §"al-runner v2" of
`al-runner-backend.ts`). `itest:alrunner` is UNCHANGED at 3 / 16 / 0, all 19 per-mutant verdicts
identical. Two flag-table rows above also moved, and are marked inline: `--test-timeout` is a flag
again, and `--isolation method` now aliases `test` rather than `codeunit`. Neither touches LethAL's
argv (`--isolation test` by name, the budget through the env var), so no code changed.

**On a warm cache 2.10.0.0 prints NO provisioning sentence at all** (measured 2026-09-02, R200):
neither `Downloaded <N> app(s) ... to <dir>` nor `platform apps already complete at <dir>.`. Only
the `[bc] selected BC <build> (<artifact dir>)` line names a directory, and R200 derives
`<artifact dir>/platform-apps` from it.

**Measured against `al-runner v2.11.0` on 2026-09-26 (R235), and R200's derivation is wrong there.**
The backend's one-time provisioning call, reproduced with its exact argv on the user's warm cache,
again prints no `[provision]` line. Non-verbose stderr, verbatim apart from the long `[bc] warning`
and `[expectations]` lines:

```
[bc] selected BC 28.1.49838.54487 (C:\Users\SShadowS\.local/share/al-runner/artifacts\28.1.49838.54487)
[bc] warning: the shipped 28.1 engine variant was built against 28.1.49838.54368, not the selected 28.1.49838.54487 - ...
al-runner - running 1 bundle(s)
[1/1] U:\Git\LethAL\fixtures\sandbox-tests - 1 suites
   0P/0F/0E across 0 tests, 0 suite errors (1.0s)
```

`<selected>\platform-apps` does NOT exist: the selected build `28.1.49838.54487` holds the engine
and `test-apps` only. 2.11.0 takes the platform apps from the engine VARIANT's build
(`28.1.49838.54368`) and names that directory only in verbose output. The same argv with
`AL_RUNNER_VERBOSE=1` set (the help documents it as "Same as --verbose") adds, verbatim:

```
[provision] BC 28.1.49838.54487 engine artifacts already complete at C:\Users\SShadowS\.local/share/al-runner/artifacts\28.1.49838.54487.
[bc] selected BC 28.1.49838.54487 (C:\Users\SShadowS\.local/share/al-runner/artifacts\28.1.49838.54487)
  package caches (requested): 2 dir(s)
  package caches (final search set): 2 dir(s)
    [pkg-cache] C:\Users\SShadowS\.local/share/al-runner/artifacts\28.1.49838.54487\test-apps
    [pkg-cache] C:\Users\SShadowS\.local/share/al-runner/artifacts\28.1.49838.54368\platform-apps
```

Note the MIXED separators. Stdout stays the clean JSON envelope under `AL_RUNNER_VERBOSE=1`.
`provisionOnce` now sets that variable (the provisioning call only, never a mutant run) and the
parser reads the `[pkg-cache] <dir>` line ending in `platform-apps` before falling back to R200.

**A `[pkg-cache]` line is a SEARCH-set fact, not a resolution fact.** The runner prints it under
`package caches (final search set)`: it lists directories searched for `.app` dependencies and says
nothing about which `.app` won. What was measured is that this directory works for this fixture on
this cache (the fixture's two tests pass both with `--auto-provision` and with only
`--package-cache ...\28.1.49838.54368\platform-apps`). It is NOT shown that pinning it leaves
resolution, or verdicts, unchanged for a project with other package caches, and R147's "a wrong pin
can only error" was measured for a directory that does not exist, not one that exists and holds a
mismatched build. The verdict evidence for R235 is `itest:alrunner`'s per-mutant equality only.

Cold, on a scratch `AL_RUNNER_ARTIFACTS_ROOT` seeded with the `54368` engine only, the old
`Downloaded` sentence is unchanged in form and still parses; with `AL_RUNNER_VERBOSE=1` the
`[pkg-cache]` line names the same directory:

```
[provision] Downloaded 6 app(s) (116 MB total) to ...\scratchpad\artroot\28.1.49838.55191\platform-apps
  package caches (final search set): 1 dir(s)
    [pkg-cache] ...\scratchpad\artroot\28.1.49838.55191\platform-apps
```

A TRULY empty cache fails on 2.11.0 before any platform-app step, exit 2, because the CDN's latest
28.x (`28.5.54151.55147`) has no shipped engine variant:

```
BC version selection failed: no shipped engine variant supports BC 28.5.54151.55147 (major 28). Available variants: 27.0.38460.53934, 27.3.44313.53909, 27.5.46862.53931, 28.0.46665.54371, 28.1.49838.54368, 28.2.50931.54349, 28.3.52162.54374, 28.4.53241.54387. Select a cached BC version this install ships an engine for (--bc-version), or update al-runner.
```

That is filed as R241, not fixed by R235.

**Measured against `al-runner v2.12.0` on 2026-09-29 (R338): `[bc] selected` is verbose-only.**
On a default one-shot run (the mutant argv, `--output-json`, no `AL_RUNNER_VERBOSE`) stderr carries
neither `[bc] selected BC <build> (<dir>)` nor `[bc] ... selecting BC <build>`, so R129 recorded no
`bcBuild` and `itest:alrunner` failed with every verdict unchanged. The same stderr still names the
selected build twice, and `parseAlRunnerBcBuild` now reads both after `selected`:

```
[bc] warning: the shipped 28.1 engine variant was built against 28.1.49838.55333, not the selected 28.1.49838.54487 - ...
al-runner 0.0.0-main · BC 28.1.49838.54487 · 2 apps
```

The warning prints only when the engine variant's build differs from the selected one; the banner
(which on 2.11.0 read `al-runner - running 1 bundle(s)` and named no build) prints on every run.
With `AL_RUNNER_VERBOSE=1`, 2.12.0 prints `[bc] selected` again plus two new lines,
`[bc] no --bc-version given - selecting BC <build>, the newest version this install ships an engine
for ...` and `[bc] selecting engine variant <variant> for BC <build> (...) - re-execing.`; the second
is pinned by test as NOT an announcement. The daemon (`--server`) still prints `[bc] selected` on its
stderr without verbose. LethAL does NOT request verbose on mutant calls: it adds about a hundred
lines per invocation, and the daemon keeps only a bounded stderr tail. The R147 pin is unaffected:
the provisioning call is already verbose (R235) and still gets its `[pkg-cache] ...\platform-apps`
line. `itest:alrunner` on 2.12.0: PASS, 3 / 12 / 4 on all four legs, identical per mutant, pin
engaged on both one-shot legs, and both R321 symbol sets 5 / 8 / 0 on every leg.

### Multi-object coverage frame: fixed upstream, checked per session by a probe (R407, 2026-10-09)

**On v2.12.0-main.c39ad5de** a file declaring two objects was reported in a mixed frame (R383): with
a source project of the same app id beside the test app, al-runner labelled coverage with the SOURCE
path and reported every object after the first at (previous object's end in the SOURCE) + (distance
in the INSTRUMENTED text). **Upstream #5249 (merged 2026-10-02) fixed it.** Measured on
v2.12.0-main.43f76177 and c5bbaf89, one-shot and `--server`, in the layout that broke: every object
in the instrumented frame, labelled with the bundle path (`inst/active/...`, cwd-relative on
one-shot, absolute on the daemon); the same-id rows equal the fresh-app-id control row for row.

LethAL does not trust a build list for this. When a project holds a multi-object file and coverage is
`"al-runner"`, the CLI guard runs `probeAlRunnerCoverageFrame` once, on the session's transport: a
scratch layout with a source sibling (`src/`), the bundle (`inst/active/`) and a batch sibling
(`inst/batch-1/`), all one app id, and a pair file whose first object is a table with a trigger and
whose second is a codeunit, longer in the bundle than in the source. Admitted only when the probe
test passes, every label for the pair file is inside `inst/active/`, the table has no hit, and the
codeunit's hit lines equal the measured set (45, 46, 47 on 43f76177, both transports;
`packages/runner/tests/fixtures/r407-frame-probe/`). Anything else is a named refusal and the run
falls back to coverage `"none"`.

Measured with the production probe from the repo root: 43f76177 admitted on both transports;
c39ad5de (built from source) refused on both, labelled `src/...` with the codeunit 12 lines early,
inside the table. On c39ad5de a same-id BATCH sibling alone is also discovered and used as the label
(with `src/` deleted: label `inst/batch-1/...`, lines right), so only the label check catches that
case; with both siblings deleted c39ad5de is admitted. Cost on 43f76177 (warm caches): one-shot
about 2.7 s plus a 2 s provisioning call for the pin; `--server` about 7 s (daemon start, one
`runTests`, one `--version`). The daemon prints only `[bc] selected BC <build>`, never its own
version, so the server probe reads `--version` for the build banner its warning line quotes.

### It runs on Windows

R98 recorded that upstream `main` P/Invoked `libc`'s `mprotect` and died before any test ran. On the
released 2.0.0.0 that is gone: `--version` exits 0 with `al-runner v2.0.0.0`, and
`fixtures/sandbox-app` + `fixtures/sandbox-tests` run to 2 pass / 0 fail / 0 error, exit 0. Nothing
in R93 is blocked on the platform any more.

### The flags

| what we need | v1 | v2 (measured) |
| --- | --- | --- |
| pick one test | `--run <method>` | `--test PATTERN` (alias `--filter`) — substring of the QUALIFIED name, case-insensitive |
| the project | positional | positional, repeatable; multiple bundle dirs run sequentially and aggregate |
| symbol/package resolution | `--packages DIR` | `--package-cache PATH`, repeatable |
| dependency stubs | `--stubs DIR` | **gone** — listed under NOT YET IMPLEMENTED and not accepted as a flag |
| per-test budget | `--test-timeout <s>` | the env var `AL_RUNNER_TEST_TIMEOUT_SEC` — and it IS honoured (set to 15, measured a 15.027 s test). On 2.0.0.0 there was **no flag**; **2.10.0.0 accepts `--test-timeout SECONDS` again** ("v1 carryover", takes precedence over the env var), measured by argv acceptance. LethAL still sets the env var |
| per-test reset | `--test-isolation method` | `--isolation test`. On 2.0.0.0 **`method` was accepted only as a v1 alias for `codeunit`**, the weaker mode, silently. **2.10.0.0's help says `method` is now the alias for `test`** ("v1's per-method reset"). LethAL sends `test` by name either way |
| machine output | `--output-json` | `--output-json`, same envelope |

An unrecognised flag prints `Unknown option '--run'. Run with --help for the supported flags.` to
stderr and exits **2**.

### stdout is banner + JSON, so `JSON.parse(stdout)` throws

`--output-json` writes a progress banner to **stdout** ahead of the JSON — `[r2r] re-execing…`,
`[bc] …selecting BC 28.1.49838.50794…`, `al-runner - running 2 bundle(s)`, a `[1/2] <dir> - 1 suites`
line per bundle. The JSON object then starts at a line that is exactly `{` at column 0 and runs to
the end. Upstream tracks this as #1649. Any parser must locate that block; a naive first-`{` scan
meets a brace inside a banner line.

### The result envelope

Test names are QUALIFIED — `Codeunit79601.FailsLoudly` — and `--test Codeunit79601.PassesQuietly`
selects exactly that one test, so the qualified name works as both filter and lookup key.

| case | `status` | `message` | process exit |
| --- | --- | --- | --- |
| pass | `pass` | absent | 0 |
| assertion failure | `fail` | `NavNCLDialogException: <the Error() text>` | 1 |
| runner-enforced timeout | **`error`** | **`TIMEOUT after 15s`** | 1 |
| project does not compile | — (no `tests`) | `compilationErrors[]` in the JSON, AL diagnostics on stderr | 3 |
| bundle could not execute | — | — | 2 |

`stackTrace` accompanies `message` on any non-pass, `;`-free and CRLF-separated, e.g.
`"Probe Logic"(CodeUnit 79600).Spin line 6 - Probe App by LethAL version 1.0.0.0`.

The timeout row is R94: v1 said `status: "fail"` with `Test exceeded <n>s timeout`, so a matcher
keyed on `fail` misses v2's `error` and a merely-hung mutant is recorded **killed**.

The exit-code rows are R95: v1's 2 meant out-of-scope, v2's 2 means the bundle could not EXECUTE,
and a decode that maps 2 to "skip" turns a process-level failure into a mutant with no verdict and
no error.

### `--bc-version` — R101(a) has drifted

R101 states the runner picks "the latest artifact present in the cache" and does not print the
selection, and concludes a verdict gate cannot accept that. Measured on 2.0.0.0 the default is
neither silent nor latest-wins: it prints
`[bc] no --bc-version given - selecting BC 28.1.49838.50794, the exact build this binary was compiled against.`
Pinning it is still worth doing — a run should not depend on which binary built it — but it is a
preference, not the correctness hole R101 describes.

### 2.0.1 shipped the same day, and moved the timeout wording BACK

Re-measured a few hours later against **al-runner v2.0.1.0**, which published while the adapter was
being written. Unchanged: the flags, the qualified names, the exit codes (unknown flag 2, failing
test 1, compile failure 3), and `AL_RUNNER_TEST_TIMEOUT_SEC`. Changed:

| | 2.0.0.0 | 2.0.1.0 |
| --- | --- | --- |
| timeout `message` | `TIMEOUT after 15s` | `Test exceeded 12s timeout.` (v1's wording, returned) |
| timeout `status` | `error` | `error` (unchanged) |
| `--output-json` stdout | banner, then JSON | JSON at line 1 — the banner MOVED to stderr, it did not vanish |

The banner row is worth stating precisely, because "no banner on stdout" and "no banner" are
different facts and only the first is true: on 2.0.1.0 every banner line (`[r2r]`, `[bc] selected
BC …`, `al-runner - running N bundle(s)`, the per-bundle lines) is on **stderr**, and stdout is pure
JSON from line 1. Verified by capturing the two streams separately: 4 banner markers on stderr, 0 on
stdout. So a caller that merges the streams still meets the 2.0.0.0 shape, and only a caller that
reads stdout alone sees the clean one.

That is the whole argument for R123 in one row. A decode keyed on the timeout literal would have
turned every hung mutant into a KILL, silently, within hours of being written — which is why the
shipped rule classifies POSITIVELY and treats an unrecognised `status: "error"` as not-measured
rather than as a failure. The binary is a globally-installed dotnet tool that
`dotnet tool update` moves under a gate between runs, so `itest:alrunner` now stamps the version it
ran against.

### A compile failure is NOT exit 3 in the shape a real run meets

Measured 2026-08-07 on 2.0.1.0, and this corrects what the exit-code table above implies. Exit 3 is
what an invocation where **every** bundle fails to compile answers with. A real LethAL run is not
that shape: it has an instrumented TARGET that fails to compile beside a test bundle that compiles
fine. That answers with **exit 1 and completely EMPTY stdout** — no JSON envelope at all.

Exit 1 is inside the range the decode reads verdicts from. The only thing between that and a batch
of false SURVIVORS is `parseAlRunnerPayload` refusing an unreadable envelope instead of returning
`[]`. R123's contract probe therefore measures the PROPERTY — "a compile failure must not yield a
readable envelope naming the requested test" — rather than pinning either exit code, because the
first draft pinned exit 3 and was measuring a case that never happens.

### A test timeout IS exit 3 (R518)

Measured 2026-10-08 on `2.12.0-main.43f76177` (`/coord/handoff/R-518/measure.md`), one-shot, with
LethAL's own argv. A test that hits its in-run stop exits **3**: the bundle RAN, and al-runner
counts a watchdog abort as a suite error (#2415, #2762). The envelope keeps the row
(`status: "error"`, `Test exceeded <N>s timeout.`) and adds
`suiteErrors: [{ file, errors: ["tests: TEST-TIMEOUT-ABORT: <Display> (<cu>).<m>: watchdog timeout aborted the run — ..."] }]`,
with no `compilationErrors` and no `executionErrors`. A TEST-app compile error also exits 3, but
with `compilationErrors`, `tests: []` and no `suiteErrors`; a TARGET compile error is still exit 1
with empty stdout (above). The two exit-3 shapes are told apart on the envelope alone:
`timeoutAbortTests` in `al-runner-transport.ts` reads an exit 3 as results only when every suite
error's marker is exactly `TEST-TIMEOUT-ABORT` and names a row that did not pass or fail. R123's
`timeout-exit-readable` fact checks this shape on the probe's own hang run, in the CLI's
pre-session probe and, inside a session, wherever the session pins the platform-app directory (the
one-shot runs).

### Rows that are not a verdict about the mutant (R534)

Measured 2026-10-09 on `2.12.0-main.43f76177` (`/coord/handoff/R-534/measure.md`), both transports,
and read from its source at 43f7617. Each row is an ANSWER: al-runner ran the test and reported.

| Shape | One-shot exit / row | `--server` row | LethAL since R534 |
|---|---|---|---|
| Hang in the test codeunit's `OnRun` | 3, `error`, `The test codeunit's OnRun trigger exceeded the {N}s timeout, so none of its test methods ran.`, a TEST-TIMEOUT-ABORT line naming the test | `error`, same message, `errorKind: "timeout"` | `timeout` in the OnRun, confirmed unmutated on the confirm's WALL clock (no pass row reports the OnRun's time: 66 ms body beside a 4 s OnRun) |
| Unexecuted UI handler | 1, `error`, `The following UI handlers were not executed: <h>` | same, `errorKind: "runtime"` | `error`, cause `runner-test-error`, not re-sent |
| `OnRun` throws | 1, `error`, `The test codeunit's OnRun trigger failed, so none of its test methods ran (as in BC): <Type>: <msg>` | same, `errorKind: "setup"` | `runner-test-error`, or `runner-refused` when `<msg>` is a refusal |
| Out-of-scope refusal in a test BODY | 1, **`fail`**, `<Type>: out-of-scope: <api> — ...` (measured with `RunnerOutOfScopeException`; other types, such as `NavNCLDialogException` and `InvalidOperationException`, read from source, not measured) | same, `errorKind: "runtime"` | `error`, cause `runner-refused`, never a kill |
| `--server`, a test after a hung one | - | no row | `runner-test-error` (presumed after the hang, not measured) |

`errorKind` is on the `--server` wire only; the one-shot row has no such field. The OnRun runs
under the same `TestTimeout()` as a test body, so `N` is the same stop. Before R534 every one of
these rows except the body refusal was re-sent and then aborted the whole session under spec §11;
the body refusal was scored a kill.

### Passing the same bundle dir twice CRASHES the runner

Also measured 2026-08-07 on 2.0.1.0, found while writing that probe. Two positional bundle dirs with
the same BASENAME die with an unhandled exception rather than a named failure:

```
Unhandled exception. System.ArgumentException: An item with the same key has already been added. Key: broken3
   at System.Linq.Enumerable.ToDictionary[...]
   at AlRunner.Reporter.SerializeJsonOutput(IReadOnlyList`1 buckets, Int32 exitCode) in AlRunner/Reporter.cs:line 180
```

Exit 127 direct, and 82 when the process is reaped differently. Nothing LethAL does sends duplicate
dirs, so this costs us nothing operationally — it is filed as R124 because it is a crash against
upstream's own loud-failure rule, which is one of the three things R93's adapt-first policy says IS
worth reporting.

### An aborted spawn RESOLVES, it does not reject

Measured 2026-08-07 with this repo's own `defaultSpawn` (Bun.spawn under the hood), aborting a
500 ms controller against a child that sleeps 20 s: the call **resolved after 512 ms with
`exitCode: 143`** (128 + SIGTERM), `signal.aborted === true`, and the partial stdout the child had
already written. It did not throw.

Recorded here because it is not al-runner behaviour at all, and it still broke an al-runner check:
R123's probe first bounded each invocation by aborting a controller and catching a rejection, so the
deadline branch was dead code and a killed process reached the facts as an ordinary answer. The
`unknown-flag-rejected` fact tested only "non-zero exit", so a probe that TIMED OUT scored a match —
"the runner rejected our flag", concluded from a process that never answered. Anything bounding a
spawn must RACE it, the way `OneShotTransport.send` does, rather than wait for a throw.

### What this does NOT establish

- **Not stability.** Two of the shapes above changed between two point releases hours apart. Every
  literal in this section is a "today" value, and the reason R123 wants them measured per session
  rather than written into a decode.
- **Not the server protocol.** Everything above is CLI mode. The server protocol is measured in its
  own section below, added 2026-08-08.
- **Not a real project.** The fixture resolves zero dependencies, so it never exercises v2's hard
  artifact prerequisite or its rejection of a symbols-only `.alpackages` — that is R100, and the
  fixture gates are structurally blind to it.
- **Not the verdicts.** Whether v2 reproduces the frozen 3 killed / 13 survived / 0 no-coverage
  per-mutant is the gate's job, not this section's.

### `--server` takes preprocessor symbols only at start (measured 2026-09-28, v2.11.0)

Scratch evidence, R319: hand-written repro, local, no BC container. The probe is `$S/wire-probe.ts`
(`$S` is the R319 scratch directory), driving al-runner directly with no LethAL involved. The repro
app has one procedure whose value is 1 under `CLEAN27` and 2 otherwise; the one test asserts 1 with
no `#if` of its own, so the test passes only in the `CLEAN27` build.

| mode | result | build measured |
| --- | --- | --- |
| one-shot, no symbols | 0 passed, 1 failed | no-symbol |
| one-shot, `--define CLEAN27` | 1 passed | `CLEAN27` |
| `--server`, no symbols | 0 passed, 1 failed | no-symbol |
| `--server --define CLEAN27` (at daemon start) | 1 passed | `CLEAN27` |
| `--server --preprocessor-symbols CLEAN27` (at daemon start) | 1 passed | `CLEAN27` |
| `--server`, request field `"preprocessorSymbols": ["CLEAN27"]` | 0 passed, 1 failed, no error | no-symbol |
| `--server`, request field `"defines": ["CLEAN27"]` | 0 passed, 1 failed, no error | no-symbol |

So the server reads symbols only as start-time CLI flags, fixed for the life of the daemon. A
symbols field sent in the `runTests` request is silently ignored: no error, no acknowledgement, the
daemon just keeps running whichever build it was started with. LethAL's fix (R319) starts the
daemon with one `--define` per symbol, the same list the one-shot argv already sent.

## al-runner 2.1.0.0 server mode — measured, and it is a different protocol now

> **Retired 2026-10-22 (R654).** History: a .NET al-runner build. LethAL's v2 server transport was
> deleted in R654 S3.

Answers R97. Every line below came from driving `al-runner --server` directly over stdin/stdout on
this Windows machine on **2026-08-08**, against **al-runner v2.1.0.0**, with
`fixtures/sandbox-app` as the source bundle and `fixtures/sandbox-tests` as the test bundle.

### The defect R97 was filed for is FIXED

R97 recorded, against 2.0.0.0, that `runTests` used `SourcePaths[0]` only, so a request carrying
`[sourceDir, testDir]` never ran the test bundle and answered
`{"tests":[],"passed":0,...,"exitCode":0}` — green and empty. On 2.1.0.0 the same request runs both
bundles:

```
request:  {"command":"runTests","sourcePaths":["…/fixtures/sandbox-app","…/fixtures/sandbox-tests"]}
line 1:   {"type":"test","name":"Codeunit79100.ClampPercentRuns","status":"pass","durationMs":24}
line 2:   {"type":"test","name":"Codeunit79100.OverBudgetDetected","status":"pass","durationMs":3}
line 3:   {"type":"summary","exitCode":0,"passed":2,"failed":0,"errors":0,"total":2,"cached":true,"protocolVersion":2}
```

Order still matters, and the order LethAL sent is the correct one. Reversed
(`[testDir, sourceDir]`), the test RUNS but fails: `Codeunit 79000 is not present in the test
assembly or any loaded dependency`. So the earlier bundle is built as an implementation package and
the later one supplies the tests, which is exactly the `[sourceDir, testDir]` shape `ServerTransport`
was sending.

### The response is streaming NDJSON, not one envelope

This is the part that matters more than the fix. 2.1.0.0 answers one `{"type":"test",…}` line per
test and then one `{"type":"summary",…,"protocolVersion":2}` line. The transport this repo carried
read **one** line per request and looked for a `tests` array. Against this binary it would have
found none on the first per-test line and returned an empty list — the silently-empty confirmation
that is this project's signature bug, relocated from upstream into our own decoder.

`{"ready":true}` on start and `{"error":"Unknown command: bogusCommand"}` for an unknown command are
unchanged.

### There is NO per-test selection

Measured by sending the request with each plausible field name in turn against one warm server.
All six were **ignored**: every request ran the whole suite and returned `total: 2`.

| field sent | tests run |
| --- | --- |
| *(none)* | both |
| `testFilter` | both |
| `filter` | both |
| `test` | both |
| `tests` (array) | both |
| `testName` | both |
| `pattern` | both |

Guessed field names cannot prove a capability is absent, but they are what a caller has; the CLI's
`--test <qualified>` has no counterpart anyone can reach over this protocol today.

### What that costs, and why serverMode stays refused

`ExecutionBackend.run()` is called once per TEST. With no per-test selection the server executes T
tests on each of those T calls, so one mutant costs T² test executions where the CLI's `--test`
filter costs T. Warm-process speed is real — the same request took 6,980 ms cold and 1,011 ms warm
here — but it does not pay for a quadratic. `AlRunnerBackend` therefore still throws on
`serverMode: true`, with a message that now states these reasons rather than the fixed upstream one,
and the transport that decoded the old envelope is deleted rather than repaired.

Server mode becomes worth revisiting when the backend can make ONE call per MUTANT instead of one
per test — a single whole-suite response already carries every verdict that mutant needs. Filed as
R126.

### What this does NOT establish

- **Not isolation.** The CLI sends `--isolation test`; nothing was measured about whether the server
  protocol accepts or honours an isolation setting, and running a whole suite in one warm process is
  not obviously the same semantics as one process per test.
- **Not provisioning.** `--server`'s usage line takes only `--package-cache` and `--cache`, so it has
  no `--auto-provision`. These runs succeeded because the 28.1.49838.50794 artifacts were already
  cached from R125's work; a cold machine is untested and would likely refuse the way R125 records.
- **Not stability.** Same caveat as CLI mode: `protocolVersion: 2` is a today value.

---

## al-runner 2.1.2.0 server mode — a resident server answers with the FIRST bundle it compiled

> **Retired 2026-10-22 (R654).** History: a .NET al-runner build. LethAL's v2 server transport was
> deleted in R654 S3.

Answers R126, and it is not the answer that row expected. Measured **2026-08-14** against
**al-runner v2.1.2.0** by driving `--server` over stdin/stdout, with `fixtures/sandbox-app` +
`fixtures/sandbox-tests` copied into a scratch dir. Full reproduction in
`scripts/r126-server-probe/`.

R126 asks whether the backend could make ONE call per MUTANT. LethAL activates a mutant by REWRITING
`MutationSelector.Codeunit.al` in the source dir, so that design needs a resident server to act on a
source change between requests. **It does not.**

| step | source at the time | verdict returned |
| --- | --- | --- |
| request 1, fresh server | original | `OverBudgetDetected` **pass** (correct) |
| request 2, same server | `IsOverBudget` changed `>` to `>=` | **pass** — WRONG, the test asserts against it |
| request 3, same server | restored | pass |
| fresh server, first request | already mutated | **fail** (correct) |
| same fresh server, next request | restored | **fail** — WRONG, stale in the other direction |
| the CLI, same mutated source | mutated | **fail** (correct) |

Symmetric, and the fresh-server control is what makes it a finding rather than a fixture accident:
every server is correct on its FIRST answer and frozen after it, while the CLI is correct every time
on the same files.

**It is not the AL-output cache.** One stale answer arrived with
`"cached": false, "changedFiles": ["SandboxLogic.Codeunit.al"]` — the server detected the edit, said
it was not serving from cache, and still executed the loaded assembly. A fresh server reporting
`"cached": true` answered correctly.

**No request field reaches it.** Eight guessed field names were ignored silently, the same method
R97 used for the missing test filter: `isolation`, `testIsolation`, `isolationMode`, `noCache`,
`reload`, `forceRebuild`, `rebuild`, `invalidate`.

### What it would have been worth

| path | wall clock |
| --- | --- |
| CLI, whole suite, AL-output cache MISS | 26.1 s |
| CLI, whole suite, cache hit | 13.2 s |
| CLI, `--test <one test>`, cache hit | 13.2 s |
| server, first request after start | 4.7-6.3 s |
| server, warm requests after that | 0.42-1.14 s |

One test costs the same as the whole suite on the CLI: the fixed process + dependency load dominates
entirely. Removing that per call is a real prize, which is why the refusal is recorded with numbers
rather than as a shrug.

### What this does NOT establish

- **Not a claim about the VS Code extension**, this protocol's documented consumer. An editor that
  reloads on save may never meet this. The finding is about a caller that changes sources BETWEEN
  requests to one resident server — which is exactly what per-mutant activation is.
- **Not isolation semantics.** Still unmeasured, and moot for R126 until a resident server
  recompiles at all.
- **Not stability.** al-runner ships several times a day; every number here is today's, against
  2.1.2.0.

---

---

## R136 arm C -- does `Delete(true)` work with no preceding `Get`/`Find`? **Yes**

`scripts/r136-armc-probe/`. Measured 2026-08-13 against **Cronus283** (the same container
`fixtures/sandbox-data`/`fixtures/sandbox-data-tests` target), via the `bc-dev` MCP tool's
`bcdev_test_run` and `bcdev_test_orchestrate` -- the standard BC dev-endpoint test runner, not
LethAL's own fenced `RunMutant` path, because the question has nothing to do with mutant execution
or sessions.

`fixtures/sandbox-data/src/DataFlagOps.Codeunit.al`'s arm C (`DeleteWithTrigger`, committed in
`fd4d21c`) sets a record variable's primary key field and calls `Delete(true)` directly, never
`Get`/`Find`ing it first -- the row was seeded separately, by the covering test. Whether that
actually locates and deletes the right row, and runs `OnDelete`, was reasoned about rather than
measured when the arm was written. A wrong answer would not merely mislabel one mutant: it would
make the arm's own BASELINE call raise, surfacing as a second baseline test failure against a gate
that asserts exactly one permitted failure by name.

| test | shape | result |
|---|---|---|
| `DeleteWithoutGetRunsOnDelete` | seed a row through one record variable, then `Delete(true)` on a SEPARATE, never-`Get`/`Find`'d variable with only its primary key assigned | **succeeds** -- the row is deleted, `OnDelete` runs, the tombstone appears, no runtime error |

Ran 3x via `bcdev_test_orchestrate`: classified `stableFailed` (i.e. stably reproduces the same PASS
message every time), 0 flaky, 0 inconsistent.

**Settles**: arm C's committed shape needs no change; the mechanism its predicted `killed` verdict
depends on is not undermined by an unrelated platform artifact. **Does not establish**: the same
holds for tables with more complex keys, `SIFT` fields, or non-clustered primary keys -- only the
single-`Code[20]`-primary-key shape `Data Trigger Probe` actually uses. Full detail, reproduction
steps and the raw result in `scripts/r136-armc-probe/README.md`.

---

## `Record.Init()` does not reset a primary key already used for a prior `Insert()` on the same variable

General BC platform behaviour, not specific to any one fixture arm. `scripts/r136-armk-count-probe/`.
Measured 2026-08-13 against **Cronus283**, via the `bc-dev` MCP tool's `bcdev_test_run` and
`bcdev_test_orchestrate`.

**The finding**: insert a row through a Record variable, setting its primary key by hand
(`Rec."No." := 'MANUAL1'; Rec.Insert(false);`), then call `Rec.Init();` again on that SAME
variable, then read the key back. `"No."` still reads `'MANUAL1'`, not blank. `Clear(Rec)`, by
contrast, correctly resets it to `''`. So a loop that reuses one Record variable across several
inserts -- `for i := 1 to N do begin Rec.Init(); Rec.Insert(true); end;` -- cannot rely on `Init()`
alone to blank a primary key an earlier iteration's trigger assigned; the field carries over.

**Why this took three wrong turns to find.** The leading hypothesis was that `Count()`, called
inside `OnInsert` to compute the next key (`'KEY-' + Format(Count() + 1)`), returns a stale
pre-insert count on the second of two back-to-back inserts in one uncommitted transaction. Three
completely different counting mechanisms were substituted in an isolated probe -- `Count()`
itself, a table-level `var` incremented inside `OnInsert`, and a `SingleInstance` codeunit counter
whose in-memory state `Init()` cannot touch by construction -- and all three failed IDENTICALLY
with the same duplicate key. Three unrelated mechanisms failing the same way is what ruled out the
counter as the variable and pointed at the loop's own `Init()` call instead.

| test | shape | result |
|---|---|---|
| `CheckNoAfterReInit` | Insert a row with a hand-set key, `Init()` the same variable again, read the key back | `"No." = 'MANUAL1'` -- unchanged, not blank |
| `CheckNoAfterReClear` | Same, but `Clear(Rec)` instead of the second `Init()` | `"No." = ''` -- correctly blank |

**Settles**: this is why `fixtures/sandbox-data/src/DataFlagOps.Codeunit.al`'s arm K
(`InsertTwiceWithKeyTrigger`, target `table 79331 "Data Key Probe"`) failed at BASELINE on
unmutated code -- not a `Count()` staleness bug. The fix landed there is an explicit
`KeyProbe."No." := '';` immediately after `Init()`, which costs zero new mutation sites (a plain
assignment is claimed by no registered operator in this product) and re-keys only the one
`empty-block` mutant on the loop's block (any edit to that span changes its shape regardless of
whether the new statement is itself claimable) -- `Init()`'s and `Insert(true)`'s own mutants keep
their original identities. A `Clear(KeyProbe)`-instead-of-`Init()` alternative also works but was
rejected as strictly more expensive: it additionally re-keys the `void-method-call` mutant on that
call by changing its arity.

**Does not establish**: whether this is documented Microsoft platform behaviour or an internal
implementation detail (not investigated -- the probe only needed to know THAT it happens), or
whether it holds for composite primary keys or for inserts made through an indirection layer like
`Codeunit.Run`. Only the single-`Code[20]`-key, same-procedure-loop shape arm K actually uses was
measured. Full round-by-round investigation, including the three failed counting mechanisms, in
`scripts/r136-armk-count-probe/README.md`.

## First per-operator kill rates on REAL code, one codeunit, one PR suite (2026-09-02)

The Support session's run of PR 53470 on DO 29 (four files, dominated by one 1,200-line matcher
codeunit; 407 tests of the PR's own suite; hosted DemoPortal sandbox; 741 deployed mutants, read
from the run's store after 660 were scored). This is the first table of its kind: every earlier
kill-rate figure in this repository is from a fixture written to be killed. **One codeunit, one
suite, survivors unclassified** (no reader has marked equivalents), so a low rate here is "this
suite does not assert on what this operator changes", not "this operator is weak".

| operator | killed | survived | no-coverage | kill rate |
| --- | ---: | ---: | ---: | ---: |
| negate-guard | 30 | 4 | 1 | 88% |
| remove-not | 25 | 5 | 2 | 83% |
| negate-conditional | 34 | 8 | 4 | 81% |
| empty-block | 65 | 21 | 5 | 76% |
| return-value | 42 | 17 | 11 | 71% |
| remove-assignment | 66 | 32 | 6 | 67% |
| conditional-boundary | 14 | 8 | 0 | 64% |
| swap-call-arguments | 18 | 10 | 4 | 64% |
| shift-integer | 10 | 7 | 3 | 59% |
| void-method-call | 47 | 50 | 1 | 48% |
| flip-boolean-literal | 25 | 27 | 6 | 48% |
| swap-additive | 3 | 5 | 1 | 38% |
| loop-truncate | 2 | 5 | 0 | 29% |
| remove-setrange | 3 | 9 | 3 | 25% |
| toggle-blank-string | 2 | 11 | 0 | 15% |
| loop-skip, flip-filter-literal, swap-find-direction, swap-modify-flag | 3 | 4 | 1 | too few |

Thirteen further mutants are `error`: the stranded set of [[R193]] (8 `remove-assignment`, 4
`flip-boolean-literal`, 1 `empty-block`), from two loop-exit hangs ([[R196]]) and one socket drop
([[R194]]).

**What the table is good for.** [[R013]]'s admission rule counts marginal SITES on a reference
corpus and says nothing about kill rates, because none had been measured on real code. This is the
first calibration point for the other half of the question, which operators produce mutants a real
suite tends to catch. `void-method-call`'s 50 survivors and `toggle-blank-string`'s 11 of 13 are
where a reader-marked equivalent census ([[R172]]) would earn the most.

**Cost shape from the same store.** Kills: 296 mutants, 3,068 calls, 5.3 s each on average.
Survivors: 196 mutants, 6,895 calls, 17 s each. The killing test was first in the order tried for
48% of kills and at position 9.4 on average ([[R197]]); a call averaged 0.46 s on the sandbox
against 0.11 s on a container ([[R198]]).

## The hang-capable classifier's claim rate on two real corpora, and the eight recovered (2026-09-06)

[[R196]]'s halt (design §3.4, `docs/superpowers/specs/2026-09-06-r196-hang-capable-design.md`):
measure `classifyHangCapable`'s claim rate before any code ships, and report the declined-unresolved
rate beside it. `scripts/census-hang-capable.ts`, task 3 of the plan.

| corpus | files | assignments | tagged | tagged rate | sites inside a loop | declined unresolved | declined rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `U:/Git/do-rel2/Cloud` | 554 | 6,850 | 81 | 1.18% | 580 | 79 | 13.62% |
| `U:/Git/do-lethal-53470/Cloud` | 572 | 7,519 | 87 | 1.16% | 666 | 87 | 13.06% |

**Re-measured 2026-09-08 after [[R210]] was fixed, and the figures above are the CURRENT ones.**
The previous row read 57 tagged / 152 declined and 61 tagged / 182 declined. R210 was the defect
where `SymbolTable.resolveProcedure` matched an enclosing procedure by NAME alone, so every site
inside the second or later of several same-named procedures was answered with the first one's
locals and parameters. Fixing it moved both columns and moved nothing else:

| corpus | tagged | declined unresolved | sites inside a loop |
| --- | ---: | ---: | ---: |
| `do-rel2/Cloud` | 57 -> **81** (+42%) | 152 -> **79** (-48%) | 580, unchanged |
| `do-lethal-53470/Cloud` | 61 -> **87** (+43%) | 182 -> **87** (-52%) | 666, unchanged |

The denominator holding while the declines roughly halve is the shape to expect: nothing about which
sites sit inside a loop changed, only whether their target could be resolved. The halving also
confirms the 30-site sample that predicted it, which put the overload collision at 15 of 30 and 16 of
30 of declines, against the full corpora rather than a sample.

**So R196's section 3.4 claim rate really was a floor, by about 40%.** Limit 1 of the halt decision
said closing R210 would be expected to raise it and that the published figure should be read as a
floor rather than an estimate. That is now measured rather than expected.

**Re-measured after widening `assignmentTargetOf`/`identifiersIn` to quoted identifiers.** AL parses
a quoted name (`"Line Done"`) as `quoted_identifier`, a grammar kind distinct from `identifier`; the
classifier's own two AST walks checked only the latter, so a quoted target or a quoted
condition-side read never even reached `resolveVarRef`, let alone its decline-on-unresolved rule.
Widening both walks moves `sitesInsideLoop` and `declinedUnresolved` by exactly **+8 on both
corpora** (572 -> 580, 144 -> 152 on `do-rel2/Cloud`; 658 -> 666, 174 -> 182 on
`do-lethal-53470/Cloud`) and moves `tagged` on **neither**: every newly-visible quoted site declined
as unresolved rather than being tagged. About 1% of in-loop sites per corpus, always in the safe
direction (a decline, never a false tag), so the halt decision does not move.

**By operator** (a tagged site can be reached by more than one operator, so these need not sum to
`tagged`):

| operator | do-rel2 | do-lethal-53470 |
| --- | ---: | ---: |
| `remove-assignment` | 57 | 61 |
| `shift-integer` | 19 | 23 |
| `swap-additive` | 6 | 5 |
| `flip-boolean-literal` | 5 | 7 |

`remove-assignment` reaches every tagged site in both corpora (57 of 57, 61 of 61): its own guard is
"any assignment in a statement slot", so it dominates by construction, not because hang-capable sites
have some property specific to it. The other three claim a tagged site only when its right-hand side
also carries the shape they need (an integer literal, a `+`/`-`, a boolean literal).

`declinedUnresolved` (ruling R5: a site inside an enclosing `while`/`repeat` whose target
`resolveVarRef` could not resolve) is 26 to 27% of in-loop sites on both corpora. That is the number
that indicts the resolver rather than the rule. It was not sampled further here, out of this task's
scope: a follow-up should read a sample of the declined sites before treating this rate as settled.

### The eight, recovered from run 3's own store

`lethal-53470-run3/lethal.sqlite`, run 1: 448 killed, 237 survived, 48 no-coverage, 8 timeout-killed,
summing to the 741 deployed mutants the design already cites for this same run. Cross-checked
line-for-line against the census's tagged rows on `do-lethal-53470/Cloud`.

| line | procedure | operator | `classifyHangCapable` tags it? |
| ---: | --- | --- | --- |
| 74 | `FindMatchingTemplateLine` | `remove-assignment` | yes |
| 76 | `FindMatchingTemplateLine` | `remove-assignment` | yes |
| 76 | `FindMatchingTemplateLine` | `flip-boolean-literal` | yes |
| 84 | `FindMatchingTemplateLine` | `remove-assignment` | yes |
| 84 | `FindMatchingTemplateLine` | `flip-boolean-literal` | yes |
| 85 | `FindMatchingTemplateLine` | `empty-block` | no, not an assignment, out of this classifier's domain |
| 107 | `FindMatchingTemplateLine` | `remove-assignment` | yes |
| 322 | `SubstituteDateFormulas` | `remove-assignment` | no |

6 of 8 tagged (75%). Two corrections against the design's revision 1/2 prose, both found by this
recovery rather than assumed: `FindMatchingTemplateLine` has TWO structurally identical `while`
loops, each with its own matching pair of hang-capable sites, not one as the earlier prose described;
and the earlier prose's "condition mutation" row is not among the actual eight at all, since no such
operator is in run 3's deployed set, and the nearest real analogue, `negate-conditional`, scored
plain `killed` at both loops' conditions, not `timeout-killed`. The one miss (line 322) sits squarely
inside the design's own documented exclusion (§3.2 point 3, progress through a call): the mutated
assignment's target is not the variable the enclosing loop's condition reads, and the variable the
condition DOES read is advanced only by a call the mutated assignment feeds. The source-level detail
behind that reasoning is not repeated here, since the corpus is a customer repository, but nothing
checkable from a fresh clone rests on it: every fact above (the table, the two corrections, the
line-322 reasoning) is stated in full in this section.

Commands run:

```
bun scripts/census-hang-capable.ts U:/Git/do-rel2/Cloud <out.json>
bun scripts/census-hang-capable.ts U:/Git/do-lethal-53470/Cloud <out.json>
```

### Precision: how many of the eight recovered mutants' sites carry a false alarm alongside the real hang

Recall is the six-of-eight table above. Precision asks the other direction: at the sites the
classifier DOES tag, how many of the deployed mutants there were not actually the hang? Re-derived
directly from `lethal-53470-run3/lethal.sqlite`'s `mutants` table, joined against the census's own
`taggedRows` for `do-lethal-53470/Cloud` by exact `(file, line)`:

Of the corpus's 61 tagged sites, exactly **5** fall inside this one deployed run's file
(`CDOTemplateVariantMgt.Codeunit.al`, the source of the eight recovered above), at lines 74, 76, 84,
107 (`FindMatchingTemplateLine`) and 323 (`SubstituteDateFormulas`, the tagged NEIGHBOUR of the
real, untagged hang at line 322; see the miss discussed above). Those 5 sites carry **9** deployed
mutants between them (some lines carry two operators). Their verdicts:

| verdict | count |
| --- | ---: |
| `timeout-killed` | 6 |
| `killed` | 2 |
| `survived` | 1 |

So **3 of the 9 mutants at tagged sites (33%) would take the forced stop this design adds without
ever hanging**: `FindMatchingTemplateLine`'s line-74 `shift-integer` (`survived`) and line-107
`shift-integer` (`killed`), plus `SubstituteDateFormulas`'s line-323 `remove-assignment` (`killed`).
That is the classifier's measured over-approximation cost on this slice: every one of these three
mutants would, under this design, be forced through the confirmation replay §6 describes on the
strength of a tag that (for these three) did not correspond to an actual hang. None of the three
was harmed by it in this run (a `killed`/`survived` verdict was reached either way; the confirmation
only engages when a mutant TIMES OUT), which is the cost's own shape: paid only by a tagged mutant
that ALSO happens to be slow for an unrelated reason, never by one that finishes normally.

### The `declinedUnresolved` sample, categorised (2026-09-06 follow-up, corrected 2026-09-06)

`scripts/sample-declined-hang-capable.ts`, 30 sites per corpus, stride-sampled across the whole
corpus (not the first 30 in walk order, which would cluster in whichever file sorts first).

**Neither the "member/field access" nor the "array/indexed target" category can occur in this
count at all, by construction.** `assignmentTargetOf` (Task 2) only ever returns a node when it is
an identifier read, bare or quoted; a member (`Rec.Field`) or array (`Arr[i]`) target is filtered out
before `declinedUnresolved` is even asked, since `assignmentTargetOf` itself returns `null` for
those shapes. The script asserts this invariant and would throw rather than silently mis-sort a site
if it were ever violated. Zero violations on either corpus (152 and 182 declined sites, post the
quoted-identifier widening above).

**Correction: the split below was NOT reproducible from the committed script, and is now.** The
figures first published here (19 of 30 on `do-rel2/Cloud`, 16 of 30 on `do-lethal-53470/Cloud`) came
from having a human read the underlying source directly, sample by sample, rather than from running
`scripts/sample-declined-hang-capable.ts` as it was then committed. That script's own `diagnose`
function called `ctx.symbols.localsOf`/`resolveProcedure`, the SAME name-keyed lookup
`resolveVarRef` itself uses internally, so for exactly the overloaded-procedure sites [[R210]]
describes, the cross-check always disagreed with itself in the same way `resolveVarRef` did, and
running the committed script produced one bucket only, 30 of 30 "not declared in any scope this
resolver checks", on both corpora. A reviewer's independent recount of the same sample got 18 of 30,
a third answer. Three different numbers for one claim, and only one of them came from a script
anyone else could re-run, which is exactly what a committed measurement script exists to prevent.

**The fix asks a different question.** Rather than re-running the same name-keyed lookup, `diagnose`
now checks whether `resolveProcedure`'s answer for the enclosing procedure's name points at the SAME
physical declaration the site sits inside (`resolved.node.startIndex === procedure.startIndex`, the
identical positional argument `loop-hazard.ts`'s own `sameDeclaration` relies on for the same reason).
A mismatch is conclusive proof of an overload collision, not an inference from a name count. The AL
named-return-value cause is read directly off the grammar's own `return_value` field, and the
implicit-`Rec`/bound-field cause is read directly off the object's own bound table (`SourceTable` for
a page, the base table for a `tableextension`), and no source is read by a human for any of it, so
this is now reproducible by anyone with the two corpora:

```
bun scripts/sample-declined-hang-capable.ts U:/Git/do-rel2/Cloud <out.json>
bun scripts/sample-declined-hang-capable.ts U:/Git/do-lethal-53470/Cloud <out.json>
```

Re-run 2026-09-06, after the quoted-identifier widening (152/182 declined sites; stride 5/6):

| cause | do-rel2 (of 30 sampled) | do-lethal-53470 (of 30 sampled) |
| --- | ---: | ---: |
| procedure name declared more than once in its object (overloading); resolves against the WRONG overload's locals/parameters | 15 | 16 |
| AL named return value (`procedure X(...) Name: Type`), never captured as an assignable symbol | 10 | 10 |
| implicit `Rec`/`xRec` | 2 | 2 |
| a bare, unqualified reference to the bound record's own field | 3 | 2 |

All 30 of 30 land in one of these four buckets on both corpora, with no residual "unexplained" decline
in either sample. `do-lethal-53470/Cloud`'s overload count (16) is unchanged from the earlier,
non-reproducible figure; `do-rel2/Cloud`'s (15, down from the earlier 19) is not. The earlier number
counted a site as "overloaded" whenever its procedure name appeared more than once as text in the
file, which also counts a site sitting inside the FIRST such declaration (where resolution is
actually correct) as an instance of the defect. The script's node-position check does not have that
failure mode: it only fires where resolution demonstrably went to the wrong declaration.

**A second reproducibility defect, found by a scoped re-review after the above was published, and now
fixed.** `collectAlFiles` (duplicated in both scripts at the time) called `readdir(dir, { recursive:
true })` with no sort, and this machine's filesystem does not return a stable order between
invocations. The sample stride-samples a fixed-size slice of the resulting array, so an unordered
input handed a DIFFERENT 30 sites to the same corpus on different runs of the identical script. Four
runs on `do-rel2/Cloud` before this fix gave overload counts of 14, 15, 15, 15 (the "15" first
published above was one of those runs, not a reproducible result); one `do-lethal-53470/Cloud` run
gave 14 against the 16 published above, and additionally produced a fifth, genuinely unexplained
decline the published text said did not exist. `collectAlFiles` is now a single shared function
(`scripts/lib/collect-al-files.ts`, imported by both scripts rather than duplicated) that sorts the
file list before returning it. Verified rather than assumed: ran the sample script twice on each
corpus after the sort and diffed the two runs' full JSON output, byte for byte, on both corpora:
identical both times. The table above is that deterministic run's output, and it happens to differ
from the pre-sort run this section previously published in four of its eight cells (do-rel2's named
return value 11 -> 10 and bare field 2 -> 3; do-lethal-53470's implicit Rec 1 -> 2 and bare field
3 -> 2); the overload counts (15, 16) happen not to have moved. No fifth, unexplained bucket survives the
deterministic run on either corpus, stated as a result of a run that is now reproducible, not as a
property the method guarantees.

**The dominant cause is filed as [[R210]]**, a real resolver defect distinct from anything §3.2
already names: `resolveProcedure`/`lookupVar` key a procedure's locals and parameters by NAME alone,
with no way to tell which of several same-named overloads a call site actually sits inside, so a
variable declared only in the correct overload is invisible regardless of how plainly it is
declared. The other two causes are NOT filed as defects: a named return value and an implicit/bound
`Rec` reference are not declared local/parameter/global symbols at all, so declining them is close in
spirit to [[R196]]'s own §3.2.4 exclusion, just reached through a bare-identifier shape rather than
`Rec.Field`.

**Symbol fallback rate, asked for by spec §3.4:** zero, and cannot be otherwise. Task 2 removed
name-matching entirely in favour of positional comparison, so there is no fallback path left to
measure a rate for. Answered by construction, not left unmeasured.

### Halt decision (spec §3.4)

**Halt decision (section 3.4): PROCEED.** The bar the spec set was that a claim rate in the
thousands would mean the rule is wrong rather than merely broad. The measured rate is 57 sites on
`do-rel2/Cloud` and 61 on `do-lethal-53470/Cloud`, about 0.8 percent of assignments on both, three
orders of magnitude below that bar. The stronger evidence is the recovery: of the eight mutants that
actually hung run 3, the classifier tags six. Of the two it does not, one is correctly out of scope,
being `empty-block` on a block rather than an assignment, and one is a genuine miss that falls
inside the design's own documented exclusion for progress reached through a call (section 3.2.3).
The spec's companion question, the rate at which a symbol fallback fired, is answered as zero by
construction: name matching was removed in favour of positional comparison, so the tag cannot rest
on spelling.

**Limit 1: coverage is understated, and by a knowable amount.** About a quarter of in-loop
assignments decline because the target does not resolve, 152 of 580 and 182 of 666. A 30-site sample
per corpus, categorised reproducibly by `scripts/sample-declined-hang-capable.ts`, attributes 50
percent (`do-rel2/Cloud`, 15 of 30) and 53 percent (`do-lethal-53470/Cloud`, 16 of 30) of those to
[[R210]], a resolver defect in which AL's procedure overloading by parameter list meets a symbol
table that resolves procedures by name alone, so a site inside the second or later overload is
handed the first overload's locals. Those are sites the classifier should be seeing and is not. The
claim rate above is therefore a floor, not an estimate, and closing [[R210]] would be expected to
raise it. The remainder are AL's named return values (10 and 10 of 30) and its implicit record or
bare bound-field reference (5 and 4 of 30), neither of which a declaration-based symbol table can
see, and both closer in kind to the section 3.2.4 exclusion than to a defect.

**Limit 2: [[R210]] could in principle produce a false tag, not only a missed one.** The same
overload collision that hides a declaration could instead resolve a target to the wrong local. This
was not observed in the sample and was not specifically searched for. The direction of harm is
bounded by the design's own accepted cost: a false tag costs nothing at all unless that mutant also
happens to time out for some other reason, and only then does it draw the same forced stop and
confirmation replay any tagged mutant's timeout would. **Correction to an earlier draft of this
ruling:** that draft additionally said the section 6 confirmation is "the net that catches" a false
tag. Checked against section 6 as written and dropped: the confirmation does not discriminate WHY a
mutant timed out, and section 6.3's own closing paragraph says so directly ("it does not prove
causation"). A mutant falsely tagged by [[R210]] that also happens to time out for an unrelated
reason receives the identical confirmation treatment, and is exposed to the identical accepted
residual risk of an unproven `timeout-killed`, as a mutant that was correctly tagged and genuinely
non-terminating. Section 6 bounds the false-tag risk to the same shape as every other confirmed
timeout; it does not detect, flag, or specifically mitigate the false-tag case, and is not a
distinct safety net for it. It is recorded here so that a later reader does not mistake the absence
of an observed instance for evidence of absence, and does not mistake section 6 for a check this
design does not have.

## Dev endpoint: test-app read-back and same-version replace (C02-05)

Measured 2026-09-26 on Cronus28 (BC 28.4.53241.53758, DK), under a coord lease. Two questions,
each a BC fact that C02-05's test-app publish rests on:

1. Does the dev endpoint's `dev/packages` read return, byte for byte, the test app that was just
   published? R139 measured this on Cronus283; this re-measures it on Cronus28.
2. Does a dev-endpoint `altool publishapp` of the SAME app name and SAME version, with different
   bytes, get accepted and replace the package? Nothing in this repo had recorded it.

Method. `fixtures/sandbox-tests` (`LethAL Sandbox Tests`, version 1.0.0.2) was compiled twice with
`alc` from unchanged source. The two packages already differed (alc output is not byte-stable), so
the first compile is build A and the second is build B, and the script checked that their hashes
differ before publishing anything. Each publish went through `ContainerDeployer` (altool
`publishapp`, dev endpoint, `UserPassword`), and each read-back through
`BcDevMcpBackend.fetchPublishedAppPackage`, hashed with `hashPackage`.

| step | altool exit | read-back version | read-back sha256 | expected |
|---|---|---|---|---|
| resident, before anything | (none) | 1.0.0.2 | `6ecba09d1d80309097519d5071a533a2e5a4b351a0e2e2723197812ef27b42e1` | (whatever was there) |
| publish A | 0 | 1.0.0.2 | `91089951c31da63bfce31ec69389eb697ccd83e84fa48bc10726f711d1f5faf5` | A, matches |
| publish B, same version | 0 | 1.0.0.2 | `89347999563a8bd7208c3cff4b6dd4fa1791f7575563c52544fa31099723d433` | B, matches |
| publish A again (restore) | 0 | 1.0.0.2 | `91089951c31da63bfce31ec69389eb697ccd83e84fa48bc10726f711d1f5faf5` | A, matches |

Build A is `91089951...5faf5` and build B is `89347999...3d433`. All three read-backs equal the
local hash of the package just published, so on Cronus28 the read-back is byte-for-byte the
published test app, and a same-name, same-version republish with other bytes is accepted (exit 0)
and replaces what the server holds. Decisions 2 and 3 of the C02-05 plan stand. The container was
left holding build A, which is compiled from the committed source.

## `LETHAL_R289_TRACE`: a shared-clock trace of one `RunMutantMany` call (R289)

A diagnostic, kept on purpose after R289. Set `LETHAL_R289_TRACE=<path>` and every
`RunMutantMany` call (`RunMutantTransport.runMany`, the grouped path) appends one NDJSON line per
event to that file. Unset or empty, nothing is written and no file is created.

Every line carries `at` (the local `Date.now()`, in epoch milliseconds, so it lines up with any
other process on the same host), `event`, and the request's `mutantId`, `attemptId` and `opSeq`.
The events, in the order a call can produce them:

- `dispatch`: the `RunMutantMany` POST is about to be sent.
- `poll-sent` (`seq`): the watchdog sends a `GetOperationStatus` poll.
- `poll-ok` (`seq`, `sentAt`, `state`, `methodIndex`, `rowAttemptId`, `rowOpSeq`, `startedAt`,
  `serverNow`): that poll answered. `sentAt` and `at` bracket it on the local clock; `startedAt`
  and `serverNow` are the SERVER's clock, so the two are never subtracted from each other.
- `poll-failed` (`seq`, `sentAt`, `error`): that poll threw.
- `stop-sent` (`methodIndex`): the watchdog sends `StopHungRunAt`. This says only that the CLIENT
  sent it, not that the server began to act on it.
- `stop-answered` (`stopped`, `reason`) or `stop-threw` (`error`): what came back.
- `settled` (`how`: `answer`, `aborted`, `connection-failed` or `body-failed`): the main request
  ended, written BEFORE the call waits for its watchdog, so a stop still pending shows up after it.

An unwritable path (a missing directory, say) is refused BEFORE anything is dispatched, with an
error naming the variable and the path. A write that fails later stops the trace for the rest of
that call (no retry), never rejects the watchdog, and is named ONCE per call on stderr
(`console.warn`, with the path and the failure count). It never touches a verdict: a verdict's
`failureMessage` feeds `killingTestFailure` and the kill classifier, so a diagnostic there would
change what a kill is classified as.

The same R289 change added the watchdog's story to every `RunMutantMany` message that carries the stop
detail (the abort, the unconfirmed 408, the non-2xx, and now also the connection-failure and
body-read-failure messages): ` watchdog: polls ok <n>, polls failed <n>[, last poll ok at +<ms>][; stop
sent at +<ms>, answered at +<ms> | unanswered][; failed at +<ms>];`, relative to the call's start.

## Never list all extensions; read by id (R433, 2026-10-04)

BC's automation API lists a company's installed apps (the `extensions` list). On Cronus28, BC
28.4.53241.53758, asked for every row it never answered, and the service tier stopped answering
afterwards until a host restart:

| request | result |
|---|---|
| no `$filter`, 3 runs | the server closed the socket after about 166 s each time |
| `$filter=publisher eq 'Microsoft'` | the same, about 166 s |
| `$top=5` | 200, 1,863 bytes, 52 ms |
| `$filter=id eq <Library Assert id>` (`HarnessVerifier.fetchExtensionInstalled`), 3 runs | 49, 40, 39 ms |

A filter on publisher is NOT a safe narrowing: BC appears to build the whole list before it filters.
So the list is read only by one app id. `HarnessVerifier`'s private sender refuses anything else
before a request is sent (`UnfilteredExtensionsQueryError`), and
`scripts/automation-api-guard.test.ts` refuses the API text outside `harness.ts`. The per-id read
cost 40-70 ms per app on Cronus284 (after a first, cold read of 4.4 s that also looks up the company).

R-385 uses that per-id read for its installed check. Measured on Cronus284 (BC 28.4.53241.53758) for
the sandbox fixtures' closure plus `System` and Test Runner: 14 Microsoft packages, 68.9 MB,
downloaded through `dev/packages` in 3.2 s; 13 per-id reads in 0.6 s, each one installed row equal to
the served manifest's version; the control app read in 0.4 s. About 4.3 s added per run and per
verify. Packages with no `.al` entries (symbols only): `Application` (expected: a wrapper app whose
dependencies carry the source) and the `LethAL Control` package. Plan and limits:
`docs/superpowers/plans/2026-10-04-R-385-resident-microsoft-dependencies.md`.

## R629: can two apps declare the same object? The ID blocks co-install; the NAME does not

Measured on `bc1` (BC 28.4.53241.56590), 2026-10-22, with `scripts/r629-probe/`. Two apps with different app
ids, the same publisher, version 1.0.0.0, and no dependency between them. A is published first; then B is published
over the dev endpoint, which publishes and installs in one call.

| case | A | B | B's publish |
|---|---|---|---|
| 1 | codeunit 91510 "R629 Probe" | codeunit 91510 "R629 Probe" | REFUSED, HTTP 422 |
| 2 | codeunit 91510 "R629 Probe" | codeunit 91511 "R629 Probe" | ACCEPTED: both installed |
| 3 | codeunit 91510 "R629 Probe" | codeunit 91510 "R629 Probe Other" | REFUSED, HTTP 422 |

The refusal text names the ID: `The application object of type 'CodeUnit' with the ID '91510' is defined in multiple
apps. The apps are: <B>; <A>. The original extensions have been restored.` It comes at publish, and A stays
installed and untouched.

**The BC fact:** two apps may declare an object with the SAME NAME and DIFFERENT ids, and both install. The object
ID alone decides the conflict.

**What R629 takes from it:** a nested module copy compiles the same source as its parent, so it shares every
object id with it. So the two cannot be installed together, and the parent's loops never run beside a mutated
module copy. Evidence and logs: `/coord/handoff/R-629/probe/` (`result.md`, `drive.log`).
