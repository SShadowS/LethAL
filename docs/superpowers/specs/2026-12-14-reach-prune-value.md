# Is the bcdev reach prune worth more bc4 nights on a partner project?

Version 3, 2026-12-13, lethal-preproc, for the orchestrator. **Checked by lane code** (`review-code.md`, with its own scripts): it agrees with the
recommendation, and its corrections are in. Offline only; no server was used.
Figures: `price-areas.ts` and `price-areas.out` in `/coord/handoff/PR-746/value/`, from the stored shadow runs of PR-613, PR-646 and
PR-657 (bc6). Lane code's review is `2026-12-14-reach-prune-value-review.md`, beside this page.

**Ruling, 2026-12-14 (the orchestrator): stop.** It differs from "If you agree" below in three points:
- PR-746, PR-849 and PR-851 are dropped, and R1346, R1402 and R1404 are closed. `on` stays in the product, off and not recommended.
- The first-run idea gets no new item: it is now the question of R1289 (PR-748), offline first.
- The gap in `--skip-known-survivors` (an area run in between) is R1407 (PR-854).

## Recommendation: stop the line as it is built. Run neither PR-746 nor PR-849 now.
The reason is not that the saving is near zero. **After a test change `on` saves nothing, and where it does save,
`--skip-known-survivors` already does more.** The full saving needs an unchanged run. After a change to another file, most of it can remain on
E-Mail, but that flag covers this case too.

## Why: when `on` may drop a test at all
`on` needs a qualifying first run (shadow, every sequence replayed twice, nothing dropped, no kill ledger). From the code
(`QualificationLineage`, `BatchKeyParts`), that first run counts only within 7 days, on the same server generation, and:

| What changed since the first run | What `on` does |
|---|---|
| nothing | drops tests, with lent evidence |
| a test (the usual reason to run again) | drops nothing: the test app's hash is part of the record |
| the file being mutated | drops nothing in that file: its source hash is part of the record |
| another file of the app, same tests | may drop tests, but lends nothing: each sequence is replayed once |
| the choice of mutants | the same, because the evidence is tied to the hash of the whole instrumented app |

So the full saving needs the same code, tests, mutants and server as a run that already gave every verdict. Three more limits:
- **`on` never renews its own record.** The 7 days run from the shadow run, so a user must pay for a new first run every week.
- The record also holds the work date, the installed apps, the BC build and the control version. In a company that is not a demo
  company the work date is today's date, so the record would be good for one day.
- After a change in the choice of mutants, the decision still uses the first run's sums, so it can act where it loses time.

## Does any real use repeat a run unchanged?
| Case | Can `on` help? |
|---|---|
| A resumed campaign | No. A prune run refuses `--resume` (`bc-reach-prune-resume`), and a normal run refuses to resume one. `--resume` carries the finished verdicts itself |
| A re-run after a crash | No. A file qualifies only when the first run ended clean; a crashed, stopped or quarantined one qualifies nothing. `--resume` is the tool here |
| A second machine | No. The evidence is tied to the server's name, generation and database, and sits in a local store |
| The same run again, on purpose | Yes, but **`--skip-known-survivors` already does more**: it skips the survivors altogether. `itest:lend` proves it on bcdev: 17 of 17 survivors skipped. The prune only shortens survivors, and refuses to run beside that flag (`bc-reach-prune-lend`). One gap: the flag reads only the latest finished run, so it skips nothing if another area ran in between in the same store. One store per area avoids that |
| A regular full run after app changes, same tests | In part: files that were not edited can still drop. **`--skip-known-survivors` covers this too,** for survivors whose own procedure did not change. Neither lane code nor I know of anyone who runs this on bcdev |
| A search for unstable verdicts | Hardly. Such a run wants to run the tests again; dropping them removes part of what it looks for |
| LethAL's own measurements | No. An A/B needs both arms unpruned, or it measures the prune |

I found no case where `on` is the best tool we have.

## What each area would give
Net test time as a share of the area's mutant test time. Each range covers the stored runs, the two time scales (the run's own times,
and baseline times) and which sequences get audited. One in ten pruned survivors is run in full, so 0.9 of the skipped time counts.

| Area | Stored runs | The same run again (lends) | Another file changed (one replay each) | The first run costs extra |
|---|---|---|---|---|
| E-Mail, first 400 of the file's 1,028 mutants | 1, on a server that slowed; it never finished | +38% to +48% | +38% to +46% | 3-5% |
| Subscribers | 1 | +9% to +16% | +7% to +12% | 7-10% |
| E-Documents, Mgt file | A2, D1, D1m | +4% to +15% | -3% to +9% | 14-34% |
| E-Documents, Dispatcher file | A2, D1 | 0 (does not qualify) | 0 (does not qualify) | 15-22% |
| Queue | Q1, Q2 | about 0 to +2% | -1% | 5-6% |

- The low ends for E-Mail and the Mgt file are lane code's: the same drops at PR-427's real test times.
- The Q2 figure in the fourth column is left out: Q2 replayed nothing itself, so its run times cannot price that case.
- **`on` on this project also needs `--no-kill-ledger`** (R1362). On Subscribers that alone costs 3-13% (R1403, by replay), so against today's
  default its range spans zero. On E-Mail the run without the ledger is already the faster one (0.69, one real pair).
- E-Mail's figure rests on one run. Nearly all of it is mutants that no covering test reaches (E0).

## What to expect from PR-746
- **A pass.** D2m's net should be about +390 to +1,160 s in the run, before any audit of pruned survivors (D2m is a shadow run). The range
  comes from A2, D1 and D1m; on a slower server it can be higher (1,160 to 1,880 s for D1m at PR-427's times). The factor at baseline times should be well above 1.5.
- **A correction to the reading of D1m's -69.2 s:** D1m is a first run, which pays for every sequence twice. The figure is what
  a first run costs. It does not say that lending fails. Q1 and Q2 do show that Queue has almost nothing to save.
- A pass would confirm a saving on an unchanged repeat, where `--skip-known-survivors` does more. It would not make anyone use `on`.

## What the two tasks could still change
| Task | Could show | Could not show | Cost |
|---|---|---|---|
| PR-849 | that `on` moves no verdict on up to 57 mutants of Subscribers, all E0 | SUFFIX drops; any reason to use `on` | about 4.5 h at bc6's speed, one night |
| PR-746 | that lending pays on one file | that a user gains | one night or more; two if the file must be split |

Both also need a full restart of bc4, about ten app publishes and the owner's yes.

## What would make someone use it
Dropping tests **in the first run**: replay each sequence once, decide, and drop, with no earlier run needed. `on` already replays
once when it can lend nothing, so the parts exist. What stands in the way is the qualification rule, which is a cost rule and not a safety
rule (PR-671 spec, section 2). The expected net is the "one replay each" column, also for a file that would lose:
- E-Mail gains a lot (+35% to +46%) and Subscribers a little. The Mgt file is between -3% and +9%. Queue and the Dispatcher file
  lose 1-11%.
- **Is E-Mail's gain on top of `--no-kill-ledger`? Yes.** The stored E-Mail run already had the ledger off, so the saving comes off
  that run's time. With the ledger run as 1.00:

  | E-Mail setting | Test time | Where it comes from |
  |---|---|---|
  | today's default, ledger on | 1.00 | |
  | `--no-kill-ledger`, which any user can set today | 0.69 | PR-512's real pair, 318 mutants |
  | the same, plus a drop in the first run | 0.37-0.45 | worked out: 0.69 x (1 - 0.35 to 0.46); never run |

  So the plain flag gives 31 points with no new code, and the prune could add about 24-32 more. The two figures come from different
  runs, but all 318 mutants behind the 0.69 are among the prune run's 326. The 0.69 itself comes from the event files: the stores do not
  keep the second walks, so lane code could not work it out again from them.
- **On Subscribers it adds nothing sure:** 1.03-1.13 x (1 - 0.07 to 0.12) is 0.90-1.05 of today's default.
- **A simpler idea to check first:** 71 of E-Mail's 79 stops, and all 68 on Subscribers, are mutants that no covering test reaches. If the
  baseline's own line coverage already shows that, they need no replay at all. This can be checked offline.
- It would need a cheap rule to pick the files before the replay. None exists. A first guess is the number of covering tests per mutant.
- **The bar I would set:** at least +20% net on two areas, against the best of today's settings, in the first run. Today only E-Mail
  is near that, from one run on a slowing server.

## If you agree
1. PR-746 is dropped, and R1346 is closed with this page as evidence. PR-849 is parked: R1402 stays open, and "`on` is not recommended on [the partner project]"
   stands. No bc4 request goes to the owner for either.
2. PR-847 and PR-848 are finished, because both are built: one stops bad evidence, the other a false pass.
3. One P3 item is filed: "drop in the first run". Its first step is offline: how many of the never-reached mutants the baseline's coverage
   already shows, and a rule that picks the files. It gets a server only if that step meets the bar above.
4. `on` stays in the product, off by default, proven on the fixture only. Whether to remove it (about 2,700 lines with the shadow mode) is
   a separate question for the owner.

**What would change my mind:** a real user who repeats an identical run and cannot use `--skip-known-survivors`.

## Limits
- Test time only. Wall time also holds publishes, compiles and the time around each call.
- All runs are from bc6, and three of them slowed (E-Mail, D1, D1m). The two scales are given because neither is right alone.
- An audit at run times is priced at half of the double replay, as the product does. Q2's two measured audits cost 14.8 s.
- Five files of the project are covered, not the whole app.
