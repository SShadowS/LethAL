# R1518: new pins for the `login-replay` fact (pre-commitment)

Written 2026-12-29, before the probe ran on edge-add508f78. The build it is written for: al-runner edge-add508f78, the
`current` build.

**What was already seen.** The gate log of edge-3d397c152 (R1518) printed the ON counts and the `replay vs run` counts.
So those figures below are a check that the rule explains them, not a prediction. Not seen before the run: the check
line's own figures (`sessions`, `compared`), case 3's two new requests, and anything on edge-add508f78.

## The rule that moves the counts

al-runner #11026: the test codeunit is no longer always part of a recorded login's key. It is part of it only when the
login read the codeunit. No AL statement can read it, so no login of this corpus does. So two entries share a recording
when the files their login read hold the same text, whatever their test codeunit is.

- p443's login reads `active-mutant.txt`, so its key is NONE, M1 or M2: three recordings at most.
- p918's login reads `start-mutant.txt` and one IsolatedStorage key that no login ever finds, so its key is S1 or S2.

## The counts (cumulative over a daemon's life, both isolation modes alike)

p443, by request:

| request | entries | new recordings | replayed | kept |
|---|---|---|---|---|
| 1 | NONE@A, M1@A, NONE@A | NONE, M1 | 1 | 2 |
| 2 | M1@A, M1@B, NONE@B | none | 4 (was 2) | 2 (was 4) |
| 3 | NONE@A, M1@B, NONE@B | none | 7 (was 5) | 2 (was 4) |
| 4 | M1@A, M2@A, NONE@A | M2 | 9 (was 7) | 3 (was 5) |
| 5 | M2@B, NONE@B, M2@A | none | 12 (was 9) | 3 (was 6) |

p918, by request:

| request | entries | new recordings | replayed | kept |
|---|---|---|---|---|
| 1 | C:S1, D:S1, C:S1, D:S2 | S1, S2 | 2 (was 1) | 2 (was 3) |
| 2 | C:S1, C:S2, C:S1, C:S1 | none | 6 (was 4) | 2 (was 4) |
| 3 | F:S1 three times | none | 9 (was 6) | 2 (was 5) |

ON+CHECK daemons: `sessions` does not move (3, 6, 9, 12, 15 and 4, 8, 11). `compared` and `replay vs run` equal `replayed`
of the table. `kept` equals ON's. `no kept start` is 0. Every `differ` is 0. `not imaged`, `too large`, `refused by the
gate` and `no key` stay 0.

The rows do not move: every row equals the pinned row, on OFF, ON and ON+CHECK.

## The lines

- `login start:` on a CHECK daemon ends in `; replay vs run: N checked, N differ; no kept start: N`. The last part is new.
- `login replay check:` no longer has `; across test codeunits: N compared, N differ`. Read in al-runner's source
  (`login_replay.rs`, `Check::line`). The gate log could not show it, because the judge names the start line first.
- On an ON daemon the start line has not changed.

The judge reads the old pair of lines and the new pair. Any other text, or one old line with one new line, is a difference.

## Case 3: the confirm key (R1223)

Two requests are added, for a second test codeunit H beside G. The question #11026 raises is whether a confirm of one
codeunit can take a recording made for another one.

| request | codeunit | `login-ids.txt` | replayed | kept |
|---|---|---|---|---|
| 1 | G | plain | 0 | 1 |
| 2 | G | plain | 1 | 1 |
| 3 | G | plain and nonce 1 | 1 | 2 |
| 4 | G | plain | 2 | 2 |
| 5 (new) | H | plain | 3: takes G's recording | 2 |
| 6 (new) | H | plain and nonce 2 | 3: a real login | 3 |

### Added after the review, before these requests ran: the carry walk

A carry walk has no entries, so its files are read from disk, and al-runner's key does not hold a text read from disk
(`resource_reads.rs`, `ResourceReads::texts`). What keeps a walk from taking another request's recording is another rule:
al-runner drops its engine, and the recordings with it, when a resource file on disk changed (`Compiled::set_resources`).
Nothing in our gate measured that rule. Two walks over G are added, in the form LethAL sends (`strictOrder`, no entries):

| request | file on disk | replayed | kept |
|---|---|---|---|
| 7 (new) | plain and nonce 3 | 1 | 1 |
| 8 (new) | plain and nonce 4 | 1 | 1 |

The counts start again at each walk, because the engine is new. Inside one walk al-runner records one login and replays it
once. That pair, 1 and 1, was already seen for a walk over G alone in a hand probe; request 8 straight after it was not. If the engine were
kept, request 7 would count on from 3 and 3, or request 8 from 1 and 1, and the pin would fail.

## What decides

- Everything as above on edge-add508f78: the fact reads `matches`.
- Request 3 or 6 replays, a row differs, or a `differ` is not 0: STOP. `loginReplay` stays refused, and the orchestrator
  is told.
- Any other count that differs: the pin is not changed until the reason is found and written here.
