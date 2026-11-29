# PR-522 (R1259): a job may pass a starved queue head when it cannot delay it

Pre-commitment, 2026-11-29, lane preproc; the rule is the orchestrator's ruling of 2026-11-29 on this lane's proposal.
Design principles used (`/coord/owner/design-mantra.md`): 3 (root cause), 4 (read the source, not the symptom),
5 (unknown is not no), 13 and 14 (right-sized, reuse the existing path).

## What R1259 got wrong, and the real gap
- `scripts/heavy-slot.sh` already lets later `--wait` jobs pass a guard-refused head (R934's `.refused` marker), for
  `LETHAL_HEAVY_STARVE_S` (900 s) from its first refusal. After that the head counts as **starved** (R991), and nothing
  passes it until the held slots drain. `heavy-events.tsv` of 2026-11-29 shows both: ticket 4256 (3 GiB) passed the
  refused head 4255 (22 GiB) at 10:19:27, and from 10:29 the starved 4255 blocked ticket 4257 (3 GiB, queued 10:34) for
  about 70 minutes.
- **The gap:** past a starved head, the block also stops jobs that can never delay it. The starved head waits only for
  the slots held before it starved. A job that passes delays it only when the passers still held, plus this job, plus
  the head, plus the reserve, do not fit under `memory.max`.

## The rule
A `--wait` job J may try for a slot past a starved head H only when the guard finds, besides today's two admission
checks (R972, unchanged):

    (declared-or-counted peaks of the passers still held) + J's peak + H's peak + reserve <= memory.max

- **A passer** is a held slot whose class file was written after H starved (`H.refused`'s time + `starve`). A passer
  that finished is no longer held, so it no longer counts. A class file rewritten later (a lowered peak) can make an older
  slot look like a passer; that counts more, never less, so it refuses more, never less.
- A held slot counts as the guard already counts it (`countedPeakGiB`: max of its fresh measured RSS and 0.8 x its
  declared peak, else its full peak).
- Then, when the slots held before H starved end, H fits by construction; H's own two checks at its admission still
  apply, so real use over the declared peaks stays guarded.
- **Unknown is not no:** H's peak is read from H's ticket file. A new script writes `<class> <peak>` there; an old one
  writes an empty file. An unreadable peak, or no `memory.max` to read, refuses every pass. So old and new scripts can run
  side by side: an old head is never passed, exactly as today.
- A pass refused by this rule does not mark J's ticket `.refused`, so it does not start J's own starvation clock.
- Plain callers (no `--wait`) are unchanged: they still exit 75 while any live ticket waits.
- **Logged:** each pass is an event `pass` (admitted past the head) or `pass-refuse` (it would delay it), whose `who`
  column names the slot and the head ticket (`heavy.<n> past ticket <seq>`).

## Expected results (red tests both ways, with a fake cgroup and lock folder; nothing touches /coord)
1. A job that fits, past a starved head it cannot delay: admitted, `pass` logged naming the head.
2. A job that would delay the starved head (held passers + J + H + reserve > max): refused, `pass-refuse` logged, its
   own ticket not marked `.refused`.
3. Two passers in turn: the first fits beside H, the second together with the first would not: the second is refused.
4. A starved head with an unreadable peak (an old script's empty ticket): nothing passes.
5. Unchanged: a young refused head is passed as today; with every job fitting, FIFO order holds.
- VERIFY, CI. The script lands only when no `heavy.*` slot is held under the old one (checked from the class files'
  pids), and every lane is told when it lands.

## Amendment 1 (2026-11-29, the Opus review of 0283f6881; overrides the text above where it differs)
The review found two ways a passer could still delay the head (BLOCKING), and three smaller gaps. All taken:
1. **A refused attempt delayed the head.** The pass try took a slot and wrote its class file before the guard decided,
   so a head checking in that window counted it. Now a waiter first runs the guard DRY (slot `0`: no slot taken, nothing
   logged or marked) under `heavy-guard.lock`, and takes a slot only when the dry check passes. Slot `0` without
   `LETHAL_HEAVY_PASS` is refused.
2. **"Fits by construction" ignored the head's in-use check and the 0.8 discount.** The rule is now:
   `(memory used outside every held slot) + (passers' FULL declared peaks) + J + H + reserve <= memory.max`, where the
   memory outside the slots is `memory.current` minus every held slot's fresh measured RSS (never below 0). Passers count
   at their full declared peak, since they may grow to it. A held slot with no fresh RSS reading refuses every pass. This
   one comparison covers both of the head's checks (it is never below the declared sum).
3. A refused pass writes no `small` event, no small mark and no small-admit line; only `pass-refuse`.
4. `heavy-slot.sh` unsets `LETHAL_HEAVY_PASS` at start, so an inherited one never puts a caller into pass mode.
5. The shell test of an old empty ticket is a behaviour check only; the guard's test is the red one. A dry refusal logs
   nothing (it would otherwise log every 5 s while a head is starved).
- New red tests: a passer counted at its full declared peak; memory used outside the slots counted; a missing RSS
  reading refuses; no small-admit line on a refused pass; the dry check takes and logs nothing; a blocked waiter writes no
  guard event; an inherited `LETHAL_HEAVY_PASS` does nothing.
