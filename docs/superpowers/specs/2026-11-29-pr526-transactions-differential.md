# PR-526: transactions and rollback as a generated BC differential, plus R1261 follow-up 1, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code. Method: PR-524's (`scripts/refusal-family.ts`): invented AL, one test
codeunit per cell (two-test cells, `reader`, where the second test reads what the first left), each group with contrast
pairs (an equal pair is VACUOUS, a pair of refusals REFUSED, never a measurement), the Opus review BEFORE the BC run.
Runs: al-runner `current`, and BC 28.4 on one leased gate server (bc1-bc3, master's LethAL Control 1.0.0.32).
**Why it matters:** rollback decides verdicts; a write that survives or vanishes differently is a false kill or a false
survivor.

## Deduplicated (not re-measured): cells errors-temp (67) and errors-temp-2 (45) already measure
TryFunction insert-then-error, ReturnError/ReturnOk/Unused, Last error and ClearLastError; Codeunit.Run fail/ok, after a
write, after a Commit, nested, Commit in the target; a TryFunction calling Codeunit.Run; Commit inside a TryFunction and
inside asserterror; temporary records not rolled back; AutoIncrement on a temporary and on a real table after a
rollback; Temp.DuplicateKey; Insert/Modify/Delete/DeleteAll/Validate/Rename trigger cells on bad rows.

## Family `transactions` (new cells only)
- **run:** a caller's own write BEFORE a failing `if Codeunit.Run` (kept or rolled back), a write in the target before
  its error, a Codeunit.Run inside a Codeunit.Run whose inner one fails and the outer continues, a TryFunction inside a
  Codeunit.Run target;
- **commit:** Commit then Error in one test (the row after the test, read by a second test); a write committed in test A
  read by test B of the same codeunit, against an uncommitted one (the runner's isolation, observed); Commit inside a
  Codeunit.Run target that then errors;
- **locks and isolation:** LockTable then read; `ReadIsolation` set to each value and read back; SelectLatestVersion;
  `Consistent(false)` then Commit (the error it raises) against `Consistent(true)`;
- **state across rollback:** a SingleInstance codeunit's state after a failing Codeunit.Run; a NumberSequence's next
  value after a rolled-back use; a global variable of the target codeunit;
- **trigger errors after a partial write:** an OnInsert/OnModify/OnDelete trigger that writes another row and then
  errors, and a table subscriber that does the same, each inside `if Codeunit.Run` (what survives);
- **R1261 follow-up 1, duplicate key on a real table:** seed key K with `Insert(false)` then `Insert(true)` on K; the
  same with `Insert(false)`; the same on a table with no insert subscriber; and the row count on K after each.
  The original cell (events-binding `Trig.InsertDuplicate`) was read first: its return value is not used, the seed is
  not temporary (`SeedRow` inserts the real row), and no subscriber or trigger changes the key or deletes the row. None
  of the three explanations applies; the probe measures it.

## Expected results, and what is filed
No count is predicted. Filed upstream (standing yes: bug issues only, one shape, an invented repro, a duplicate search
first; kraken told): one issue per class that differs in a way an AL test can observe, not covered by an open issue.
Not filed: server-language error text, Linux-BC culture answers (R1210), runner rendering, VACUOUS or REFUSED pairs.
A new R item with the tally; R1261 gains the probe's answer.

## Proof
Tests as PR-524's (place and ids, distinct cells, no real-table DeleteAll, distinct key ranges, Format checks, support
ids in range, contrast pairs per group), planted-copy red checks, pinned app hashes; alc 0 errors; the review before BC;
VERIFY; CI.
