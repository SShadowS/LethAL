# PR-562: E3, the hybrid run's DO evidence run, pre-committed (r3)

lethal-preproc, 2026-12-01 (coord PR-562). This pre-commits step E3 of `2026-12-01-hybrid-v3-bc.md` (§7, with its
amendments 1-4), so that it can start as soon as al-runner's #8002 fix is in a gated `current`. Nothing here runs before
that. No code changes and no default changes.

Inputs:
- PR-551's joins and gap report (`/coord/handoff/PR-551/`);
- the gate itself, applied offline to PR-551's data by `/coord/handoff/PR-562/e3-gate.ts` (its output is `e3-gate.json`
  beside it), using `gateMutant` from `packages/runner/src/hybrid-gate.ts`;
- PR-558's E2 driver (`/coord/handoff/PR-558/e2/`) as the pattern for the commands.
- PRIVATE: DO data. Counts, paths and test names only here.

## 0. Amendment 1 (r2): the spec-adversary review of r1 (Opus, 2026-12-01)
The review found 4 SERIOUS and 5 MINOR issues. I checked findings 1 and 5 in the code and data. Each fix below OVERRIDES the
section it names.
1. **Trusted rows that disagree with BC, by key (adds to §6 and §7).** `e3-gate.ts` now writes
   `/coord/handoff/PR-562/e3-trusted-diffs.tsv` (482 rows, NO-8002).
   - **5 trusted v3 kills are not BC kills:**
     - 4 are the session kind (R895): Email `CDOEMailTemplateManagement` line 1888 (a RequestPage) and `CDOEMailHandler`
       line 1542, and Queue `CDOQueueManagement` lines 65 and 66 ("the dialog box is not open"). PR-551's v3 runs were
       client sessions; E3's v3 runs use `noClient` (§5.1).
       - **Prediction:** on E3, all 4 are v3 `survived`, equal to BC.
       - **If any stays a v3 kill while BC survives, Email (a required area) BLOCKS** (§8).
     - 1 is BC `error` (Email `CDODocumentTemplateLine` line 473): not comparable (§7.3).
   - **477 trusted v3 survivors are BC kills** (Email 293, Subscribers 40, Queue 115, E-Documents 29). In every one, BC's
     killer is an #8002 test, so the counterfactual left v3's verdict as today's.
     - **Prediction:** on the fixed build, EVERY one of them is a v3 kill (or leaves the trusted set).
     - **Any that stays a trusted v3 survivor is a §7.1 difference: BLOCK.**
2. **compare.ts refuses an incomplete join (adds to §5.4 and §7).**
   - Per area, after §3's exclusions, the merged artifact's key set must EQUAL the pure-BC side's (the halves together).
     Any key on one side only refuses the comparison by name. Nothing is passed over fewer rows.
   - It also refuses a joined pair whose `mutatedText` or `astHash` differs: one site key, two mutants.
   - It is red-checked on a planted verdict difference, a dropped row and a changed `mutatedText`.
3. **The reused deliveries' test source (overrides §4.2).**
   - None of the 8 delivery reports records `testSourceSha256`, `testAlSetSha256` or `publishedTestAlSetSha256` (all null).
   - Reuse therefore also needs the test `.app` each delivery published:
     - archived under `/coord/handoff/PR-427/` (`build/`) or in the delivery's folder;
     - with its `.al` set hashed the way `publishedTestAlSetSha256` is hashed;
     - EQUAL to the hybrid run's `publishedTestAlSetSha256`.
   - If that package is not found, or its hash differs, that area's pure-BC side is run fresh.
4. **The drift check includes the audited rows (overrides §4.3).** It compares every `source: bc` row AND every audited
   `v3-gated` row with the delivery.
5. **The audit and its splits, as the code computes them (overrides §5.2 and §6).**
   - **The rates:** `auditRates` divides `n / 2` by ALL of v3's kills and ALL of its survivors (`hybrid-run.ts`), so the
     expected draw is `n / 2` times the trusted share of each. With n = 100 that is far fewer than 100 per area (offline,
     Email about 27 kills and 28 survivors).
   - **E3 uses n = 1000.** It is capped by the rate's limit of 1, and E3 compares every trusted row against pure BC anyway.
     The audit's job here is to prove the fail-closed path on real data.
   - **The four splits:** `killed` and `survived` partition the trusted set; `flagged` and `unflagged` partition it again.
     So the flagged split is the whole trusted set, and `unflagged` is about 0. The other two hold their real counts.
6. **The driver and the configs (overrides §5).**
   - e3.ts differs from e2.ts in:
     - the project and tests (`/coord/handoff/PR-427/do-app` and `do-test`);
     - DO's `selectorIds` (6175468, 6175467 and 6175466, from `v3.do29.json`);
     - the v3 context (`bcVersion` 29.0.54011.57673, the license, `companies`, `environment`, `packagesDir`
       `/coord/handoff/PR-427/v3pkgs`, from `v3.do29.current.json`, plus `noClient: true`);
     - the area's `--only` and `--tests-only`;
     - `stopHungSessions: true` on the BC side.
   - **The BC configs:** `/coord/handoff/PR-427/lethal.config.bc4.json` and `lethal.config.bc5.json`, passed by path (their
     login comes from the environment, as lethal-bugs runs them). Not `LETHAL_ITEST_CONFIG`.
   - **Both BC receipts** (hybrid and pure) print coverage mode, kill ledger, chunking, `stopHungSessions` and session kind.
     They must be equal, or the comparison refuses.
7. **No per-file split of an area (overrides §9).** An area's hybrid BC run uses exactly its v3 run's scope (R2's
   `assertSameScope`). Email runs as one hybrid run on one server. A split by file would need its own v3 runs, and is not
   pre-committed.
8. **How far the estimate goes (adds to §6).** Three of `e3-gate.ts`'s method limits each move the TRUST counts, never a
   verdict:
   - Red_v3 reads only the latest store run, so Email's first segment's baseline failures are missed, which overstates
     trust;
   - a not-run suffix caused by #8002 stays on its note, which understates trust;
   - BC test time counts twice a mutant measured in two runs (tm7-a 72, tm7-b 32, f2-header 42, f4-a 170).
   - So §6's band (0.5x-1.5x) stands as a share prediction only.
9. **Start conditions that can be checked (overrides §2 and §7.3).**
   - **§2.2:** the smoke check is "Subscribers' v3 red set is EMPTY" (tests in scope minus `baselinePassed`), whatever the
     refusal's text.
   - **§2.1:** its second bullet is background, not a condition.
   - **§2.3 / §4.1:** bc4 stays on Control 1.0.0.29 only until DOTests ends (6fec71584). After that, every reuse fails
     §4.1, and all four areas need a fresh pure-BC run.
   - **§7.3:** a trusted row that pure BC scores `no-coverage` means the two BC runs disagree on coverage. It goes to §4's
     drift check, not to "not comparable".

## 0b. Amendment 2 (r3): DO's reference company state (R1283; DOTests' answer and the orchestrator's ruling, 2026-12-01)
DOTests' answer (`/coord/handoff/from-dotests/20261201-cdo-setup-answer.md`): DO's reference is a company WITHOUT the
`CDO Setup` row.
- DO CI installs DO fresh, and nothing seeds the row. Each test that needs it calls `InitializeCDOSetup`.
- bc4's and bc5's companies have the row only from earlier AutoCommit tests: leftover state.

These items OVERRIDE the sections they name.
1. **A new start BLOCKER (adds to §2): the BC side runs in a company WITHOUT the row.**
   - Before the hybrid run and before any pure-BC run, the company used must read back with no `CDO Setup` row: a fresh
     copy made as DO CI makes it, or a company where the row is proven absent.
   - The proof is read on the run's own lease and recorded in the receipt.
2. **No delivery is reused (overrides §3's and §4's reuse).** lethal-bugs' PR-427 deliveries ran on bc4/bc5 with the row
   present, so none of them is the reference. Subscribers' and Email's pure-BC sides are run fresh, under item 1, like
   Queue's and E-Documents'. §4 then applies only to the drift check between the hybrid run and its own fresh pure run.
3. **v3's side is unseeded (DO's test app as is).** That matches the reference, as PR-551's runs did. PR-567's seeded runs
   matched bc4/bc5's leftover state, not the reference. They are a like-for-like check against the old deliveries only,
   and are never E3's input.
4. **The row appears DURING a run** once an AutoCommit test that calls `InitializeCDOSetup` commits it, so a later
   codeunit sees it. E3's comparison is per key between two runs that both start without the row. A difference that
   traces to a test whose result depends on the row is investigated as DOTests' test defect (R1283's hand-over list),
   not as an al-runner defect.
5. **§6's counts were measured against the leftover-state deliveries,** so they size the gate only. The fresh pure-BC runs
   replace them.

## 1. What E3 must show
For each DO area, a hybrid run's merged verdicts must equal a pure BC run's, mutant by mutant (on the full site key), on
every row the gate TRUSTED. Only then can the run's configuration join the proven list (E4). Until the owner rules, the
artifact stays non-authoritative (E5).

## 2. When it may start (each of these must hold; any missing one BLOCKS the start)
1. **#8002 is fixed in a gated `current`.**
   - The fix has passed al-runner's update gate (`bun scripts/al-runner-v3-update.ts`), and `current` points to it.
   - The PR-557 readings (BC 28.4 and BC 29, 12 files) are what al-runner asked for to make the fix.
2. **A smoke check on the new `current` before E3:**
   - Subscribers' v3 run (below, 14 min on e5176a9fd) has NO baseline test refused for the `number-sequence` family
     (`v3-refusal-cost.ts`), where today it has 89.
   - If any remain, #8002 is not fixed for DO: STOP and report it to alrunner with the test names.
3. **Servers:**
   - bc4 and bc5 carry BC 29.0.54011.57673 W1 with DO 03fe79a6's stack (Continia 30 apps) and LethAL Control 1.0.0.29. They
     are lethal-bugs' servers (DOTests).
   - E3 runs there only in slots that lethal-bugs and the orchestrator agree, one BC run per server, under a coord lease.
   - If either server's BC build, Control version or DO stack has changed since PR-427's deliveries, the deliveries cannot be
     reused (§4), and the pure-BC side is run fresh.
4. **Heavy slots:** every v3 run goes through `scripts/heavy-slot.sh --peak 10`, on cores 12-21, outside any calm window the
   orchestrator has announced.

## 3. The areas (PR-427's scopes, on DO 03fe79a6 `do-app` / `do-test`)
| area | `--only` | `--tests-only` | pure-BC side | why |
|---|---|---|---|---|
| Subscribers | `src/Features/SendOnPosting/CDOSubscribers.Codeunit.al` | `src/Features/SendOnPosting/**`, `src/Features/HandledState/**` | REUSE `from-dotests/subscribers-baseline/out/report.json` (store `PR-427/subs/`) | complete delivery |
| Email | the 5 delivered files: `Templates/CDOEMailTemplateManagement.Codeunit.al`, `Templates/CDOEMailTemplateHeader.Table.al`, `Templates/CDODocumentTemplateLine.Table.al`, `Sending/CDOEMailHandler.Codeunit.al`, `Sending/CDOMailManagement.Codeunit.al` (under `src/Features/Email/`) | `src/Features/Email/**` | REUSE the 5 `from-dotests/email-narrowed/*/out` reports (files 1 and 4 in halves a/b), stores `PR-427/tm7-a`, `tm7-b`, `f2-header`, `f3-line`, `f4-a`, `f4-b`, `f5-mailmgmt` | complete delivery. `Sending/CDOEMail.Codeunit.al` (PR-427's 6th `--only` file) has no BC delivery, so it is left OUT of E3 |
| Queue | PR-427's 6 Queue files | PR-427's list WITHOUT `src/Features/EDocuments/CDODuplicateEDocSendGuardTests.Codeunit.al` | FRESH pure BC run | BC's delivery is partial (847 scored), and it excluded one test of that file (a baseline hang on BC). v3 cannot exclude a single test (it runs whole codeunits), and R7 refuses a test on one side only. So the whole file is out on both sides |
| E-Documents | `src/Features/EDocuments/CDOeDocumentsDispatcher.Codeunit.al`, `src/Features/EDocuments/CDOElectronicDocumentMgt.Codeunit.al` | `src/Features/EDocuments/**` | FRESH pure BC run | BC's delivery is partial (229 of 853) |

- **The order:** Subscribers, then Email, then Queue, then E-Documents.
- **Stopping early:** Subscribers and Email (5,420 mutants, both reusing complete deliveries) are the REQUIRED part of E3.
  Queue and E-Documents each need a fresh pure-BC run of many hours (§6). They are pre-committed here, but whether they run
  is the orchestrator's and the owner's call after the required part.

## 4. Reusing a delivery as the pure-BC side: the conditions
A delivery stands for the pure BC run only when ALL of these hold. Otherwise that area's pure-BC side is run fresh with the
same scope, before the comparison.
1. The same DO commit (03fe79a6), BC build (29.0.54011.57673), Control version (1.0.0.29) and scope as §3.
2. The hybrid run's `publishedTestAlSetSha256` equals the local `do-test` `.al` set (R2 checks this). Also, the delivery's
   `testMethods` (name, file, line) equal the hybrid run's: `bc-v3-join.ts` refuses otherwise.
3. **A consistency check, pre-committed as a reuse condition:** every row the hybrid run measured on BC (`source: bc`) has
   the same verdict class (killed or timeout-killed / survived / no-coverage / error) as the delivery's row for that key. A
   different killing test is allowed (R197; files 2-5 ran with `--no-kill-ledger`).
   - Any difference means BC itself moved since the delivery, so the delivery is not reused. It is a reason to run that
     area's pure BC fresh, not an E3 failure.

## 5. The commands (each step pre-committed; paths are the build's at the time)
Worktree: a fresh one at the master head that carries the gated `current`, set up with
`bun scripts/gate-worktree-setup.ts --server bc4` (and bc5) for its configs and symbols. The driver is `e3.ts` in
`/coord/handoff/PR-562/e3/`, copied from PR-558's `e2.ts`, with the area's `--only` and `--tests-only` added. It has three
steps, as e2.ts.
1. **v3, per area** (one fresh segment; never `--resume`: G2 sends every `carried` row to BC, and PR-551's resumed Email run
   showed 2,733 such rows):
   - `bash scripts/heavy-slot.sh --wait --peak 10 baseapp taskset -c 12-21 nice -n 10 bun /coord/handoff/PR-562/e3/e3.ts v3 --area <area>`
   - Config: `/coord/handoff/PR-551/v3.do29.current.json` with `path` set to the new `current` binary, `cacheDir` fresh,
     and `alRunnerV3.noClient: true`. R5 compares `guiAllowed`, and bcdev's is false (amendment 3 item 2).
   - Reach pruning (R6) is off, isolation is `test`, and coverage is `al-runner`.
   - No wall-clock cap below 12 h: PR-551's 4 h cap cut Email.
   - Receipt: the report's `runnerBuild`, `binarySha256`, `testAlSetSha256` and `v3Settings`.
2. **Hybrid BC, per area,** on bc4 (Subscribers, Email) or bc5 (Queue, E-Documents), each under its own coord lease:
   - `bun /coord/handoff/PR-562/e3/e3.ts hybrid --area <area> --config /coord/handoff/PR-427/lethal.config.bc4.json --audit 1000`
    (amendment 1 item 6: the DO config by path, not `LETHAL_ITEST_CONFIG`)
   - It drives `runSession` with `hybrid.proven` set to the configuration key the run prints, as E2 did. The committed list
     stays EMPTY (E4: a key joins only in a commit citing E3's receipt).
   - `--stop-hung-sessions` is on (bcdev on DO), and so is the kill ledger.
   - The audit is n = 1000 per area, by the per-key seeded draw (amendment 2 item 2; see this spec's amendment 1 item 5
    for what it draws).
   - Receipt: the configuration key, BC's build, the audit's four splits, and the counts per gate reason.
3. **Pure BC, Queue and E-Documents only:**
   - `bun packages/runner/src/cli.ts run --backend bcdev --config <bc5 DO config> --project /coord/handoff/PR-427/do-app --tests /coord/handoff/PR-427/do-test <area flags> --stop-hung-sessions --allow-large-run --db <store> --out <report>`
   - Same server and session as step 2. It runs before step 2 on that server.
4. **Merge and compare, per area:**
   - `bun /coord/handoff/PR-562/e3/e3.ts merge --area <area>`: `mergeHybrid` gives `merged-<area>.json`.
   - Then `bun /coord/handoff/PR-562/e3/compare.ts <merged> <pure-BC report(s)>`, per key, written before the run and
     red-checked on a planted difference. It prints:
     - the §7 classes;
     - the §4 consistency check;
     - the trusted rows' differences, by name.

## 6. What each area should give (pre-committed, measured offline with the real gate)
`e3-gate.ts` applies `gateMutant` to PR-551's data: v3 `current` main-652f16918 against the BC deliveries.
- **TODAY:** as run, but with `carried` ignored (E3 runs one segment).
- **NO-8002:** a counterfactual, NOT a measurement.
  - #8002's tests are taken out of v3's red set.
  - They are added to v3's covering set where BC covers the mutant with them.
  - A `[v3-refused-test-nearby]` note is dropped when every test it names is #8002's.
  - v3's verdicts are NOT changed, so it sizes the GATE only.
- BC's test time is the sum of the store's per-mutant test durations over all runs, a proxy for BC's cost.

| area | mutants | trusted TODAY | trusted NO-8002 | BC-baseline (no cost) | to BC NO-8002 | BC test time on trusted, NO-8002 |
|---|---|---|---|---|---|---|
| Subscribers | 884 | 0 | 278 (31%) | 325 | 281 | 12,867 s of 16,608 (77%) |
| Email (5 files) | 4,536 | 125 | 1,949 (43%) | 1,215 | 1,372 | 87,416 s of 189,415 (46%) |
| Queue | 1,304 | 38 | 601 (46%) | 72 | 631 | 12,434 s of 17,999 (69%) |
| E-Documents (the 229 delivered) | 229 | 0 | 127 (55%) | 97 | 5 | 35,012 s of 35,013 (~100%) |

- Queue's and E-Documents' fresh runs change their mutant sets: Queue loses the excluded file's tests, and E-Documents has
  853 mutants. Their rows above size the share only.
- **The R907-flagged split** (amendment 2 item 1; amendment 3 item 6):
  - in every area, EVERY trusted row rests on at least one covering test whose v3 baseline pass is R907-flagged (Email 561
    flagged tests, Subscribers 92, Queue 63, E-Documents 105);
  - so the "resting on an R907-flagged pass" audit split is the whole trusted set, and `unflagged` holds about 0. The
    `killed` and `survived` splits partition the same set (amendment 1 item 5);
  - E3 therefore proves the flagged split, or nothing. A disagreement there goes back to BC before any owner ruling
    (amendment 3 item 6).
- **A correction to the hybrid spec's §1 and §9** ("~99%", "the mutant phase falls to a few percent"): those came from
  PR-551's simpler rule. The real gate trusts 43-55% of the mutants and 46-100% of BC's test time. What holds the rest back
  on Email, NO-8002:
  - G5 (`v3-did-not-run`, 207 rows, 46,850 s): BC's covering list holds a test v3 did not run under the mutant;
  - G2 (`v3-path`, 856 + 97 rows, 31,237 s): notes from other refusals that stay after #8002 (RelationFieldNo,
    GoToKey-descending and DataCaption nearby tags, and `[v3-codeunit-state-possible]`);
  - G1 (`v3-verdict`, 293 rows, 23,888 s): v3 says error or no-coverage where BC covers the mutant.
  - E3 measures these. They are the next levers, not E3 blockers.
- **The prediction band:** an area's trusted count between 0.5x and 1.5x of its NO-8002 figure is as predicted. Outside the
  band it is recorded and explained by gate reason before E3 is reported. That is a deviation, not a block (a share is not
  a correctness claim).

## 7. The pass criterion (per area; E3 passes only when the REQUIRED areas pass)
1. **0 verdict differences on the trusted set.** For each `v3-gated` row whose pure-BC verdict is killed, timeout-killed or
   survived, the merged verdict class equals pure BC's. A different killing test is allowed (R197).
2. **0 audit disagreements** in all four splits (the run fails closed on one).
3. **Trusted rows pure BC did not measure** (BC `error` or `no-coverage`) are not comparable.
   - They are listed by name and counted apart. They never count as passes.
   - If they are more than 10% of an area's trusted rows, that area's proof is INCOMPLETE. It is reported as such, and does
     not pass.
   - Offline, E-Documents' 127 include 36 BC `error` rows (28%), so E-Documents is expected to be incomplete unless its fresh
     pure-BC run measures them.
4. **Every `v3-only-kill` (G6) is counted and listed** with v3's killer. None is ever counted as BC's.
5. **The run-level checks R1-R7 all passed,** and the configuration key and BC build are printed. A refusal is not a
   result: fix the input and rerun.

## 8. What blocks, and what happens then
| finding | then |
|---|---|
| any trusted-row verdict difference | BLOCK. Investigate by name. A v3 defect is filed upstream (standing yes, a duplicate search first), and its shape joins G7, or the gate's rule changes in a new spec. The configuration does not join the list. |
| any audit disagreement | BLOCK, as above. |
| §4's consistency check fails | That area's delivery is not reused. Run its pure BC fresh, and compare again. Not an E3 failure. |
| #8002's family still red at v3's baseline (§2.2) | STOP before E3. Report it to alrunner. |
| an area's trusted count outside the band (§6) | Record it and explain it by gate reason. Not a block. |
| not-comparable trusted rows over 10% (§7.3) | That area is INCOMPLETE, not passed. |
| E3 passes on Subscribers and Email | The configuration key may join `hybrid-proven-configs.json` in a commit citing the receipt (E4). The artifact stays non-authoritative until the owner rules (E5). |

## 9. Time, roughly (so the slots can be planned)
- **v3:** on e5176a9fd the four areas took about 4 h 40 min; `current` was 1.1-1.5x slower per mutant (not priced). So
  plan about 6-7 h of one heavy slot in all.
- **Hybrid BC:** every batch's deploy and baseline, plus the untrusted rows, plus the audit.
  - By NO-8002, the untrusted BC test time is about 3,700 s on Subscribers, about 102,000 s on Email, about 5,600 s on
    Queue and almost none on E-Documents' delivered part.
  - Email alone is over a day on one server. It may be split across bc4 and bc5 by file, as PR-427 did.
- **Pure BC (Queue, E-Documents):** a full run each, many hours.
- These are planning figures, not predictions: E3 records the real ones.

## 10. Open
- Should Email's 6th file (`CDOEMail.Codeunit.al`) be added, with a fresh pure-BC run for it alone? Not in E3 as
  pre-committed.
- The audit size was settled by amendment 1 item 5 (n = 1000).
