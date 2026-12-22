# PR-865 (R1413): wait for a test timeout once, not twice

Status: r2 (lethal-preproc, 2026-12-14), after its adversary review: no blocker, six findings and three minor ones, all taken in (list at the end). No code yet.
Evidence: `/coord/handoff/PR-864/page.md`, `/coord/handoff/PR-865/probe-result.md`, and lethal-code's two checks (`/coord/handoff/PR-864/second-lane-check.md`, `second-lane-probe-check.out`).

## The problem
An *echo* is an extra entry that proves which mutant a request's tests ran with. Since R1327, LethAL leaves echoes out where it may, and reads the proof from each entry's `resourcesHash`. al-runner sends the hashes
at the end of a request. At a test timeout LethAL kills the daemon (R895), so they never come. LethAL throws the rows away and sends the same request again with echoes, and that one times out too.
The cost on a full partner-project run is an estimate, at most about 2% of request time. No wrong verdict is known from it.

## The change in one paragraph
On a request without echoes, send `stopAfterTimeout: true` and do not kill the daemon at the timeout row. al-runner skips the rest and ends the request, with its hashes. LethAL checks the full answer, cuts it at the
timeout row into **the same partial answer it gets today**, and keeps the hashes beside it. Everything after that is today's code: the rows up to the timeout stand, the entries after it are sent again, and the
daemon is closed. Anything that does not fit the rule below goes today's way: close the daemon, send again with echoes.

## When the field is sent
All of these:
1. the request drops its echoes;
2. `alRunnerV3.stopGroups` is off for the session. With stop groups, al-runner ends only the timed-out group, and later groups would run in the same process;
3. the build's record has the new key (see "The key");
4. the §6 Sleep rule is retired on this build (`sleepRuleRetiredForParallel()`), as for today's cut. Where it applies, a covering pass in a cut call stops the session ("a cut is never made there").

Otherwise the field is not sent. On a record with the old key the request then goes as today; on a record with only the new key it keeps its echoes.

A warm-up, a request with echoes and the echoed re-send never carry the field.

## The rule: is this a proven cut?
**T** is the first timeout row of the answer (not run, `error`, `Test exceeded Ns timeout.`). A **skip row** is a not-run row with al-runner's text: `... was stopped at the time limit before it, and stopAfterTimeout
(--stop-after-timeout) runs no test of its codeunit or of a later entry after a timeout`.

| The complete answer | What LethAL does |
|---|---|
| No T and no skip row | an ordinary answer, as today |
| T, and 1-5 below all hold | a proven cut: keep the rows up to T, close the daemon, send the later entries again |
| Anything else with a T or a skip row | today's `cut` fallback: discard, close the daemon, send again with echoes |

1. The full answer passes today's `decodeEntriesAnswer` (ids, order, counts). With a T or a skip row in it, a decode failure is the `cut` fallback, never today's "answer is invalid" error.
2. No skip row comes before T.
3. Every row after T is a skip row, and its text names T's test.
4. Every group passes `groupHashVerdict` over its entries up to T's, and T's entry has a `resourcesHash`. With a bad hash anywhere before T, today's echoed second send judges the request, as it does now. **A timeout row is `notRun`, so `groupHashVerdict` alone would accept that entry without a hash, and a `timeout-killed` verdict would rest on nothing.**
5. No entry before T's, and no row of T's entry before T, holds a kept refusal. Today's `kept` fallback re-sends on the SAME daemon; after a timeout it must not.

**Skip rows with no T are real cases, not only a fault** (al-runner's `stop.rs` at c45721d7d):
- a left-out test still runs hidden on a request without `runSelectedOnly`; if it times out, the stop fires and no row shows it;
- a timeout that al-runner's trust check rewrites to another text still fires the stop.

**A timeout in a codeunit's `OnRun` does have a T:** every row of that codeunit reads `Test exceeded Ns timeout.`, and the skip text names the trigger. Condition 3 then fails, so it takes the fallback. Only when T is the
answer's last row is it a proven cut, as it would be a cut today.

Read as ordinary refusals, such rows could give a mutant `error`. So a skip row never reaches a verdict: the whole answer is discarded first.

**Which mutant timed out** comes from T's own entry, never from the skip text: the text names only the test, and two entries can hold the same codeunit.

## Where the code changes
- **`al-runner-server.ts`, `runEntries`:** a second way to treat a timeout row, beside today's kill: note it and read on to the summary, for at most 10 s more. al-runner skips the rest at once (0 ms per entry in the
  probe). If the summary does not come in that time, or the daemon ends, sends a broken line or an `{"error": ...}` line, or the request's own deadline passes, do what today does at the timeout row: kill, and
  return **only the test lines up to and including T, and no entry summaries**. The skip rows that came after T must go, or the decoder refuses the answer and a timeout becomes an `error`. So the new path is worse than
  today's by at most those 10 s plus the orderly close of a living daemon (up to 5.5 s, where today it is killed). A prefetch may pass its time left by the same amount. The request's own deadline before the timeout row does not change (10 x the limit per test + 90 s; the limit counts processor time, so a busy machine needs that room).
- **One new pure function in `al-runner-v3-entries.ts`:** full answer in; "ordinary", "proven cut" (the answer cut after T, in today's shape, plus the hashes) or "fall back" with a reason out.
- **`sendInFlight`:** builds the field into the body, and calls the function right after `runEntries`, before the decode error can throw and before `serve-request-timed` is written. That event gets `cut: true` for a proven cut
  too; without it the timing scripts would count no cuts. Like the stop-group check, it refuses to send a body whose field does not agree with the key its echoes were
  dropped under.
- **`requestOne`:** no new branch. A proven cut reaches today's `partial` path. Its daemon is still alive there, so the existing close for the unkept timeout row now really closes it. A check fails loudly if a proven
  cut leaves its daemon open.
- **Counters:** `timeoutCuts` counts a proven cut as today. The stats line gets "cuts proven by hash N" beside "re-sent with echoes (cut N ...)". Echoes kept because
  the session has stop groups on are counted under the stop groups, not the sidecar (`echoKeptReason`).
- No report field, schema, config key or score rule changes.

## What stays as it is
- **After the cut:** the later entries are sent again on a fresh daemon, so no state from the stopped test reaches them.
- **A second timeout** in the re-send is a new cut, judged by the same rule.
- **A kill pair** (the mutant and the unmutated code in one request): a cut in either half goes through today's pair fallback.
- **Checks skipped on a partial answer** (the scan gap of PR-94, the drift check of PR-56) stay skipped, as on an echoed cut today.

## The key
Leg EM measures the echo drop per exact set of options (PR-680), and nothing has measured it with this field. The field goes on EVERY request without echoes, not only on those that time out, so leg EM must measure that shape:
- **New key `echo-drop:sidecar+timeout-stop`.** Leg EM's no-stop daemons send the field on every request WITHOUT echoes, and their echoed requests go without it, as in production. The plan stays at 600 requests. One more
  request on each daemon then times out: an entry before, a timeout in the middle of its codeunit, an entry after. The record still says 600, because that number is the depth limit.
- **`matches` needs** every reading of today's `echo-drop:sidecar`, and on the last request the probe's readings: right hashes up to the timeout, skip rows with the exact text after it.
- **It replaces `echo-drop:sidecar` in leg EM,** so the leg takes only seconds longer. A record with only the old key keeps today's behaviour. A session with stop groups on that sends a request without
  the stop would then keep its echoes: a cost, never a verdict, and stop groups are off by default.
- **The price of replacing it:** if only the timeout request fails on a later build (al-runner rewords the skip text, say), that build loses the whole no-stop echo drop, not just this change. It costs time, never a verdict,
  and leg EM must name the reading that failed. The other way, measuring both keys, makes the leg about half as long again at every update. Recommended: replace.
- **`current` has no such key.** The change does nothing until a build is gated with it.

## Tests, each with its red check
1. The function: one case per table row and per condition 1-5, both "skip rows with no T" cases, and an `OnRun` timeout with and without later rows.
2. The server: summary in time; then each failure after T, with skip rows already sent: no summary within the wait, the daemon ends, a broken line, an `{"error": ...}` line, the deadline.
3. The backend, on a fake daemon with call counters: one send per timeout in place of two, when no unkept refusal stands before T's entry (with one, T's entry goes again and waits again, as today); the daemon closed before
   the re-send; the later entries sent once more; `timeout-killed` on T's own mutant; a decode failure with a T takes the fallback; `cut: true` in the event.
4. No field on a warm-up, on a request with echoes, with stop groups on, without the key, or where the Sleep rule applies.
5. Leg EM: the key is not `matches` when a hash is missing, a later row ran, or the text changed.

## Before the merge
- The full v3 gate, and leg EM on the candidate build.
- **Live, al-runner only:** PR-741's DO scope, which has M0280, old code against new, the same build. Expected: the same verdict for every mutant, 3 cut requests in place of 6, 3 restarts in place of 6, "cuts
  proven by hash 3" and "re-sent with echoes (cut 0". The last one alone proves nothing: it also reads 0 when no echo was dropped. A differing verdict is a BLOCK.
- The saving on a full run stays an estimate until a full run has the echo drop. PR-780's brief counts the pairs.

## Not built
- Keeping the daemon after the timeout: about 0.3% to win, and two review findings remain (R1147).
- The field on requests with echoes or stop groups. Both already wait once or need a rule of their own.

## The review (spec-adversary, 2026-12-14): no false kill, false survivor, lost entry or endless re-send found
- **Taken in:** the fallback answer must drop the skip rows; a decode failure with a T must not throw; the Sleep rule as a send condition; leg EM's echoed requests go without the field; hashes checked on every entry up to T;
  `cut: true` and a positive count for the live check; the close time; the counter's reason; test 3's exception; the `OnRun` case, which r1 had wrong.
- **Could the echoed second send have judged a row differently?** Not through the selector: the rows rest on the same proof as any answer without echoes. One difference: today the timeout that counts comes from a fresh
  daemon, and after this change from one that has served other requests. Echoed requests already accept that.
- **Does replacing the old key lose anything?** No verdict; see "The price of replacing it".
