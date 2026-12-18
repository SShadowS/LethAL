# R-965 pre-commitment: v3 trigger mutants decided by per-test line coverage (R975) — the gate figures that move

Committed before any gate ran on the change, 2026-11-14. Coord task R-965 (R975). Build: lethal/r-965 at eb61c6ce (a7d35069 the rule,
c219bac3 roadmap, eb61c6ce the review fixes). Gate on the gated `current` al-runner build.

**The rule.** A TRIGGER mutant with no exact member hit and a statement `reachLine` is decided by per-test LINE coverage when the
session's green baseline is line-complete (every green row's coverage granularity "line", every green row ran THIS session — no reused
snapshot — and the object has no line-less entry) and some green test's coverage includes the object: its covering tests are the tests
whose baseline hit that line (`coverageAttribution: "line"`); none → `no-coverage`. Otherwise R29's FALLBACK 1 / FALLBACK 2 and R140's
decline apply unchanged. Explain schema v27 (v26 frozen). Direction measured on a partner project's stored run: of 11 kills, 7 have a
`reachLine` and every one is hit by 2-4 green tests (0 kills lose their covering tests); 4 have none (rule not applied).

**Predicted gate moves (`itest:alrunner-v3`, Opus review of the diff reading the baselines and fixtures):**
- **Leg T** (`al-runner-v3.tables.baseline.json`): exactly 6 mutants move `survived` → `no-coverage`, all in Data Main's `"No."` and
  `Processed` OnValidate (`Touched := Touched + 1`, which the only covering tests reach after an `asserterror` that raises first): key
  prefix `8037f4fe07` remove-assignment x2; `7b5887f1e8` delete-additive-right x2 and swap-additive x2. Every other trigger mutant
  keeps its verdict (attribution `object`/`all-green` → `line` where it applies). Leg T's comparison with BC's `tables.baseline.json`
  gains exactly these 6 as new BC-vs-v3 differences, so `TABLES_KNOWN_DIFFERENCES` (`al-runner-v3-tables-known.ts`) grows by these 6.
- **Leg WR** (`al-runner-v3.wrapped.baseline.json`): exactly 6 move `survived` → `no-coverage`, in the UNWRAPPED twins only (their
  fixture comments say never run): Wrapped View Twin, Wrapped Xtra Twin and Wrapped Y Band Twin (request page) OnOpenPage, each
  flip-boolean-literal and remove-assignment. The `#if`-wrapped originals have no `reachLine` and stay; any twin-parity check flags these
  6 as twin differences.
- **Legs MO, layout, symbols-lethala/b:** no trigger mutants: unchanged. Every other leg: unchanged.
- **No killed mutant moves** in any leg. A kill that moves is a BLOCK (the frame of `reachLine` vs line coverage would be wrong), not a
  re-record.
- **BC gates:** unchanged (bcdev reports procedure-grain coverage, so no session is line-complete).

**Procedure (R332).** Run the full v3 gate once on the final head: it must BLOCK at T and WR with exactly the moves above and nothing else.
Then delete `al-runner-v3.tables.baseline.json` and `al-runner-v3.wrapped.baseline.json`, add the 6 to `TABLES_KNOWN_DIFFERENCES`,
re-record both in record mode (`LETHAL_ITEST_RECORD_BASELINE`), re-run without it to a pass, review the diffs (only these 12 mutants
and their attribution fields), update the gate page. Any other difference: stop and report.

## Amendment 1 (2026-11-14, after the observing run, before any re-record)

The observing run on 802dadb7 (`/coord/handoff/R-965/v3gate1.log`, al-runner c8fe56e05) differed from the above in two ways; per R332 it
stopped there.
- **Leg WRE** (the same `sandbox-wrapped` project as WR, on serve-entries) moved exactly as WR: 62/37/3 → 62/31/9. It was not named
  above. Selection does not depend on the transport, so it is the same 6 twin mutants; this is confirmed BY NAME in the re-record diff
  of `al-runner-v3.wrapped.baseline.json` (WR and WRE read the same frozen file) before the commit.
- **Leg T** failed on its WARNING set before its figures were checked: a new `coverage-triggers-unmatched` ("6 table trigger mutant(s)
  ... running each against all 0 green test(s)"). Cause (review): a table trigger the line rule sends to `uncovered` then went through
  the SECOND coverage call against the non-green tests, whose FALLBACK 2 the code assumed no table trigger could reach (R140). On T the
  verdict still came out `no-coverage` (no test failed), but in a session with a failing test it would have become `error` or carried a
  false refused-test note. Fixed in the code: line-decided mutants reach that call only when a failing test touched their object; never
  its FALLBACK 2. T's warning set is therefore predicted UNCHANGED.

**Corrected predictions:** T: the 6 Data Main moves (`8037f4fe07` x2, `7b5887f1e8` x4) survived → no-coverage, its warning set unchanged,
and `TABLES_KNOWN_DIFFERENCES` grows from 52 to 58 by exactly those 6; WR and WRE: the 6 twin moves each (one shared baseline file);
no kill moves; every other leg unchanged (MO, MOE, S1, S1E, N1, N1E, N1S, DB, DBI, ISO, X, L1, K, C, D1, D1c, layout, symbols: no
trigger mutant can move). The build under test becomes lethal/r-965 with the fix; the next run is a new observing run, then the R332
re-record.

## Amendment 2 (2026-11-13): the record goes by R849's route

The second observing run on lethal/r-965 (8ad687dd, `current` edge-c8fe56e05) matched amendment 1 exactly: T's 6 Data Main moves and
nothing else on T, WR and WRE 62/31/9, every other leg PASS. The plain R332 record was refused, correctly: WR's counts are hand-pinned,
and T on a pinned build may write only committed rows. So the record goes by R849's route (orchestrator, 2026-11-13):

- **This commit:** `packages/runner/itest/expected/al-runner-v3.tables.baseline.json` and `.wrapped.baseline.json`: the committed
  baselines with exactly 12 rows moved `survived`/`coverageFiltered: false` → `no-coverage`/`coverageFiltered: true`. Tables: the 6
  Data Main rows named above. Wrapped: Wrapped View Twin, Wrapped Xtra Twin and Wrapped Y Band Twin, `OnOpenPage`, each
  `lethal.flip-boolean-literal|1` and `lethal.remove-assignment|1`. No key, hash or other row changes. Verdicts come from amendment 1;
  the tables rows also equal the refused run's dump.
- **On lethal/r-965, before the record:** WR's `assertCounts` 62/37/3 → 62/31/9 (one call serves WR and WRE); leg T's hand pin
  `READINGS_8078BCF49` counts 326/73/19 → 326/67/25 (total 418 unchanged, no pinned row changes). They stay off master so master's
  own gate keeps passing. The pin edit moves the readings digest of every manifest row; they are re-gated on the branch with
  `scripts/al-runner-v3-update.ts --refresh-rows` (R859), each row's full gate at the branch head. A row that does not pass is not
  written.
- Then delete the two baselines, record on `current`, re-run without the variable to a pass, and delete these two expected files in
  the commit that lands the baselines.

## Amendment 3 (2026-11-13): WR's state notes lose M0090 and M0096

The first record run (lethal/r-965 at 92385352, `current` edge-c8fe56e05; `/coord/handoff/R-965/v3record2.log`) wrote nothing: WR and
WRE failed on their pinned `[v3-codeunit-state-possible]` set (`V3_WR_STATE_NOTES`), which the observing runs never reached because
WR's counts failed first. Read: `0/M0075, 0/M0076, 0/M0082, 0/M0089`; pinned: those plus `0/M0090, 0/M0096`. Every other leg passed.

**Cause.** M0090 (`WrappedYBandTwin.Report.al` line 23, `OnAfterGetRecord`, remove-assignment) and M0096 (line 53, `OnPreReport`,
shift-integer) are trigger kills of `BandYRunTwin`. The note marks a kill whose killer ran after another COVERING test of the same codeunit.
Under the object rule `BandYDirectTwin` counted as covering them, because it calls `Band` on the same report, and it runs first. Under
line attribution it hits neither line 23 nor 53, so it no longer covers them and the note goes. The kept four follow the same rule:
M0075, M0076 and M0082 are in the `#if`-wrapped original (no `reachLine`), and M0089 is an empty-block (no `reachLine`); all stay
object-decided, as amendment 1 says. No verdict or killing test moves: the note changes no verdict.

**Prediction.** WR and WRE read exactly `0/M0075, 0/M0076, 0/M0082, 0/M0089`; `V3_WR_STATE_NOTES` and its unit test move to those four on
lethal/r-965. Everything else stays as amendments 1 and 2 say.

## Amendment 4 (2026-11-13): WRE's serve counter `entriesSent` 448 → 436

The second record run (lethal/r-965 at db99e00a; `/coord/handoff/R-965/v3record3.log`) matched amendment 3: WR and WRE 62/31/9 with the
four state notes. WR recorded `al-runner-v3.wrapped.baseline.json` (to be deleted and recorded again, as the gate says). WRE then failed
on R918's pinned serve counters: `entriesSent` 436, pinned 448; `warmups` 1, `liveRequests` 1, `boundChecks` 3, `pairRequests` 62 and
`echoMismatches` 0 equal their pins. The run also lacked `LETHAL_ITEST_V3_TABLES` and `LETHAL_ITEST_V3_CDO`, so D1, D1c and T did not
run and the tables baseline was not recorded.

**Cause (inferred, not counted per mutant).** `entriesSent` counts the entries of every request. The 6 twin `OnOpenPage` mutants that
moved to `no-coverage` are no longer run, so their entries are no longer sent: 12 = 6 x 2. This figure was read from the run, not
predicted; it is a cost counter and moves no verdict. MOE's counters are unchanged.

**Prediction for the next record (the full gate, both variables set).** WRE `entriesSent` **436**, its other counters as pinned; every
other figure as amendments 1 to 3 say.
