# R1429 follow-up: the entries before a kept refusal stand

Version 2, after a spec-adversary's reading (its points are marked SA).

**Today.** A prefetch request goes out without echoes when the build's record allows it. If its answer holds a *kept
refusal* (a refused test after which LethAL keeps the daemon) before its last entry, the whole answer is thrown away and
every entry is sent again with echoes. A refusal LethAL does not keep costs less: there the entries up to it stand and only
the later ones go again (R612). Since requests hold whole test codeunits for many mutants, one such refusal costs minutes.

**Change.** In a prefetch answer without echoes whose first kept refusal is in entry `k`, with `0 < k < last`:

- entries `0 .. k-1` stand;
- entries `k ..` are sent again at once, on the same daemon, with echoes.

All else stays: `k = 0` and every live request take today's whole second send; a refusal in the last entry stands as today;
the `cut` and `batch` fallbacks come before this one, as today.

**Why it is safe.** No entry that ran at or after a refusal is believed without its echo. An entry before it ran in the
same state as in any answer without echoes, and is judged as there.

**The questions.**

1. *The refusing entry* goes again whole, also its rows before the refusal.
2. *Several refusals:* the cut is at the first. The second send has echoes, so a further refusal in it stands as today.
3. *The entries that stand* are judged by `resourcesHash` like any answer without echoes. A group (one mutant's entries) may
   be split by the cut: each part is judged in the answer it stands in, as after an R612 cut. The answer leaves `send` by the
   normal return, not the fallback's, so its stop groups and refused-test cuts are read as always (SA 1).
4. *Drift.* The first answer is not compared with the baseline: its daemon held no refusal when it was sent (an armed
   daemon's request has echoes). In particular it is not compared with its own refusal (SA 2). The daemon is armed from the
   WHOLE first answer, so the second send is compared. That comparison now covers only the entries from `k` on, where today's
   covers all (SA 5). What it no longer covers ran before the refusal, so a drift after the refusal cannot reach it. This
   rests on al-runner running a request's entries in order. Leg EM shows that for every build that may drop echoes: in its
   request of a read, a hang and a read, with `stopAfterTimeout`, the third entry must come back skipped as "a later entry"
   (`echoModeTimeoutBody`). In al-runner's source it is a plain loop over the entries (`corpus.rs`, read at add508f78 and fae476988).
   LethAL itself checks only that the entry summaries come in the order sent, not the rows.
5. *Scan gap.* Looked for in the whole first answer, also behind the cut, before anything stands. A gap throws all of it
   away, as today. The daemon is armed by then, so that second send has echoes too, unless the daemon was recycled in between.
6. *An unkept refusal in the same answer.* The daemon closes in every case, and the rest goes again with echoes on a fresh
   one. Before `k`: R612's cut is earlier and wins. In `k` itself or after it: the cut stays before `k` (SA 3), and the close
   is marked `resent` (R1566): that refusal comes again in the second send, whose close is the one that the churn guard counts.
7. *The second send is made inside `requestOne`,* not handed back in `resend`. The prefetch sends a handed-back mutant again
   only once and after its other requests, when the daemon may no longer be armed. The two answers are merged as the
   answers of two request modes are. Whatever the second answer hands back in `resend` is handed on.
8. *The second send throws:* the chunk is dropped as today, its mutants run live, and the entries that stood are lost with it
   (SA 7). Safe, and rare.
9. *The batch rule.* The batch's entry count takes an entry once. The second send never speaks for the batch (SA 4): entries
   of it have run already.
10. *Lanes and the memory cut of a prefetch* are unchanged. The memory cost per entry is read over all entries sent (SA 8).

**Counters.**

- `discardedEntries` and `discardedMs` take only the entries from `k` on. Their time is the request's wall time by the share of
  their rows' own durations, or by their share of the entries when no row has one (SA 6). `entriesSent` leaves them out.
- `echoFallbacksKept` and `discardedRequests` keep their meaning: a WHOLE answer thrown away.
- New: `keptParts` (answers whose first part stood) and `keptPartEntries` (the entries that stood). The end line names both.
  They and the three counts above are taken once the second send has returned.
- The rows from `k` on are `discarded` in the rows ledger.
- On `serve-request-timed`, `discarded` and `resend` get the reason `after-refusal`: only the entries from
  `firstRefusedEntry` on were thrown away, or from R612's cut when that is earlier.

**Red checks.** One per condition:

- an entry after the refusal is never believed from the first answer: its row there differs from the second send's;
- a wrong mutant read after the refusal is caught by its echo in the second send;
- a refusal in the first entry: nothing stands;
- two refusals: the cut is at the first;
- a bad hash on an entry that stands is refused;
- a stop skip in an entry that stands (a refused-test cut is read only by coverage windows; it takes the same return);
- the first answer is not compared with its own refusal, and drift in the second send is seen;
- a scan gap: nothing stands, and the second send has echoes;
- an unkept refusal before the kept one, one in the same entry, and one after it; one that comes in both sends counts as one close;
- a refusal in a mutant's second codeunit: its first one stands and is not run again;
- a second send refused whole with one unsafe text does not stop the session;
- a second send that throws: its mutants run live, and nothing is counted as kept;
- the counters, with and without row durations;
- a live request, and a request for tests run alone, take today's whole second send. The condition is a function of its own
  (`entriesBeforeRefusal`) and is tested there: the test rig has no live request of three entries, the least that can have a
  refusal in the middle.

**Not in this change.** Believing the entries after the refusal. That needs a measured fact per refusal text and build.
