# PR-577: a safe reach prune for bcdev (spec, revision 2)

Status: spec only. Nothing is built. The default stays off until the live A/B in §8 passes.
Roadmap: [[R1289]] (measured lever, not shown safe); related [[R1148]] (v3's prune), [[R198]] and [[R206]]
(grouped calls and session state), [[R197]] (kill ledger), [[R1174]] (ledger-order re-walk), [[R1279]] (hybrid gate),
[[R1173]] (target-app SingleInstance carry), PR-303 and PR-330 (v3 prune and its full-DO A/B), PR-466 (acting mode),
PR-575 (the measurement).
Evidence: `/coord/handoff/PR-575/` and `/coord/handoff/PR-577/` (`rules.ts`, `rules.out`, `predicted-moves.tsv`,
`si-symbols.out`, `review-r1.md`). DO data is private: this spec gives counts, file paths and test names only.

**Revision 2** answers the spec-adversary review of revision 1 (`review-r1.md`): S1 to S7 and the MINOR items,
each marked where it lands (for example "(S1)").

## 1. Goal

On BC, a survivor runs every covering test, and most survivor time goes to tests that never run the mutated statement
(PR-575: up to 43% of the tests' own time in DO's mutant runs). This spec designs a prune that drops some of those
tests, chosen so that every mutant's verdict and `killingTest` stay what an unpruned run gives, apart from a named
class of order-dependent `error` verdicts (§3, §8).

Terms used below:
- **S**: the covering tests a mutant's run walks, in walk order. That is R197's kill-ledger order at the moment the
  mutant runs, or the R1174 re-walk's own order for a re-walk.
- **Reaching test**: a test whose run executes the mutant's statement (statement grain, `reachLine`).
- **Decided non-reaching**: §4's evidence says the test does NOT reach. Every other test, undecided included, is
  treated as reaching everywhere below.
- **Warm**: tests that run one after another in one BC session, as `RunMutantMany` runs them (R198). Each call is one
  session, and a mutant's tests use 1–4 calls (PR-577 measured 1.4–1.8 sessions per mutant).

## 2. Why the simple per-test rule is not safe

PR-575's rule T (drop every non-reaching test) assumes tests do not affect each other. On BC each test method is its
own CODEUNIT.Run, so the database is rolled back per method (R198). But **some state is not rolled back: SingleInstance
codeunits keep theirs for the whole session**, and number sequences, isolated storage and server-side files persist
too. So an earlier test can change what a later test sees.
- **SingleInstance is everywhere.** Counted from the symbols DO's tests compile against (`si-symbols.out`):
  - Microsoft: Base Application 90 SingleInstance codeunits, System Application 38, System 19, Test Runner 6,
    `Library - Random` 1;
  - Continia: Core 33, Document Output (the target itself) 11;
  - DO's test app: 7, one of which (`CDO Library - Activation`) is a static subscriber to the test-mode check.
  - So no rule of the form "drop only tests that never touch SingleInstance state" would drop anything.
- **It already moves verdicts.** R206 measured 8 of 741 verdicts on a partner project that are kills only because state
  carries between a mutant's tests in one session. LethAL kept warm runs on purpose, and confirms each such kill with
  an unmutated warm replay of the same sequence (R206 option A).
- **It already causes errors.** PR-575 found an E-Documents test that passes cold and fails in every warm replay with
  no mutant at all.

So the design keeps today's warm semantics, and never changes the tests that run BEFORE a kept test.

## 3. The rules

**Where pruning happens (S4).** Inside the walk, after the walk's order is fixed, per mutant. Never at plan time, as
PR-303 does for v3: the ledger moves during the run, so only the walk knows the final S. Every check that today reads
the covering list keeps reading the FULL list. That includes:
- the attempted-set guard before `survived`;
- R1174's crossing check `ledgerCrossedCodeunits(ordered, noLedger)` and its no-ledger order;
- §G's `contributed`;
- `coveringTests` in the report.

Only the list that is SENT is shortened, and the guard checks that list against the pruned plan.

**Who may be pruned (S1).** Only a mutant where all of these hold:
- statement grain with a `reachLine`;
- `coverageAttribution` is `exact` (never `all-green`, never `object`);
- its object kind is one whose line coverage P1 has shown matches warm reach. For revision 2 that is **codeunits
  only**. A tables leg must show the same before table, page or report mutants may be pruned. All-green exists because
  BC coverage can miss a trigger it executes (`selection.ts`), and PR-504 showed field triggers come back object-level.
- not stranded or hung in an earlier run (`--retry-stranded`): that is evidence against E0, so it runs unpruned.

**Rule E0 (no test reaches).** When every test in S is decided non-reaching, the mutant runs nothing.
- **Verdict:** `survived`, with the note `[bc-reach-pruned: none]` placed AFTER any backend note (`appendNote`'s
  order, so `isNotedSurvivor` still reads backend notes first).
- **Why it is exact.** If no test runs the mutated statement, the run executes only unmutated code, in the same order.
  It is then the same run as an unmutated warm run of S, the run that R206's confirmation trusts.
- **The only exception** is a test that fails in that unmutated warm run (an order-dependent test). Today such a
  mutant ends `error`; under E0 it ends `survived`. That is the predicted move class of §8.
- **Attestation (S5).** §G quarantines a batch whose covered runs never attested. A batch whose mutants are ALL E0
  would therefore look unattested. So each batch with any E0 mutant must first earn one attested covered run, by
  running one of its mutants unpruned. The pick is the first mutant of the batch in run order that has a decided
  reaching test, or else the batch's first E0 mutant. Its E0 verdicts stand only after that.

**Rule SUFFIX (drop what comes after the last reaching test).** Let r be the last test in S that is reaching or
undecided. Drop every decided non-reaching test after r. The note is `[bc-reach-pruned: suffix N]`.
- **Why the kept run matches today's**, checked in code by the review:
  - `coveringRuns` cuts calls as the next `maxMethodsPerCall` items, so dropping the tail only shortens the last call.
  - RunMany's headroom cap reads only elapsed time and the NEXT method's budget, so a dropped tail cannot move a cap
    decision for a kept method.
  - A lost-ack retry resends the same call.
  - R206's warm confirmation replays the call's prefix 1..k, which does not change.
- **One difference** (MINOR): RunMany discovers every codeunit of a call before the first method runs. A codeunit
  dropped from the last call is no longer discovered before the kept tests. R206's replay already rests on the same
  assumption, that discovery does not change test outcomes.
- **Residual risk A.** A dropped test after r could fail ONLY because a reaching test before it left state that is not
  rolled back (SingleInstance, number sequences, isolated storage, files). That is R206's cache shape: a mutated write,
  then a later read that does not run the mutated statement. Today that is a kill; under SUFFIX it would be lost.
  - **Measured on a partner project:** 0 of 2,123 decided kills have a killer outside the warm `reachedBy`, and no survivor's
    non-reaching test failed (PR-575). That is from WARM reach. P1 must show the same against cold lines (S3).
  - **Sampled at run time** by the audit of §5, not guarded: 90% of mutants are not audited.

**Not adopted:**
- **T** (any non-reaching test): it changes what kept tests see (§2).
- **W** (whole codeunits, PR-303's v3 rule): it has the same problem, since codeunits share a session on BC.
- **SESS** (drop whole sessions): it needs call boundaries that do not move.

## 4. Reach before the mutant runs

Today bcdev learns reach only during the mutant's own run (`reachedActive`). Its baseline coverage is reduced to
procedures (`bcdev-backend.ts` `buildFencedCoverageMap`, `granularity: "procedure"`).
- **The data is already fetched.** Each baseline fenced row carries `lineNo` per test, for the artifact's own objects.
  The bucketing throws the line away.
- **Change:** keep each baseline test's set of `(object, line)` in a SEPARATE field beside the procedure
  `CoverageMap`, and feed it to `baselineReachOf` and `reachWhy`.
  - The `CoverageMap` stays procedure-grain, so covering sets do not move. The coverage-differential skill must show
    that.
  - **Persist the field in the `baseline_snapshots` payload, with a `payload_format` bump (S7).** Otherwise a reused
    baseline (`lineEvidenceOf(reused)`) and every resume would prune nothing. An older snapshot reads as "no line
    evidence", so nothing is pruned, and the report says so.
- **Decided, per test:** `reachWhy`'s rules (a passing fresh baseline row with line evidence and no naming gap; the
  isolation mode unchanged) PLUS §3's eligibility. Anything else is undecided, so kept.
- **Frame.** `reachLine` is in the instrumented object's own line frame (`reach-line.ts`), the frame `line-map.ts` maps
  BC rows in. P1 proves the two agree.

**P1 (live, before any prune is built) (S3).** Build only the line evidence and run one baseline on a DO server. Then
compare against PR-427's delivered WARM `reachedBy`, per mutant on the full site key, over EVERY decided-eligible
mutant, kills included.
- **Population.** Report the number of (mutant, test) pairs compared and the number undecided.
  - Pre-committed floor: at least 80% of the warm `reachedBy` pairs in the slice's codeunit mutants are decided on
    the cold side. Below that, P1 FAILS as vacuous.
- **Pass:** 0 pairs where the warm run reached and the cold lines say "not reached". That covers every killer.
- **Also reported, not failing:** pairs that reached cold but not warm. They cost saving only.
- **Then regenerate** `predicted-moves.tsv` and §9's figures from the cold evidence (S7), and pre-commit THOSE before
  the A/B.
- **If P1 fails,** the prune needs warm evidence. That design is not in this spec.

## 5. The audit (sampling residual risk A and cold/warm reach)

With the prune on, 1 in N pruned mutants also runs the full S in shadow (N = `LETHAL_BC_REACH_PRUNE_AUDIT`, default
10). The choice is a hash of the full site key, so a resume audits the same mutants.
- **Which result counts (S6):** the shadow run is today's run, so its verdict is the one recorded.
- **Match:** the same verdict and `killingTest`; no dropped test reached the statement in the shadow run; and every
  dropped test passed. The one exception (S2): a dropped test that also fails in R206's unmutated warm replay is
  order-dependent, and is recorded as `[audit: order-dependent test]`, not as a mismatch. That is the same class E0
  and SUFFIX are allowed to move.
- **Mismatch:**
  - pruning stops for the WHOLE run, every lane included (`runMutantsParallel` reads one shared flag), and the rest
    of the run runs unpruned;
  - the warning `bc-reach-prune-audit-mismatch` names the mutant, the test, and every mutant pruned before it;
  - the run persists an `audit-failed` state, and exits with a code a driver must not treat as a pass.
- **A resume of an `audit-failed` run** is refused unless it re-runs every pruned row unpruned (`--rerun-pruned`).
  A carried pruned survivor never stands in such a run.
- **The report says** how many mutants were audited, how many matched, and how many were order-dependent.
- **Cost:** a tenth of the saving (§9).
- The audit's own shadow runs also consume number-sequence values. That is the same exposure as §6's.

## 6. How it composes

- **R907 and the hybrid gate (R1279).**
  - The evidence is BC's own baseline lines, never v3's, so R907's flagged v3 passes do not enter.
  - `coveringTests` (the hybrid gate's `C_bc`, G5) stays the full S. Dropped tests go in a separate `prunedTests` field.
- **Kill ledger (R197).**
  - S is ordered first, then pruned.
  - SUFFIX keeps every kill, so the ledger grows exactly as it does unpruned.
  - E0 mutants add nothing to the ledger, as their unpruned survived run would not.
- **R1174 re-walk (S4).**
  - The crossing check and the no-ledger order are computed on the FULL S.
  - If a re-walk runs, SUFFIX is applied to the re-walk's own order, so it is a prefix of today's re-walk.
  - PR-427's reports hold 0 R1174 kills in the slice. So the A/B cannot show this path, and a unit test with a stateful
    fake must pin it.
- **Warm confirmation (R206).** A kill under SUFFIX is confirmed by replaying the kept prefix unmutated, which is the
  same replay as today's.
- **§G attestation (S5).** See E0.
- **Resume.**
  - The flag, the audit share and the `audit-failed` state are part of the run's identity: a resume across a change
    of any is refused by name, as PR-303 rule 6 does for v3.
  - The store must persist each mutant's prune marker and `prunedTests` (PR-575 found the store keeps no reach), and
    the baseline line field (§4). A carried pruned survivor must never read as an ordinary one.
- **Acting mode (PR-466).**
  - It still stops only at a mutant boundary.
  - Its monitor compares passing tests' times with their baselines, and fewer tests run. If a pruned run falls below
    its minimum-sample rule, acting mode keeps its shadow-only behaviour for that run and says so.
- **State that is not rolled back** (number sequences, isolated storage, files) carries across sessions and mutants.
  - Dropping tests changes what later tests get, and so does R197's reordering today.
  - The A/B covers it: any move it shows is a BLOCK.
- **Report.**
  - New fields: `prunedTests`, and a run-level prune summary (rule counts, seconds dropped, audits).
  - A caveat that says the residual risk is SAMPLED.
  - This is the full SessionReport ripple of CLAUDE.md (events, fold, report, schemas, snapshot, sample reports).

## 7. Knobs

- `LETHAL_BC_REACH_PRUNE`: unset means off; `on` means on; any other value is refused.
  - It is refused on any backend but bcdev.
  - It is independent of `LETHAL_V3_REACH_PRUNE`.
- `LETHAL_BC_REACH_PRUNE_AUDIT`: an integer from 1 to 100, the "1 in N" share.
- `--rerun-pruned`: on a resume, re-runs every pruned row unpruned (§5).

## 8. The pre-committed live A/B

- **Where:** a DO-capable BC 29 server (bc4 or bc5, by hand-over from lethal-bugs/DOTests), under a coord lease, one
  run at a time.
- **What:** DO 03fe79a6 and its test app, both arms on the same LethAL commit, with the flag off (A) and on (B, audit
  share 10), and the same baseline snapshot, carrying the line field.
- **Slice:** about 72,000 s of test time in A. B is predicted to drop about 24,700 s, from the codeunit figures of
  `rules.out` (Subscribers 2,254, edocs-a 5,510, f4-a 16,987), regenerated after P1:
  - Subscribers, all of it (`CDOSubscribers.Codeunit.al`);
  - E-Documents, the two files of PR-427's edocs-a (`CDOeDocumentsDispatcher.Codeunit.al`,
    `CDOElectronicDocumentMgt.Codeunit.al`);
  - Email, PR-427's f4-a scope (the first half of `CDOEMailHandler.Codeunit.al`).
  - Every one of these is a codeunit, which is §3's eligible kind.
- **Determinism control (MINOR):** A runs twice on Subscribers AND on the E-Documents files (A′). A key where A and A′
  differ is reported as non-deterministic, and makes the A/B inconclusive for that key, never a pass.
  - edocs-a holds 15 `warm-confirmation-incomplete` errors that depend on timing.

**Pass:**
1. **The arms are complete and equal.** Both have the same key set (the full site key), with no budget stop and no
   `batch-invalidated`.
2. **For every key, B equals A** on verdict, `killingTest`, `cause`, `killPosition`, `warmKills` membership and
   `coveringTests` (MINOR).
   - The only exceptions are the keys of the regenerated `predicted-moves.tsv` (§4). Each must move from `error` to
     `survived`. The revision-1 list, from warm evidence, has 16, all in E-Documents: 10 in
     `CDOElectronicDocumentMgt.Codeunit.al` and 6 in `CDOeDocumentsDispatcher.Codeunit.al`.
   - A predicted key that does NOT move is a difference too.
3. **No dropped test reached (S3).** For every key, A's `reachedBy` is a subset of B's kept tests.
4. **The audit is clean.** 0 audit mismatches. Order-dependent records are allowed only for keys on the predicted list.
5. **B pruned what was predicted (S7).** B's E0 and SUFFIX counts per area are within ±5% of the regenerated
   prediction. A B that prunes nothing FAILS.
6. **P1 passed first,** with its population floor.

Any other difference is a BLOCK, and so is an inconclusive key that is a kill in either arm.

**Speed figures, to report, not to pass on:** B's test seconds and wall time against A's, per area.

**Not exercised by the A/B, and pinned by unit tests instead:**
- the R1174 re-walk path (0 such kills in the slice);
- the all-green and object exclusions (no table mutants in the slice);
- the §G attestation pick;
- the audit-failed resume refusal.

## 9. Expected saving on DO after the safety rule

From the PR-575 data, from WARM reach (`rules.out`). The shares are of the tests' own time in mutant runs, 252,781 s
over the four areas. These figures are re-stated from cold evidence after P1.

| rule | seconds dropped | share | note |
|---|---|---|---|
| T (not safe) | 109,340 | 43% | PR-575's upper bound |
| **E0 alone** | **75,358** | **30%** | 985 mutants run nothing |
| **SUFFIX (includes E0)** | **84,423** | **33%** | the proposal, before the exclusions below |
| SUFFIX with the 1-in-10 audit | about 76,000 | about 30% | the audited tenth runs in full |
| SESS (not adopted) | 90,892 | 36% | needs fixed call boundaries |

- **§3's codeunit-only eligibility cuts this sharply** (`rules.cu.out`, the same data limited to `.Codeunit.al`
  files):

| rule, codeunits only | seconds dropped | share of 252,781 s |
|---|---|---|
| **E0 alone** | **30,184** | **12%** |
| **SUFFIX (includes E0)** | **35,147** | **14%** |
| SUFFIX with the 1-in-10 audit | about 31,600 | about 12.5% |

  - By area: Email 23,843 s, E-Documents 6,312 s, Queue 2,738 s, Subscribers 2,254 s.
  - The tables hold 49,276 s of SUFFIX's 84,423 s: Email's template header and line tables, and Queue's tables. That
    is the larger half, and it returns only when a tables leg shows BC's line coverage matches warm reach there.
  - Each batch's attested run (§3) costs a little more, not yet measured.
- **So the honest first figure is about 12–14% of DO's per-mutant test time.** A tables leg could take it towards 30%.
- E0's wall-time saving is larger than its test time, because it also removes calls, activations and confirmations.
- These shares rest on PR-575's caveats: reach for carried mutants comes from event files, and Queue and E-Documents
  are partial.

## 10. Build order (each step with its own red tests and review)

1. Line evidence on bcdev (§4) with snapshot persistence, behind no flag: it changes no verdict. Then the
   coverage-differential skill: no covering-set move.
2. P1, live. **Stop here if it fails.** Then regenerate the predictions.
3. The prune (E0 and SUFFIX) inside the walk, with the eligibility of §3, the R1174 handling, the §G attested run,
   the audit, the resume refusals and store persistence. All behind the flag.
4. The report fields and the caveat.
5. The acting-mode minimum-sample check.
6. The A/B of §8. The default stays off unless it passes, and the orchestrator decides the default.
