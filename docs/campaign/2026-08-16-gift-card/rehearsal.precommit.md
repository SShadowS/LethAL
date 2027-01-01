# Stage `rehearsal` — pre-commitment for the gift card demo

The full per-mutant pre-commitment is
[`docs/superpowers/specs/2026-08-16-gift-card-demo-precommitment.md`](../../superpowers/specs/2026-08-16-gift-card-demo-precommitment.md).
It predicts all 36 deployed verdicts by (procedure, operator, statement), was written before any run
against a server, and all 36 matched on 2026-08-16 against Cronus281.

This file exists so `lethal campaign freeze` has the stage's committed pre-commitment where it
looks for it, and so the frozen baseline is not the only record of what was expected.

## Pre-committed

| | |
|---|---|
| deployed mutants | **36** (40 raw sites, 4 displaced by Tier-2 precedence) |
| killed | 20 |
| survived | 9 |
| no-coverage | 7 |
| mutation score | 68.97% |
| baseline | 8 tests, all passing |

Target: `examples/gift-card` + `examples/gift-card-tests`, backend `bcdev`, single batch.

## Why this stage is frozen at all

The demo is shown live at Directions EMEA 2026. Between now and then the tool moves, the grammar
moves, the container moves, and the app might. A frozen per-mutant baseline turns any of that into a
`lethal campaign compare` diff before the talk instead of a surprise during it.

The three rows that carry the demo, and that a diff must never silently lose:

- `GetBalance` / `remove-setrange` — **survived**. The planted bug. If this ever reads `killed`,
  the demo is broken and nothing else about the run matters.
- `Redeem` / `conditional-boundary` at the remaining-amount guard — **survived**. The genuine
  shippable bug.
- `BlockExpiredCards` — all seven mutants **no-coverage**. The nightly job no test calls.

---

## Amended 2026-08-19 by R161: the stage is re-frozen at 41 mutants, not 36

This document's predictions were made and met at 36 mutants. R161 widened six operators' guard from
`isStatementPosition` to `isStatementSlot`, so a call that is the un-braced body of a branch is now
claimed, and this app gained **five** mutants: the `Error(...)` in each of its guard clauses, which
no operator could reach before. All five are killed, each by the `asserterror` test written for that
guard. Totals move 36 -> 41 and 20 -> 25 killed; survivors and no-coverage are unchanged.

Nothing above is edited. The five new predictions were written down BEFORE their run, in
`docs/superpowers/specs/2026-08-19-r161-branch-slot-precommitment.md`, and all five matched.

**The three rows that carry the demo are all unchanged**, which is the point of checking: the
planted `remove-setrange` in `GetBalance` still survives, the `conditional-boundary` in `Redeem`
still survives, and `BlockExpiredCards` is still seven no-coverage. The demo now shows both halves
at once: a suite that catches every guard clause and still misses the thing nobody asserted.

---

## Amended 2026-08-19 again by R162: the stage is re-frozen at 43 mutants

`lethal.swap-enum-member` landed and this app gained **two** mutants, both in `Gift Card Mgt`:
`"Gift Card Entry Type"::Issue` swapped to `::Redemption` inside `Issue`, and the mirror inside
`Redeem`. Both are predicted and measured **survived**.

They are worth more to the demo than the count suggests. `PostEntry` writes the value straight into
`GiftCardEntry."Entry Type"` and changes nothing else, and the string `Entry Type` appears nowhere in
the suite. So the ledger records whether an entry was an issue or a redemption and **nothing checks
it** — a statement or a report summing by entry type would be wrong and the suite would stay green.
That is a second survivor class FOUND rather than planted, sitting beside the deliberately planted
`remove-setrange`.

Totals move 41 -> 43 and survivors 9 -> 11; killed and no-coverage are unchanged. The score falls
from 73.5% to **69.4%**, which is the right direction: an operator that finds two real unasserted
behaviours should lower a score.

Nothing above is edited. The two predictions were written before their run in
`docs/superpowers/specs/2026-08-19-r162-swap-enum-member-precommitment.md` and both matched.

**The three rows that carry the demo are still unchanged**: the planted `remove-setrange` in
`GetBalance` survives, the `conditional-boundary` in `Redeem` survives, and `BlockExpiredCards` is
still seven no-coverage.

## Amended 2026-08-20 by R171: the stage is re-frozen at 45 mutants

`lethal.negate-guard` ships (Tier 1, 1.0.0). It negates an `if` guard whose condition is a bare
Boolean, which `negate-conditional` never reached: that operator claims `comparison_expression` and
`logical_expression` only, so `if GiftCard.Blocked then` and `if GiftCard.FindSet() then` had no
polarity mutant at all. Two sites here, both in `Gift Card Mgt`.

| site | mutation | verdict | note |
| --- | --- | --- | --- |
| `Redeem`, `if GiftCard.Blocked then Error(...)` | `if not (GiftCard.Blocked) then` | **killed** by `RedeemReducesBalance` | every redeem test uses an unblocked card, so the flip raises `CardBlockedErr` on the happy path |
| `BlockExpiredCards`, `if GiftCard.FindSet() then` | `if not (GiftCard.FindSet()) then` | **no-coverage** | no test calls `BlockExpiredCards`; this joins its other seven |

Totals move 43 -> 45, killed 25 -> 26, no-coverage 7 -> 8; survivors are unchanged at 11. The score
rises from 69.4% to **70.3%**, which is the right direction: an arm that adds one kill and one
uncovered row and no survivors should raise it.

Nothing above is edited. Both predictions were written before the run, in
`docs/superpowers/specs/2026-08-20-r171-negate-guard-spike.md` §5, and both matched.

**The three rows that carry the demo are still unchanged**: the planted `remove-setrange` in
`GetBalance` survives and still ranks EIGHTH of eleven under `explain --top 10`, the
`conditional-boundary` in `Redeem` survives, and `BlockExpiredCards` is now eight no-coverage rather
than seven.

## Amended 2026-08-26 by R159: the stage is re-frozen at 47 mutants

`lethal.flip-boolean-literal` ships. Two sites here, both in `BlockExpiredCards`:
`GiftCard.SetRange(Blocked, false)` and `GiftCard.Blocked := true`.

Both **no-coverage**, predicted before the run and matched. No test calls `BlockExpiredCards`, so
they join its other eight. Totals move 45 -> 47 and no-coverage 8 -> 10; killed, survived and the
score are all unchanged, because a `no-coverage` row is excluded from the score.

**The three rows that carry the demo never moved**: the planted `remove-setrange` in `GetBalance`
survives and still ranks eighth of eleven, the `conditional-boundary` in `Redeem` survives, and
`BlockExpiredCards` is now ten no-coverage rather than eight.

## Amended 2026-08-26 by R159: the stage is re-frozen at 59 mutants

`lethal.remove-assignment` ships. Twelve sites, PREDICTED before the run because this fixture was
never run with the operator during its spike. **Eleven of twelve matched: 7 killed, 4 survived, 1
no-coverage** against a predicted 6 / 5 / 1.

The miss is worth keeping. `GiftCard.OnInsert`'s `"Issued Date" := WorkDate()` was predicted
**survived** on the grounds that the README names the stamp but no test reads it. It is **killed**, by
`IssueCreatesCard` — that test does assert the issued date, and the prediction was a guess about the
suite made without reading it.

Totals 47 -> 59, killed 26 -> 33, survived 11 -> 15, no-coverage 10 -> 11. Score 70.3% -> **68.8%**.

**The three rows that carry the demo never moved**: the planted `remove-setrange` in `GetBalance`
survives, the `conditional-boundary` in `Redeem` survives, and `BlockExpiredCards` is uncovered.

## Amended 2026-08-26 by R159: the stage is re-frozen at 60 mutants

`lethal.toggle-blank-string` ships. One site here: `Gift Card.OnValidate`'s `if "Customer No." = ''`,
with the blank literal made non-blank.

**Killed, by `IssueRequiresCustomer`** — MEASURED in the operator's spike, where it was the one
prediction of seven that missed. It was predicted survived on the grounds that no test validates a
blank customer; that test drives the guard through `Issue` and names neither the error constant nor
the field, so a grep for either found nothing.

Totals 59 -> 60, killed 33 -> 34; survivors and no-coverage unchanged. Score 68.8% -> **69.4%**.

## Amended 2026-10-22 by R664: re-frozen in place at identity scheme 41, on bc-demo

The frozen report records identity scheme 3 and the build records 41, so `campaign compare` against
it reads UNVERIFIED. `scripts/gift-card-refreeze.ts` re-freezes this stage IN PLACE: three runs on
bc-demo that must agree mutant for mutant, then `campaign freeze` of run 1 after deleting
`rehearsal.baseline.json`. It is written before any of those runs.

Pre-committed:

- **60 deployed mutants** (`EXPECTED_DEPLOYED` in the script; `freeze`'s cardinality check). It is
  the count of the current frozen report, and the dry-run expectation of R664.
- every report at identity scheme 41, and runs 2 and 3 equal to run 1 per mutant;
- verdicts are NOT predicted anew. The re-freeze re-keys the stage. If the printed counts differ
  from the frozen 34 killed / 15 survived / 11 no-coverage, the moved mutants are found in the two
  reports and explained in this file before the commit, not absorbed.

**The three rows that carry the demo must not move**: the planted `remove-setrange` in `GetBalance`
survives, the `conditional-boundary` in `Redeem` survives, and `BlockExpiredCards` is uncovered. If
any moves, the re-freeze is not committed. `Redeem` has TWO `conditional-boundary` mutants, at the
remaining-amount guard and at the expiry boundary; both survive in the frozen report, and the script
refuses unless both still do.

## Amended 2026-11-07 by R856: the stage is re-frozen at 61 mutants

The operator batch (`docs/superpowers/specs/2026-11-07-r855-operator-batch-precommitment.md`) adds one mutant here: `swap-call-arguments` 1.1.0 claims a member argument, in `Redeem`'s `PostEntry(CardNo, GiftCard."Customer No.", ...)`. #35 and #41 add none. Written before any run of it on BC.

Pre-committed:

- **61 deployed mutants** (`EXPECTED_DEPLOYED` in the script).
- The new mutant is **killed by `RedeemReducesBalance`**: the -40 entry is filed under the customer, so `GetBalance` reads 100, not 60. Read from the code, not yet run.
- Totals 60 -> 61, killed 34 -> 35; survived 15 and no-coverage 11 unchanged. Score 69.4% -> **70.0%** (35 of 50 covered).
- The 60 existing rows do not change. Three runs on bc-demo agree per mutant, as R664 requires.
- **The three rows that carry the demo do not move.** If any verdict differs from this, the re-freeze is not committed, and the difference is explained here first.

## Amended 2027-01-01: prediction for the re-freeze at 72 mutants, identity scheme 51 (written before any run)

**Why.** The last run is from 2026-11-07, at identity scheme 45. A person who runs the example today gets 72 mutants, not
the 61 the texts show. The prediction comes from reading the code and the tests, a dry run, and today's keys compared with
the frozen baseline.

**Which mutants: 61 -> 72. Eleven are new, none is gone, none changes its key or its text.** They come from two operators
that became defaults after the last freeze: `condition-true` (6) and `blank-argument` (5). The dry run says 76 sites and 72
deployed: 8 in the table, 64 in the codeunit. 4 sites are displaced, as before.

**In what order the tests run.** BC runs now use one fixed order for every mutant (R1412): the test that covers the fewest
members first, then by name. Here: `IssueRejectsNegativeAmount`, `IssueRequiresCustomer`, `IssueRequiresExpiryDate`,
`IssueCreatesCard`, `RedeemBlockedCardFails`, `RedeemExpiredCardFails`, `RedeemMoreThanBalanceFails`, `RedeemReducesBalance`.

**The eleven new mutants** (`GiftCard.Table.al` for the first, `GiftCardMgt.Codeunit.al` for the rest):

| Line | Operator | Change | Verdict | Killing test | Why |
| --- | --- | --- | --- | --- | --- |
| 18 | `condition-true` | the condition -> `true` | killed | `IssueCreatesCard` | every customer is refused; the two tests before it expect an error and get one |
| 13 | `condition-true` | the condition -> `true` | killed | `IssueCreatesCard` | every amount is refused; the three tests before it expect an error |
| 25 | `blank-argument` | `CardNo` -> `''` | killed | `RedeemReducesBalance` | the 100 is filed under no card, so the balance is -40 |
| 25 | `blank-argument` | `CustomerNo` -> `''` | **survived** | | no test reads the customer of an entry |
| 25 | `blank-argument` | `Amount` -> `0` | killed | `RedeemReducesBalance` | the balance is -40 |
| 34 | `condition-true` | the condition -> `true` | killed | `RedeemReducesBalance` | every card counts as blocked; the other three redeem tests expect an error |
| 37 | `condition-true` | the condition -> `true` | killed | `RedeemReducesBalance` | as line 34, expired |
| 40 | `condition-true` | the condition -> `true` | killed | `RedeemReducesBalance` | as line 34, too little left |
| 46 | `blank-argument` | `CardNo` -> `''` | killed | `RedeemReducesBalance` | the -40 is filed under no card, so the balance stays 100 |
| 46 | `blank-argument` | `GiftCard."Customer No."` -> `''` | **survived** | | no test reads the customer of an entry |
| 64 | `condition-true` | the condition -> `true` | no-coverage | | no test calls `BlockExpiredCards` |

**The 61 old mutants: no verdict changes and no killing test changes.** I went through all 35 kills in the new order; each is
met first by the test the old report names.

**Totals.** Killed 35 -> **43**, survived 15 -> **17**, no-coverage 11 -> **12**, error 0. Score 70.0% -> **71.7%** (43 of 60).
The baseline is 8 tests, all green.

**The three rows that carry the demo do not move.** `BlockExpiredCards` has twelve no-coverage mutants instead of eleven.

**But the planted bug moves down the list: from tenth of fifteen to TWELFTH OF SEVENTEEN.** Both new survivors stand above
it, since `explain` breaks ties by line. So `explain --top 10` no longer shows the planted bug. `--top 15` does. If the run
puts it below 15, that is a BLOCK too: the number in the texts is not raised again.

**What the report shows today that the old one did not:**
- `failedAtBaseline` and `notRunAtBaseline` are `[]`, `baselinePassed` names the 8 tests, no survivor has `unjudged`, and
  `unjudgedMismatch` is absent.
- `dependencyPackages`, `lethal`, `bcBuild`, `controlVersion`, `baselineWorkDate`, `costlyTests`, `suspendLog: "clean"`, and
  `memberHash` on the rows.
- `twinSites` gains `blank-argument` in `Issue`: its arguments `CardNo`, `CustomerNo` and `Amount` have one shape.
- `likelyEquivalentSurvivors` is **gone**. It held only the `value-rewrite` hint, and R1564 removed that class.
- Caveats as before: `session-warm`, `platform-artifact-kills` (the one `Insert(false)` at line 23) and
  `kills-without-assertion`.

**What blocks.** Any other set of mutants, verdict, killing test, total or `unjudged` is a BLOCK: archive the report, freeze
nothing, report it. A field, caveat or rank that differs from the list above is explained by name before the freeze. Times are
not predicted.

**The runs:** two, on two of bc1, bc2 and bc3, each under a lease. They do not run on bc-demo, the talk's server:
1. Run 1 against the old baseline with `lethal campaign compare`. It must refuse, and the differences must be exactly the
   eleven new keys.
2. Delete `rehearsal.baseline.json`, `campaign freeze` run 1 with `--expect-mutants 72`, and review the diff.
3. Run 2 with `campaign compare` against the new baseline: a match for every mutant, texts included.
4. The report, its events and the figures in the texts come from run 1.

**Added after both runs of 2027-01-01 and before the freeze: what the prediction left out.** Every mutant, verdict, killing
test, total and the planted bug's rank (twelfth of seventeen) came out as predicted, on both servers. Four fields of the
report are new since the last freeze and not in the list above. None of them moves a verdict:
- `testSourceSha256`, `testAlSetSha256` and `publishedTestAlSetSha256` are checksums of the test app's source. The last two
  are equal: the server held the tests of this folder.
- `otherFiles` holds a checksum of each file in the two folders that is not AL source. Here that is the example's
  `README.md` as it stood before its figures were changed for this freeze.
