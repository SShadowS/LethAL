# R1427: on al-runner v3, a table trigger no test reaches reads `no-coverage`, after one check walk

Status: DRAFT 2, after the first review (17 findings; each is answered below). No code before the orchestrator's go and kraken's answer on the change of meaning.

## The problem
When no green test's coverage names a table, `coverageFilter` runs EVERY green test against each mutant in that table's triggers (fallback 2, attribution `all-green`). The rule was made for
BC, whose coverage once lost table triggers (R29). On the full DO run of PR-780, 260 such mutants in 11 tables took 14,668 of 76,744 s of lane time (19.1 %). All survived. `survived` tells
the reader "your tests run this and miss it"; here no test of the run was seen to run it.

## The rule
**Where:** the backend is al-runner v3 on the serve transport (asked by name, not only by `lineComplete`), and the green index is line-complete. The CANDIDATES of a batch are its mutants with
attribution `all-green`, those of the `--skip-known-survivors` split included.

**Before the batch's mutants run, LethAL runs two extra walks,** the CONTROL and the CHECK (below).
- **The control raises and the check comes out `survived`:** every candidate is recorded `no-coverage` with a note, and does not run.
- **Anything else:** every candidate keeps today's rule and runs every green test. All of them, not only the table that was hit.

BC runs do not change. Their selector is another one (`emitMutationSelector`), its output's hash is pinned, and the rule is off by backend.

## The check walk
Every mutated statement already calls `Selector.Active('M...')` on the normal path, also when no mutant is active. So the guard itself is the witness, and the instrumented text does not change.

**The walk is an ordinary all-green mutant with a made-up id.** Its id IS the selector's text: `CHECK:,M1,M2,...,`. It is given every green test and goes through the same mutant loop. So these
are today's rules, not new ones:
- which text an entry read is proved as for any mutant (resource hash, echoes, re-sends);
- tests that sit behind a refusal, in a one-shot codeunit or under per-method isolation are run as they are for any mutant (on DO 65 green tests run alone or in tail packs);
- timeouts are confirmed and retried, a lost daemon is restarted, the budget, memory gate and stop signal are obeyed;
- session errors (a warm-up fallback, a refused batch) go up as they do for a mutant. Nothing is caught for this rule.

**Only its result is read differently:**

| The made-up mutant comes out | Means |
|---|---|
| `survived`: every green test was proved to pass under the list | clear |
| `killed`, for any reason, with or without our text | **hit** |
| anything else, or no result (stop, budget) | **not complete** |

Hit or not complete: today's rule.

A kill WITHOUT our text counts too. On the probe a test swallowed our error in `asserterror` and then failed its own check: that was reach. A flaky test is sorted out by the loop's own
confirm, as for any mutant. If it is still a kill, the run loses the saving, never a verdict.

**The selector** (`emitResourceSelector`, used by the serve transport): when the text is loaded, once, it notes whether the text starts with `CHECK:`. Only then does a guard look itself up in
the list, remember the first listed id, and raise `LETHAL-REACHED <id>`; every later guard of the same test codeunit raises it again. The last line stays `exit(MutantId = ActiveId)`, because
the echo asks `Active(<the whole text>)` and must read true.

**The control walk** proves that a list can raise at all in this session. It is the same kind of made-up mutant, with a list of ONE id: a table trigger mutant that the line rule says a green
test hits, given only its covering tests. It must come out `killed`, and the message must contain `LETHAL-REACHED <that id>`. If the batch has no such mutant, any mutant placed by line or
member serves. If there is none at all, or the control does not raise, the rule is off for the batch, with a warning.

## Why one hit puts all tables back
A raise ends the test, so a second table that the same test reaches later is never asked. And the remembered hit is raised again by later tests of the codeunit, so their own hits are hidden.
After one hit, "no hit" on another table means nothing. There is no second walk without the hit table. A hit should never happen; if a real project shows one, we look again.

## What keeps the two walks out of everything else
- **Their own store, results and events.** The loop takes its store, results list, kill ledger and event sink as arguments. The two walks get an in-memory store and empty lists that are thrown
  away. No row, duration, kill ledger entry, memo or event of theirs reaches the session. Their requests and seconds DO count in the session's serve figures and time budget.
- **The text is per entry,** so a later entry cannot carry the list. Mutant ids are `M` and digits and the baseline's text is `NONE`; neither can start with `CHECK:`.
- **The backend** accepts an id that is not in the manifest only when it was registered for this purpose, by one method that the orchestrator calls. Every other unknown id is refused as today.
- After the walks the lane is activated with `NONE` before the first real mutant, as between mutants today.

## Where it stands in the batch
Split, then the drift re-check on the split's full map, then the mutant stop is set, then the two walks, then the mutant loop. So the walks use the session's own first daemon and cause no
second start, and a resume's drift check sees the same map as today.

**Recording.** A cleared candidate is written directly, once. It never goes through the second `coverageFilter` call, which would make it an `error` naming every failing test. If a refused
test touched its table up to the refusal, it gets R609's note with that test's name, else the new note.

**Resume.** `no-coverage` is never carried (R621), so a resume works the candidates out again and pays for the walks again. A candidate with a KILL recorded anywhere in the resume chain counts
as a hit before any walk.

**Several lanes.** The two walks run on one lane before the lanes start; the others wait.

## What the user sees
- **The note** on each such mutant: `no passing test of this run reaches this table trigger: al-runner reported no line in the table, and a check over N passing tests saw no guard run. M baseline
  tests could not be asked.` The last sentence is left out when M is 0. M counts refused, failed and timed-out baseline tests.
- **One line in the banner,** always when there were candidates: *checked and clear* (how many mutants, how many tests), or *a test may reach them* (which test; which mutant, when our text is
  there; "this test or an earlier one in its codeunit", because later tests raise the same id), or *not complete* and why. For the last two it says that the mutants run every test.
- **The split's event and warning** are written before the walks. The warning says "will run against every green test unless a check clears them", and a new event moves the cleared mutants from
  the untargeted count to the `no-coverage` count. `untargetedTriggerCount` then still means: mutants that DID run every test.
- **`lethal confirm`** can no longer see them as survivors. They get a pool of their own: up to 3, from different tables, by the same seeded draw, listed by name under their own group. More would be
  dear: on BC each runs every test.

## When it can still be wrong
A wrong `no-coverage` needs **both** to fail for the same trigger: no line reported for any green test that runs it, AND no guard seen. It hides a survivor or a kill under "no test reaches
this". It cannot make a false kill or a false `survived`.

1. **A swallowed error with no later guard in the codeunit,** in a test that still passes: the check misses it (measured). On DO 77 of 1,776 green tests (4.3 %) swallow in their own body, 80
   counting helpers of the test app: a count over the text, dependencies not counted. The app has 32 TryFunctions and 3 `Codeunit.Run` used as a condition. **Coverage does not miss it:** it kept
   the trigger's lines on every swallowing route tried (below). So the two do not share this cause.
2. **Tests run alone or per method** start with a fresh selector, so the remembered hit does not help them.
3. **Install and upgrade code.** The selector answers false outside a normal session (R887). A mutant is not active there either, so today's rule cannot kill it through that code. Upgrade
   is not measured.
4. **Code at company open.** Not a gap: its lines are reported under the first test, and a raise there refuses every test of the codeunit with our text in the message, so the walk is not clear.
5. **A second session** (`StartSession`): refused under test isolation, so such a test is not green.

## Measured (al-runner edge-c45721d7d, invented apps, the `al-runner test` command, not LethAL and not serve)
- **Every way raises by itself** (`/coord/handoff/PR-882/raise/`): 38 ways into a trigger each raised an id of their own trigger. With only the unreached tables' 25 ids listed, all 55 tests read as
  with none listed.
- **Coverage on swallowing routes** (`/coord/handoff/PR-882/common/`): a trigger inside a TryFunction that succeeds, one that fails after the trigger, `if Codeunit.Run` both ways, `asserterror`, and
  a TryFunction inside the app. All 7 tests pass and all 7 have the trigger's lines.
- **Company open:** the trigger's lines stand under the first test. With the guard raising, all 8 tests are refused and the message holds `LETHAL-REACHED`.
- **Coverage alone** was right on 39 of 40 ways; the fortieth is the install codeunit.
- **Not measured, first step of the build:** the same through LethAL's serve entries, with an entry after a refusal.

**The price.** On PR-780's run one walk over all green tests took 46 to 116 s on one lane, median 55 s. The other five lanes wait, so 5 to 12 minutes of lane time at worst. The control takes one
or a few entries. This is not the baseline: that ran 616 s because it compiles and collects coverage.

**The saving.** At most 14,668 s of DO's lane time. All of it is prefetch time, and includes requests that LethAL threw away and sent again (coord PR-884). Which mutants those belong to is not
stored. After PR-884 the saving is between about 7,600 and 14,600 s.

## The v3 gates: no row moves
No leg of the full v3 gate has an `all-green` mutant: the log of 2026-12-14 (`/coord/handoff/PR-883/v3-gate.log`) holds no "could not be coverage-matched" warning. So no walk runs in a gate, and every
verdict, killing test and count must be as committed. Any move stops the change. The resource selector's text changes, so its pinned hash and any fact that quotes it are updated. No gate can see
this rule work: the proof is the unit tests, the probe and the DO runs. A stored v3 campaign baseline that holds `all-green` survivors will differ and needs a re-freeze.

## Proof before landing
1. **Through LethAL on the probe, before the rest is built:** the selector change and one check walk by hand, with a refused test in the suite.
2. **Unit tests, each with a red check:** clear; hit with and without our text; refused, timed out, stopped; control does not raise; no control available; a recorded kill in the chain; a candidate a
   refused test touched; one-shot and bcdev sessions make no walk; nothing of the walks in the store, ledger or events; an unregistered unknown id is refused; the note with M = 0 and M > 0; the
   counts after the event; the `--skip-known-survivors` split, with R1428's missing test; confirm's pool.
3. **The probe, predictions committed first:** every unreached table reads `no-coverage`. A second build hides one table's lines, so coverage is wrong there and the walk must hit.
4. **Two full DO runs** with the same al-runner build and the same request code, without and with the rule: the 260 move to `no-coverage`, every other verdict and killing test is equal, and lane time
   falls by the first run's all-green share less the walks.

## What changes for a user
On DO, 260 mutants go from `survived` to `no-coverage` and the score goes from 41.1 % to 41.7 %, because `no-coverage` is not in the score's base. No killed mutant moves. This change of
meaning is put to kraken before the build.

## Considered and not chosen
- **One real mutant per table as the check** (PR-764): 11 walks on DO instead of one, and a survivor proves nothing about the table's other triggers.
- **A request of its own for the pass** (draft 1): it needed its own rules for proof, for tests behind refusals and for retries.
- **A mark in a single-instance codeunit, read by LethAL:** it lasts over tests, a failure and a rollback, but is cleared between test codeunits, so LethAL's own reader would see nothing.
