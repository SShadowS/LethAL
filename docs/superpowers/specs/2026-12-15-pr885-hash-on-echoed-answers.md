# PR-885: check every entry's `resourcesHash` on echoed answers too (R1430)

Status: spec and pre-commitment, r2 (lethal-preproc, 2026-12-15), before the build. r2 holds the orchestrator's rulings and a spec-adversary's findings. Builds on PR-679, PR-865 and PR-884.
Evidence: `/coord/handoff/PR-884/echo-proof-after-refusal.md` (the finding) and `/coord/handoff/PR-885/probe/` (the measurements).

## The problem
- An *echo* is an extra entry at the head of a mutant's group. It reports which mutant's text it read. al-runner also sends a *hash* (`resourcesHash`) for every entry: a digest of the text it was given.
- On a request without echoes LethAL compares every entry's hash. On a request with echoes it reads only the echo.
- So a later entry that lost its text would read `NONE`, its tests would pass, and the mutant could read `survived`. No such case is known.

## The rule
On a WHOLE answer (not cut at a timeout) of a prefetch or live request with echoes, from a build that sends hashes, each group is judged by its echo, as today, **and** by `groupHashVerdict` over its
other entries: the function the path without echoes uses, unchanged. The echo's own hash is compared too.

| What the answer shows | What happens |
|---|---|
| Every hash is right | nothing changes |
| A wrong or empty hash, the echo's included | the group is refused: `entries-resources-hash-mismatch`, an error, never scored, counted in `resourcesHashMismatches`. The same as without echoes |
| No hash on an entry with a test that ran | the same refusal. It names the entry |
| No hash on an entry whose every row is `notRun` | today's refusal handling for its rows, counted in `hashlessNotRun`. The same as without echoes |
| The echo is wrong or did not run | `entries-echo-mismatch`, as today. If both are wrong, the echo's text is reported |

**Two traps in the code.**
- The answer loop clears the echo's verdict where the hashes are present (`noEcho !== undefined`). The hashes of an echoed answer travel in their own field, so a wrong echo still refuses beside right hashes.
- The `batch` and `kept` fallbacks belong to requests without echoes only. They do not start here.

**It cannot refuse a correct answer for want of a hash** (measured, `probe/hash.ts`): on builds that send hashes, every entry of a whole answer has one, also an entry that selects no test, one whose `OnRun` fails,
and one whose every test is refused. Only entries skipped after a timeout have none, and their rows are all `notRun`.

## Which builds send hashes
**Measured** on eight gated builds, 14 entries each (`probe/hash.out`): alpha.17, 2dc353892 and c45721d7d send a hash on every entry. alpha.15, dcdf9e821, e5176a9fd, ef9f6a222 and 10dd50ecb send none at all.

**Read from the answers,** for every whole answer the backend gets, the warm-up's included, before any group of it is judged:
- *Sends hashes:* any entry of the answer has one. An empty text counts as one, and is then wrong.
- *Sends none:* an echo of the answer ran, and no entry has one.
- *Both:* an echo that ran has none beside an entry that has one, or two answers of one session disagree. Then the build is **refused by name** (`al-runner-v3-resources-hash-mixed`, an
  `AlRunnerV3EntriesRefusedError`). The session stops and ends as `quarantined`: the report has the reason and the verdicts so far, the exit code is 3, and `--resume` can go on. The backend says so through
  `stopUntrusted` before it throws. Other late errors of the backend still lose the report (R1432).

**A cut answer is no evidence,** either way: LethAL ends that request itself, so al-runner's summaries never come. Neither is an echo that did not run. A daemon that dies, a deadline and a stop signal
end the answer before its summary, which is a request error: no hash of it is read.

The state belongs to the session, not to a lane or a daemon. The refusal is sticky: every later send meets it first, because two callers (the tail's stability runs) turn any error of one send into "unstable".
The warm-up normally settles the question before the first mutant request. If a build first shows none and later one, groups judged before that stand on their echo, which is today's proof.

**A build that sends none** keeps today's rule: the echo alone. One named notice a session (`al-runner-v3-no-resources-hash`), and the groups are counted (`echoOnlyOldBuild`).

## A cut answer: the known limit
Cut answers keep today's rule (the orchestrator's ruling: `stopAfterTimeout` on echoed requests would move a measured fact to a new place, for about 6 cut answers in a full run). They are counted, and
their mutants can be found:
- **Groups:** `echoOnlyCut` counts each group of a cut echoed answer with a standing entry. A `NONE` group of a kill pair counts as a group, never as a survivor. PR-865's proven cuts have hashes and do not count.
- **Survivors:** a pass read from such a group carries an internal flag (`TestVerdict.echoOnlyCut`). If the mutant survives, its `failureNote` gets the tag `[v3-echo-only-cut]`. The note is in the store, in the
  `mutant-scored` event and in the report, so the mutants can be found by id, with no new report field. A test run again alone has its own whole answer and sets no flag.
- **The figure beside the score:** the run's timing summary counts survivors with the tag, on its timeouts line.
- Above about 50 such survivors in a full run, `stopAfterTimeout` on echoed requests gets its own task.

## The measurement behind it
`/coord/handoff/PR-885/probe/drive.ts`, edge c45721d7d, one daemon a mode with the build's own .NET sidecar. Each request runs tests refused in four ways (HTTP, a changed number sequence, the Company table, a .NET call on
an empty variable), each followed by readers in the same group, a new group and a `NONE` group. Half of the readers send the text through .NET and back. Two more refusers (a Boolean filter, a closed
RecordRef) are not refused on this build and ran as plain tests; they are the `bad` lines in `out.txt`.

| Mode | Requests | Reads after a refusal | Wrong text | Wrong hash, or none on an entry that ran |
|---|---|---|---|---|
| plain | 100 | 2,400 | 0 | 0 |
| `runSelectedOnly` | 100 | 2,400 | 0 | 0 |
| stop groups | 100 | 2,300 | 0 | 0 |
| `stopAfterTimeout`, a hang at the end | 20 | 520 | 0 | 0 |

The other kinds of kept refusal are not measured. The hash check covers them at run time.

## Out of scope
- Sends that run only under `NONE`: the warm-up, the baseline, the tail's stability runs. A lost text reads the same `NONE`.
- The coverage window, the carry walk and one-shot calls: they send no entries, so there is no hash per entry.
- Dropping the `kept` fallback now that entries after a refusal are measured. A saving for later.

## Pre-commitment
- **Verdicts, killing tests and covering tests: no change on any gate leg.** Any difference is a BLOCK.
- `resourcesHashMismatches` and `echoOnlyOldBuild` are 0 on every leg. No new warning code appears on any leg.
- No request and no entry is added.
- **Notes:** only a survivor read from a cut echoed answer may gain the tag `[v3-echo-only-cut]`. No other note changes.

## Tests, each with its red check
The rig sends right hashes by default, as today's builds do.
1. The last entry of an echoed group has another text's hash, after a kept refusal: refused, `resourcesHashMismatches` 1. Red: do not judge echoed groups by hash.
2. The same, with the EARLIER entry read first: it is refused too. Red: judge entry by entry.
3. No hash on an entry that ran, beside an echo that has one: refused. Red: skip missing hashes.
4. The echo's own hash is wrong, its text right: refused. Red: leave the echo out.
5. The echo's text is wrong, every hash right: `entries-echo-mismatch`. Red: clear the echo's verdict as the other path does.
6. A build that never sends a hash: verdicts as today, one notice, `echoOnlyOldBuild` counts. Red: refuse it, or say nothing.
7. An echo that ran without a hash beside a hashed entry; a hash first and none later; none first and one later: each refused by name, and the next send too. Red: read the echo alone; forget the state.
8. A cut answer between two hashed ones: no refusal, its groups stand and count in `echoOnlyCut`. Red: read a cut answer as "sends none".
9. A survivor served by a group before the cut has the tag; one served by whole answers has not; a covering test that had no row and ran alone sets none by itself. Red: mark only the cut entry; mark every pass.
10. An echo that did not run beside hashed entries: `entries-echo-mismatch`, the session goes on. Red: count its missing hash as mixed.
11. The timing summary counts the tagged survivors. Red: count every survivor.
12. A daemon that ends its answer after the entry summaries, with and without a stop signal, is not "mixed". Red: read such an answer as whole.
13. "Mixed" met in the tail's stability pass: the session is told, and no further daemon starts. Red: let the pass go on.
14. Through a session, with one lane and with two: a backend that calls `stopUntrusted` and then throws gives a `quarantined` report with the verdicts so far. Red: let the throw out.

## Review
r1 was read by a spec-adversary. Its two false-refusal findings: a cut answer read as "none" (closed above), and an entry with no rows (measured: it has a hash). The Opus review of the code found no way to move a
verdict; its findings (the lost report, needless daemon starts after the refusal, test gaps) are built in. Red checks: every test above goes red for its own reason.
