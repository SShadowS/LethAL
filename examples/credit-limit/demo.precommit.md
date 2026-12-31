# Stage `demo` — freeze record for the credit limit demo

**This is not a pre-commitment, and calling it one would be a lie.** The file has that name because
`lethal campaign freeze` looks for `<stage>.precommit.md`, and the gift-card demo's file at the same
position genuinely is one: its 36 verdicts were written down before any run touched a server.

This stage was frozen from a run that had already happened. Predicting verdicts after reading them
proves nothing, so nothing here is predicted.

## What this freeze is actually worth

The README quotes specific numbers and names specific mutants by id — M0015 `remove-calcfields`
survived, M0019 `conditional-boundary` survived, M0025 `remove-setrange` survived, the Status filter
beside it killed. Until this freeze, nothing re-checked any of that. A fixture edit, an operator
change or a coverage-attribution regression could have moved a verdict and the README would have gone
on claiming the old one, which is [[R56]]'s shape: a claim no gate checks.

With a baseline committed, `lethal campaign compare` answers per mutant instead of per total.

## The one real verification behind it

The demo was first measured 2026-08-24 against Cronus283 (BC 28). It was **re-run on 2026-08-26**,
after `negate-guard` shipped and after R166 changed the identity key, and the result was compared with
`diffMutants` — the same per-mutant comparison the live gates use, not a total:

```
re-run     killed=17 survived=7 noCoverage=8 recorded=32 score=70.8%
committed  killed=17 survived=7 noCoverage=8 recorded=32 score=70.8%
per-mutant IDENTICAL
```

An independent reproduction two days and two operator changes later is worth more than a retroactive
prediction would have been. That is the evidence this stage rests on.

## What is frozen

| | |
| --- | --- |
| deployed mutants | **32** (36 raw sites, 4 displaced by tier precedence) |
| killed | 17 |
| survived | 7 |
| no-coverage | 8 |
| mutation score | 70.8% |
| baseline | 5 tests, all passing |

Three of the seven survivors are the planted gaps the README explains; two more are near-equivalent
mutants and two are a small real gap in `Credit Customer.OnInsert`. The README says which is which,
and that split is the thing a re-run must preserve — not the count.

## Amended 2026-08-26 by R159: the stage is re-frozen at 33 mutants

`lethal.flip-boolean-literal` ships (Tier 1, 1.0.0). One site here: `WouldExceedLimit`'s
`exit(false)` on the zero-limit branch, flipped to `exit(true)`.

**Killed, by `NoCreditLimitMeansNoBlock`.** The suite creates a customer with a limit of 0, which the
app treats as "no limit"; flipped, that customer always exceeds and the order the test expects to
register is blocked instead. Predicted killed in the spike before the run, and killed.

Totals move 32 -> 33 and killed 17 -> 18; survivors and no-coverage are unchanged. The score rises
from 70.8% to **72.0%**, the right direction for an arm that adds one kill and no survivors.

**A note for anyone quoting this app in writing.** The README used to name three survivors by mutant
CODE (`M0015`, `M0019`, `M0025`). This operator inserted a mutant at line 34 and every code after it
shifted by one, so all three then named a different mutant. Codes are per-run labels —
`assignMutantIds` restarts numbering per batch, which is exactly why the frozen baseline keys on the
mutated subtree's hash and never on the code. The README now names survivors by procedure and
operator instead.

## Amended 2026-08-26 by R159: the stage is re-frozen at 41 mutants

`lethal.remove-assignment` ships. Eight sites here, all MEASURED in its spike before this build:
**4 killed, 1 survived, 3 no-coverage**. The three uncovered ones are in `PostInvoice`,
`PostPayment` and `PostEntry` — the posting helpers this README already names as called by no test,
which is exactly where they should land.

Totals 33 -> 41, killed 18 -> 22, survived 7 -> 8, no-coverage 8 -> 11. Score 72.0% -> **73.3%**.

## Amended 2026-08-26 by R159: the stage is re-frozen at 42 mutants

`lethal.shift-integer` ships (Tier 1, 1.0.0). One site here: `WouldExceedLimit`'s
`if "Credit Limit" = 0`, shifted to `= 1`.

**Killed, by `NoCreditLimitMeansNoBlock`**, and predicted killed in the spike before the run. It is
the same test and the same branch `flip-boolean-literal` reached from the other side, which is the
part worth reading: the zero-limit customer stops short-circuiting, exposure of 400 exceeds a limit
of 0, and the order the test expects to register is blocked. Two operators, one branch, one test,
and both kills are earned rather than incidental.

Totals 41 -> 42, killed 22 -> 23; survivors and no-coverage are unchanged at 8 and 11. The score
rises from 73.3% to **74.2%**, the right direction for an arm that adds one kill and no survivors.

The re-run behind this freeze was executed TWICE against Cronus283 and the two runs are per-mutant
identical, so the demo is reproducible and not merely recorded.

## Amended 2026-10-23 by R-560c: re-frozen at the current identity scheme, on bc1 (written before the run)

**Why.** R560: this stage predates R556 and R355. Its baseline records no identity scheme, no mutated-text hash
and no coverage mode, so a mutant changed under an unchanged key is not caught here. Only a fresh live run can add
them (`campaign freeze` refuses a report with no `coverageMode`).

**The run, twice.**
- **Server:** bc1 (BC 28.4 W1, company `CRONUS International Ltd.`), under lane bugs' coord lease. Cronus283 is gone.
- **LethAL:** branch `lethal/r560c`, head `dba8db9d327bae3f92b83348a7bd1a0331239f5b`, from source.
- **Setup:** `bun scripts/r560c-credit-limit-setup.ts --server bc1`. It writes the gitignored
  `lethal.config.bc1.json` (selector ids 90297-90299) and publishes credit-limit and credit-limit-tests in Dev
  scope, by content.
- **Command:** `lethal run --project examples/credit-limit --tests examples/credit-limit-tests --backend bcdev
  --config examples/credit-limit/lethal.config.bc1.json --out <scratch>/demo.report.json --progress-out
  <scratch>/demo.events.ndjson`, with the default coverage mode (`fenced`).

**Prediction: per-mutant identical to the committed `demo.baseline.json`.**
- 46 sites, 42 deployed. Checked offline at this head: the dry run gives 46 and 42, with the same operator counts
  as the baseline's keys.
- A 5-test baseline, all green. Killed 23, survived 8, no-coverage 11, error 0. The same verdict, `killingTest`,
  `coverageFiltered` and `errorClass` for every key.

**The check, in this order.**
1. Run 1, then `lethal campaign compare --manifest examples/credit-limit/campaign.json --stage demo --report <run 1>`
   against the committed baseline. It must report a per-mutant match. Its identity and coverage-mode UNVERIFIED notes
   are expected: the stage records neither.
   - **Any per-mutant difference is a BLOCK.** Archive the report as `demo.mismatch.report.json`, re-freeze nothing,
     and report it.
2. On a match: delete `demo.baseline.json` and run `lethal campaign freeze --stage demo` on run 1. Review the diff:
   the same keys, and per key the same verdict, `killingTest`, `coverageFiltered` and `errorClass`. Only
   `identityScheme`, `coverageMode` and the per-row `mutatedTextSha256` are new.
   - A key that changes, appears or disappears is a BLOCK, as above.
3. Run 2, then `campaign compare` against the new baseline. It must match per mutant, with every row's text checked.
4. Commit: the new baseline, `demo.report.json` and `demo.events.ndjson` from run 1, and the README's measured-result
   section updated to run 1's figures and server.

## Amended 2026-11-07 by R856: the stage is re-frozen at 45 mutants

The operator batch adds three mutants here, all at `CreditLimitMgt` line 37 (`Balance + Outstanding + New`). The
prediction was committed BEFORE the runs, in `docs/superpowers/specs/2026-11-07-r855-predictions.md` (the credit-limit
rows) and the batch pre-commitment `docs/superpowers/specs/2026-11-07-r855-operator-batch-precommitment.md`. This stage
file was amended AFTER the runs, only to carry that prediction here, with no figure changed.

- 42 -> **45** deployed.
- `delete-additive-right`, `Bal+Out+New -> Bal+Out`: killed (`OrderOverLimitIsBlocked`, also `OpenOrdersCountTowardTheLimit`).
- `delete-additive-right`, `Bal+Out -> Bal`: killed (`OpenOrdersCountTowardTheLimit`).
- `delete-additive-left`, `Bal+Out -> Out`: survived (the balance is always 0 in every test).
- Totals: killed 23 -> **25**, survived 8 -> **9**, no-coverage 11 unchanged. Score 74.2% -> **73.5%** (25 of 34 covered).
- The 42 existing rows do not change. The first `killingTest` is the predictions file's "least sure" item 5.

## Amended 2026-12-31: prediction for the re-freeze at 55 mutants, identity scheme 51 (written before any run)

**Why.** The example's last run is from 2026-11-07, at identity scheme 45. Since then operators, texts and report fields were
added, and a new user opens this report first. The prediction comes from reading the code, the tests and the committed pins.

**Which mutants: 45 -> 55. Ten are new, none is gone, none changes its text.**
- The new ones come from two operators that became defaults after the last freeze: `condition-true` (2) and
  `blank-argument` (8). `instrumented-output-golden.json` pins the same total: 2 in the customer table, 53 in the codeunit.
- Scheme steps 46 to 51 change no row here. This app has no recursion, loop, `case`, `xRec`, blank date or odd letter case.
- The dry run says 59 sites and 55 deployed: 4 sites are displaced, as before.

**In what order the tests run.** BC runs now use one fixed order for every mutant (R1412): the test that covers the fewest
procedures first, then by name. Here that is `NoCreditLimitMeansNoBlock` (it never reaches `OutstandingOrderAmount`),
`InvoicedOrdersStopCounting`, `OpenOrdersCountTowardTheLimit`, `OrderOverLimitIsBlocked`, `OrderUnderLimitIsAllowed`. The last
freeze put a test first that had already killed in the same procedure.

**The ten new mutants** (line in `CreditLimitMgt`):

| Line | Operator | Change | Verdict | Killing test | Why |
| --- | --- | --- | --- | --- | --- |
| 10 | `blank-argument` | `CustomerNo` -> `''` | killed | `NoCreditLimitMeansNoBlock` | `Get('')` finds no customer |
| 10 | `blank-argument` | `Amount` -> `0` | killed | `OpenOrdersCountTowardTheLimit` | the second order counts as 0, so 600 stays under 1000 |
| 22 | `condition-true` | the condition -> `true` | killed | `NoCreditLimitMeansNoBlock` | every order is blocked |
| 22 | `blank-argument` | `CustomerNo` -> `''` | killed | `NoCreditLimitMeansNoBlock` | `Get('')` finds no customer |
| 22 | `blank-argument` | `NewOrderAmount` -> `0` | killed | `OpenOrdersCountTowardTheLimit` | as line 10 |
| 33 | `condition-true` | the condition -> `true` | killed | `OpenOrdersCountTowardTheLimit` | no order is ever blocked |
| 37 | `blank-argument` | `CustomerNo` -> `''` | killed | `OpenOrdersCountTowardTheLimit` | open orders of a blank customer: 0 |
| 44 | `blank-argument` | `CustomerNo` -> `''` | no-coverage | | no test posts |
| 44 | `blank-argument` | `Amount` -> `0` | no-coverage | | no test posts |
| 49 | `blank-argument` | `CustomerNo` -> `''` | no-coverage | | no test posts |

**The 45 old mutants: no verdict changes. Four kills name another test,** because of the fixed order:

| Line | Operator | Old killing test | New killing test | Why it is met first now |
| --- | --- | --- | --- | --- |
| 17 | `void-method-call` (the deleted `Insert`) | `OpenOrdersCountTowardTheLimit` | `InvoicedOrdersStopCounting` | its `Get('SO-1006')` finds no order; `NoCreditLimitMeansNoBlock` checks nothing afterwards and passes |
| 22 | `negate-guard` | `OpenOrdersCountTowardTheLimit` | `NoCreditLimitMeansNoBlock` | an order within the limit is blocked, and this test runs first |
| 33 | `negate-conditional` | `OpenOrdersCountTowardTheLimit` | `NoCreditLimitMeansNoBlock` | limit 0 no longer means "no limit", and this test runs first |
| 39 | `return-value` | `OpenOrdersCountTowardTheLimit` | `InvoicedOrdersStopCounting` | its first order, 600 of 1000, is blocked; with limit 0 the code ends at line 34, so the first test passes |

**Totals.** Killed 25 -> **32**, survived **9** unchanged, no-coverage 11 -> **14**, error 0. Score 73.5% -> **78.0%** (32 of 41).
The baseline is 5 tests, all green.

**What the report shows today that the old one did not:**
- `failedAtBaseline` and `notRunAtBaseline` are `[]`, `baselinePassed` names the 5 tests, and **no** survivor has `unjudged`. That means
  "no doubt" here, where the old report could only say "not known". `unjudgedMismatch` is absent.
- `dependencyPackages`: the app's own packages were read (`appRead: true`), and the list is empty. Neither app names a dependency
  besides the app under test, and System is left out by rule.
- `lethal` (version and commit), `bcBuild`, `controlVersion`, `baselineWorkDate`, `suspendLog: "clean"`, and `identityOrdinal` and
  `memberHash` on the rows.
- `likelyEquivalentSurvivors` is **gone**. Its one entry was a `value-rewrite` hint, and R1564 removed that class.
- No row has the note for a mutant whose only tests failed at baseline (R1579): there is no such row.
- Caveats: `session-warm` and `kills-without-assertion`, as before.

**What blocks.** Any other set of mutants, verdict, killing test, total, or `unjudged` is a BLOCK: archive the report, freeze nothing,
report it. A field or caveat that differs from the list above is explained by name before the freeze. Times are not predicted.

**The runs,** under one lease on one of bc1, bc2 or bc3, twice, with the same command as in the amendment of 2026-10-23:
1. Run 1 against the old baseline with `lethal campaign compare`. It must refuse, and the differences must be exactly the ten new
   keys and the four killing tests above.
2. Delete `demo.baseline.json`, `campaign freeze` run 1, and review the diff.
3. Run 2 with `campaign compare` against the new baseline: a match for every mutant, texts included.
4. The report, its events and the figures in `README.md` come from run 1. The README's note that the baseline lags by 3 rows goes.

**Outcome (written after the runs, no figure above changed).** Both runs of 2026-12-31 on bc1, at LethAL 76d7bf384, are as predicted: mutants,
verdicts, killing tests, totals and the fields named above.
- **Step 1 went another way:** `campaign compare` refused at once because the number of mutants differs (45 and 55), and listed no
  rows. A script compared run 1 with the old report row by row instead, and so did the diff of the new baseline: the ten new keys, the
  four killing tests, nothing else.
- **Fields the prediction did not name,** all older additions that a run on BC writes today: `costlyTests` (which tests cost the most time),
  `otherFiles` (files of the projects that are not AL), and the hashes `testSourceSha256`, `testAlSetSha256` and `publishedTestAlSetSha256`.
