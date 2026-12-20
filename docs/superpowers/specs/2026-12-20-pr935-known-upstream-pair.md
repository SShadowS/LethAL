# PR-935 (R1484): a known upstream pair stops `current` and the shipped row unless acknowledged

lethal-bugs, 2026-12-20. For lethal-code's read before any code. Ruling: the orchestrator, 2026-12-20 (no hard block, no
silent pass). Source read: master, `scripts/al-runner-v3-update.ts` (`gateOne`'s `movesCurrent`, the ledger row,
`publishPending`, `deps.commitOrder`) and the warn-fact path (`GatedBuild.warnFacts`, backend `gatedWarnFacts`).

## The problem (R1484)
The update gate moved `current` to edge-ea26b3cf3 on 2026-12-20. That build carries upstream runner PR #10827
(126f1cbfa) without the fix for upstream #10882 (open). On #10882's shape, such a build can give a verdict where BC
gives none. A task note had asked for a hold. The gate reads no such note, and has no rule for a commit pair.

## The rule
1. **A committed list of known pairs:** `packages/runner/src/al-runner-v3-known-pairs.json`, beside
   `al-runner-v3-gated-builds.json`. It ships with the runner, so a user's session reads the caveat from it (lethal-code's
   MUST 1). Each entry has:
   - `id` (e.g. `"10882"`);
   - `present`: the upstream commit whose arrival opens the exposure (`126f1cbfa…`, full sha);
   - `fixedBy`: the full sha of the upstream fix, or `null` until there is one;
   - `issue` (the upstream URL);
   - `caveat`: one line a user reads;
   - `acks`: a list of acknowledgements.
2. **A build is exposed to an entry** when `present` is an ancestor of the build's commit and `fixedBy` is `null` or
   not an ancestor.
   - Both checks go through `deps.commitOrder(a, build)`: `ahead` or `identical` means "a is in the build".
   - An error from `commitOrder` is `infra-fail`, as today.
3. **An acknowledgement** is `{ build, check, date, ruledBy }`:
   - `build`: the build's commit, as in the version line, e.g. `ea26b3cf3`;
   - `check`: the path or record of the check that clears it;
   - `ruledBy`: who ruled.
   - An ack covers that build only. A newer edge needs its own. Its `check` may cite the same record, when the ruling
     says the check still holds.
4. **On a passing candidate that is exposed and has no ack for its build:**
   - `current` does not move;
   - no ledger row is written;
   - the receipt and `.gated` stay in the build folder, as for a held build;
   - the log says `known pair <id>: not acknowledged for <build>: current not moved, no row; a person decides (R1484)`;
   - the outcome is `held` (an existing outcome; no new value), and the build's bytes and receipt go to `held/<tag>` by
     today's held path.
   - **The way out (lethal-code's MUST 2):** commit the ack, then run `al-runner-v3-update.ts --edge-rejudge <build>`.
     - That is today's route for a kept build: it re-runs the full gate on the kept bytes in `held/<tag>`, at the
       checkout's commit, and reads the list again.
     - Only a passing rejudge with the ack moves `current` and writes the row with the fact.
     - A plain daily run never promotes a held build ("already gated"), with or without an ack. The held build waits
       for the rejudge, which a person starts.
5. **On an exposed build WITH an ack:**
   - `current` moves and the row is written, as today;
   - both `.gated` and the row carry `warnFacts["known-pair:<id>"] = "acknowledged"`.
6. **The caveat a user sees:** a session whose gated record holds a `known-pair:<id>` warn fact prints
   `[lethal] al-runner-v3-known-pair: <id>: <caveat>` once at start. The text comes from the committed list in packages/runner/src, which ships.
   - The value `unacknowledged` (rule 8) prints the same line with the word "UNACKNOWLEDGED".
   - An id missing from the list still prints a line naming the id (fail loudly, never a silent skip).
   - No `SessionReport` field and no new `Caveat`, so no ripple. If the owner wants it in the report, that is a
     later task.
7. **The rule lifts by itself:**
   - once `fixedBy` is set (a one-line commit when upstream fixes it) and is an ancestor of the build, the build is
     not exposed: no ack is needed, and no fact is written;
   - setting `fixedBy` is the only manual step, and the daily's upstream-fixed scan already reports #10882's fix.
8. **Scope:** candidates on the edge, main and rejudge paths. A `--regate` of `current` re-checks too. If `current`
   is exposed without an ack (the list changed after it moved), it is not only reported:
   - the regate writes `warnFacts["known-pair:<id>"] = "unacknowledged"` into current's `.gated`, so every session
     prints the caveat marked UNACKNOWLEDGED;
   - it logs and reports the line, and no candidate moves `current` until an ack exists.
   - `current` is never moved back by the script.
9. **`shippedRow` (R1483)** leaves `warnFacts` alone, so the caveat ships.

## Today's entry and acknowledgement
- **Entry `10882`:**
  - present `126f1cbfa11c068b842fbc6f555fe89c203c1b60`;
  - fixedBy `null`;
  - issue https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/10882;
  - caveat: "this al-runner build keeps numbers drawn under Function isolation (#10827) but lacks #10882's fix: a
    codeunit whose test traps NumberSequence.Range(…, 0) and draws from another sequence that a later test reads can get
    a verdict where BC gives none".
- **Ack:**
  - build `ea26b3cf3`;
  - check "R1484: partner-project source check, 2026-12-20 (no Range with count 0 is reachable)";
  - date 2026-12-20;
  - ruledBy "orchestrator, with the owner's agreement via kraken, 2026-12-20".
- No private name goes in the file: the check is cited by record.

## Tests (each red-checked by reverting the one line that holds it)
- T1: exposed, no ack, passing candidate → `held`, `current` unchanged, no ledger row, the log line.
- T2: exposed with an ack for that build → `current` moves, and the row and `.gated` carry `known-pair:10882`.
- T3: an ack for another build does not cover this one → `held`.
- T4: `fixedBy` set and an ancestor → not exposed, and no fact.
- T5: `present` not an ancestor (an older build) → not exposed.
- T6: `commitOrder` throws → `infra-fail`.
- T7: a session with the warn fact prints the notice with the list's caveat. An unknown id prints a line naming it.
- T8: the committed list parses, every sha is 40 hex, and every ack names an entry's build exactly once (a guard on
  the artifact, as in R1483).
  - T8b, a script check run by the daily: each `present` and non-null `fixedBy` resolves in the upstream clone
    (/coord/handoff/PR-255/src). It is not a unit test: unit tests do not touch /coord.
- T9 (MUST 2): exposed, no ack → `held` in `held/<tag>`; add the ack; `--edge-rejudge <build>` passes → `current`
  moves, and the row and `.gated` carry `known-pair:10882 = acknowledged`. A plain daily run in between promotes
  nothing.
- T10 (rule 8): a `--regate` of a `current` that is exposed with no ack writes `unacknowledged` into its `.gated`,
  reports it, and a later candidate does not move `current`.
- T7 runs against the shipped list in packages/runner/src, and covers the UNACKNOWLEDGED wording.

## Tomorrow (2026-12-21)
If this is not merged by 07:17, the daily publishes edge-ea26b3cf3's row through R1483's path, without the caveat. The
daily report says so, and the caveat follows with the first run after the merge.
- That run is a `--refresh` of the row, or the next candidate.
- The refresh path writes `warnFacts` from the gate, so it carries the fact.
