# PR-715: the packed tail-stability pass — pre-commitment (2026-12-09, before any code)

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

## The change
Today `measureTailStability` (al-runner-v3-backend.ts, PR-297) runs each green test of a PR-250 cut ALONE, with no
mutant active, each on its own throwaway daemon. On a full partner-project run that is 62 serial calls, 443.7 s on the critical
path (PR-715's pricing).

The change: per cut codeunit, ONE throwaway daemon. On it, the codeunit's green tail tests go as single-test entries
(PR-344's `packTail` shape: a `packId` per test, activation NONE), at most 16 entries a request
(`ENTRIES_UNMEASURED_CAP`), in baseline order.
- **Stable stays "its own row is a pass"**, read per entry.
- **A test whose entry returns no row of its own** (it stands after a cut, the request threw, or the daemon closed)
  falls back to today's alone call, unchanged. So packing can only skip calls, never decide a test that today's
  path would decide differently, except through state carried between entries.
- **State carried between entries is measured absent:** PR-715's probe (2026-12-09, on the gated al-runner) found
  WorkDate, GlobalLanguage, BindSubscription, IsolatedStorage, NumberSequence and the test clock all fresh per entry
  and per request on one daemon, while a control inside one entry showed each of them carry. PR-344 measured globals,
  SingleInstance state and failing entries. The probe files are in the coord handoff for PR-715.
- **Stop:** the stop check before each run stays. Once it fires, the rest are unstable, as today.
- **Fail closed** as today: any error the fallback itself hits makes that test unstable.

## Unit tests (each red-checked)
1. The pack's entries are exactly the green tail tests, one test per entry, activation NONE, at most 16 a request.
2. Stable and unstable are read per entry: one entry failing marks only that test.
3. A cut at entry k: entries before k keep their own result; k's own timeout row is unstable; every test after k goes
   alone.
4. A thrown request error: every test of that request goes alone.
5. The stop fires mid-pass: no daemon is spawned after it, and the rest are unstable.
6. The notice text and the counter (`tailAloneCalls.stability`, plus a new packed count) are as specified.

## The A/B (live, DO, on the orchestrator's go)
- **Arms:** S = master at the build's merge base (today's serial pass); P = the build. Same gated al-runner, same DO
  config as PR-717's arms (one lane for the baseline), the full baseline, stopped at `baseline-batch-finished`.
  Order S1, P1, S2, P2: interleaved, one at a time, each through heavy-slot `--wait`, each after a cooling check.
- **Window:** the orchestrator tells kraken the window's start and end, so alsem keeps to its limits.
- **Pass time,** per arm, from the events NDJSON: `atMs` of the last per-codeunit `al-runner-v3-refused-cut-tail`
  notice minus `atMs` of the event just before the first one.
- **Host-load record,** per arm: a 10 s sample of `/proc/loadavg` and the top processes, with the arm's tree marked
  (PR-722's `procs.sh`, at 10 s). A suspend from `/coord/host/sleep.jsonl` that overlaps an arm voids it.
- **VOID an arm** if any sample during its pass has a 1-min load above **30** (22 cores; quiet readings were 5-8,
  T3's outside spikes 230-240), or if it overlaps a suspend. Re-run a voided arm in the same slot of the order. Never
  score it.
- **Control:** the baseline wall before the pass. If S and P of one pair differ by more than 10%, that pair is
  INDETERMINATE for time (it still counts for the lists).

## Pass
1. **Lists, by name:** in each pair, P's stable and unstable lists equal S's for every cut codeunit, and the green
   and cut counts equal. Any difference is a BLOCK.
2. **Time:** in each valid pair, P's pass time is at most **0.3** of S's.
3. **Calls:** P's notice counts 0 alone stability calls when no test fell back.
4. Then the full v3 gate (`itest:alrunner-v3`): every figure as pre-committed, no move.
- If 1 holds and 2 is INDETERMINATE in both pairs, a third pair is run on the orchestrator's go.

## What the A/B cannot show
The partner-project sample's green tail tests were all stable alone in c7 (62 of 62). So the A/B can show that packing keeps
stable tests stable and saves the time. It cannot show the risky direction, a test unstable alone that would pass
packed (a false "stable" lets a flaky test run alone under mutants). That direction rests on the probe (no carried
state on six channels), PR-344's measurements, and unit test 2. This limit is stated in the result.

## Amendment 1 (2026-12-10, before any arm ran)
- **"(one lane for the baseline)" under Arms is wrong for these builds.** Read it as: `--workers 8`, as PR-717's arms.
- **Why:** since PR-707 (cfbe726a5) the baseline's per-test fill spreads over every lane admitted beside lane 0, unless
  `LETHAL_V3_PERTEST_LANES=1`. PR-707 is in both arms (S 2a38cdb3e, P d7e29be83) and was not in PR-717's builds, which is
  why PR-717's T3 events show every baseline request on lane 0. The tail stability pass itself is unchanged by this:
  it runs after the fill, as in PR-717.
- **Effect:** S and P run the same baseline, so the comparison holds. The baseline's wall is not comparable with PR-717's
  arms, and the control (the baseline wall before the pass) compares S with P only.

## Amendment 2 (2026-12-13, before any arm ran): 8 shared cores
lethal now runs on cores 8-15 of server1 (8-11 fast, 12-15 slow), with alrunner on 0-7 and tsal on 16-19. The window is
21:30Z to 03:30Z, 2026-12-13, or the next night in the same hours. S and P are compared only with each other, on the
same cores, so the A/B stays valid. Arms, builds, al-runner (edge-a71594324), config, scope and pass bars 1-4 do not
change. These do:
1. **Cores:** both arms, their samplers, the two native builds and the S9 and P9 smokes run on 8-15.
2. **Workers:** `--workers 7` in both arms, not 8: at most 8 jobs, and LethAL itself is the eighth. al-runner's
   dotnet sidecar answers while its lane waits, so it adds no job. The pass uses one daemon at a time either way.
3. **Order:** S1, P1, S2, P2, interleaved, never in blocks. An arm starts only with 90 minutes or more of the window
   left; one still running at the window's end is stopped and VOID.
4. **Start:** the 10-minute load1 check is dropped (load1 now counts the other projects). The cooling check before each
   arm stays, at kraken's new limit: acpitz below 102 C on three readings (was 90). If it never passes, the sequence
   stops. The slot itself admits at the same limit, so each arm's checkout is its measured commit plus PR-844's two
   commits (50228e35b, 1a69b5ccb): S = 2a38cdb3e -> 6de395502, P = d7e29be83 -> 6edc41d92. They change only
   `scripts/heat-rule.ts`, `scripts/heavy-slot.sh` (a comment) and three test files. Each arm checks its HEAD, that the
   checkout is clean, and that nothing outside `scripts/` differs from its measured commit.
5. **Heat:** acpitz is read every 5 s. 103 C or more twice in a row stops the arm and the sequence. 100 C is normal.
6. **Outside CPU replaces "load1 above 30":** the CPU used on 8-15 by anything outside the arm's process tree, in
   cores, every 10 s. The limit, over the arm's pass: **mean above 2.0 cores, or 6 samples in a row (60 s) above 4.0**.
   Above it the arm is VOID for time only; its lists still count. The baseline phase's figure is reported, not judged:
   control 1 judges that phase.
7. **VOID for everything, lists too:** a 103 C stop, an outage, a window-end stop, or an overlap with a suspend in
   `/coord/host/sleep.jsonl`. The suspend log is judged per arm, from its start and end stamps, with PR-845's reader
   (198aca104, its own worktree); any answer other than "clean" is an overlap. The arms' own `run-timings-void` mark is ignored: their builds cannot read the log's
   new boot lines (R1397).
8. **A voided arm is not rerun on its own.** Its pair has no time result; a new pair (S3, P3) runs only on the
   orchestrator's go.
9. **No difference shown:** let D be mean(S) minus mean(P) of the pass times, and the spread be the larger of |S1 - S2|
   and |P1 - P2|. If D is smaller than the spread, the time result reads "no difference shown", with no ratio, and bar 2
   is not met. With fewer than two valid arms of a kind there is no spread, so no time result is claimed.
10. **Logged per arm:** acpitz, the clock of cores 8-15, load1, outside CPU, the top processes, and the power mode.
    The result says the box was shared.

**Predicted on 8-15:** S's pass 200 to 600 s (PR-717's serial arms took 169 to 339 s on cores 0-11); P's at most 0.3 of
S's. The baseline before it 15 to 45 min, an arm 35 to 75 min, the four arms 2.5 to 5 h. A time outside the prediction
is reported, and voids nothing.

## Ruling on pass bar 3 (2026-12-13, after arms S1 and P1 ended, before P2 started)
Bar 3 says "P's notice counts 0 alone stability calls when no test fell back". P1 counted 1, and no test fell back: one
cut codeunit had a single green test, and the build runs a chunk of one alone, since a pack of one saves nothing. The
measured commit d7e29be83 already said so in its code; this file did not. The orchestrator ruled:
- **The bar stays as written,** and the result says it was literally missed.
- **The miss does not fail the A/B only if** P2 shows exactly one alone call too, for the same test, as the only green
  test of its cut, with no pack failed. Any other test or number is a real miss, and then PR-715 does not merge.

## Result (2026-12-13, 21:30:32Z to 22:35:19Z)
All four arms are valid. The box was shared with other projects.

| Arm | Pass | Baseline before the pass | Outside CPU in the pass, mean cores (samples) |
|---|---|---|---|
| S1 | 158.5 s | 559.2 s | 0.13 (16) |
| P1 | 20.6 s | 555.2 s | 0.12 (2) |
| S2 | 159.6 s | 556.8 s | 0.13 (16) |
| P2 | 20.5 s | 554.2 s | 0.11 (2) |

| Bar | Result |
|---|---|
| 1. Lists | Met in both pairs: the lists and counts of all 5 cut codeunits are identical (62 green tail tests, none unstable) |
| 2. Time, at most 0.3 | Met in both pairs: 0.130 and 0.128 |
| 3. 0 alone calls | **Literally missed: 1 alone call in P1 and in P2,** the same test, as the ruling requires |
| 4. The full v3 gate | Runs after the A/B, on the head that merges; its result is in PR-715's record, not here |
| Control: baselines within 10% | Met: 0.7% and 0.5% |

- **Amendment 2, rule 9:** the difference of the means is 138.5 s, the spread 1.1 s.
- **What the ratio covers:** 0.13 is this one step, not the run. The whole arm went from about 18 to 14 min (S1 1082 s
  and P1 834 s; S2 1073 s and P2 837 s). Each arm runs the step twice, because the triage before the measured run
  (`scripts/triage-baseline.ts`) runs a baseline of its own:

  | Saved by packing | Pair 1 | Pair 2 |
  |---|---|---|
  | In the measured run | 137.9 s | 139.1 s |
  | In the triage (101.1 to 14.7 s; 101.5 to 14.8 s) | 86.4 s | 86.7 s |
  | Both | 224.3 s | 225.8 s |
  | The arms' whole difference | 248 s | 236 s |

  The 24 s and 10 s left over are not PR-715's: the arm script looks for the baseline's end only every 30 s, which adds
  about 12 s to each pair's difference, and the rest is the runs' own variation. A run without a triage saves the first
  row only. Bars 1 to 3 were judged on the measured run.
- **Outside the prediction:** S's pass (200 to 600 s predicted) and the arms' length (14 to 18 min; 35 to 75 predicted).
- **Not in the pass time:** the first alone call, about 2.3 s in every arm. It ends at the event the pass is timed from.
- **The limit above still holds:** all 62 tests are stable alone, so this A/B cannot show a test that is unstable alone
  and would pass packed.
