# PR-748 spec (R1289): skip a mutant whose line no covering test ran in the baseline

> **DECISION (lethal-orchestrator, 2026-12-14): not built, for now. This is choice B of §2.** LethAL has no such option, and no saving named here is available to a user.
>
> **Why:** there is a known way to lose a kill; the guard is a detector, not a proof; and a disagreement turns earlier batches into `error`. That is too much machinery and too much risk for
> two areas.
>
> **What would reopen it, both together:** bcdev's new default test order has landed, and a real suite shows unreached mutants costing hours. The ruling named PR-850's order ("BLOCK"). That one was ruled
> out later the same day; PR-863 prepares a fixed order in its place. Where the text below speaks of PR-850's order, it is out of date.
>
> **What the finding is good for without a skip:** a survivor that no covering test reached needs a new test case; one that was reached needs a better assertion. bcdev measures this
> already (`reachedBy`), and `lethal explain` says it. The summary printed at the end of a run does not.

lethal-preproc, 2026-12-14. **Draft 2,** after an adversary review (§10); draft 2 itself had no second review. Figures are the ones lethal-code checked
(`2026-12-14-pr748-skip-unreached-mutants-check.md`), except where marked **[preproc only]** or **[review only]**. The data and scripts are in `/coord/handoff/PR-748/`; where the text
names `recommendation.md` or `carry-guard.ts`, they are there.

## 0. In short
On bcdev, a first run spends much of its time on mutants in lines that no test reaches. The baseline already stores the lines each test ran. With the option on,
LethAL does not run such a mutant and reports `no-coverage`. Off by default.

**The decision this spec asks for (§2):** the option can still miss a kill, in test apps that carry state between tests. Two checks make that less likely. Neither
proves it away, and I know of no cheap check that does.

**Terms.** *Line*: the mutant's `bcReachLine`, the line BC records for its statement. *Hit*: a test's baseline recorded that line. *Shared session*: a mutant's
covering tests run one after another in one BC session, while every baseline test starts in a fresh one. *Candidate*: a mutant the rule in §1 would skip.

## 1. The rule
A mutant is a **candidate** when ALL of these hold:
1. the backend is bcdev in `fenced` coverage mode, with group runs on and more than one method allowed per call (else the option is refused: §4 needs shared sessions);
2. its object is a codeunit, its grain is `statement`, its coverage attribution is `exact`;
3. it has a `bcReachLine` (a null or missing one is never a candidate);
4. it has at least one covering test, and **every** covering test passed the baseline and has `coverage.lineEvidence`. An absent field keeps the mutant;
5. its object has no naming gap;
6. no covering test hit the line.

Anything else runs as today. The rule reads the baseline of the mutant's own batch. It never uses a replay.
**Two traps for the builder:** `baselineReachOf` returns nothing for fenced maps (they are stored as `procedure` grain), and `pruneBatchOf` reads a missing `lineEvidence` as
"hits nothing". Neither may be reused for this rule.

## 2. The shared session: what is caught and what is not
State left by one test can take the next test to a line it never ran alone. The baseline cannot show that. On E-Documents 7 tests did this, on 5 mutants, 3 of them kills.

**The carrier guard is a detector, not a proof.** Every mutant that runs reports which tests reached its line. A test that reaches a line its own baseline did not
hit is a **carrier**. A candidate with a carrier among its covering tests is not skipped: it runs in full.
- Candidates are decided **last in their batch**. bcdev runs one lane in manifest order, so this is possible.
- Carriers are collected at every test step of every walk, also a first walk that is later repeated (R1174). The stored reach has only the last walk.
- They are stored with the run. A resume starts with the carriers of the runs it continues.

Measured on stored runs (`carry-guard.ts`) **[preproc only]**. Those runs used the reach prune's planned calls, not the ordinary ones, so the ordinary layout is **not measured**:

| area | mutants that ran | carriers | candidates | taken back by the guard |
|---|---|---|---|---|
| E-Mail (one part) | 219 | 0 | 72 | 0 |
| Subscribers | 485 | 0 | 68 | 0 |
| E-Documents, first file | 150 | 7 | 17 | **17** |

It found the one area known to carry state. All 17 were in fact unreached, so there it gives up a correct saving.

**What it does not catch.** A test proves it does *not* carry only where its baseline missed the line AND it did not run first in its session. For most candidates some covering
test never gives that answer: 65 of 72, 60 of 68 and 17 of 17 **[review only]**. Demanding it would keep 142 of the 157, and there would be nothing left to build.
So the clause "no evidence, no skip" of draft 1 is gone: as written it never fired.

**The remaining risk, in one sentence:** a carrier that shows itself only on a candidate's line is missed, unless the audit happens to pick that mutant. In the stored data
there is no such case: 312 candidates, none killed, and none reached in any run that recorded reach.

**Choices:**
- **A (my recommendation): accept it for an option that is off by default,** and say it in the flag's help, the caveat and the guide. `no-coverage` then claims only what is
  known: no green test ran this line in the baseline.
- **B: do not build.** Right if any lost kill is unacceptable, even when asked for.
- **C: prove it per covering list with one shared run without a mutant.** That is the reach prune's replay (PR-671). It exists, and its line was stopped on 2026-12-14.

## 3. The name: `no-coverage`, with a note
Nobody ran the mutant, so it is not `survived`. `no-coverage` already means "no green test executed this on the baseline" (README). R975 does the same for
trigger mutants on al-runner v3.

- **The note:** `[line-not-covered] N covering tests run this procedure; no green test ran this line in the baseline`. If a RED baseline test hit the line, the note names it: then the
  fix is that test, not a new one.
- **The covering tests go in a field of their own,** `lineMissedBy`. `coveringTests` stays empty on a `no-coverage` row, because readers rely on that (the costly-tests table would count
  them as tests that failed to kill).
- **A count of its own** beside the `no-coverage` count.
- **An audited candidate that agrees** is also `no-coverage`, with `audited` in the note. One whose audit gives no answer keeps its own measured result (`error`).
- **A candidate that ran** because of the guard keeps its measured verdict.
- **Left-out company tests:** today a fresh `no-coverage` in an object they name becomes `error` / `left-out-test-reach`. Such a mutant is not a candidate, so it runs as today.

**What moves in the score.** The score is killed / (killed + survived). Skipped mutants leave the denominator, so the score goes UP although no test got better:

| area | today | with the option |
|---|---|---|
| E-Mail (one part) | 146 of 325 = 45% | 146 of 254 = 57% |
| Subscribers | 197 of 559 = 35% | 197 of 491 = 40% |

So:
- the report prints a second score that counts the skipped mutants as survivors. That one can be compared with a run without the option;
- the store and the report record the option. An absent field means "off". `campaign compare`, `freeze` and `--resume` refuse to mix on and off;
- a new caveat says it in words.

**The other choice, a new verdict `not-reached`:** clearer by name, but every reader must learn it, and R975's rows already say `no-coverage` for the same fact. Not recommended.

## 4. The audit, in every run
- **Who:** 1 in 10 of the candidates the guard let through, and at least one per file per batch. The pick hashes the site key **and the run id**, so another run audits others. (Today's
  `pruneAuditPicked` hashes the key alone and would pick the same ones for ever.)
- **What it can do:** one wrong skip is caught about 1 time in 10 per run. It is there to find an area where the rule is broken, not a single mutant.
- **How:** the mutant's covering tests run **in the calls the ordinary walk sends**, with the mutant active. Never one test alone: that repeats the baseline.
- **Order:** the tests are ordered with the kill ledger as it stood at the mutant's own place in the batch, as without the option. The same holds for a candidate the guard takes back.
- **Agrees:** every covering test passed and answered "did not reach". **Disagrees:** a test reached the line, failed, or gave no reach answer (`classifyPruneAudit`, the whole list
  as dropped tests). **No answer:** a transport error, a lost lease, or no call that held two tests although there are two or more. Then the next candidate of that file is
  tried. If none answers, every candidate of that file runs in this batch.

**A batch's skipped rows are written only after its audits have agreed.** That makes a disagreement simple. One is enough, a kill or only a reached line:
1. **first** the run is marked in the store: "the skip was wrong here";
2. the option is off for the rest of the run, and all of this batch's candidates run in full;
3. skipped rows of EARLIER batches become `error` with a named cause. Their build is no longer on the server, so they cannot be re-run here. (PR-671's `markPruneUnchecked` is the model: an
   update plus an event, never a second row);
4. a warning and a caveat name the mutant, the test and what it did.

If the process dies after step 1, the mark stands: readers treat the run's `[line-not-covered]` rows as unchecked, and a resume runs with the option off.

**A batch that ends early** (time budget, stop, unsafe session, or a work date that moved): its undecided candidates are left out, as other mutants that were not run. Never `no-coverage`.

## 5. Not tested: a test that follows the work date
Every stored baseline had the same work date. A test that takes another branch on another date would show it only there. Inside a run the dates agree: a reused baseline with
another date is already refused on the only route that reuses one (`refuseReusedBaselineDate`), and §4 covers a date that moves inside a batch.
**Proof needed:** one sandbox test whose branch depends on `WorkDate()`, run with two dates.

## 6. How it adds to the test order
- **With `--no-kill-ledger`, or PR-850's new order if it is built:** no survivor is walked twice. This option removes survivors and the order makes kills cheaper, so the savings do not
  overlap. The shares below are for this case.
- **With the ledger (today's default):** some skipped mutants would have been walked twice, so it saves more in seconds. Not priced.
- **Other mutants keep their order and sessions.** A candidate that runs and is killed does feed the ledger, for later batches only.

Open until lethal-code's check of PR-850: which order the price is quoted for.

**The price with the guard:** E-Mail about 27% of the mutants' test time (both parts), Subscribers 12-17%, E-Documents' first file about 0. The dispatcher file had 21% before the guard;
its effect there is not known. The audit takes back about a tenth of the saving.

## 7. What else it touches
- **Resume:** candidates are decided again from the resumed run's baseline, with the stored carriers (§2). A skipped row is never carried.
- **`--skip-known-survivors`:** decides first. Those mutants do not run, so they show no carriers: the more it skips, the weaker the guard. The caveat says so.
- **R1409 (PR-857):** leaves `no-coverage` rows out. That stays right.
- **`lethal verify`:** already accepts `no-coverage` rows and runs their tests plus the new ones. One text is wrong for a skipped row: "the mutant survived it" (`leftOutPass`). Nothing ran, so
  the text must say that, and the old covering tests need a first run there.
- **The reach prune** (`LETHAL_BC_REACH_PRUNE`): refused together with this option.
- **Becoming the default** needs a test on another app (all data here is one app) and the owner's or the orchestrator's decision.

## 8. Proof before a merge
1. Red tests, one per clause of §1, and for: candidates decided last; the guard; a carrier seen only in a first walk that is repeated; stored carriers on a resume; each audit result;
   an audit in which no call held two tests; a disagreement in the SECOND batch; a process killed between the mark and the re-run; a batch that ends early.
2. **A fixture with a carrier** (a SingleInstance codeunit in the test app): the guard takes its candidate back. With the guard off and the audit set to pick it, the audit catches it.
3. **The known miss, written down:** a fixture with several candidates in one file, where the bad one shows no carrier and is not picked. Its expected result is the wrong
   `no-coverage`. The test pins the limit, so nobody believes it is covered.
4. The sandbox bcdev gate with the option off: no verdict moves. With it on: a new frozen table, written first, with **at least one named skipped row**. Today's small fixtures have none, so
   one must be added.
5. One live pair on a whole Document Output area, interleaved, option on and off. It needs at least 50 skipped mutants. Pass: every mutant that ran on both sides has the same verdict, and no
   skipped one is killed or reached on the other side. An `error` there is listed and judged by hand (E-Mail has 1 in 72).

## 9. What I am least sure of
- Whether the saving is worth this much machinery: two areas gain, one gains nothing.
- The guard in the ordinary call layout, which no stored run shows.
- 8 to 23 kills per area hang on one hitting test, in one app and 4 files.
- Two scores in one report may confuse more than they help.

## 10. What the adversary review changed (draft 1 to draft 2)
- The guard's evidence clause never fired. Removed, and the guard is now called what it is (§2).
- The audit picked the same mutants every run, and could have run without shared sessions (§1, §4).
- Re-running earlier batches was impossible: their build is gone. Skips are now written after the audit, and earlier ones become `error` (§4).
- A crash or a resume forgot a disagreement. Now it is marked first (§4).
- My claim about `lethal verify` was wrong (§7). `coveringTests` on these rows would have broken the costly-tests table (§3).
- Carriers were lost on repeated walks and on resumes (§2). A red test that hits the line is now named (§3).
- Three proofs could pass with the feature dead (§8).

Confirmed by the review: no route to a false kill; lines and build match in every batch; the score figures; R1409; the work-date refusal.
