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
