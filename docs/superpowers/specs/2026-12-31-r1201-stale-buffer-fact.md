# Leg C fact `stale-buffer-served` (R1201)

Written 2026-12-31, before any run of the fact on a real al-runner.

**Why.** On some builds al-runner raises "cannot be saved because some information on the page is not up-to-date" where BC does not
(upstream #9926). `staleBufferGuard` keeps such a row from counting as a kill. LethAL still allows builds that raise, so the guard stays for every
build. The gate now records, per build, whether it is still needed.

**What it measures.** One invented app (ids 50880 to 50882), one fresh daemon, one request. The test copies two temporary records twice through
one record variable: the second `Insert` fails, and `Modify` must save the row. BC 28.4 passes it.

| Reading | When | In the gate |
|---|---|---|
| `matches` | the test passes | nothing printed |
| `diverged`, `measured` starts `older build, known to raise:` | the test fails with that text, on a build from before the fix | prints `al-runner-v3-stale-buffer-raises`, passes |
| `diverged` | the same raise on a build from the fix on, or any other failure or refusal on any build | gate-fail |
| `unmeasurable` | no row, more than one, or no answer | infra-fail |

"From the fix on" is read from the version line: `3.0.0-alpha.18+edge.20261228` (add508f78), the first gated build that passes, and everything after it. A
version line that cannot be read counts as from the fix on. The reading goes into the build's record (`batchFacts`) at its next gate. It is gate-only: a session
never runs it, and no session behaviour reads it. (2027-01-01: a session reads the recorded fact now. `matches` lifts the guard for that build, see R1201.)

**Predictions.**

| Run | Expected |
|---|---|
| Leg C on edge-add508f78 (`current`) | 62 facts, `stale-buffer-served` = `matches`, no new line |
| Leg C on edge-ea26b3cf3, by its own path | `diverged`, `older build, known to raise:`, one line `al-runner-v3-stale-buffer-raises`; the other 61 facts as that build reads them without this change |
| The same build with the older-build rule taken out (red check) | gate-fail |
| The full v3 gate on `current` | leg C 61 to 62 facts; no figure, verdict, warning or baseline moves in any leg |

**Any other result is a BLOCK.** The eight earlier runs of the same shape used a one-shot call; this fact asks a daemon, as a mutant run does. A
different answer there would be a finding of its own.

**Addendum, 2026-12-31.**
- **Prediction for the next build, edge 8f366fbee,** written at 07:33Z before any run of the fact on it: `matches`, no new line. A raise there is a BLOCK.
  At 08:28Z edge aebcadde0 took its place as the next build, again before any run of the fact: the same prediction holds for it.
- **Measured, leg C alone at 18365380a:** edge-ea26b3cf3 reads `diverged`, `older build, known to raise:`, with the one line, and the leg passes. edge-add508f78 reads
  `matches`, 62 facts, and its other 61 verdicts equal those of the full gate at 61536a2ff. Both as predicted.
- **The red check:** edge-ea26b3cf3 again at 18365380a, with the older-build rule taken out. The gate fails on `stale-buffer-served`, and the other 61 verdicts equal
  those of the run that passed.
- **Not compared:** `login-replay` on edge-ea26b3cf3. It differs from its pinned figures, which were written for edge-add508f78 on 2026-12-29 (R1518), and no earlier
  run of that build against them exists. This change does not touch that fact.
