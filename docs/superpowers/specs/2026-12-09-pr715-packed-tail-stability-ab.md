# PR-715: the packed tail-stability pass — pre-commitment (2026-12-09, before any code)

## The change
Today `measureTailStability` (al-runner-v3-backend.ts, PR-297) runs each green test of a PR-250 cut ALONE, with no
mutant active, each on its own throwaway daemon. On a full DO run that is 62 serial calls, 443.7 s on the critical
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
The DO sample's green tail tests were all stable alone in c7 (62 of 62). So the A/B can show that packing keeps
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
