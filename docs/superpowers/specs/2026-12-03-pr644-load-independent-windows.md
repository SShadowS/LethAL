# PR-644 (R1315): cut al-runner-v3's mutant windows by a load-independent cost

Status: revised after the spec-adversary's review (lethal-code, 2026-12-03). Nothing built. Calibration figures
(section 4) are filled in before the build; until then this is not a pre-commitment.

## 1. The problem (R1315)

`cutWindows` (mutant-windows.ts) packs mutants into windows until their covering tests' estimated time would pass a
cap (`WINDOW_TIME_CAP_MS` = 600 s, times the lane count under the split). That time comes from the baseline
(`measuredDurationOf`), so it moves with load and with the host. The window count moves with it: PR-592's arms cut 2
to 7 windows for one scope on one build, and its A/B ended INCONCLUSIVE on that.

## 2. The premise, measured (`/coord/handoff/PR-644/units.ts`, on PR-592's arm stores)

Six arms of one scope (410 covered mutants, one build, one config), green baseline rows (`own_duration_ms`):

| arm | estimate printed by the run | the same, recomputed from the store | test methods (the proposed unit) |
|---|---|---|---|
| A1r | 2.1 h | 124.3 min | 228,885 |
| A2 | 1.3 h | 76.9 min | 228,885 |
| A4 | 1.2 h | 73.0 min | 228,885 |
| B4 | 1.4 h | 86.6 min | 228,885 |
| A6 | 48.8 min | 48.8 min | 228,885 |
| B6 | 33.4 min | 33.4 min | 228,885 |

- The time cost varies 3.7x over one morning's arms; the unit count is one number in every arm (1,742 green tests,
  109 codeunits; the largest single mutant is 1,742 units).
- Normalising the time by the run's own median is not possible: the median green test's own time is 0 to 2 ms.
- **Corrected from the first draft:** its "median per test" column (1,090 / 716 ms etc.) was a median of CALL walls
  (`test_results.duration_ms` is the call's wall, shared by its rows: store.ts, R963), and its replay script did not
  reproduce the runs' window counts. Both are withdrawn (`sim-WRONG-call-walls.ts` is kept only as the record).

## 3. The design: a cost in TEST METHODS, not in time

- **Unit, named "test methods"** in code, notice and knob (not "entries": that word already means request entries,
  `mutantCost().entries`, `ENTRIES_CHUNK_CAP`). A mutant costs one per covering test ref; a whole-codeunit ref
  (`wholeCodeunit`) costs that codeunit's green baseline tests, each codeunit counted once per mutant. **At least 1
  per ref**: a ref the baseline has no count for costs 1, never 0 (a zero-cost run would never close a window under
  the split, whose entries cap is infinite).
- **Caps.** Under the split: C test methods a lane, times the lane count (`--workers`, not a load reading). Without
  the split: C, and the existing `ENTRIES_CHUNK_CAP` (256) request entries, both stated.
- **What stays on time:** the estimate line, the time budget, every per-test budget, the PR-281 costliest order
  (`mutantCost().ms`), and request chunking (`groupsThatFit`, which reads the daemon's memory). Only window edges
  become deterministic; requests do not.
- **No time backstop.** Under the split a window only labels the look-ahead bound, so an oversized window only
  loosens it; without the split the 256-entries cap still bounds it; a mutant over the cap already goes alone. A
  time backstop would bring load back at exactly the windows it is meant to fix.
- **Amendment 1 (Opus build review, 2026-12-03): one time cap stays, at N = 1 under `--time-budget` only.** Without
  the split, a window's whole prefetch runs before any of it is scored, and a budget stop leaves the whole window
  out. A window bounded only by test methods can hold hours of tests on a project with slow tests (200-test
  codeunits at 2 s a test: a 12,000-method window is about 24,000 s), so a `--time-budget 3600` run would score
  nothing where today it scores about 8 windows. So when a time budget is set and the call does not split, a window
  also closes at today's 600 s of estimate (`WINDOW_TIME_CAP_MS`, kept for this). It moves with load, as today, but
  only on that path, and only to bound what a budget stop discards. Under the split (the budget read at every unit
  edge) and with no budget, windows are test methods only. The section's "No time backstop" holds everywhere else.
  Also, by the same rule (delta review): every nested recheck (withheld-kill, shaped-survivor) runs with a finite
  budget (`recheckBudgetSeconds`, default 3,600 s), so its non-split windows are time-capped too, whatever the main
  run's flags; intended, since a recheck's budget stop also discards a window. No v3 gate leg sets a budget; the RC
  and SR legs' rechecks have millisecond baselines, so they cut no extra window.
  Accepted, not covered: a SIGTERM/SIGINT with no budget (R955 spends an infinite budget) also discards the window
  in flight, which can now be larger at N = 1; it is a user abort and the run stays resumable (`--resume`).
  Red-checked: dropping the flag at the N = 1 site turns resume.test.ts's two R912 budget tests red; at the
  non-split parallel site, r766's "--workers 2, no split, a far budget" test.
- **Amendment 2 (same review):** a config-set test cap (`testWindowMethods`, internal) goes through the same range
  check and the same retired-knob refusal as the env value, at construction.
- **PR-592's test-only knob** `LETHAL_V3_TEST_WINDOW_CAP_S` is replaced by `LETHAL_V3_TEST_WINDOW_METHODS` (a whole
  number, range named in its refusal, test-only and marked so in the notice and the status line), and it applies to
  BOTH call sites (the split one and the N=1 one), so a gate leg can force several windows at workers 1. The seconds
  knob is refused by name if set. `/coord/handoff/PR-592/arm.sh` changes with it.
- **The window notice** names the unit total and the cap: "N window(s) in this call's split (U test methods, cap C
  a lane)".
- **Correction carried to R1315:** the time budget is not read "between windows": under the split it is read at
  every unit edge (`take()`, `look.budgetSpent()`), at N=1 before every mutant. What does depend on window edges at
  N=1 under `--time-budget`: which mutants are left out, since a window's whole prefetch runs before any of it is
  scored.

## 4. Calibration (measured 2026-12-03, `units.ts` on c8's store)

- **Which time to calibrate against.** Not real lane-wall (the reviewer's L): under the split the idle comes from the
  look-ahead bound at each window (PR-591), so calibrating on lane-wall (about 3x the estimate on c8) would roughly
  triple the partner project's window count and its bound points, against item 5's idle bound. Calibrate against the SAME estimate
  today's 600 s cap is applied to, so that project keeps about today's count: C = 600,000 ms / (estimate ms per test method).
- **Measured, estimate ms per test method:** c8's baselines 35.5 ms (run 4: 61,056 s over 1,722,157 test methods,
  16,695 covered mutants) to 75 ms (run 1: 28,842 s over 384,463); PR-592's arms 8.8 ms (B6) to 32.6 ms (A1r).
- **Chosen: C = 12,000 test methods a lane** (600 s at 50 ms a test method, inside c8's 35.5-75 ms).
- **Predicted counts** (`/coord/handoff/PR-644/cut.ts`: the new cut replayed on a store, whole-codeunit refs as v3
  sends them, manifest order taken as mutant-code order):
  - PR-592's scope, 4 lanes (cap 48,000): **5 windows, sizes 27, 27, 29, 184, 143**, identical on A1r and on B6 (the
    arms whose estimates differ 3.7x). Over 3, so the look-ahead bound can bind without the test knob.
  - c8's whole set as one call, 7 lanes (cap 84,000): 21 windows, against about 15 at today's cap (61,056 s of
    estimate / 4,200 s). Real runs cut per call (batches, resumed segments), so these are upper-level figures.
- **The knob's range: 1 to 100,000 test methods a lane** (changed from the first draft's 1,000 floor during the build:
  a sandbox fixture has a few test methods a mutant, so the invariance leg (item 2) needs caps down to 1).

## 5. Pre-commitment (completed with section 4's figures before the build)

1. **Determinism (unit tests).** A fixture cut with every baseline time scaled by 0.5 and by 3 gives equal windows,
   and MORE THAN ONE window on each side; one whole-codeunit case, one per-test case; the 1-unit floor (a ref with
   no baseline count costs 1). Each goes red against today's time-based cut; red-checked in each direction.
2. **Window invariance, live.** Today's gate legs run at workers 1 with one window, so they cannot see this. Added:
   one serve leg run with the test knob forcing 3 or more windows, at workers 1 and at workers 2 or more, compared
   per mutant (verdict and killingTest) with the same leg unforced. It tests the "a window never changes a verdict"
   contract, including the unmeasured premise that a mutant's rows do not depend on its request neighbours
   (`selectedOnlyDecision`, `packCut`).
   - **As built:** a sub-check of leg S1E (`s1eWindowInvariance`), not a new leg, so no leg list, receipt or update
     gate changes. S1E's session again at a cap of 1 test method a lane (one covered mutant a window), at workers 1
     and at workers 2, each in its own scratch: 3 or more windows each, 3 / 17 / 6 over 26 (S1E's counts), per
     mutant equal to S1E's unforced report. Warning sets, pre-committed: `S1E-W1` none, `S1E-W2`
     `al-runner-v3-lanes-started` only. And S1E itself: 1 window at workers 1 (item 3).
3. **The full v3 gate** passes on the final head, with each leg's window count before and after written down here
   first (expected: 1 and 1 at workers 1).
4. **PR-592's scope.** One predicted window count (section 4), and identical per-mutant covering sets across arms.
5. **Lane idle must not grow (orchestrator, 2026-12-03).** On one scoped DO set, interleaved arms, today's cut
   against the unit cut, same build and config otherwise. **The set (named 2026-12-03, before any run):** PR-592's
   scope, run exactly as its `arm.sh` runs it (a partner project via R-942's sources, `--only` the three MergeFields files
   (two tables, one codeunit), `--workers 4`,
   `--profile slim`, look-ahead knob unset), 410 covered mutants; it holds PR-591's worst straggler unit (a merge
   table's OnValidate), so boundary idle is present to measure. "Today's cut" is the build with the unit cut
   switched back by a test-only knob, or master at the merge base, named in the arm plan; run by lethal-code in an
   owner-named calm window.
   - each arm's TIMING lanes line: boundary idle as a share of lane time (R1294: 23% on PR-151's look-ahead);
   - bound: the unit cut's boundary idle at most 3 points above today's, and its mutants-phase wall at most 5%
     above; over either, the design comes back for review;
   - per mutant, verdict and killingTest equal; PR-592's Amendments 2, 3 and 5 apply; window counts per arm
     predicted before either arm runs.
   - **The arm plan: Amendment 3, below.**
6. **What changes, listed:** `r912-windows.test.ts`, `pr592-window-cap.test.ts`, r766's lanes-notice tests
   (`toContain` still passes), the status line, `arm.sh`; and the in-flight DO timing pre-commitments whose lane-idle
   or wall figures move once this merges, named before the merge.

## Amendment 3 (2026-12-03, about 12:45Z): the DO A/B arm plan; written before any arm runs

**Window.** The owner's calm window, 2026-12-03 20:00Z to 01:00Z (alsem runs no builds, CDO runs or landings).
Hard stop at 01:00Z: an arm still running then is stopped and is VOID, not failed; no arm starts after it.

**The arms.**
- **T (today's time cut):** master at PR-644's merge base, 848984364c0bf65443d5cc8966260ab2fe7f486d.
- **U (the unit cut):** PR-644's head, 004fec2936743570cb186ab205bc3da31b3bc0de (VERIFY, CI and the full v3 gate
  passed on it).
- Otherwise identical, and as PR-592's arms ran: DO from R-942's sources, the three MergeFields files, `--workers 4`,
  `--profile slim`, `LETHAL_V3_PACK_ENTRIES=256`, cores 0-11, heavy slot `--peak 14` (watchdog 16 GiB), the pinned
  binary edge a71594324 (sha256 23a9b965...), each arm on a fresh cacheDir in a config that is PR-592's `B6.json`
  with only `alRunnerV3.cacheDir` changed. No look-ahead or window knob in either arm, and no `--time-budget` (so
  Amendment 1's time cap does not apply to U).
- **Scripts:** `/coord/handoff/PR-644/arm.sh` (PR-592's arm.sh with the changes its header lists) and `series.sh`
  (the order and the hard stop). Log: `/coord/handoff/PR-644/ab-run.log`.
- **An arm is VOID** when its events name any `LETHAL_V3_*` test knob, when its window notice does not match its
  build (U: `(... test methods, cap 12000 a lane)`; T: no "test methods"), when the binary or daemon exe check fails,
  or when its suspend log is not clean.

**Order and load (PR-592's rules, kept).** Interleaved T1, U1, T2, U2. Each arm starts only after load1 has stayed
under 60 for 10 minutes. A pair is (T1, U1) and (T2, U2); a pair is compared only if, over each arm's mutants phase
(its own `box.tsv`), its mean load1 is at most 1.5 times its partner's and load1 is over 100 in at most 20% of its
samples. A failed pair reruns whole if the window allows (T then U). A verdict needs 2 clean pairs; with one, the
figures are reported as one pair and the bound is INCONCLUSIVE; with none, INCONCLUSIVE (load or time).

**Predicted window counts (from each arm's lanes notice).**
- **U: 5 windows, sizes 27, 27, 29, 184, 143** (section 4, the same on PR-592's fastest and slowest arms). Another
  count is reported as a miss of this prediction.
- **T: a range, since it moves with conditions (R1315's point).** With its own baseline estimate E (the "about X of
  their covering tests' baseline time" line), between ceil(E / 2,400 s) and ceil(E / 2,400 s) + 2 (600 s x 4 lanes a
  window; packing leaves part-filled windows). At this scope's estimates so far (33.4 min to 2.1 h) that is 1 to 6;
  at the 600 s cap PR-592's arms cut 4, 3 and 2.

**What is compared, per clean pair (from each arm's TIMING "lanes over the mutants phase" line).**
- **Boundary idle share:** the lanes' summed "waiting at window boundaries" seconds over 4 x the mutants phase.
  **Bound:** U's share at most 3 points above its partner T's.
- **Mutants-phase wall:** **Bound:** U's at most 5% above T's.
- **Against each arm's own window count:** both figures are reported with that arm's count, plus boundary idle per
  boundary (boundary seconds / (windows - 1)), so a T arm that cut fewer windows than U is read as such, not as U
  idling more per boundary. The bounds above are the verdict; this is the explanation.
- **Equality:** per mutant, verdict and killingTest equal across all four arms (joined on the full site key). Any
  difference is a BLOCK on PR-644, not a speed figure.
- Over either bound in a clean pair, the design comes back for review (item 5).

## Amendment 4 (2026-12-03, about 23:45Z): the A/B failed; C becomes 75,000, written before the rebuild

**What the A/B found** (`/coord/handoff/PR-644/result.md`; both pairs clean; 826 of 826 mutants equal across the
four arms in verdict, killing test and covering set):
- U went over both bounds in both pairs: boundary idle +38.2 and +38.7 points, and mutants-phase wall +10.5% twice.
- On a quiet host T cut 1 window (no boundary). U always cut 5 windows.
- **Cause: the unit's cost varies 5-10x between scopes.** On this scope a test method costs about 6.5 ms of
  estimate (1,494 s over 228,885). On c8's full partner project it costs 35.5-75 ms. Section 4 calibrated C on the second, so
  this scope's count windows each held about 80 s of estimate, not 600 s.

**What a boundary buys** (read from the code at 004fec293):
- Under the split, all windows run as ONE queue (PR-151: no window barrier). A window number does two jobs:
  - it feeds the look-ahead bound (`lookAhead.windowOf`, 1 window by default): a lane may not start a unit more than
    one window ahead;
  - it feeds the `--time-budget` check (`budgetSpent`).
- Under a budget, Amendment 1's `WINDOW_TIME_CAP_MS` still closes windows at 600 s of estimate, whatever C is. So a
  budgeted stop stays bounded under any C.
- Without a budget, a stop loses at most about one window. On a scope whose whole estimate is under an hour, that is
  at most the call either way.
- So a scope this small gains nothing from boundaries. "One window below a count threshold" and a larger C are then
  the same rule, and no second mechanism is added.

**The new C, replayed per batch** (`/coord/handoff/PR-644/cut-batches.ts`: cut.ts per batch, since a real run cuts
per call):

| C (test methods a lane) | this scope, 4 lanes (228,885) | c8 full partner-project run 4, 7 lanes (1,722,157) |
|---|---|---|
| 12,000 (built) | 5 | 21 |
| 57,300 | 1 | 5 |
| 62,000-75,000 | 1 | 4 |
| 100,000 (the knob's max) | 1 | 3 |

- **Chosen: `WINDOW_METHOD_CAP` = 75,000.**
  - This scope gets 1 window, with 31% headroom: its cap is 300,000 against 228,885.
  - c8's full partner project gets 4 windows. Today's time cut gives it about 15 (61,056 s / 4,200 s), so it has fewer
    boundaries, each a look-ahead wait.
  - Still a count, so the window count does not move with load (R1315).
  - The knob's range (1-100,000) is unchanged.
- **Cost on DO, stated:** without a budget, a stop on full DO can now lose up to about a quarter of the call, where
  today's 15 windows bound it near a fifteenth. With a budget, Amendment 1's time cap bounds it as before.

**Rebuild and checks** (section 5's items, unchanged except as here):
- Only the constant and the tests and comments that name it change. Item 1's determinism tests keep MORE THAN ONE
  window on each side, using the test-only cap.
- Item 3's full v3 gate is run on the rebuilt head. The gate legs run one window at workers 1, so their counts are
  predicted unchanged.

**The next A/B** (the orchestrator's word: quick, this scope only, 2 pairs, in a window the owner names):
- Amendment 3's plan, scripts and bounds unchanged (at most +3 points idle, at most +5% wall). U is the rebuilt head.
- **Predicted:** U cuts 1 window of 410 mutants in both arms. Its notice reads `(228885 test methods, cap 75000 a
  lane)`. Any other count is a miss.
- T cuts 1 to 3, as Amendment 3 says.
- Where T also cuts 1, the two arms run the same single window, and both figures are predicted within the bounds.
- Verdict, killing test and covering set equal per mutant across all four arms, as before.
- If U is still over a bound in a clean pair, R1315 stays open with its instability documented, and nothing ships.

## Amendment 5 (2026-12-04, about 00:15Z): the arms of the next A/B, written before the window

- **U:** PR-644's head af4b64ee290df75137a546cbe440777c119b4016. That is the rebuild 760f2d5b7 (C = 75,000) merged
  with master 0950c0ef0, a merge the v3 gate needed for `current`'s new pin.
  - Checked on this head: VERIFY 17,744 pass and 0 fail, CI run 47228604143 green, and the FULL v3 gate passed
    (TABLES and CDO set; S1E cut 1 window at workers 1).
- **T:** master at U's merge parent, 0950c0ef05b5c86af662e8c8d790cebdb145b80e. It replaces Amendment 3's 848984364
  (the orchestrator's word), so the arms differ by PR-644's change alone.
  - It still lists the pinned binary edge a71594324 in `al-runner-v3-gated-builds.json`. Every arm runs that binary
    through B6.json's `alRunnerV3.path`, as before.
- **Everything else is as Amendment 3 says:** the same `arm.sh` and `series.sh`, with only the two shas changed; the
  order T1, U1, T2, U2; the start check; the VOID rules; the clean-pair load rule; the bounds (at most +3 points of
  boundary idle, at most +5% wall); and the equality rule. U's notice must read `(... test methods, cap 75000 a lane)`.
- **Predicted:**
  - U cuts 1 window of 410 mutants, as Amendment 4 says. Any other count is a miss.
  - T cuts between ceil(E / 2,400 s) and that + 2, from its own estimate E. At last night's E (24.9-26.3 min) that
    is 1 to 3.
  - Where T cuts 1, both arms run the same single window. Boundary idle is then 0 on both sides, and the wall is
    predicted within the bound.
- **The window:** the owner names it; the orchestrator asked for about 3.5 h. 2 pairs take about 3 h 10 min,
    counting the start checks. The hard stop is the window's end, and an arm still running then is VOID.

## Amendment 6 (2026-12-04, about 06:35Z): A/B #2's second pair reruns; written before the window

- **A/B #2's outcome** (2026-12-04, 01:45-05:30Z; `/coord/handoff/PR-644/result.md`): all four arms are valid,
  each cut 1 window as predicted, and per-mutant results are equal (826 of 826).
  - Pair 1 (T3, U3) is clean (load ratio 1.16) and inside both bounds: wall +3.8%, boundary idle +0.0 points.
  - Pair 2 (T4, U4) failed the load rule: mean load1 over the mutants phase was 7.15 against 4.59, a ratio of 1.56,
    over 1.5. By Amendment 3 this is INCONCLUSIVE.
  - The orchestrator ruled: rerun pair 2, with no ruling on the load rule after seeing the result.
- **The rerun:** one pair, run in the order **T5, then U5**, at the same shas as Amendment 5 (T = 0950c0ef0,
  U = af4b64ee2), with the same `arm.sh` and `series.sh` and every Amendment 3 and 5 rule unchanged.
  - Window: 2026-12-04 22:00-00:00Z, booked by the owner. Hard stop 00:00Z; an arm still running then is VOID.
  - One arm took 49-57 min in A/B #2, start check included, so the pair needs about 1 h 55 min.
- **How the verdict is read:**
  - (T3, U3) and (T5, U5) are the two pairs. T4 and U4 stay on record but are not compared.
  - If (T5, U5) is clean, the verdict comes from the two clean pairs by Amendment 3's bounds.
  - If it is not clean, or an arm is VOID, the result stays INCONCLUSIVE, and the orchestrator decides what next.
- **Predicted:**
  - Both arms cut 1 window; U's notice reads `(228885 test methods, cap 75000 a lane)`.
  - Boundary idle is 0 on both sides, and wall is within +5%.
  - Per-mutant results equal T3's: 223 killed, 176 survived, 416 no-coverage, 11 errors.
- **What this can show:** at this scope both arms cut 1 window by construction, so the A/B tests C = 75,000 for HARM
  here, not for its benefit. The benefit (on the full partner project, 4 windows against about 15) needs a later measurement at that scale.

## Amendment 7 (2026-12-04, about 14:30Z): a thermal rule for (T5, U5); written before the window

- **Why:** after the 2026-12-04 restarts, server1 reaches 100 C within a minute of modest builds (owner, relayed by
  kraken). A CPU that slows itself down to cool (throttling) makes an arm slower without any change in load, and
  Amendment 3's load rule cannot see it.
- **What the container can read** (checked 2026-12-04 14:20Z):
  - It CAN read each core's `scaling_cur_freq` (`/sys/devices/system/cpu/cpu*/cpufreq/`) and the thermal zones'
    `temp`.
  - It CANNOT read the throttle counters: `cpu0/thermal_throttle/` is empty. They are not used.
- **What is recorded:** `/coord/handoff/PR-644/thermal.sh` writes `thermal.tsv` every 10 s from 22:00Z to 00:00Z. Each row
  holds the hottest zone's temperature, the fastest core's clock (`maxMHz`), the mean over all 22 cores, and load1.
- **The rule:**
  - For each arm, take the mean of `maxMHz` over the rows inside its mutants phase (the same span as the load rule).
  - If the higher of the two arm means is more than 1.10 times the lower, the pair is **VOID (thermal)**. It is
    neither scored nor clean, and the result stays INCONCLUSIVE, as in Amendment 6.
  - Why `maxMHz` and not the mean over cores: idle cores drop to 400 MHz, so the all-core mean falls with idle time,
    which is the very thing this A/B measures. Throttling caps the fastest core instead.
  - If `thermal.tsv` has fewer than 10 rows inside either arm's mutants phase, the rule falls back to the load rule
    alone, and the result says so.
- **Reported, not ruled on:** each arm's mean and maximum temperature, and its all-core mean MHz.
- **Unchanged:**
  - Amendment 3's load rule and bounds, and Amendment 6's reading of the verdict.
  - A run that overlaps a suspend in `/coord/host/sleep.jsonl` is VOID (CLAUDE.md).
  - (T3, U3) ran before this rule and has no thermal record. It keeps its clean status by the load rule.
