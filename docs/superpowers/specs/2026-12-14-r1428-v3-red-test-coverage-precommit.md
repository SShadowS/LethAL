# R1428: keep a failing baseline test's coverage on al-runner v3 — pre-commitment

Written before the code and before any run with it.

## The change

On v3, a baseline row keeps its per-test coverage when it passed, or when al-runner refused it part-way (R609). From now on also when it plainly failed:
`status: fail`, not `notRun`, and no refusal marker in its message. Nothing else changes.

| Row | Today | After |
|---|---|---|
| pass | coverage; none in the answer stops the session | the same |
| refused part-way | coverage, for the note only | the same |
| **plain fail** | none | **coverage; none in the answer means no coverage, never a stop** |
| fail after a refused step (`ranAfterRefused`, R1322) | decoded as refused, so as above | the same |
| timeout | none | the same: where the test stood when it was stopped is not a result |
| any row whose message holds the refusal marker, and not refused part-way | none | the same |

Both places that read a baseline row's coverage take the same rule: `run`, and the re-check of a stored baseline (PR-21).

## What moves for a user

Only in a run where a baseline test fails, and only for a mutant that no passing test reaches:
- in a table trigger, when no passing test touches the table: `survived` becomes `error`, and the note names the failing test (R140);
- elsewhere: a plain `no-coverage` becomes `error` with the same note.

Killed mutants do not move. A mutant that a passing test reaches keeps its tests and its verdict. BC runs do not change.

## A stored baseline from before the change

It has no coverage for the failing test. The re-check compares it with this session's answer, sees the difference, names the test, and runs the baseline again. It re-checks coverage
for three codeunits only, so a failing test outside them is not seen: the stored baseline is then used, and its mutants read as before the change.

## The v3 gates: no row moves

Which legs have a baseline test that did not pass, from the gate code and the log of 2026-12-14 (`/coord/handoff/PR-868/v3-gate.log`):

| Leg | Non-green baseline tests | Why nothing moves |
|---|---|---|
| T | 3, refused | refused rows do not change |
| RC | 2, refused | the same |
| TC | 1, not run | the same |
| X (d) | three stopped by the time limit | timeouts do not change; its 5 mutants all have a green covering test |
| all others | none found | nothing to keep |

So every verdict, killing test and count of the full v3 gate must be as committed. **Any move is a finding, and stops the change.** It also means that no gate can see this fix work. The
proof is the unit tests, with a red check each, and the invented probe (`/coord/handoff/PR-882/probe`).

## The probe's prediction (al-runner edge-c45721d7d)

Against `probe-3`'s result, with LethAL built from this change:
- "Red After" (a red test ran the trigger): its 5 mutants go from `survived`, `all-green`, to `error`, each note naming `RedAfter_Runs`;
- every other mutant of the 44 ways keeps its verdict and killing test. That includes "Session", "Upgrade" and "Install" (5 each, `survived`): those red tests never ran the trigger;
- the count of `all-green` mutants goes from 20 to 15;
- a new way, an ordinary procedure that only a red test calls: `no-coverage` before the change, `error` after it, with the note.
