# PR-605: P1-warm pre-commitment (the PR-585 prune spec, revision 4a, §6 and §8 step 4)

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Written 2026-12-02 by lethal-preproc, BEFORE any leg runs. The legs run under PR-606 (the spec's step 3: shadow mode,
the replay caller, the planner and the report fields) once it has landed. Nothing below may change after a leg starts.
A change needs a new dated revision of this file, committed before the leg it affects.

**Revision 2 (2026-12-02, before any leg; from PR-606's Opus plan review, `/coord/handoff/PR-606/plan.md` §12):**
- A1 and A1′ run `LETHAL_BC_REACH_PRUNE=plan` (planned calls, no replays), not `off`. Revision 1's `off` would have made
  A1 today's chunking at a 420 s ceiling, so A1 against A would have mixed layout moves with replay moves.
- The double-replay disagreement is defined (§3 rule 4), and both replays of a key are always fresh.
- P-b is scored from a fixed input and no longer conflicts with criterion 1 (§4).
- The scorer's joins are by test ref (`testKeyOf`) and the full site key, never by bare test name.

**Revision 3 (2026-12-02, before any leg; PR-613, orchestrator's ruling (a)):**
- **Warm-up:** only the E-Documents run names `--bcdev-warm-up "CDO Duplicate EDoc Send Tests.Send_WhenDeliverableEDocQueueEntryExists_SkipsImmediateSend"`
  (codeunit 68979). `--bcdev-warm-up` matches only tests inside a run's `--tests-only`, and 68979 is in
  `src/Features/EDocuments/`, so Subscribers and Email run no warm-up. If an area's first baseline test times out, that
  area's leg is VOID and reruns with a warm-up test from its own area.
- **Area order in every leg:** E-Documents, Subscribers, Email (A′ and A1′: E-Documents, Subscribers).
- **The slice as PR-427 ran it:**
  - E-Documents = edocs-a: `--lines CDOElectronicDocumentMgt.Codeunit.al:1-269 --lines CDOeDocumentsDispatcher.Codeunit.al:1-105`,
    `--tests-only src/Features/EDocuments/**`.
  - Subscribers: `--only CDOSubscribers.Codeunit.al`, `--tests-only` SendOnPosting/** and HandledState/**.
  - Email = f4-a: `--lines CDOEMailHandler.Codeunit.al:1-650`, `--tests-only src/Features/Email/**`.
- **"The same baseline snapshot":** one results store per area, shared by all five legs. Leg A measures each area's
  baseline, and the later legs reuse its snapshot (same batch hash, test app, server generation, BC build and control).
  A leg that re-measures a baseline instead says so, and its moves are read with that in mind.
- Driver: `/coord/handoff/PR-613/run-leg.sh`, run from `/work/lethal-wt/pr-613` at c29c686d7.
- **Selector ids, as PR-427's config:** `--selector-id 6175468 --control-id 6175467 --table-id 6175466` (the top of the target app's
  id range). The bc6 config has no `selectorIds` section, and the default 79199 is refused outside that app's ranges; the
  first start of leg A stopped there, before any server call. Passed as flags, so the config file is unchanged.

**Revision 4 (2026-12-03, before any further run; PR-613, orchestrator's ruling):**
- **Why:** leg A's E-Documents run was stopped at 00:45:53Z (rc 7, the signal stop) for the owner's server1 crash
  test (kraken, owner-approved, from 01:00Z). The cause is that test, not the data. It had scored 157 of 173 covered
  mutants. A reach-prune run refuses `--resume` (PR-606, S3), so it cannot be picked up.
- **Leg A's E-Documents = the stopped run (store run 1) plus a top-up run** of the 16 covered mutants it did not
  score. All 16 are on lines 71–103 of the dispatcher codeunit, so the top-up runs `--only` that file with
  `--lines` 71-103. Everything else is leg A's: same config, flags, warm-up, LethAL
  commit and store (`edocs/store.sqlite`).
  - A different line filter is a different instrumented tree, so the top-up measures its own baseline (its batch hash
    differs). Its cold lines come from that baseline.
  - `--lines` keeps every mutant whose span touches those lines, so the top-up also re-runs some keys run 1 already
    scored (at least the `empty-block` at line 65, whose block ends at line 74).
- **The join** (`/coord/handoff/PR-613/score-joined.ts`, `--expect 16`):
  - Run 1's row stands for every key it scored. The top-up adds only the keys run 1 did not score, and it must add
    exactly 16.
  - A key both runs scored is never counted twice. It is listed side by side (verdict, killer, cause, decision) as a
    determinism check.
  - Both runs must carry one run marker, shadow with the double replay.
  - If the join is not clean, the area reruns whole instead.
- **Reporting:** both runs are reported side by side. The 157 are reported as stopped at 00:45:53Z, rc 7.
- **Order after kraken's all-clear, under the load rule:** the top-up, then the `subs/A.report.json` stop file is
  deleted (with a run.log line), then Subscribers and Email.

**Revision 5 (2026-12-03, before Subscribers measured anything; PR-613):**
- **Why:** §2 says the exclusion `CDO Duplicate EDoc Send Tests.Send_WhenUnderlyingJobQueueEntryIsOnHold_StillSendsImmediately`
  applies "in every area". But that test is an E-Documents test, and outside E-Documents' `--tests-only` it matches
  nothing. LethAL refuses an exclusion that matches no test. Leg A's first Subscribers start (01:24:12Z) stopped there
  after 3 s, with no baseline, no mutant and no store run.
- **Change:** the exclusion is passed only in E-Documents (and its top-up), as PR-427's own areas did: its Subscribers
  and Email runs had no exclusion.
- **This moves no figure:** excluding a test the area does not have, and not excluding it, run the same tests.
- The refused attempt's files are kept as `subs/refused1.A.*`.

## 1. Where and what

- **Server:** `bc6`, BC 29.0.54011.57673 W1, on server1 (lent by the owner for this work on 2026-12-02). It runs under a
  coord lease, one leg at a time. LethAL Control 1.0.0.34 (pinned build sha256 `72ae681b…`). `bc4` and `bc5` stay on
  1.0.0.29 and are never used.
- **Setup:** lethal-bugs' kit (`/coord/handoff/PR-427/do-setup-kit.md`): `bc-linux-setup --server bc6`, clear-quarantine,
  the 7 partner 30.0.0.0 apps through the partner publish script (one at a time), then the partner project and its test app through the bc-dev
  publish, then doctor. The only data seeded is the kit's CDO Setup row (R1283). `bc-linux-setup --with-continia` is
  bc3's BC 28.4 stack and is refused on every BC 29 server, so it is not used.
- **The run config is not drift** (added after PR-605's setup, before any leg): every leg uses
  `/coord/handoff/PR-605/bc6/lethal.config.bc6-do.json`, built by `/coord/handoff/PR-605/make-do-config.ts` from
  `bc-linux-setup`'s bc6 sandbox-app config. It differs in exactly two fields:
  - `bcdev.packageCachePath` names DO's own `.alpackages` (`/coord/handoff/PR-427/do-app/.alpackages`), because the
    setup's symbol cache for bc6 holds no Continia package, and the doctor's `dependencies` check fails without them;
  - `ciSessionKind` is `client` (PR-307; DOTests' setting).
  If the server is set up again, the config is rebuilt the same way, and that is not a change to this pre-commitment.
- **Code under test:** a partner project at `03fe79a6`, the apps `/coord/handoff/PR-427/build/do-app.app` (sha256 9018b8b5…) and
  `do-test.app` (f5abccd7…). Sources `/coord/handoff/PR-427/do-app` and `/coord/handoff/PR-427/do-test`.
- **LethAL:** every leg runs on ONE LethAL commit (PR-606's merged head), and its sha is recorded in each leg's log.
- **Slice:** PR-577 r2 §8's slice, unchanged:
  - Subscribers (`CDOSubscribers.Codeunit.al`);
  - E-Documents (`CDOeDocumentsDispatcher.Codeunit.al`, `CDOElectronicDocumentMgt.Codeunit.al`);
  - Email, the f4-a scope (the first half of `CDOEMailHandler.Codeunit.al`).
- **Run settings,** the same in every leg except the knob each leg names: `--backend bcdev`, `ciSessionKind: client`,
  `--no-kill-ledger`, `--allow-large-run`, `--stop-hung-sessions`. Exclusions are those of DOTests' areas:
  `CDO Duplicate EDoc Send Tests.Send_WhenUnderlyingJobQueueEntryIsOnHold_StillSendsImmediately` in every area. One
  warm-up test (`68979.Send_WhenDeliverableEDocQueueEntryExists_SkipsImmediateSend`, or `--bcdev-warm-up`) runs
  before each baseline.

## 2. The legs (spec §6)

| leg | prune | ceiling / P | replays | runs |
|---|---|---|---|---|
| A | `shadow` | 420 s / 30 s | yes, each key TWICE (§3 S7) | Subscribers, E-Documents, Email |
| A′ | `shadow` | 420 s / 30 s | yes, twice | Subscribers, E-Documents |
| A1 | `plan` (revision 2) | 420 s / 30 s | no | Subscribers, E-Documents, Email |
| A1′ | `plan` (revision 2) | 420 s / 30 s | no | Subscribers, E-Documents |
| A0 | off | today's defaults (ceiling 300 s, floor 180 s, grace 30 s) | no | Subscribers, E-Documents, Email |

Order: A, A′, A1, A1′, A0. Every leg starts from the same baseline snapshot.

**Every open request stays under BC's 480 s OData limit** (R1296): ceiling 420 s plus 30 s grace = 450 s. A leg whose
log shows any request cut by the client or by BC (an `in-flight-unknown` with "The operation timed out.", or an HTTP
408) is VOID, and so is anything after it on that server. The server is then recovered before any rerun.

**A leg that overlaps a server1 suspend** (`/coord/host/sleep.jsonl`) **or a server1 crash/reboot is VOID** and is rerun
from its start, after the setup is redone if the databases were wiped. It is never scored.

## 3. P1-warm passes only if all of these hold (read from A; spec §6 S6)

The denominator is ALL warm pairs (a mutant and a test in its covering set) of ALL eligible codeunit mutants in the
slice. A pair is UNDECIDED when it has no replay, a non-pass replay, a deviated layout, a key whose two replays disagree,
or a null `bcReachLine`.

1. **0 false drops:** 0 pairs where the mutant's own warm run reached its `bcReachLine` and the union (warm replay OR cold
   baseline line) says "not reached".
2. **At least 80% of the denominator decided.**
3. **0 shadow kills by a dropped test:** no mutant in A was killed by a test the rules would have dropped.
4. **The double run is reported:** the number of keys whose two replays disagree. Two replays of a key DISAGREE when
   one gives evidence and the other none, or when any test's hit at any eligible mutant's `bcReachLine` in the batch
   differs (revision 2). A key gives evidence only when both replays give evidence and agree.

Also counted and reported, and never read as "not reached": pairs whose test the mutant's own walk never answered
(the walk stopped first, or `reachedActive` was unanswered). Such a pair cannot be a false drop, and it is not in the
denominator's "decided" count unless the union decides it.

If P1-warm fails, the series STOPS: no leg B, and the failure goes to the orchestrator with its pairs listed.

## 4. Pre-committed predictions (scored and reported; a miss is reported, and only §3 gates)

- **P-a. The double run:** 0 keys disagree. If any key disagrees, then (spec §3 S7) leg B uses PR-552's rule: evidence
  only where both replays agree, and the key is off when they disagree. That rule is committed HERE, before B, so it
  holds whatever A shows.
- **P-b. The warm-only reach of revision 2 §1** (edocs-a M0070–M0073, 26 pairs reached only warm, by tests such as
  a partner XML-session test codeunit's): every one of the 26 is decided "reached" by the warm replay, or is undecided. None
  is "not reached".
  - The 26 pairs are a FIXED input, `/coord/handoff/PR-606/pb-pairs.tsv`: PR-578's MISMATCH rows for those mutants
    (`/coord/handoff/PR-578/p1-result.txt`), joined to PR-427's edocs-a report by the full site key, written before A.
  - Scoring (revision 2): a pair that A's own walk reached and the union says "not reached" fails criterion 1 (it is a
    false drop). A pair that A's own walk did NOT reach (the planned layout removed the warm-only reach) is a P-b miss,
    reported with its key, and not a criterion 1 failure.
- **P-c. Order-dependent sequences give no evidence,** so A's regenerated predicted-move list (PR-577 r2 §4) is EMPTY.
- **P-d. Layout:** no survivor sequence's plan caps at 420 s / 30 s (spec §3.1 on PR-427's data). A leg A key with a
  deviated layout is counted and listed.
- **P-e. A against A′ and A1 against A1′:** the same verdict, `killingTest` and `cause` for every key, except keys that
  are already timing-dependent (edocs-a's 15 `warm-confirmation-incomplete` errors), which are listed and scored as
  non-deterministic, never as a pass.
- **P-f. A1 against A, and A0 against A1:** the moves are reported per key, for the orchestrator's ruling (spec §6). They
  are never counted as prune differences, and they gate nothing here.

## 5. Cost (spec §7; reported, does not gate)

- Replays: about 9,300–13,500 s of test time for one replay per key, so about 18,600–27,000 s for leg A's double run.
- Wall time per leg and per area is reported. Each figure is cross-checked (owner's rule, 2026-12-02): rate × seconds
  per item ≈ elapsed, or a measured explanation.

## 6. Result (PR-613, leg A, 2026-12-03): P1-warm FAILS criterion 2

Full result: `/coord/handoff/PR-613/result.md`.
- **Criterion 2: FAIL.** 21,684 of 32,999 pairs decided, 65.7% (at most 66.0% with Email's 3 unrun mutants). By area:
  - E-Documents 10.7% (1,347 of 12,553);
  - Subscribers 100% (6,086);
  - Email 99.2% (14,251 of 14,360).
- **Criteria 1, 3 and 4 held in every area:** 0 false drops, 0 kills by a dropped test (446 kills, all with a killer),
  and 0 keys whose two replays disagree.
- **The cause:** one order-dependent E-Documents test (a partner
  test) fails, with no mutation, the planned
  call that holds it (call 2, 8, 9, 10 or 14, depending on the key). That ends the replay of every key whose sequence
  holds it (7 of 11) and deviates every such walk. It covers 89% of E-Documents' pairs. The
  P2 proposal is R1332.
- **Predictions:** P-a met; P-b met (26 of 26 undecided, none "not reached"); P-c observed but its move list was not
  computed; P-d met (0 caps; deviated keys 53 / 0 / 1); P-e and P-f not run.
- **Per §3, the series stops.** No leg B, and the orchestrator also cancelled A′, A1, A1′ and A0, since they cannot
  pass criterion 2 under these rules.
- **What changed during the run, each written down before the run it affected:**
  - E-Documents is the stopped run's 157 mutants plus a 16-mutant top-up (r4). The stop was for the owner's crash test.
  - Email was quarantined 3 mutants short, after bc6 slowed about 19× and then failed. kraken restarted bc6, and it was
    released healthy. bc6's slowdown is R1320 evidence.
