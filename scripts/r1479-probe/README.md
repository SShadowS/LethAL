# R1479 probe: which session writes a stopped test's late result?

**Question (R1479, PR-928):** R703's probe saw a stopped execution's test line get a fresh committed Success about 20 s
after BC's 408. Production's suite is always `LC1`, rebuilt per call with the same line numbers, and a stop does not
wait for the stopped session to end. If the late writer is the PREVIOUS op's dying session (H1), it can write into the
next call's line, and production's grouped and single paths read that line once right after the run. Paper:
`/coord/handoff/PR-928/paper-bugs.md`; lethal-code's read: `paper-read-code.md`.

## What the probe is
- **App** (ids 91580-91589, checked free against every fixture, probe and the control app):
  - `RunCall(suiteLetter, methodsCsv, opId)` copies production's single path (one method) and grouped path (more than
    one) on suite `LC1`;
  - `StopOp(opId, index)` calls StopSession on the op's recorded session, like `TryStopHungRunAt`;
  - `Lines()` is a ReadCommitted read of every line of LC1 with its full message and stack, plus the progress rows;
  - `SetFlag`, `ClearAll`.
- **The marker:** every test method ends in `Error('MARK op=<op> sid=<SessionId> m=<method> ms=<spin read> t=<time
  read>')`. The runner stores it on the line, so every result names the op and session that wrote it, and when and
  what that method read. Any other failure text (BC's stop text, a runner error) is logged in full with its stack.
- **Progress rows** are keyed by op, as production's are. Each row holds its session id and the `between` commit time.
- **Production's own read is copied on both paths.** Grouped: `FnLine.Get` after `ProgressBetween`'s Commit. Single:
  `Mgt.TestResultsToJSON(codeunit line)` after `ProgressBetween` (RunMethod.Codeunit.al :178-181), which may carry every
  function line of the codeunit. It is returned as `testResultsJson`, and the probe's own line read comes after it.
  The probe's methods never pass, so in that answer any Success, or any message that is not the call's own MARK,
  counts as foreign.
- **The watch never overlaps the read it judges (lethal-code's SHOULD 2).** In P0, P3 and P4 no probe read touches LC1
  while op N+1 runs. The driver waits for op N+1's answer, and only then starts the 60 s watch. (The only polling, for
  op N's row to read running, ends before op N is stopped.) In P1 and P2 the driver polls op N+1's row to time its stop,
  as R703 did.
- **Banner:** each output file starts with the probe's own app id and version, read by the app itself through
  `NavApp.GetCurrentModuleInfo`, so no result is placed by time.
- **The driver** (`drive.ts`): one JSON line per round, one summary line. After op N+1, every round watches LC1 for
  60 s (a reading every 250 ms) and logs every change of any line, with times.

## Arms
op N is always suite A (`Work`, or `Q1,Q2,Work` at k=3), stopped at index k 1.5 s after its row reads running.
op N+1 starts at once after the stop's answer.

| arm | op N | op N+1 | answers |
|---|---|---|---|
| P0 control | not stopped, 1 s | same, 1 s, not stopped | each call reads only its own marks |
| P1 (S3 rebuilt) | 4 s spin, stopped | same method, 90 s, stopped after 2.5 s | H1 (op N's mark appears) or H2 (op N+1's own mark appears on its stopped line) |
| P2 | 4 s spin, stopped | suite B (`Other` on Work's line), 90 s, stopped | does a late result cross to another method on the same line? |
| P3 | spin 4, 8 or 15 s (`--spin`), stopped | same method, 30 s, NOT stopped | **production's question:** does op N+1's own read take op N's result (E2a, E3)? |
| P4 (k=3 only) | 4 s spin, stopped | `Q1` spins 25 s, then `Q2`, then `Work` 5 s, NOT stopped | E1: if op N's write lands before Work starts, does Work's own end write replace it? |

## Pre-commitment (frozen before any counted round; lethal-code reads it first)
- **Smoke:** every arm once by hand at k=1 and k=3 (P4 at k=3 only; P3 at --spin 4000), 9 runs, not counted.
  Changes after the smoke are allowed only before the first counted round, and they are listed here.
  - 1.0.0.3 (smoke P0 k=1, 16:58Z): the tables get `InherentPermissions = RIMD`. A test runs under the runner's
    restricted permissions, so the flag read failed with a permission error, which P0 counted as foreign (rule 1
    worked). This changes no arm and no rule.
  - Driver (smoke P0, 17:01Z): `lateFromM` is set only in P1 and P2, as rule 4 says. In P0 it flagged op N+1's own
    finished mark, which is expected there. This is a label in the tally, not a rule change.
- **Counted rounds:**

  | arm | k=3 | k=1 |
  |---|---|---|
  | P1 | 30 | 10 |
  | P2 | 10 | 10 |
  | P3 | 30 (10 each at spin 4,000, 8,000 and 15,000) | 10 (spin 4,000) |
  | P4 | 10 | none |
  | P0 | 5 rounds after each P-arm run, at its k | |

- **What a zero means:** no event in 30 rounds bounds the rate below 10 % (95 %, rule of three); in 10 rounds, below
  26 %. So P1, P3 and P2 at k=1, and P2 and P4 at k=3, bound only below 26 %. A zero never proves the rate is zero,
  and the verdict says so.
- **Decision rules:**
  1. **P0 must be clean.** Any foreign row in P0 means a probe bug: STOP, find it, and re-smoke.
  2. **EXPOSED:** in P3 or P4, any row of op N+1's own answer that is not op N+1's own MARK. That includes op N's MARK
     and BC's stop text. **Production is exposed**, and a fix task follows (or this task becomes it) with red tests.
  3. **H1 named:** in any arm, op N's MARK on a line of LC1 after op N+1 rebuilt the suite.
  4. **H2 named:** in P1 or P2, op N+1's own MARK on its stopped Work line.
  5. If both appear, both are reported with counts. If neither appears in P1's 30 rounds at k=3, R703's event is
     reported as not reproduced (rate below 10 %), with no writer named.
  6. **Not exposed:** P3 and P4 have zero foreign rows. Then R1479 closes as a limit, with the bound and the writer
     (if named), and no fix.
- **Void rounds** are re-run once, in place:
  - any Lines read failure rate above 5 % in the round's watch;
  - an error in the driver's own sequence (a row never read running);
  - a round that overlaps a server1 suspend (`/coord/host/sleep.jsonl`) or a bc1 restart.
  - Two voids in a row in one arm stop that arm, and the orchestrator decides.
- **Not changed during the run:** the app, the driver, the arms and the rules. A change is a new pre-commitment.

## Running it (bc1 only, under the lease)
1. `kraken coord lease bc1 bugs`, with the token saved to a file. Read the app list by id before (control 1.0.0.x,
   probe absent).
2. Publish the probe (dev endpoint), then smoke, then the counted rounds:
   `bun scripts/r1479-probe/drive.ts --config <bc1 config> --arm P1 --k 3 --rounds 30 --first-op 1001 --out /coord/handoff/PR-928/out/P1-k3.jsonl`
   (give each run its own `--first-op` range).
3. Unpublish the probe, read the app list by id after (probe absent, control unchanged), and release the lease only
   when healthy.
- **No Company insert or delete with Commit.** The probe writes only its own tables and the suite `LC1`, which the
  control app rebuilds on every call anyway. No gate may run on bc1 meanwhile (the lease ensures it).
- No counting harness is used (no perf).

## Results (bc1, BC 28.4, probe 1.0.0.3, control 1.0.0.36; 2026-12-19 17:12-20:12Z, no suspend)
Verdict file: `/coord/handoff/PR-928/verdict-bugs.md`; rounds in `/coord/handoff/PR-928/out/count/`.

| arm | k=3 | k=1 |
|---|---|---|
| P1 | 30 rounds: no late write from op N or op N+1, no other text | 10: none |
| P2 | 10: none | 10: none |
| P3 (production's read) | 30 (spin 4/8/15 s, 10 each): 0 foreign | 10: 0 foreign |
| P4 | 10: 0 foreign | none |
| P0 | 20: clean | 15: clean |

- **Watch quality:** 145 rounds, 26,581 good reads, 0 failed, largest gap 533 ms.
- **Every stopped line** (P1, P2) stayed `Skipped` through its 60 s watch.
- **By the rules:**
  - production is not shown exposed: P3 below 10 % at k=3, and every 10-round cell below 26 %;
  - R703's event did not reproduce in 30 rounds (below 10 %), so no writer is named.
- **Process slip:** the first run script stopped falsely after P0-k3-a. Its text check wanted a comma after the
  summary's last field. The second script parses the summary and continued from P3, and no arm was skipped.
