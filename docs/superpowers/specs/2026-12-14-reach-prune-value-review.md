# Check of reach-prune-value.md (lane code, 2026-12-13)

The page is `2026-12-14-reach-prune-value.md`; the scripts are in `/coord/handoff/PR-746/value/`. The corrections below are in its version 3.

Read against draft 2. Offline and read-only; no server was used. Code read at lane-code e12086e9b (master 9e93ddb41 merged in). Own scripts, none
importing price-areas.ts: `review-code.ts` (areas), `review-stops.ts` (killers), `review-email.ts` (the E-Mail pair), each with its `.out`.

## Verdict
**Claim 1 is confirmed from the code, with one nuance that matters.** After a test change `on` drops nothing. Lent evidence needs the same
instrumented app, tests and server. But "the saving can only be had on a run whose answers we already have" is too strong: **after a change to
ANOTHER app file, with the same tests, `on` keeps nearly the whole saving on E-Mail** (+38% to +46%, against +38% to +48% with lending). The
recommendation still holds, because `--skip-known-survivors` covers that case too.

## 1. When `on` can drop or lend
**Where a test can be dropped.** The mutant loop reads the decision in one place (`pruneQual?.act === true`, orchestrator.ts). `act: true` comes only
from `decideQualification`. Everything else runs as `plan`.

| Change | Drop? | Lend? | Why |
|---|---|---|---|
| a test, or a dependency of the test app | no | no | the record is found by (file, lineage), an exact match. The lineage holds `testAppHash` and `testAppDeps` |
| the mutated file | not in that file | no | `sourceSha256` differs; any byte counts, a comment too |
| another app file | **yes** | no | the target app is not hashed in `testAppDeps` (only its id), so the lineage stays. `batchHash` changes, so every sequence key misses |
| the choice of mutants | **yes** | no | same reason: the mutants are in the instrumented `.al` files, which `hashAlTree` covers |
| only `--tests-only` or `--exclude-test` | may drop | only for sequences that stay the same | the test app is the same, and the sequence key holds its test list |

I found no path that drops after a test change, and none that lends across two instrumented apps.

**Limits the page does not name**
- **The 7 days run from the shadow run and are never renewed:** `on` refuses the double replay, so it never seeds. Evidence also stops being lent
  after 3 lending runs without an audit.
- **The lineage also holds** the BC build, the control version, the installed app versions, the coverage mode and the **work date**. The work date is
  the last posting date in a demo company, and otherwise today's date. The stored DO evidence says 2026-11-01 on a run of 2026-12-05, so
  it is fixed there. In a company that is not a demo company the record would be good for one day.
- **A bare restart keeps the server generation; a forced lease reset makes a new one.** A rebuilt database has a new database id.
- **After a change in the choice of mutants, the decision still uses the first run's sums.** With fewer mutants it can act where the net is negative.
  That costs time, never a verdict.

## 2. The figures per area
**My own script gives the same figures from the same stores,** to the rounding. One difference has no effect on your table: for PR-613's E-Documents, which
has two runs in one store, you priced run 1 and I took both.

**The same drops, priced with each test's median time under a mutant in PR-427's real runs** (a different run, so not this run's slowdown):

| Area | Your lend range | Lend, PR-427 times | Your "one replay each" | One replay, PR-427 times |
|---|---|---|---|---|
| E-Mail | +40% to +48% | +38% to +40% | +39% to +46% | +38% |
| Subscribers | +9% to +16% | +11% to +13% | +7% to +12% | +10% |
| E-Documents, Mgt (A2) | +7% to +15% | +7% to +10% | -3% to +7% | +2% |
| E-Documents, Mgt (D1m) | +11% to +14% | +4% to +7% | +8% to +9% | +1% |
| E-Documents, Dispatcher (A2) | 0 | 0 (does not qualify) | 0 | 0 |
| Queue (Q1) | 0% to +1% | 0% to +2% | -1% | -2% |

- **No real run contradicts the page.** E-Mail holds at the low end. The Mgt file can be as low as +4%, so its range should start there.
- **This is a price check, not a real `on` run.** `on` has never run on DO (R1402), and which tests are dropped comes from the same shadow runs.
- **The E-Mail shadow run covers the first part of the file only:** 400 mutants in lines 38 to 642, of which 326 have covering tests. PR-427's two
  halves (f4-a, f4-b) hold 1,028 mutants over lines 38 to 1604. So the 40-48% speaks for about 4 in 10 of the file's mutants.
- **That run also never finished** (no `finished_at`), so it would not have qualified anything by the product's own rule.
- **No verdict would have moved in these stores:** on killed mutants with a decided drop (18 E-Mail, 6 Subscribers, 10 in each of A2, D1 and D1m), the
  killer was always a kept test.

## 3. The expected PR-746 result
**Same range: +387 to +1,162 s** at run times, from A2 (607 to 986), D1 (387 to 586) and D1m (1,004 to 1,162), with the full skipped time counted
because D2m is a shadow run. Two cautions:
- It is three runs of one file, and D1m holds 91 of the 115 mutants.
- The upper end moves with the server's speed. At PR-427's times D1m alone gives 1,160 to 1,880 s. A result above 1,160 is not a surprise.

## 4. Who repeats a run unchanged?
I know of nobody. The nearest real case is a regular full run after app changes with the same tests, within 7 days: every unedited file could still
drop, without lending. I know of no one who runs that on bcdev today.

## Draft 2, claim 1: `--skip-known-survivors` already covers it
**Right, and it covers more than the unchanged repeat.** When the source changed, `carryRecord` rule 2 still skips a survivor whose own procedure is unchanged
and which has no twin in its file. So it also covers "another file changed", where `on` still has its saving. The test app must be the same there too.

**Setups where it skips nothing on an unchanged repeat, from the code:**
1. **Another area ran in between, in the same store.** It reads only the LATEST finished run of the project. Run area A, then B, then A again, and
   A's survivors are not found. The prune's record is per file and would still be found. This is the one ordinary DO setup I see. One store per area
   avoids it.
2. The earlier run was itself a prune run (shadow or `on`): its survivors are never lent.
3. The earlier run did not finish. The prune has the same limit.
4. The test app was not proven. The prune has the same limit.

`itest:lend`'s 17 of 17 is on the fixture. I found no record of the flag used on a partner project. A quick search, not a full one.

## Draft 2, claim 2: E-Mail at 0.37-0.42 of the default
**Fair as an estimate; I would write 0.37-0.45.**
- **The mutants match better than you feared:** all 318 pairs behind the 0.69 are in the same file and among the 326 shadow mutants, 77 of the 81 decided
  stops included.
- **The share holds on one price list:** over those 318, the stops are 13,639 s of 32,681 s without the ledger (42%). Less the audits and one replay each,
  that is about 35%, so 0.69 x 0.65 = 0.45.
- **I could not reproduce the 0.69 itself.** The stores keep a survivor's deciding walk only, not the re-walk the ledger causes, so they give 1.00 for survivors
  and 1.55 for kills. The 0.59 comes from the event files, and I relied on the earlier checks of it.
- With PR-512's other way to price a resumed run (0.64), the range would be 0.34-0.42.

## What I would change on the page
1. The headline: "the full saving needs an unchanged run; after a change to another file most of it can remain, but `--skip-known-survivors` covers that too".
2. The E-Mail row: the first 400 of the file's 1,028 mutants, from a run that did not finish.
3. The Mgt row: from +4%, not +7%.
4. The limits in section 1, above all that `on` never renews its own record.

**I agree with the recommendation:** run neither PR-746 nor PR-849 now.

## Not checked
- I ran no LethAL code. Section 1 is from reading, and no test was written for it.
- PR-671's tests, and whether the lineage hash of a real DO test app moves on a comment-only change.
- "About 2,700 lines", the cost in nights, and the Subscribers 1.03-1.13.
- Whether the baseline's coverage already shows the never-reached mutants (your new first step).
- Wall time. Everything here is test time.
