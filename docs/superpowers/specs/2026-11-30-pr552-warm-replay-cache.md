# PR-552 (R1278): stop re-paying warm replays that can only end `unstable` — pre-commitment

lethal-code, 2026-11-30, before any code. The read-only work and its scripts are in `/coord/handoff/PR-552-draft/`
(`replay-prefixes.ts`, `replay-stability.ts`).

## What R1278 measured, and what PR-538 already changes
- **The cost:** on DOTests' E-Docs half B (LethAL 07e94cc2c, before PR-538), each restart segment re-runs 36-43 errors
  for 2.6-2.9 h. 39 of 43 belong to one test, which fails batched and passes alone (R1273's carrier class): 34 are
  `unstable` and 5 `warm-confirmation-incomplete`.
- **R1229's carry rules** (`resume.ts`, `carryableRow`): `survived` carries across a lost-database restart (when its
  batch's fresh baseline equals the prior one), kills re-run SEEDED (the prior killer tried first; R197), and `error`
  never carries.
- **PR-538 (master 95a983831)** re-runs a batch-only failure ALONE. Each such row now ends:
  - `survived`, which then CARRIES under R1229;
  - or `killed`, which re-runs seeded: the killer first, at position 1, so cheap;
  - or `unstable` only when its alone baseline fails too.
- **So R1278's question 1 needs no carry rule,** and question 3 (kills) needs nothing.

## What is left: the warm replay itself, inside a walk
- **The replay is still paid.** PR-538's alone re-run comes AFTER the warm replay shows the failure is batch-only, so
  each mutant whose batched walk fails at such a test still pays the full unmutated replay of its prefix (median 19
  methods, up to 62).
- **Measured** (`replay-prefixes.ts`, read-only, on PR-427's stores; counts only). Unmutated warm replays ending in a
  failing method:

  | store | failing replays | test time | distinct exact prefixes | time an exact-prefix cache skips |
  |---|---|---|---|---|
  | E-Docs half B | 364, all ending at the same one test | 4.55 h | 27 | 4.22 h |
  | E-Docs half A | 111, all ending at the same one test | 1.34 h | 39 | 0.85 h |

## The change (R1278 question 2, made verdict-identical)
- **A warm-replay cache, one per BATCH** (one deployed build), keyed by the EXACT unmutated prefix: the ordered list of
  `(codeunit id, method, budget ms)` the replay runs, plus the call's ceiling and grace. A hit returns the cached
  `WarmDecision` instead of a new `RunMutantMany` call.
- **Only these endings are served from it:** `unstable` and `warm-prefix-unstable`, the suite's own order failures.
  - Never `confirmed`: a kill's confirmation stays live for every mutant.
  - Never a timeout, a cap, a lease or transport ending, `session-reused` or a strand (load- or infra-dependent).
- **Not remembered by test alone.** Skipping the replay for "a test once found unstable" (R1278's wording) could change
  a verdict: under another prefix the test may pass unmutated, and then the batched failure IS a warm kill. The exact
  prefix is the safe key.
- **Within a session only** (ruling): no persistence across `--resume`.
- **`warm-confirmation-incomplete` is left alone** (ruling).

## Is an exact unmutated prefix deterministic? (the ruling's check, measured)
- **Why it matters:** a cached `unstable` cannot make a wrong verdict (it stays an error), but it CAN lose a kill if the
  same exact unmutated prefix sometimes passed.
- **Measured** (`replay-stability.ts`; PR-427's stores; within one run):
  - **E-Docs half B:** 742 replays give 123 (prefix, failing method) points; 124 prefixes were replayed more than
    once, including 241 repeat replays of a failing prefix. **0** where the same method, after the same prefix, PASSED in
    another replay.
  - **Half A:** 327 replays give 66 points; 55 prefixes repeated. **0**.
  - **Across runs:** 0 in both halves.
  - **The method:** compared per position, since a passing replay records a longer list than a failing one.
- **The rule built in** (so a store with a non-zero count never serves a stale entry):
  - A prefix is served only after TWO live replays of it in this batch ended with the same decision (the same kind,
    cause and note). The second is the confirming replay.
  - If two live replays of one prefix ever differ (including a later `confirmed` against an earlier `unstable`), the
    cache is OFF for the rest of that batch. A warning (`warm-replay-cache-off`) names the prefix's last method.
  - Cost: one extra replay per prefix (about 27 on half B), against 4.22 h skipped.
  - A batch that served from the cache says so once, in a warning (`warm-replay-cache`) with its hit count and the
    replay seconds saved; a batch that served nothing says nothing.

## Predictions
- **Unit level** (red tests both ways):
  - the first two replays of an `unstable` prefix run live, and the third and later are served;
  - a `confirmed` ending is never served;
  - a prefix differing in one method, the order or a budget misses;
  - a new batch starts empty;
  - two live replays that differ switch the cache off for the batch, and nothing is served after;
  - a served decision is identical (kind, cause, note, permission test) to the live one.
- **Gates:** no frozen figure moves, and no new warning code appears. No fixture has a replay that fails unmutated, so
  no prefix is ever cached.
- **DO** (lethal-bugs' adoption, not run here): on half B, replay time per segment falls from about 4.5 h to about
  0.5 h (27 prefixes x 2 live replays). Verdicts are identical to a run without the cache, which an A/B on one segment
  checks.

## Amendment 1 (2026-11-30, during the build, before any gate): serve `unstable` only
- **The finding:** `warm-prefix-unstable` is returned in two ways. One is when an EARLIER method of the replay FAILED
  unmutated. The other is when an earlier method TIMED OUT in the replay (the replay's own watchdog, `confirmWarm`'s
  timeout branch). A timeout is load-dependent, so that ending is not a stable property of the prefix.
- **The change:** only `unstable` is ever served. It is returned only from a replay that ended by a FAILURE of the
  killer itself, at its own position, which is R1278's case: all 364 failing replays on half B ended at the killer.
  `warm-prefix-unstable` replays always run live, as today.
- **The predictions are unchanged,** except that the unit test "a `warm-prefix-unstable` ending is never served" joins
  the `confirmed` one.

## Amendment 2 (2026-11-30, from the build review, before any gate): the same ANSWER, not the same note text
- **The finding (Opus review):** an `unstable` note quotes the first line of the replay's failure message. A message can
  carry a varying value (a number series, a GUID, a time) while the answer is the same. Comparing the note's text would
  switch the cache off for the batch for nothing, and warn without a hit.
- **The change:** two live replays agree when their kind, cause, permission-refused test and transport flag are equal.
  The note's text is not compared, and a served decision carries the first live replay's note.
- **Also from the review:**
  - The key is the JSON of the `(codeunit id, method, budget)` tuples, ceiling and grace, so a quoted AL method name
    holding a separator cannot collide.
  - A test pins that a served replay still deactivates the mutant, as a live one does.
- **Accepted as stated:** a lost lease is found at the next call instead of on a hit; and drift after two agreeing live
  replays is the measured design risk (0 of 189 points on a partner project).

## Amendment 3 (2026-12-01, PR-565, after the A/B; before any code): only replays that decided about the killer vote
- **The finding (lethal-bugs' A/B on bc4, /coord/handoff/PR-427/ab552/result.md):** on DO's order-dependent test, one
  prefix's live replays answered `warm-confirmation-incomplete` and then `unstable`. The cache turned itself off for the
  batch (`warm-replay-cache-off`), and it served nothing, on exactly the test R1278 is about.
- **The ruling (orchestrator, on lethal-code's note /coord/handoff/PR-565-draft/design-note.md):** the two must not count
  as agreeing. `unstable` is a decision: the killer failed unmutated at its own position. `warm-confirmation-incomplete`
  is not one: the replay did not reach the killer, or it answered in a form that confirms nothing. Counting them as one
  answer would let one real `unstable` serve, halving the guard's evidence. But an undecided replay is not a
  disagreement either: it says nothing about the killer.
- **The change:** a live replay whose ending says nothing about whether the killer fails unmutated is not recorded. It
  neither counts toward the two agreeing replays nor turns the cache off. These endings are:
  - `warm-confirmation-incomplete` (cap, call-level answer, too few entries);
  - `warm-prefix-unstable` (an earlier method failed or timed out; the replay never reached the killer);
  - `warm-timeout-unconfirmed` (a timeout; load-dependent);
  - `session-reused`;
  - any ending with the transport flag set.
  Every other ending is recorded as today: `confirmed`, `unstable`, and any other cause, a new one included. So an
  unknown ending can only turn the cache off, never let it serve (principle 5).
- **Evidence is unchanged:** a prefix is still served only after two live replays that both decided `unstable`, and
  `confirmed` (or any other recorded ending) after `unstable` still turns the cache off.
- **Predictions:**
  - Unit tests, red each way: an undecided replay between two `unstable` ones, and the prefix is served from the
    fourth call; one `unstable` plus one undecided does not serve; `confirmed` after `unstable` still turns it off;
    `warm-prefix-unstable` and a transport ending no longer turn it off.
  - No frozen gate figure moves: no gate fixture produces an `unstable` warm replay twice under one prefix.
  - **Not claimed:** any saving on DO. The resume-cost measurement on a master pin (lethal-bugs, bc4) decides
    whether a resume carry (PR-565's former part 2) or a cross-resume cache is worth building. On half B's old pin
    (07e94cc2c, without PR-538), the 00:45Z resume spent 114.9 min walking `unstable` rows and 28.2 min on their warm
    replays (/coord/handoff/PR-427/resume-cost2.py).

## Amendment 4 (2026-12-01, PR-565 build review, before any gate): mark undecided where the ending is made, not by cause
- **The finding (Opus review, BLOCK):** amendment 3 listed undecided endings by CAUSE. But `warm-timeout-unconfirmed`
  has two kinds of form.
  - From a call-level stop, the killer's outcome was never established. That is undecided.
  - From a COMPLETE replay, every method ran and passed, so the killer PASSED unmutated, only slowly (outside its budget,
    or over half of it). That is the strongest evidence against `unstable`.
  - The cache key does not hold the grain, so a fail-grain mutant's `unstable` and a timeout-grain mutant's slow pass
    share a prefix. Skipping by cause would have let that pass go unrecorded and the cache keep serving `unstable`. It
    could then hide a real kill.
- **The change:** the producer (`confirmWarmLive`) marks an ending `undecided` at the exact branch that produced it, and
  the cache skips only marked endings.
  - Marked (the replay never decided about the killer): every call-level ending (a strand, a stop after completion, a
    non-verdict ending such as a lost lease, a lost result, a stopped op, a deadline or a transport error, a timeout at
    or before the killer, a call-level answer), `session-reused`, a failure before the killer (`warm-prefix-unstable`),
    the cap, and a complete answer with too few entries.
  - Not marked (decided): `unstable` (the killer failed), `confirmed`, and the complete-replay forms of
    `warm-timeout-unconfirmed` and `reused-budget-stale` (the killer passed).
  - Any ending without a mark, a new one included, is recorded, so it can only turn the cache off.
- **Also from the review:** the non-verdict endings (lost result, stopped op, deadline, strand) were recorded under
  amendment 3, which turned the cache off for nothing. They are now marked. That follows amendment 3's own rule.
- **Predictions added:** a unit test that an unmarked `warm-timeout-unconfirmed` after `unstable` turns the cache off;
  and a walk-level test in which a replay cut at the cap between two `unstable` ones no longer turns the cache off (the
  fixture has three mutants, so serving is pinned by the unit tests). No gate figure moves, as amendment 3 predicted.
