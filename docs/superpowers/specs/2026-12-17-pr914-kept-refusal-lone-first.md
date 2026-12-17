# PR-914 spec (R1464): behind a refusal that keeps the daemon, ask the covering test ALONE first

> **Amendment, 2026-12-17. Owner: `error` stays `error` with the switch on.** Ruling (a) is withdrawn. Section 3
> and the audit follow this: a mutant that is `error` today must not become a noted `survived`, and the audit also
> blocks when an `error` turns into anything else. Ways 1 and 2 below are therefore no longer allowed. The design that
> meets this rule is open; until it is settled, this spec is not a basis for building.

lethal-code, 2026-12-17. **Draft 3, agreed by lethal-bugs,** after its reads of drafts 1 and 2, the orchestrator's rulings on ways 1 and 2 and on the third class, and PR-914 step 1 with its correction. Code read at 177c46b58.

## 1. Today
- **An entry** runs its test codeunit in order, up to the mutant's last covering test of it.
- **A refusal after which the daemon is NOT kept** (not on `V3_SERVE_SAFE_REFUSALS`): PR-250's `refusedCut` cuts the entry before it. A green test behind it that passed alone at the end of the baseline (PR-297's stability pass) runs ALONE under the mutant (`tailCall`, `aloneCall`), and a lone failure is BELIEVED, with a note (PR-297 §5).
- **A refusal after which the daemon IS kept** (a number sequence, R1459, and the other kept kinds): no cut. The refused tests run under every mutant before the covering test is reached. A failure behind them is marked by al-runner (`ranAfterRefused`, ADR-083), WITHHELD by LethAL (`ranAfterRefusedRow`), and the recheck runs the test alone (`withheld-recheck.ts`, rules (a) to (e)). So such a test kills only if it fails alone as well.

## 2. The change, behind `alRunnerV3.keptRefusalLoneFirst` (default OFF)
For a codeunit `cu` whose baseline has a KEPT refusal (judged by `serveDaemonReusable` on al-runner's own row text), and a mutant whose covering tests of `cu` include a green test behind it:
1. **The lone run first.** Each such covering test T runs ALONE under the mutant, by PR-297's path (`tailCall` packs, `aloneCall`, PR-344's packing). Only a test that PR-297's stability pass found stable takes this path: one clean pass alone with no mutant, as PR-297 measures it. The pass is extended to the green tests behind kept refusals; an unstable test keeps today's route.
2. **A clean lone pass** gives no kill from T. **"Clean" is ONE function over the WHOLE lone result,** not only a row: a row exists, its status is `pass`, `notRun` is not true, its message holds no refusal marker (`isV3RefusalText`), and it is not a timeout row. Of al-runner's flags only the unprobed-assumption flag (R907) is allowed; it is named in the function. Any other marker is not clean.
3. **Anything else goes to today's entry.** A failure, a refusal, a timeout, a missing row, a closed daemon, AND every return of the lone path that carries a verdict without a row: a churn-cap error (PR-545), an echo mismatch, a transport failure, `liveFailure` (deadline, refusal latch). Then **today's whole entry for `cu` is sent for this mutant**, as a live call, and judged by today's code, step for step: a failure behind the refusal is marked and withheld, and the recheck runs as today. It is the SAME recheck: the mutant reaches it only through today's rows.
4. **Which rows decide, and which are stored.**
   - Clean lone passes: the lone rows are T's rows, stored with `selection: "alone"`, as PR-297's.
   - Rule 3 fired: today's entry's rows decide and are stored, exactly as today. The lone rows and the head entry's rows of that mutant and codeunit are dropped: not stored, not in R197's kill order, not read for coverage or reach.
5. **Tests before the cut** of `cu` that cover the mutant still run in their entry, cut before the first kept refusal (`runSelectedOnly`, as PR-250's cut; R998's rule for left-out runs and #8059's prefix check hold).
6. **The churn counter.** A lone call of this rule does not raise PR-545's per-mutant `mutantChurn`. So today's entry, when rule 3 sends it, starts from the count it has today. (A daemon that a lone refusal closes is still closed.)
7. **The price check, per mutant entry,** decides whether the split is sent at all. Today's cost: one entry start plus the baseline times of `cu`'s tests up to the last covering one. The split's cost: the head entry (if it is needed) plus, for each lone test, one entry start and its own time. One start is `KEPT_LONE_START_MS = 150`: the measured start of an entry on a quiet daemon (about 90 ms) times the measured cost of load at six busy lanes (1.65; PR-908's M1). The split goes out only where it is cheaper. The check reads only baseline times, so it is the same in every lane.

**PR-297's route goes first.** Where a refusal that LethAL does NOT keep stands before T in the baseline order, PR-250 cuts there and PR-297 runs T alone already; this rule does not apply to T. Judged at the baseline: the position of the first unkept refusal against T's. (In one large project's stored runs, every kill behind a kept refusal that al-runner had not marked came from that route.)

**Scope.** Every kept refusal, not only the number sequence. Not applied:
- to a codeunit that runs its tests one at a time (method isolation, or isolation `auto` that chose it; R1462): there is no order to cut;
- to codeunits that PR-540 skips;
- to kill pairs, confirms and the recheck: they stay as today.
PR-906's two-step send: the rule applies in step 1 and step 2 alike, through PR-297/PR-344's paths; the step records count a lone call as a sent entry.

## 3. What can move: the ruling
| Way | Today | Under the rule |
|---|---|---|
| 1. T fails in order (withheld), passes alone | `error` | `survived` |
| 2. T is itself refused in order (behind the kept refusal) and passes alone | `error`, if nothing else decides | `survived` |
| T times out or is refused alone, or any `{ verdict }` return | today's | today's entry: unchanged |
| T passes in order, fails alone | no kill from T | today's entry: unchanged |
| T fails in order and alone | the recheck recovers the kill | today's entry, today's recheck: unchanged |

**The orchestrator's ruling (2026-12-17): build it with ways 1 and 2 allowed, behind the switch, off by default.** A rule cannot rebuild the in-order answer that it no longer runs, so it cannot tell which survivors would have been `error`. Therefore:
- **every survivor whose verdict rests on at least one lone pass behind a kept refusal carries a note:** `[kept-refusal-lone: <T> measured alone; the tests from the refused one on were not run under this mutant]`. R1406's `onlyAloneTests` count includes them;
- the record file names each such survivor; stage 3 counts them;
- **turning the switch on, for a gate or as a default, is the owner's call.**

**How many survivors would carry the note** (one large project's stored full runs, both equal; model of the price check; `/coord/handoff/PR-914/note-count.out`): about a quarter of all survivors, and about two thirds of the survivors that have a covering test behind a kept refusal. In three of the 22 codeunits with such a refusal EVERY such survivor would carry it. **There the note says nothing about one mutant;** it says that the codeunit's survivors rest on lone runs. It stays, and the owner is told.
**A third class, which the note does NOT cover: `killed` to `survived`.** A kept refusal at the baseline that is NOT refused under a mutant, with the killer failing in order on the state it leaves: alone, the killer meets other state and may pass, and today's entry is then never sent. No ruling allows it. **Measured: 0 cases in one project;** the 252 kills behind kept refusals that al-runner had not marked were all on PR-297's lone route, or measured alone (they fail alone too). The class stays possible in general.

**How a run would show it: an audit** (set by the orchestrator, 2026-12-17).
- **Who:** for every mutant with a lone pass behind a kept refusal, a stable hash decides: SHA-256 of the mutant id and a fixed salt, never the lane or the time, so every lane and every re-run picks the same mutants. Chosen when the hash falls in 1 of `alRunnerV3.keptRefusalLoneAuditRate` (config, default 20; stage 3 sets 5 without a build).
- **What:** an audited mutant ALSO gets today's full entry, and both verdicts are compared. **It reports the rule's verdict;** today's stands beside it in the record file, so the switch's output does not depend on whether a mutant was audited. The record also gives T's in-order row beside its lone pass.
- **What counts as a difference:** the verdict per mutant. **Not differences:** a different killing test when both verdicts are `killed`; a hang or timeout in today's entry, which is its own outcome. **Counted, not blocked:** `error` to `survived` (ruling (a)). **Any other difference blocks and is named,** above all `killed` to `survived`.
- **The cost:** about a twentieth of the gain (a fifth in stage 3).

**Correction of the audit rule, 2026-12-17** (lethal-bugs' read of the build, the orchestrator's word):
- **What is compared is T's row in today's entry** against its lone pass: the two rules differ only in that row.
- **Classified by the mutant's FINAL verdict under the rule** (the backend hears it, `noteMutantVerdict`): an unmarked fail is a **lost kill, which blocks,** only if the mutant does not end `killed`; if it ends `killed`, only the killing test may differ (named, counted, no block). A marked fail or a refusal in order is way 1 or 2 (`error` to `survived`, counted) only if the mutant ends `survived`; otherwise a row difference without a verdict move.
- **A timeout in today's entry is not "no difference":** today's entry is repeated once, IN ORDER, as a request of its own. Timing out again, it is treated as an unmarked fail; passing, it is a load timeout (named, counted, no block).
- **The head entry's rows** were scored before rule 3 or the audit sent today's whole entry. Each is compared with today's row of the same test (status and first message line); any difference is named and blocks.

**Checked before this spec** (PR-914 step 1 and its correction: the same stored runs over all 22 codeunits with a kept refusal, one al-runner build, and three lone runs): no verdict and no killing test moved; no case of ways 1 or 2 or of the third class; the costly codeunit's last test had a clean lone pass under every one of its mutants.

## 4. Records and fingerprint
- `LETHAL_V3_KEPT_LONE_OUT=<file>`, as PR-906's step records: one line per mutant and codeunit the rule touched: the lone tests and the whole lone result of each, whether rule 3 sent today's entry and why, the price check's two figures, and whether the mutant ended `survived` with the note.
- The flag enters the run fingerprint and `executionContexts`, so `--resume` cannot mix runs with and without it.

## 5. The gain, for a time only
- **MODEL** on the same stored run, before PR-906: about 18,500 lane seconds, of which about 15,800 in the costliest codeunit (`note-count.out`). PR-906 drops part of the same entries first.
- **Where al-runner serves the refused tests, nothing is cut and nothing is saved.** With alrunner's private build 2, the costliest codeunit's first refusal moves from its 2nd test to its 15th: the rule then leaves out about 44 % of an entry's test time instead of 93 %, so **about half of that codeunit's gain stays.** The result names the al-runner build.

## 6. Tests (unit; the fake serve rig)
1. Way 1: `[A, R (kept), T]`; under M, T fails in order (marked) and passes alone. On: `survived` with the note, a record line. Off: `error`.
2. Way 2: under M, T is refused in order and passes alone. On: `survived` with the note; off: today's.
3. A lone timeout, a lone refusal, a missing lone row, and one test EACH for a `{ verdict }` return: churn cap, echo mismatch, transport failure, `liveFailure`. Each: today's entry is sent; verdict equal to off.
4. T passes in order, fails alone: today's entry; verdict, killing test AND the stored rows equal to off; no lone or head row stored.
5. T fails in order and alone: today's entry, withheld, the recheck recovers the kill; equal to off; the recheck ran ONCE.
6. The price check: refused tests cheaper than a lone start: no split, requests byte-equal to off. Both sides of the check pinned.
7. An unstable T: today's route.
8. Another kept kind than the number sequence: the same rules.
9. The churn counter: a lone refusal that closes the daemon, then rule 3's entry: the count and the verdict equal off.
10. Method isolation and a PR-540-skipped codeunit: the rule does not fire.
10a. Both kinds of refusal in one codeunit, in both orders: unkept before kept before T: PR-297's route; kept before T before unkept: this rule.
10b. A row with LethAL's own appended note (`V3_NOT_RUN_SUFFIX`) is judged kept or not exactly as the same row without it (the keep rule reads al-runner's text).
10c. The audit: the same mutant id gives the same choice in every lane and every run; the rate is read from the config (default 20); an audited mutant reports the rule's verdict and the record holds today's beside it; `killed` to `survived` is written as a blocking difference, `error` to `survived` as counted, a killing-test difference between two `killed` and a timeout in today's entry as no difference.
11. Off: requests and verdicts byte-equal to today on every case above.
12. The record file: one line per touched mutant and codeunit; "today's entry sent" exactly where rule 3 fired; "noted" exactly on the noted survivors.
**Red checks, each direction:** a lone failure taken as a kill (4, 5); a `{ verdict }` return taken as clean (3); the price check dropped (6); the churn counter raised by a lone call (9); the note dropped (1, 2); an unstable test taken as stable (7); lone rows stored after rule 3 fired (4).

## 7. Order of work and the bar
1. This draft, read by lethal-bugs; the build behind the switch; red checks; VERIFY; Opus review; the v3 gate (a fixture leg with a kept refusal and a covering test behind it, from lethal-bugs' invented PR-910 probe); CI.
2. **No full run here:** that is the orchestrator's stage 3, through kraken, with the switch on only by the owner's word. Its bar: verdict, killing test and cause equal per mutant on the full site key between off and on, EXCEPT the survivors moved by ways 1 and 2, which the record file names and which are counted.
