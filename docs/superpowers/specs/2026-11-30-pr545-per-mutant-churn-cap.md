# PR-545: a per-mutant cap on live refusal closes (R1276), pre-commitment r1

lethal-preproc, 2026-11-30. The orchestrator's approval of R1276. Written before code.

## The change
- **The count:** in the al-runner-v3 backend, per mutant, the LIVE refusal closes it caused: a `serve-daemon-closed`
  with reason `refusal`, raised by a live request of that mutant (`lane.lastMutant`).
  - Prefetch closes do not count: a prefetch request bundles many mutants.
  - Timeout closes and other reasons do not count either.
- **The cap:** at `V3_MUTANT_REFUSAL_CLOSE_CAP = V3_DAEMON_CHURN_CLOSES - 1` (9), no further covering test of that mutant
  is sent.
  - The mutant ends `error`, with the named cause `al-runner-v3-mutant-churn-cap`: refused N times, M covering tests not
    run, and the refusal's text.
  - A kill a measured test found before the cap stands.
  - The mutant's finish resets the session guard, as any finish does.
- **Unchanged:** the session guard (`DaemonChurnGuard`, `V3_DAEMON_CHURN_CLOSES = 10`, its reset on any finish).
- **The event:** `serve-daemon-closed` gains `mutantId` when the close is attributable to one mutant, that is, a live
  request. It is absent otherwise. This is a stream field only, not a `SessionReport` field.

## Pre-committed: the replay (`/coord/handoff/PR-545/replay-cap.ts`, `replay-cap.txt`)
The replay runs today's guard over seven real event streams, then the new rule. Per mutant, the live refusal closes
before its score count, and refusal closes beyond 9 are dropped.

| stream | guard trip today | under the cap | capped mutants | verdict changes |
|---|---|---|---|---|
| y2 (PR-163) | never | never | 0 | 0 |
| y3 (PR-204) | never | never | 0 | 0 |
| PERF-10b (PR-217) | 42 min | 42 min | 0 (all 74 of its refusal closes are prefetch) | 0 |
| ServiceDeclaration whole (PR-539) | 46 min | **never** | 1 (M0476: 50 live refusal closes; `error` either way) | 0 |
| ServiceDeclaration narrowed (PR-539) | 35 min | **never** | 1 (M0065: 50; `error` either way) | 0 |
| VAT (PR-539) | never | never | 0 | 0 |
| PaymentPractices (PR-539) | never | never | 0 | 0 |

The replay attributes closes to "the next score". That is exact for one lane, which covers ServiceDeclaration, VAT and
PaymentPractices. It is approximate for y2, y3 and PERF-10b, but no mutant there comes near the cap.

## Predictions for the live check
- **ServiceDeclaration whole**, v3 `auto`, on `current` at the time (lethal-code is moving `current` to main-652f16918),
  with this change:
  - the session runs to the end, with no churn stop;
  - the `CreateInStream`-removal mutant is capped at 9 live refusal closes and ends `error` with the named cause;
  - every other mutant has a verdict;
  - the shaped recheck runs.
  - If `current` has moved, the prediction is the same, unless the new build no longer refuses that shape. Then nothing
    is capped and the run still finishes: a pass, reported as such.
- **The v3 gate:** every leg unchanged. No leg meets 9 live refusal closes on one mutant, so no frozen figure moves.

## Red tests (both ways)
- One mutant refused on every live test: capped at the 9th close, `error` with the cause, the session continues, and
  the next mutant is scored.
- 8 live refusal closes, then a kill by a measured test: stays killed, not capped.
- A kill before the cap stands.
- Prefetch refusal closes, and timeout closes, do not count toward the cap.
- 10 closes over different mutants with no finish: the session guard still trips.
- `serve-daemon-closed` carries `mutantId` on a live close, and none on a prefetch close.

## Proof
Red checks for each rule; VERIFY; the Opus review before the gates; the v3 gate on the final head; CI; the live
ServiceDeclaration run.
