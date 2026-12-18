# R1453: send a mutant's covering test codeunits in two steps (coord PR-906)

Status: **design accepted** by the orchestrator, 2026-12-16. Nothing is built; whether to build is decided after the full run of 2026-12-16.
It takes in an adversary review of draft 1 (one blocker, six should-fix), lethal-bugs' independent attack, count and test list (`attack-bugs.md`, `bugs-count/result.md` and `test-list.md` in `/coord/handoff/PR-906/`), and the orchestrator's rulings. Section 9 says what changed.

**Words.** An *entry* is one test codeunit run under one mutant. A *prefetch* is the call in which a lane runs all entries of the procedures it took, before it scores any of their mutants.
The *walk* is the scorer's loop over a mutant's covering tests, one at a time, until the first kill. A *live* request is one the walk sends when it finds no stored answer.
A *kill pair* checks a kill: the killing test unmutated (must pass), then under the mutant again (must fail again). An *echo* is an extra entry that proves which mutant was active. A *pack* is the set of procedures that one prefetch takes.

## 1. The idea
In the full run on a partner project of 2026-12-15, 28,192 of 93,900 first entries ran for a mutant after the codeunit that kills it.

For a mutant with **4 or more** covering codeunits the prefetch becomes:
1. **Step 1:** its first **2** codeunits, in the walk's order without kill counts. Mutants with 1 to 3 codeunits go whole, as today.
2. **Kill pairs** for the kills that step 1 shows.
3. **Step 2:** the other codeunits, for every split mutant without a CONFIRMED kill in step 1.
4. **Kill pairs** for the mutants that had no failing covering row in step 1 and have one now. **No other mutant gets a second pair.** "Failing row" here means the raw status, the same test that the first batch uses (section 5).

All of it happens inside ONE prefetch call, on the lane that took the procedures. No mutant changes lane, waits, or goes back to the queue.

## 2. The three rules
**Rule 1. Only a confirmed kill leaves step 2 out.** All of this must hold:
- A covering test of a step-1 codeunit has exactly one row, `fail`, not `notRun`, in a call without a refusal and without a missing row.
- The scorer's own functions (`v3RowVerdict`, then `staleBufferGuard`) also judge that row a `fail`. The raw status alone is not enough: a `fail` whose text holds a refusal marker is no kill.
- Its pair came back whole, passed unmutated and failed again under the mutant, judged by the same functions.

A refusal, an error, a timeout, a missing row, a pair that failed, was cut or never came, and a request error all send step 2.

**Rule 2. The scorer is not changed.** It gets the rows of both steps and walks the full covering list in today's order, kill counts included. Where it finds no stored answer it sends a live request, as today (`runRow`, `liveCall`).

**Rule 3. Leaving step 2 out never ends in a verdict.** A step 2 that was left out costs at most live requests. No verdict, error or killing test may come from its absence, **with one named exception: the check of a kill in a left-out codeunit** (the orchestrator's ruling, 2026-12-16).
- **The exception.** Today's batch checks the first failing test in id order, over all codeunits. With step 2 left out it can only check one of step 1. So a check that was in the batch can now be live, and the other way round. A failed check in the batch only drops the batch, and a live check follows. A live check has fewer tries: one deadline ends it, and so do two failures of another kind in a row. A single lost echo or broken connection does not. Both directions exist:
  - `error` with two steps, `killed` today: measured on the fake runner (a deadline; a lost echo and then a deadline; two broken connections).
  - `killed` with two steps, `error` today: read in the code, not run.
- **It is never a wrong kill, and it gets no extra try.** Today's number of tries depends on which tests of step 2 would have failed, and that is not known when step 2 is left out. More tries than today would be new behaviour that nobody has measured.
- **It is counted** in the end line, apart from the other failed live requests: the check's own request, and the live request that stands in for a half of it whose echo was lost. A check that then gets its answer has not failed. One check can count twice, so the figure is an upper count. Expected: 0. Above 0 the run names the mutants. In the A/B such a difference is a BLOCK until it is explained. Before a default is considered, the orchestrator looks at this again with the counts of the full runs.
- **A step 2 that was sent can differ too, after three failures in a row** (2 of 1,120 random sessions with failures). The batch sends a check again only if it lies behind a cut in the same request. With two steps a check has other neighbours in that request, so it can have one try fewer. Packing already has this effect today. The count does not hold these, because the codeunit was not left out. In the A/B it is a BLOCK until it is explained, like any other difference.
- A `survived` needs an answer from every covering codeunit. The existing check that every covering test was attempted (R198) turns a gap into an error, never into a pass.
- **One place needs code to keep this rule.** Today a codeunit that breaks the daemon, or runs past the deadline, first costs a dropped prefetch and only then a live request. With step 2 left out the live request would be the first try. A deadline would then end the walk as `error`,
  and two request errors would stop the session, although step 1 holds a confirmed kill. So: **the first failed live request for a left-out codeunit (deadline, request error, or an echo that did not run) is dropped with a warning and sent once more. A lost echo gets a second extra try.** That gives today's number of tries. Measured on a fake runner: today two failures of either kind are absorbed and the third counts. For a request error these are the prefetch and the session's own retry of a live call; for a lost echo the prefetch and its re-send, and the session retries none. It sits in the backend, not in the scorer. It is counted.
  In the full run no live request failed in this way and no prefetch was dropped.

## 3. Where the time goes, and what it is worth
Figures from the stored full run. lethal-bugs' own script and mine agree on all of them. Counts of kills are given as shares only; the counts are in `/coord/handoff/PR-906/`.

| | Full run |
|---|---|
| First entries that belong to split mutants | 80 % |
| Kills of split mutants with the killer in step 1 | **80 %** |
| Entries left out for sure | 17,702 of 93,900 |
| of them asked live after all, because the walk's order starts elsewhere | 321 codeunits, 181 mutants |
| **Not known:** kills outside step 1 where the walk never reached all of step 1 | A few hundred mutants. If step 1 kills them too: 5,306 more left out, 441 more live |
| **Entries saved, prefetch and live together** | **17,381 to 22,246 = 18.5 to 23.7 %** |

- **Estimated gain: 23 to 27 minutes of wall time** at 6 lanes, for the sure part, after the cost of echoes, more requests and live calls. The entry counts are exact for that run. The time is a model, because the events give no time per entry.
- **What goes whole at the start takes nothing from that estimate** (added 2026-12-17, read from the same run). The model did not subtract it. The run has one batch. Only lane 0's first prefetch call began before a prefetch had come back: it held 62 mutants with 62 entries, and none of them could be split. Lanes 1 to 5 began 6.9 to 19.9 s after lane 0's first answer. If all six lanes had started too early, it would be the first six packs, and their mutants that can be split hold 324 of the 93,900 entries (0.3 %).
- **A project with few covering codeunits per mutant gets little.** 70 % of a partner project's mutants have 1 to 3 and go as today. One run and one project so far.
- It does not replace PR-901 (the order of the work at the end of a run). The two largest blocks of the last window, about 1,970 and 1,622 s, do not shrink.

## 4. The orchestrator's questions
**Same state in step 2 as today?** Yes for all that is measured: 14 facts of the v3 gate measure that nothing crosses from one entry to the next, and PR-24's probe found nothing carried to a later request on the same daemon (24 of 24 readings, on an older al-runner build). v3 already relies on it (R1174).

**Does step 2 make the unmeasured state likelier (static state in the .NET helper, a leaked row)?** A little more often met, not new in kind.
- 45,704 of 93,900 entries would come in a later request than the mutant's first entries.
- But today 7,093 of 7,169 prefetch and live requests already run on a daemon that has served another one since its warm-up.
- **What is new:** other mutants' entries and kill pairs run between a mutant's first and its later codeunits. Today only its own entries do. If such state exists, a survivor could differ. The control is the per-mutant comparison.

**Requests over time?** In a replay with packs of at most 256 entries: 562 requests today, 736 with two steps. 112 of 349 packs need no step 2. 63 packs get slower, by 145 s together, the worst by 9 s. The real run cut its requests smaller (856), so the real number is higher.

**Is there an area where it is slower?** By seconds. 2 of 29 folders lose, 14 s together; 8 of 64 objects lose, 26 s together. No folder has under half of its kills in step 1; one object has, and it still gains 29 s.

## 5. The change
- **The order.** The orchestrator module gives the prefetch each mutant's tests in `orderCoveringTests`' order with an EMPTY kill count. The real counts are not final when the request goes out. It is a second list beside `refs`, which keeps today's order: the kill pairs take the first failing test of `refs`, so a new order there would choose other pairs.
- **Step 1 is picked from that order,** by the first appearance of each codeunit, and only then are the groups built. `prefetchGroups` sorts codeunits by id. Splitting after it would pick the right two for only 12 % of the split mutants, and most of the gain would be gone without a sign.
- **Whole codeunits only,** counted over the codeunits that a prefetch can hold (`serveRefs`). One-shot codeunits take no place. **A mutant with any codeunit that runs one test per entry goes whole** (`perTest`: `--isolate-tests`, isolation `method`, and what isolation `auto` chose).
- **Kill pairs.** The store's key names the mutant and not the codeunit, so a mutant has room for one pair.
  - The second batch leaves out every mutant that had a failing covering row in step 1 **by the same raw test that `batchKillPairs` uses**, not by rule 1's. With two different tests, a step-1 `fail` that the scorer does not accept would have a stored pair and still get a second one.
  - Such a mutant's kill in step 2 is checked live, as today.
  - **A key is never overwritten: that throws.** It guards against a wrong build; no run should reach it.
- **The batch refusal (R912).** Two steps start only after a whole prefetch had an entry that ran (`prefetchBatch.ran`). Before that everything goes whole. Otherwise a first step 1 that one refusal stops could read as "the whole batch is refused" and stop the session.
  **With several lanes, up to one pack per lane can go whole for this reason,** and which ones can differ from run to run. These mutants are counted and named in the log.
- **Re-sends.** One `resent` set for the whole call, so a mutant is sent again at most once, as today; after that it goes live, as today. The two steps of one mutant never share a request.
  - **The cost:** a hang in step 1 uses up the re-send of every mutant behind it in that request. If step 2 then meets another hang, those mutants' remaining codeunits go live, one per request. Two hangs in one prefetch call cost the same today (measured with a fake runner, PR-907). No verdict depends on it.
  - A set per step would save some of these live calls but allow one more daemon restart per call. In the full run all live requests after such hangs cost at most about half a minute of wall time (R1454), so there is little to gain.
- **Packing.** Step 2 is cut by `packCut` like step 1, so no block changes another's `runSelectedOnly` flag.
- **The A/B's record:** `LETHAL_V3_PREFETCH_STEPS_OUT=<file>` writes one record per mutant that two steps could split: whole, sent or left out, its live codeunits, extra tries and failed kill checks. The 2 % bar and the list of unconfirmed kills (section 7) are read from it. Each arm gets a new file name, and the A/B's script refuses a file that exists already, so no arm is read from an older run. Like `count` it is a measuring tool and not in the help.
- **Costs.** The backend says which step 2 were left out (`leftOutOf`), and `chargePrefetch` charges those mutants for step 1 only. The live calls of a mutant with a prefetch share must stay in `costMs`; today they are set to 0 as rare.
- **The switch, opt-in:** `LETHAL_V3_PREFETCH_STEPS`. Anything but these is refused by name:
  - Unset: today's requests, byte for byte.
  - `2`: two steps.
  - `count`: today's requests, plus the count of what two steps would have left out. A measuring tool for section 7, not in the help.
    **It is an upper count.** Today's one pair per mutant can belong to another codeunit than the one in step 1. Then `count` sees that a step-1 test failed, not that the kill was confirmed.
- **4 and 2 are constants** with this measurement beside them.
- **Off, said once by name:** under a time budget, the recheck's own included; without packing, and so also with one worker, where requests are not packed.

**The end line prints:** mutants split; mutants that went whole because no prefetch had come back yet; step 2 left out; entries left out; **live codeunits that step 2 would have held, with their share of the entries left out**; failed live requests sent again; failed kill checks in a left-out codeunit. With nothing to split it prints zeros, so a run shows that the switch was read. Mutants that were never scored, because the run was stopped, are not counted.**Limit: the share may be at most 5 %.** Expected 1.8 to 3.3 % in a full run. Above 5 % the run warns by name, because then the saving goes away in silence. The warning says what it means for the user: "This changes no verdict and you need to do nothing. Part of the time that two steps should save was lost." The share can rise without a fault: after a kill that is not confirmed, the walk drops the mutant's other stored rows and asks for them live.

## 6. Each attack, and what shuts it out
Test numbers are those of section 8. "Checked in the code" means read, not run.

| Point | How it is shut out | Test |
|---|---|---|
| **A1** another test gets the kill | Rule 2: the walk's order is today's; a missing codeunit runs live. The silent cost is the printed share with its limit | 4, 9 |
| **A2** a terminal error is met in another order | Rule 2. The endings that only a live request has: the extra try of rule 3 | 4, 10, 13 |
| **A3** the cap of three hangs | Rule 2: one walk, one count of hangs. A timeout always sends step 2 | 2, 5, 16 |
| **A4** a new killer changes the next mutant's order | Follows from A1: no killer moves. Step 1 is picked without kill counts | 4, 9, 15 |
| **B1** a failing row taken as a kill | Rule 1 | 2, 3, 13 |
| **B2** a timeout taken as a kill | Rule 1 | 2, 5 |
| **B3** a refusal or withheld kill taken as an end | Rule 1 sends step 2; rule 2 keeps held errors in one walk, and the recheck reads the scored rows | 2, 6 |
| **B4** rows and hung tests lost between the steps | Checked in the code: `prefetched`, `timedOutMutants` and `pairStore` are cleared at the START of the lane's next prefetch call. Both steps are in one call, and its mutants are scored before the next | 5, 15 |
| **B5** limits that only live requests have | Step 2 is a prefetch. For left-out codeunits: the extra try. The cap on refusals cannot take the kill: its row is held, and the stored kill is read before the cap is asked. **It can move the killing test: named limit 1** | 10 |
| **B6** "every entry refused" from a smaller request | Two steps start only once `ran` is set | 7 |
| **B7** a survivor judged on half of its tests | Checked in the code: the scorer passes its own full list to the carry walk, the notes, the attempted check and the row. `coveringOf` always gets the full set | 6 |
| **B8** a codeunit split between the steps | Whole codeunits, added tests (R1431) included; a mutant with a per-test codeunit goes whole | 8 |
| **B9** tests that are not in the prefetch | The walk runs them, as today. One-shot codeunits take no place. A codeunit with a cut tail counts as one codeunit, and its tail alone never leaves step 2 out | 8, 14 |
| **B10** a stop between the steps | Checked in the code: a mutant is written when it is scored, after both steps. A stop can lose one pack a lane, as during a prefetch today | 11 |
| **B11** step 2 after the batch has changed | One call, so inside its batch and window | 11 |
| **B12** one mutant twice in one call | Separate requests; one `resent` set; one raw test for both pair batches, so a pair key is never written twice | 3, 7, 13 |

**Named limits**
1. **The refusal cap (PR-545) can move a killing test.** It needs nine refusals that close the daemon in live requests of one mutant, and then a left-out codeunit that would have killed. The verdict stays `killed`. Count in the full run for split mutants: 0 at the cap.
2. **Fewer refusals are met.** A codeunit that today is refused after the kill is no longer run. The report may name fewer refusals, and a session stop by name may not come.
3. **`runSelectedOnly` and the echo drop are decided per request.** Other requests mean other decisions. No verdict was found that depends on them. The known limit is R1455: a row that is missing on the repeat.
4. **The check of a kill in a left-out codeunit** can meet its deadline where today's would not, or the other way round. See rule 3.

## 7. The pre-commitment for the A/B
**The bar,** per mutant on the full site key (file, line, operator, start, end): the verdict, the killing test, the cause and the set of rechecked mutants are equal, **without exception. Any difference in them is a BLOCK.**

**Notes** (changed on 2026-12-16, before any A/B figure existed; the orchestrator's ruling). The first text asked for equal notes. A correct build cannot promise that. When a refusal or a hang cuts a request, the mutants behind it are sent again, and after a second cut they go live. Two steps make other requests, so other requests are cut, and one note tells that an answer came from a cut request. The control pair need not show it, because both its arms cut alike. A note that differs is no BLOCK only if ALL of this holds; otherwise it is one:
1. It is on this closed list, which has one entry:

   | Route note | Set and written in | Read by | Steers `--confirm-from`, a resume or a recheck? |
   |---|---|---|---|
   | `[v3-echo-only-cut]`, on a survivor (R1430) | Text: `V3_ECHO_ONLY_CUT_NOTE` in `backend.ts`. Set: `echoOnlyCut` in `al-runner-v3-backend.ts`. Written: the covering walk in `orchestrator.ts` | `timing-summary.ts`, a count | No |

2. One arm has the note, the other does not, and nothing else differs on that mutant. The note can stand beside others in one `failureNote`, so its text is taken out first and the rest is compared.
3. Each arm that has such notes has cut requests in its own events (`serve-request-timed` with `cut: true`). Notes without any cut are a BLOCK. The events do not say which mutants a cut prefetch held, so this is checked per arm and not per mutant.
4. Both directions are reported by count.

**Each arm is one run without `--resume`.** A resumed run carries the notes of an earlier run, whose cuts are in the other run's events. A further note comes on the list only by the orchestrator's ruling.

**Two notes were on the first list and are not on this one, so a difference in them is a BLOCK:** `[v3-codeunit-state-possible]`, which nothing reads, and the text of a held error. They differ only when a test answers differently from run to run. The held text also steers the recheck: on an `error` row with the cause `runner-refused`, `withheldKillOf` in `report.ts` decides from it whether the mutant is rechecked.

**Notes that steer something are counted apart,** whatever the rest says: the held text above, and the three that make a survivor a noted one for `--confirm-from` (`isNotedSurvivor` in `confirm.ts`: `[v3-refused-test-nearby]`, `[v3-refused-reader-before-covering]`, `[v3-only-alone-tests]`), with how many mutants `--confirm-from` would select more or fewer. A difference in any of them is a BLOCK.

Measured on a fake runner by lethal-bugs, 750 random sessions a mode, 47,250 mutants, with tests that answer the same on every run: 0 verdicts, 0 killing tests and 0 causes differ, and no note but `[v3-echo-only-cut]`. That one differs on 1,005 mutants: 729 have it only with two steps, 276 only today. `[v3-refused-reader-before-covering]` was not measured, because on the fake every test covers every mutant.

**Arms, on one build, no other heavy job:** `count`, `2`, `2`, `count`. The two `count` arms are the control pair of today's requests.

**Scope A, the gain:** six files of the project, named in `/coord/handoff/PR-906/scope-chosen.out`. 1,623 mutants, 969 of them split. They hold late kills, walks that the kill counts start elsewhere, and errors.

**Scope A runs on 5 lanes in all four arms** (the orchestrator's ruling, 2026-12-16, before any arm ran; the text said 6). A run declares 22 GiB of memory. Six lanes at the 3.3 GiB each that the full run measured, and LethAL's own 4 GiB, are 23.8 GiB, so one lane could be held back in one arm and not in another. Five lanes are 20.5 GiB.

**An arm that does not get all its lanes is void,** in both scopes: no PASS and no BLOCK. The judge refuses it, also when a lane was only held back for memory for a time. It is stopped when that shows, its folder is kept, and it is repeated only after the orchestrator's word.

| | Expected |
|---|---|
| Test entries today (echoes, kill pairs, lone tail tests and re-sends not counted) | 16,695 |
| Left out for sure, killer in step 1 | 4,383 entries |
| Not known from the store | 2,403 entries |
| **Saved, prefetch AND live entries together** | **25.5 to 39.0 %**, the lower end less what went whole at the start (below) |
| Live share of what is left out | 2.8 to 4.0 %, limit 5 % |

- **The range is wide because stored walks stop at the killer.** The sharp bar is the run's own: what the arms with `2` leave out must be within 2 % of what the `count` arms say they would have left out.
- **That 2 % is compared only over mutants that no arm marked as "whole at the start".** They can hold up to 1,388 entries, 8 % of this scope, and a correct build could then fail the bar. `count` marks them by the same rule. More than that in one arm is a missed bar.
- `count` is an upper count, so the arms with `2` should be at or below it. Every step-1 kill that was not confirmed is named per mutant.
- Saved entries count prefetch AND live, so that moved work does not read as saved work. Kill-pair entries and requests are reported beside them.

**Scope B, the loss:** two files that only lose in the replay, as a pair of its own (`count`, `2`), because a request mixes files. **Limit: test entries equal (844), at most one echo more per split mutant, and prefetch requests by limit 3 below.** The two files always run together, in both arms, with packs of 256.

| | Covered mutants | Can be split | Test entries |
|---|---|---|---|
| `CDOCustomer.TableExt.al` | 241 | 70 | 630 |
| `CDOUpgradeTagDefinitions.Codeunit.al` | 53 | 53 | 214 |
| **Together** | **294** | **123** | **844** |

Kill counts are not given in this public text (the task's rule: no score). The judge checks them against the stored run; they are in `/coord/handoff/PR-906/`.

**Amendment of 2026-12-17 (the orchestrator's ruling), after the first arm and before any arm of the two files.** Scope B was the first file alone. Its `count` arm (`loss/c1`, 395cece3c) was accepted by the judge and had the expected covered mutants (241), the stored run's kill count and the expected entries (630), but it split only 30 of the 70, so the result is "loss not measured". It stays on the A/B's page as that.
- **Why 30:** lane 0's first pack goes whole, because no prefetch has come back yet. Packs take the procedures in the manifest's order, and the first is the file's trigger code: 43 mutants with 190 entries, 40 of them with 4 or more codeunits. All 40 are in that pack. Lane 1 began after lane 0's first answer, so its first pack could already be split. A repeat would give 30 again.
- **The second file was chosen from the replay for its shape** (all 53 can be split, and step 1 holds no kill that would leave step 2 out), not from a run. It comes later in the manifest. **Expected: 40 go whole, all from the trigger code, and 83 are split.** Another number is to be explained first, and is no BLOCK by itself.
- **What it does not add:** nothing in it can be left out. It helps to measure the cost of the split, not to show that kills stay. In scope B that rests on the few killed mutants among the 30 of the first file.

**Three limits are worked out from the packs** (the orchestrator's rulings, 2026-12-17, before any arm with two steps ran). The judge rebuilds the packs from the `count` arm's report, never from an arm with `2`, by the build's rule: whole blocks (file, procedure, start line) in the report's order, each mutant counted as its codeunits and one echo, up to 256 entries. A block above 256 is a pack of its own. The rule gives the four packs of `loss/c1` (233, 255, 209 and 174 entries). If a pack's mutants went whole only in part, these are not the packs that ran, and the judge refuses the arm.
1. **Whole at the start: at most the first L packs, L being the lanes.** Counted are the test entries of their mutants that can be split: 1,388 in scope A, 296 in scope B. Expected is the first pack alone: 280 and 181. The text said 1,280, which is 5 x 256. That was wrong, because 18 blocks of scope A are above 256.
2. **Saved, the lower end: 25.5 % less the step 2 of killed mutants that went whole** in that arm, as a share of the `count` arm's entries. Never more than limit 1 is taken off, so an arm that sends too much whole fails there and does not lower its own bar. The judge prints the saving, what it takes off, and the result. The upper end stays 39.0 %.
3. **Scope B, prefetch requests.** P is the number of packs with a mutant whose record in the `count` arm ends with "sent": each sends its step 2 as a request of its own. **Up to P more is expected. Above P, up to 2P, is a note:** the judge lists the requests of both arms, and the reason for each one above P is written down by hand before the next arm. **Above 2P is a BLOCK.** Expected for the two files: P = 4. The text said "at most 2 more". That was wrong: it came from no count of the packs, and a correct build would have failed it. Reasons that can be right are the rules that cut a request smaller (at most 16 entries of codeunits without a reading, the memory budget) and mutants sent again. **Named after t1, 2026-12-17** (accepted by the orchestrator): `packCut` also cuts where two blocks differ in their decision on `runSelectedOnly`. The build had that rule before (section 5, "Packing"), but this list did not name it. Scope A has no such limit; its requests are reported.

**Four limits are chosen, not worked out:**
- **62 split mutants,** half of 123: below it nothing is claimed.
- **5 % errors:** well above what the stored run has. A verdict that differs is a BLOCK in any case.
- **2 % below what `count` says:** each kill that was not confirmed is named. In scope B it allows no difference at all.
- **5 % live:** the replay says 2.8 to 4.0 %, so the margin is thin.

**Scope B runs on 2 lanes in both arms** (the orchestrator's ruling, 2026-12-16, before any arm ran). A pack is never split if it starts before the batch's first prefetch has come back, and this scope has only 6 packs. At 6 lanes all of them could start too early, and then nothing is split. One lane does not pack, so 2 is the smallest number that works.
- **Below 62 split mutants, half of the replay's 123, the result is "loss not measured".** That is no PASS and no BLOCK. The count is printed beside the 123. For the first file alone the floor was 35, half of its 70 (the orchestrator's ruling of 2026-12-17, before any arm of the two files).
- **The `count` arm goes first.** It marks the mutants that go whole at the start by the same rule. If it leaves fewer than 62, the second arm is not started.
- **The loss is given per split mutant,** as test entries with the echoes beside them, and as lane seconds: the time of all prefetch and live requests of all lanes together. It is not given as wall time, because 2 lanes say nothing about the wall time at 6 or 8. A figure for a full run is then a calculation, and is called one.

**What may be judged at all** (ruling of the same day). An arm is refused if it was stopped early, quarantined, resumed or overlapped a suspend, if it lacks its step records or a field that the judge compares, or if its step records do not match its report and its end line. The arms are refused if two of them are the same run, or if they differ in the sources, the test sources, the settings, the tests that passed the baseline or the al-runner build. Another scope is a BLOCK: 1,623 and 294 count the mutants with a covering test (a report of the same files lists 2,073 and 395), and scope B must have 844 test entries. So are errors above 5 % of those mutants. The judge is a script, reviewed by lethal-bugs before the first arm.

**The times of scope A are reported and not judged,** and only after a PASS: lane seconds, and the wall time at 5 lanes, which is always called that. Two equal full runs have differed by 21 % in wall time.

**What this A/B cannot show, however green.** In the split mutants of the full run there is no hang, no terminal error, no kill that failed its check and no carry-walk kill. Those rest on the tests and on the gate session.

**PR-901's seven files are not used:** the two steps leave out 0.9 % of the entries there.

## 7a. The result of the A/B (2026-12-17)
One build (395cece3c, al-runner edge-c45721d7d), each arm one run without `--resume`, all with exit code 0, all their lanes and no memory hold. The judge (`ab-compare-8.ts`, read by lethal-bugs before its arms) and every arm's figures are in `/coord/handoff/PR-906/ab.md`.

**Verdicts: none differ.**
- **Scope A:** 0 of 2,073 mutants differ in any of the six pairs of the four arms. Every verdict count is the same in all four arms and equals the stored run's. Judge: PASS.
- **Scope B:** 0 of 395 differ between `count` and `2`. Every bar holds. The judge ended with exit 4 because of the requests below.
- No kill in step 1 failed its check, and no codeunit was left out without a confirmed kill.

**Scope A, the gain:**
- **Entries:** 29.4 % fewer, prefetch and live together, in both arms with `2`. The bar was 24.78 to 39.0 %: 25.5 % less 0.72 points for what went whole.
- **Left out:** 5,116 entries of 354 mutants in both arms with `2`, exactly what the `count` arms named.
- **Live after all:** 203 of them, 4.0 %. The limit is 5 %, 255 entries, so 52 more would have missed it. The replay said 2.8 to 4.0 %, so the run is at the top of that range.
- **Whole at the start:** 28 mutants, 280 entries, as expected.
- **Time, a lower bound, one run each.** The pre-commitment said "no other heavy job", but alrunner built on cores 0 to 3 from 03:43:54Z to 04:43:33Z, with the orchestrator's leave. Both `count` arms ran without it and agree within 0.3 minutes and 0.6 % of lane seconds. Both `2` arms ran beside it, t1 for 21 of 35 minutes and t2 for nearly all of it. A neighbour can only make an arm slower. So at 5 lanes t1 took at least 22 % less wall time and 25 % fewer lane seconds, and t2 at least 16 % and 15 %. No arm with `2` ran without a neighbour.

**Scope B, the loss:**
- 844 entries in both arms, 83 mutants split, 40 whole, nothing left out: the shape that was chosen.
- 5 echoes more, and 41.2 lane seconds more (0.50 s a split mutant), one run each at 2 lanes. Of that, 20.4 s is a difference in requests thrown away and sent again. One run cannot say whether the split causes them.
- **8 prefetch requests more, with P = 4: the top of the range.** Four are the step 2 of the four packs. Two came from the limit of 16 entries without a reading, one of them by timing alone, and two from `packCut`'s rule on `runSelectedOnly`. One more would have been a BLOCK for a correct build. The rule 2P stays for this set; this is a limit of it.
- The first arm on one file alone (`loss/c1`) stays "loss not measured".

**For a full run** (a calculation): 3,415 to 3,766 of full-901's split mutants need both steps. At 0.25 s each the estimate stays 23 to 27 minutes, because the model took that much off already. At 0.50 s each it is about 2 minutes lower, 21 to 25.

## 8. Tests, each with its red check
**A rule for every test (the orchestrator, 2026-12-16).** The verdict stays right even when step 2 is wrongly left out, because the walk then asks live. So a green verdict alone proves nothing. Every test:
1. runs with packing and stored kill pairs ON in the rig, two or more lanes, and first asserts the number of mutants split and of step 2s left out;
2. starts with as many filler packs as lanes, in manifest order. Every later pack is then taken after some pack has come back, so the split count is fixed and does not depend on timing;
3. compares the request log: which entries went, in which request, and the live calls;
4. runs with the switch unset and with `2`, and compares verdict, cause, killing test, kill position, note, stored rows, and the order that the next mutant of the procedure sees.

"As today" was read from the code; lethal-bugs then measured its nine cases with the switch unset on a fake runner (PR-907), and every verdict and killing test was as written. `packages/runner/tests/r1453-two-steps.test.ts` then measured the others, with the forced timing between two lanes (test 15) and the recheck's input for a withheld kill (test 6). Four points are not measured, and each has its place:
- a deadline (test 10): a backend test in `al-runner-v3-entries.test.ts`;
- a walk that returns to an earlier codeunit (test 4): a backend test in `al-runner-v3-lanes.test.ts`, because the rig has no unequal member counts;
- one-shot codeunits (test 8): a unit test of the function that picks step 1;
- the costs (test 12): a unit test of `chargePrefetch`, and `costMs` in the rig's events. The full sequences, written by lethal-bugs and not by the builder, are in `/coord/handoff/PR-906/test-list.md` ("case" below).

1. The kill is in the second of 4 codeunits and the pair confirms: codeunits 3 and 4 are not sent; same verdict and killing test. Red: always send step 2.
2. The same with each of: refusal, error, timeout, `notRun`, missing row, pair not reproduced, unmutated test fails, pair cut, request error. Step 2 is sent every time, and the verdict is today's. **A kill in step 2 does not always count:** a plain error, a missing row and a stale-record failure end the walk as `error`, unless the kill counts put the killing codeunit first (measured). Red: drop each condition alone.
3. **The blocker of draft 1** (case 1). Step 1's kill does not reproduce, and a second pair would: the result is today's `error`, and exactly one pair was sent for that mutant. Again with a second failing codeunit in step 2. Red: give the second pair batch every mutant of step 2.
4. **Rule 3.** Step 2 is left out and the kill counts start the walk at codeunit 3: one live call, same verdict and killing test as with the switch unset. Again for a walk that returns to an earlier codeunit without any kill count. Red: read a missing answer as a pass.
5. Step 1 hangs at a test that is not its codeunit's first; step 2 fails or survives: today's class. PR-51's table with the split as one more dimension. Red: clear `timedOutMutants` between the steps.
6. A survivor with 4 codeunits has answers from all 4. **A survivor that only the carry walk kills, with one codeunit in each step** (case 4). A withheld kill in step 1 is rechecked as today. Red: give the walk only step 2's list.
7. The first prefetch goes whole; a step 1 that is refused throughout never stops a session that runs on today. A mutant re-sent in step 1 and cut in step 2 goes live. Red: drop the `ran` condition.
8. The order by id differs from the walk's order (case 9): step 1 holds the walk's first two. 3 codeunits, per-test codeunits (case 8) and one-shot codeunits: today's requests. Red: split after `prefetchGroups`.
9. Switch unset and `count`: requests equal to today's, byte for byte; `count` gives the number that `2` leaves out, and the higher number when step 1's kill is not confirmed. The share's limit warns at 5 %. Red: let `count` change the order.
10. **Rule 3's extra try.** A left-out codeunit meets a deadline, then answers; a request error, then answers; an echo that did not run, once and twice, then answers; three request errors; three lost echoes: each ends as today. Red: remove the extra try.
    - **The extra try itself hangs:** its timeout counts once toward the cap of three hangs, and as the third it ends the walk as today. Red: count the hang twice.
    - **A stop signal or the memory guard has come** when the first try fails (a time budget cannot, because two steps are off under one): no extra try is sent. The rest is as today, measured: after a signal the mutant stays unrecorded; the memory guard starts no new prefetch but lets the mutant in hand finish, so the session's own retry answers and the mutant is recorded. Red: send the extra try after a stop.
11. A stop between the steps writes none of the pack's unscored mutants, and a resume runs them whole. At least one mutant must be saved before the stop, or `--resume` refuses by design (R52). Both steps end before `proveBatchEnd`. The same with the memory guard refusing the request of step 2 (case 6).
12. Costs: a pack's charges add up to its wall time; a mutant without step 2 is charged for step 1; its live calls are in `costMs`.
13. **A terminal error in step 1** (case 3): a `fail` whose text holds the refusal marker. Step 2 is sent. The verdict is today's, also when the kill counts start the walk in step 2. Red: decide by the raw status.
    - **The same with a failing codeunit in step 2,** and again with the stale-record text that `staleBufferGuard` catches: nothing throws, one batched pair for that mutant, today's verdict. Red: pick the second batch by rule 1's test.
14. **A refused tail** (case 5): the only killing test of step 1 runs alone, after a refused test, and has no row in the prefetch: killed by it, with its note (in `killingTestFailure`, not in `failureNote`). Again with a second codeunit of that kind in step 1. Red: put the tail tests off until after step 2.
15. **Two lanes** (case 7): another lane starts its prefetch between the steps; a kill enters the kill counts when its mutant is scored, not when its pair is read. Red: keep the steps' state on the backend; send step 2 through a second `prefetchMutants` call.
16. **Hangs in three codeunits over both steps** (cases 2c and 2d): the cap ends the walk where it does today. Red: count per step.

If only some can be built first: 3, 5, 13, 6 and 15; each catches a wrong verdict, a wrong killing test or a stopped session in a build that looks right. 8 is cheap and protects the saving.

**A session of its own in the v3 gate,** with its figures written before the first run. **Two workers** with small packs, as WRE-O1 and WRE-O2 have, because one worker does not pack, and two filler packs at the front. Echoes count toward the pack size: 7 mutants with 4 codeunits each take 35 places, so packs of 64 hold only one such procedure. The switch unset and `2`, on the same build:
- killed in step 1; killed only in step 2; a survivor;
- a refusal that only the mutant causes, in step 1, then a kill in step 2;
- two mutants of one procedure where the kill counts point at step 2 (exactly 1 live codeunit);
- a refused tail that kills; a carry-walk kill across the steps.

**The session fails by name if the split, left-out or live count is not the written one.**
**Not in the gate:** a hang, because only the hang gate may hold one (R164), and a kill that fails its check, because a real al-runner with its fixed seed gives no flaky test. Both have fake-runner tests.

**A default** needs a full DO run with 0 differences and a second project.

## 9. What changed since draft 1
- **Blocker found by the review:** draft 1 sent a second kill pair for a mutant whose first pair had failed, and it overwrote the first. A test that fails by chance would have got two tries, so a false kill became likelier. Now section 5's pair rule and test 3.
- **A figure was wrong, found by lethal-bugs:** the killer is in step 1 for 80 % of the kills, not 77 %. Live: 181 mutants and 321 codeunits, not 105 and 148.
- **The bar was not sound:** it counted prefetch entries only, and its range of 20 to 28 % could have failed a correct build.
- New: the split before `prefetchGroups`, the whole first prefetch, the extra live try, the `count` arm, the losing file, the limit on the live share.
- Corrected: the refusal cap does not end a walk.
- After lethal-bugs' test list: rule 1 judges the row as the scorer does; tests 13 to 16; the rule for every test; the gate session without a hang and without a failed kill check, with two workers.
- After lethal-bugs' check of that text: both pair batches use the same raw test (two tests would have stopped the session); the packs that go whole at the start are counted and kept out of the 2 % bar, and tests begin with filler packs; `count` is named as an upper count.
- After lethal-bugs' review of the built steps, before any A/B: the bar no longer asks for equal notes, but has a closed list of route notes with conditions. The list had three entries for an hour; with steady tests only one differs, so it has one. Mutants of a stopped run are not counted. Measured while building: on the fake runner only one pack goes whole at the start, because the second lane starts after the first lane's prefetch has come back; "up to one pack a lane" stays the upper limit.
