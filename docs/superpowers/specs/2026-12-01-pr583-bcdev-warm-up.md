# PR-583 (R1292): an opt-in bcdev warm-up before each baseline

Status: pre-commitment, 2026-12-01 (lethal-code). Roadmap R1292.

## Why
A partner project's test lane measured a cold BC server: the first test after an environment start took 47.0 s, the same test straight after
1.9 s, and it stayed warm (1.8-2.3 s) across later test runs (`/coord/handoff/from-dotests/
20261201-edocs-b2-slow-test-question.md`, Correction). On bc5 that first-touch load pushed two of its tests over
`BASELINE_TIMEOUT_DEFAULT` (120 s). A timeout changes which tests can kill a mutant in that segment, and a flip
between segments re-walks every survivor the test covers (174 min in the bugs lane's segment 2).

## What
- **Flag:** `lethal run --bcdev-warm-up <Codeunit.Method>`. It is a run-time choice, not a property of the target, so
  it is a flag, not a config field (like `--stop-hung-sessions`). Refused by name on any backend but bcdev, on bcdev
  client mode (it scores whole codeunits through another path), and with `--dry-run`.
- **The test:** resolved once, before the lease, against the run's suite AFTER `--tests-only` and the `#if` arm filter
  and BEFORE `--exclude-test`, with `--exclude-test`'s matching (whole `Codeunit.Method`, case and double quotes
  ignored). So an excluded test may serve as the warm-up. Refused by name if it matches no test, or if R-236c's
  TestPage scan refuses it (the fenced session would never send it).
- **When:** once per BASELINE that runs live: in `scoreBatch`, inside the baseline bracket after the null activation,
  before the first baseline test, only when no reused snapshot stands in (`reused === undefined`) and the time budget
  is not spent. Every batch of every session and segment that runs a baseline gets one.
  - **Not once per session, from that measurement's numbers:** each segment is its own `lethal run` with its own baseline, and a
    run cannot know whether the server restarted since the last one. A warm-up costs about one warm test (~2 s) when
    the server is already warm, and saves up to ~47 s plus a timeout and a survivor re-walk when it is cold.
- **How:** through `dispatchUnmutated`, the one path every baseline test takes, with a new `record = false` argument.
  It uses the same timeout (`baselineTimeoutMs`), the same stop hook and the same R-236c, lease and in-flight rules,
  but writes NO baseline row.
  - A lease loss or an in-flight-unknown answer stops the session exactly as it would for the first baseline test.
    That is the safety rule, not a verdict: nothing is scored, and the baseline then runs no test.
  - Any other outcome (pass, fail, error, timeout, skip) is only logged. It never changes a verdict, never excludes a
    test, and is never read by anything that scores.
- **Recorded:**
  - a new progress event `baseline-warm-up {batchIndex, test, outcome, durationMs, failureMessage?}`;
  - a log line;
  - a new optional `SessionReport.baselineWarmUps` list (one entry per warm-up, in order), left out when no warm-up
    ran, so older reports and samples stay valid.
  - Its time is inside the baseline phase's `timings.baselineMs` (it runs inside the bracket); the entry carries its
    own time.
- **Resume:** the warm-up is not in the `--resume` config fingerprint. It changes no verdict, so a run resumes with or
  without it, or with another warm-up test.

## Predictions (pre-committed)
- No gate figure moves: no gate passes the flag, and without it no code path changes (the new branch is skipped).
- Unit tests:
  - the warm-up runs once per live baseline and before the first baseline test;
  - it runs not at all when a reused snapshot stands in, and not at all without the flag;
  - it writes no baseline row, and its outcome never reaches a verdict (a failing or timed-out warm-up leaves every
    verdict as without it);
  - a lease loss stops the session;
  - the CLI refusals hold.
  Each test goes red with its guard removed.
- Report ripple per CLAUDE.md: events.ts, report-fold.ts, report.ts (type, builder, banner), the generated schemas,
  schemas.test, and the report-equality snapshot if it moves. The committed sample reports need no regeneration,
  because the field is optional and absent.
