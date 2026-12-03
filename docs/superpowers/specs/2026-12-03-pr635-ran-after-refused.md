# PR-635: a failure after a refused step is a withheld kill, keyed on `ranAfterRefused` (R1322, upstream #10150)

**Status:** pre-commitment, 2026-12-03, lethal-bugs. Candidate: upstream main `10dd50ecb` (`3.0.0-alpha.16+main.20261203`,
sha256 `65b990312dc2c056…`), which carries #10150's fix (`1f83eecb0`). `current` stays edge-39aee3ead until the update
gate moves it.

## 0. The premise, measured

The R1322 row probe (`/coord/handoff/PR-635/row-probe/`, `cand10dd.json`) on 10dd50ecb gives:

- `LaterFails` (an Error after the refused `HttpGetPublic`): `status: "fail"`, no `notRun`, no `flagged`,
  `ranAfterRefused: "ran after refused test HttpGetPublic (…); the missing state may cause this"`, and `message` is
  `"later\n" + <that same line>`.
- `LaterPasses`: `status: "pass"`, `flagged: true`, the same `ranAfterRefused`.
- Codeunit B's two plain failures: no `ranAfterRefused`.

Upstream's row writer (`crates/alrunner-cli/src/output.rs`, `test_row`) writes `ranAfterRefused` on pass and fail rows
only, and the same writer serves `al-runner serve`'s `test` lines.

LethAL today scores that failure as a kill. That is the false-kill direction: the failure can come from state that the
refused step never built.

## 1. The rule

In BOTH row decoders (`decodeV3Rows` for one-shot `--output-json`, and `serveRow` for serve lines), through one shared
helper in `al-runner-rows.ts`:

1. `ranAfterRefused` absent: the row is unchanged.
2. Present but not a non-empty string: the row has the wrong shape (the whole document is refused, as with any other
   wrong field).
3. On an `error` row: the row has the wrong shape (upstream never writes it there; fail loudly).
4. On a `pass` row: the row is `flagged: true`. This is already true one-shot; on serve it makes the flag certain. B1
   refuses a flagged pass as a sound pass, as today.
5. On a `fail` row: the row becomes what today's withheld kill is:
   - `status: "error"`, `notRun: true`, `ranAfterRefused: <line>`;
   - `message: "NotRun: out-of-scope: <line>; this failure is not trusted: <failure>"`. Here `<failure>` is `message`
     with the exact suffix `"\n" + <line>` removed when it ends with it, else the whole `message`.

The rule keys on the field's PRESENCE, never on message text. The note is built from the fields, in the shape that
`withheldKillOf` (R1108) already reads. So the row reaches `v3RowVerdict`'s refusal branch (`error`, `runner-refused`,
`V3_NOT_RUN_SUFFIX`), R612's baseline refusals, and PR-144's isolated recheck, exactly as today's notRun withheld kill
does. The recheck re-runs the test alone and may recover the kill. No `afterTest` is parsed from the line: it is
optional in `withheldKillOf`, and parsing it would read text.

`ranAfterRefused` on a `V3Row` means "a rewritten raw failure", and nothing else. Two readers count raw rows and use it:

- `countsOf` (the entries path's summary check) counts such a row as `failed`, not as `errors` or `notRun`, because
  al-runner's summary counted a fail.
- `impliedExit` (leg C) gives exit 1 for it, as al-runner does.

**Serve keep list:** the new note matches no `V3_SERVE_SAFE_REFUSALS` entry, because `cascade` is anchored on today's
"an earlier test of this codeunit was refused while it ran (". So a daemon that meets one is not kept as safe. That is
the conservative direction (a recycle, never a reuse); it can cost time, never a verdict.

## 2. Pre-committed readings

**Leg C:**

- `dependent-fail-after-timeout-is-notrun`: `matches` on EITHER shape.
  - Today's: exit 7, ChecksClean notRun with "…refused while it ran (HangsDirty: …this failure is not trusted: dirty".
  - ADR-083's, through the rule: exit 1, exactly 2 rows, HangsDirty notRun "Test exceeded 3s timeout.", ChecksClean
    `notRun`, `error`, `ranAfterRefused` starting "ran after refused test HangsDirty (", and a message ending
    "this failure is not trusted: dirty".
  - On 10dd50ecb: `matches` (the second shape). On `current`: `matches` (the first), unchanged.
- `refusal-cascade`: `defect-present` on 10dd50ecb, as on `current` (LaterFails decodes notRun again).
- `refusal-row-shape-public`: `matches` on both (exit 1 = `impliedExit` with the rewritten row counted as a fail).
- Every other leg C fact: as R1322's private gate of 8ffcb7556 left it, or as the build's pin. A move is a BLOCK.

**Every other leg (MO, WR, TC, T, RC, SR, …):** no figure moves on 10dd50ecb from `current`'s pinned readings, beyond
what PR-634's family sweep already pre-committed for main (R1321).
- TC runs its tail in separate calls after the PR-250 cut, so no tail row should carry the field. T's and RC's refused
  tests are in the same position as today's withheld kills.
- If the private gate shows ANY other move, the work stops there and the exact reading goes to the orchestrator, with
  an amendment to this file before any re-run.

**`current` (edge-39aee3ead):** it never writes `ranAfterRefused`, so this change moves nothing on it. Every unit test
and the v3 gate on `current` stay green.

## 2a. Amendment 1 (spec-adversary review, 2026-12-03)

- **F1 (failure after a failure is no longer withheld): measured, not a regression.**
  - Probe `/coord/handoff/PR-635/f1-probe/` (codeunit 91573): `A_WritesThenFails` inserts a row and errors, then
    `B_NeedsTheRow` needs that row.
  - On `current` and on 10dd50ecb, under `--isolation test` and `codeunit`, B is a plain `fail` "b missing" on all
    four. So the candidate does not reopen it.
  - The stale-buffer variant (A demoted by `staleBufferGuard`, B a kill) predates this change; it is filed apart.
- **F2 (stopGroups):** a stop trigger that was a raw fail (`ranAfterRefused`) is recognised in `recognisedStopSkips`,
  and never counted as a saving (its row is notRun). Test in `pr256-stop-groups.test.ts`.
- **F5:** a fail with the field and no (or an empty) message is a wrong shape: al-runner always appends the line.
- **F3, F4, named and measured by the gate, not fixed blind:**
  - F3: at baseline, such a row reads as a refusal of an unkept kind. Notes say "refused", and PR-250's cut may move
    to it.
  - F4: R1019's binding cascade arrives this way, and no keep entry matches it, so the daemon recycles after each
    one (cost).
  - The private gate shows whether any leg has such a row. Any move stops the work (§2).
- **Recheck soundness rests on the nested session using the same decoders.** It does (one backend class). A test
  run alone that fails after the same refusal is rewritten again, so rule (b) keeps the row `error`.

## 3. Red checks (both directions)

- Remove the rewrite for `fail` → the unit test "a fail with ranAfterRefused is a withheld kill, never a kill" goes red
  (both decoders).
- Make the rewrite apply to a `fail` WITHOUT the field (e.g. any multi-line message) → the test "a plain failure stays
  a kill" goes red.
- Drop the `countsOf` and `impliedExit` adjustment → the entries summary test and the contract exit test go red.
- Drop the error-row refusal → its test goes red.

## 4. Order

Spec-adversary, then build, red checks, VERIFY, Opus review, then the private gate (`al-runner-v3-update.ts --root <dir>
--local-candidate <10dd50ecb>`), then the real `--main` gate. A refused row is reported verbatim to the orchestrator.

## 5. Amendment 2 (step 2; the private gate of 10dd50ecb at master 0ca1b0f87, 2026-12-03)

Step 1 (merged 0ca1b0f87) moved nothing on `current`. Step 2's private gate was gate-fail on C and RC, and every other
leg passed (receipt `/coord/handoff/PR-635/root-10dd-s2/private/`). The orchestrator ruled on each reading:

1. **C `refusal-cascade`: "pinned gone, read defect-present".**
   - §2 predicted defect-present. That was wrong, because it missed this build's pin (main-ef9f6a222, which applies by
     version and sha256), and the pin says gone.
   - Raw truth: al-runner RAN LaterFails (ADR-083). The defect, a test after a refused one being hidden, is gone.
   - New rule: when LaterFails carries `ranAfterRefused` (the decoder rewrote it), the fact reads `gone` only if the
     message is exactly the rewritten note with failure "later":
     `NotRun: out-of-scope: <line>; this failure is not trusted: later`. Otherwise it reads `diverged`.
   - Without the field: as today (notRun → defect-present, a plain fail "later" → gone).
   - Predicted on 10dd50ecb: `gone`, matching the pin. On `current`: unchanged (defect-present, as its pin says).
2. **C `serve-keep-reasons`: UNKEPT `cascade-manual-binding`** (`B_BindAgain`: "ran after failed test A_BindThenFail
   (planted)… already bound"). This is R1019's binding cascade. Upstream sets the field after a failed test that
   left a binding too.
   - "Already bound" is state carried from A to B inside one daemon. A keep entry is allowed only if a probe
     (`/coord/handoff/PR-635/keep-probe/`) shows all of these:
     - The binding does NOT survive into the next ENTRY, nor into the next REQUEST, on the same daemon, in both
       orders.
     - A positive control shows that the probe can see a carried binding.
   - Clean: one keep entry for the rewritten note after a binding failure, pre-committed in an amendment 3 with the
     probe's readings.
   - Any carry: no keep entry. The daemon close stays, the UNKEPT reading is pre-committed as expected for this build,
     and the orchestrator gets the reading first.
3. **RC: the new warning code `al-runner-v3-keep-near-miss`** (a rewritten note whose head reason is a kept one,
   `evaluate-decimal-comparison`).
   - (a) A keep entry "ran after refused test X (<a reason an existing entry keeps>)…", under the same probe.
   - (b) If the probe is not clean: the warning is pre-committed into RC's committed warning set, and the daemon
     close stays (cost).
4. **Warn-level serve-keep moves that come from al-runner, not from this change** (pre-committed as al-runner's own
   in the update notes):
   - xmldocument-readfrom-not-instream: now a pass. This is noted for PR-619's keep entry.
   - conversion-text-to-integer: now refused, setrange-other-type-convert.
   - xml-unassigned-node: now a pass.
   - setfilter-boolean-language-words and code-gl-to-biginteger read the same on `current`.

The private gate runs again after items 1-3, from master. A move not named here is a BLOCK, sent to the orchestrator.

## 6. Amendment 3: the keep probe is clean, so there is one keep entry, `ran-after`

**Probe:** `/coord/handoff/PR-635/keep-probe/` (invented AL, `app/src/Probe.al`; driver `drive.ts`; readings
`readings-10dd.txt`).
- One serve daemon of 10dd50ecb, `testIsolation: "test"` as LethAL sends, and 11 entries requests in sequence.
- The detector D_Detect pings a publisher. A binding that is still live bumps a SingleInstance counter, and a carried
  row shows in a table count.

**Readings:**
- **Positive control:** Z1 binds a manual subscriber, passes, and never unbinds. Z2, the next test of the same
  codeunit, reads `bumps=1`. So the detector sees a carried binding.
- **Item 2, R1019's binding cascade:** A_BindThenFail fails, then B_BindAgain fails "already bound" carrying
  `ranAfterRefused`, which matches leg C's reading.
  - The next ENTRY reads `bumps=0 rows=0` in order X,Y and in order Y,X,Y.
  - The next REQUEST also reads `bumps=0 rows=0`, both times.
- **Item 3, a kept head refusal:** H0's HTTP refusal, then H1 (inserts a row, fails) and H2 (binds, fails), both
  carrying `ranAfterRefused`.
  - The next entry and the next request read `bumps=0 rows=0`, in order H,Y and in order Y,H,Y.
- One daemon throughout: no request error and no restart. The baseline detector and every later detector read the
  same.

**The entry:**
`ran-after: ^NotRun: out-of-scope: ran after (?:refused|failed) test [^ (\r\n]+ \(${SAFE_TAIL}.*$`
- It matches the note the decoder builds from `ranAfterRefused` (§1).
- The failed or refused test's name and reason are free text, so they take SAFE_TAIL, as `cascade` does: no timeout
  or panic word anywhere.
- The greedy tail is contained as in `cascade`: the head test ran in the SAME request, so its own row is in the same
  answer and judged by its own rule. An unsafe head closes the daemon anyway.
- Install, OnRun and setup refusals ("ran after refused install code" and the like) are NOT matched: their daemon
  still closes.

**Leg C:** the `cascade-manual-binding` case (`B_BindAgain`) is also accepted when kept under `ran-after`, because
ADR-083 turned that cascade into a ran-after row. The `cascade` case is unchanged (on this build LaterFails is a plain
fail "later").

**Predicted on 10dd50ecb:**
- C: `serve-keep-reasons` is no longer unkept, and `cascade-manual-binding` reads kept. `refusal-cascade` reads gone
  (amendment 2).
- RC: no `al-runner-v3-keep-near-miss` (the row is kept), so RC's warning set equals the committed one.
- The warn-level moves of amendment 2, item 4, stay, and are al-runner's own.
- Every other leg passes as before. On `current`: no change (no row carries the field).

### 6.1 Amendment 3, review fixes (Opus delta review): each one is narrower, and no prediction moves

- `ran-after` refuses a note that holds a second `NotRun: out-of-scope:` anywhere: `^NotRun: out-of-scope:
  (?!.*NotRun: out-of-scope:)ran after ...`. A plain fail with that text closes the daemon (R672/R675), so its rewrite
  must close it too.
- The per-test baseline fill (one test per request) treats a `ran-after` row like a `cascade` row (R1007): it is
  never kept from the daemon, because its head test is not in the request. The test re-runs one-shot.
- Leg C `refusal-cascade` reads gone only when the line names `HttpGetPublic` as the refused head.
- Leg C accepts `B_BindAgain` under `ran-after` only with R1019's exact "already bound" failure.

## 7. Amendment 4: the withheld kill names its head test from LethAL's own rows; a hand pin for 10dd50ecb

**What moved:** the private gate from master f825f44c6 on 10dd50ecb (receipt
`/coord/handoff/PR-635/root-10dd-s3/private/`) held on C and failed on RC. Two reasons:
- RC: `Sevens M0003 was withheld after no test` and `SevensB M0007 is error after no test`.
- In s2, RC's warning-set failure came first and hid these lines.

**Measured, RC alone on 10dd50ecb** (`/coord/handoff/PR-635/rc-measure/RC.report.json`):
- Both verdicts are as pre-committed. M0003 is killed by A1_OneSeven, reproduced, with isolatedRecheck. M0007 is
  error, with rule (e) naming B2_SeesTheMark.
- Only `afterTest` is missing. M0007's note is a ran-after note: "ran after refused test B0_RefusedWithUnknownReach (…)".
- `withheldKillOf` reads `afterTest` only from LethAL's older cascade notes.
- The row carries no structured field naming the head. Its keys are codeunit, codeunitName, durationMs, message,
  method, name, ranAfterRefused, stackTrace and status.

**The fix (structure, never al-runner's text):** each decoder works on the rows of ONE entry (serve) or ONE request
(one-shot), in al-runner's order. For a row it rewrote (`ranAfterRefused`), it looks at the EARLIER rows of the same
codeunit.
- The head is the one row al-runner itself refused: raw notRun error, no `ranAfterRefused`.
- If there is no such row, more than one, or any earlier raw plain FAIL in that codeunit (al-runner may then name the
  failed test), there is no head, and `afterTest` stays absent, as today.
- `v3RowVerdict` appends LethAL's own note after the not-run suffix: ` [the refused test before it in this run: <head>]`.
  `withheldKillOf` reads `afterTest` from that note when no older cascade prefix names one.
- The failure text and every keep or verdict rule are unchanged: the note comes after the suffix, which ends the failure.

**C:** a hand pin `main-10dd50ecb`, `al-runner 3.0.0-alpha.16+main.20261203 (10dd50ecb)`, sha256
`65b990312dc2c0567c00183d62811d0141b2e0f92d4cb0296a345a79a04a8fc6`.
- It is main-ef9f6a222's readings (the pin the candidate was judged on), with ONE change: `refusal-cascade`'s
  measured pattern becomes the 10dd reading, the error notRun ran-after row of LaterFails with failure "later", exit 1.

**Predicted, private gate on 10dd50ecb from a master that has this:**
- C: `pinned: refusal-cascade = gone`, so not held for it.
- C keeps the warn-level moves of amendment 2 item 4, al-runner's own.
- RC: M0003 and M0007 read after A0 and after B0 (pass).
- Every other leg as in s3 (25 pass). On `current`: nothing moves, because no row there carries `ranAfterRefused`.

### 7.1 Amendment 4, review fixes (Opus): labels and notes only, no prediction moves

- **A timeout row is never a head candidate.** This matches `isNamedRefusalRow`.
- **Any earlier row that RAN and did not pass blocks the head:** a plain fail, or a runtime error that is not notRun.
- **The codeunit filter is gone.** Both decoders already refuse a row of another codeunit.
- **`withheldKillOf` reads the note only AFTER the not-run suffix.** So the test's own text, or al-runner's, cannot
  forge it. The name ends at the `]` that is followed by the end or by LethAL's next ` [` note, so a `]` inside an AL
  name stays in the name.
- **`noteReusedBaseline` also accepts a verdict whose suffix is followed by the head note.** So a reused baseline notes
  the same refusals as a fresh one (R678).

### 7.2 Amendment 4: the pin includes LethAL's own `ranAfterHead`

Leg C prints the DECODED row, so on 10dd50ecb `refusal-cascade`'s reading now ends `,"ranAfterHead":"HttpGetPublic"}] exit 1`.
That field is this amendment's own, not al-runner's.
- The pin `main-10dd50ecb` takes the reading byte for byte (`/coord/handoff/PR-635/rc-measure-s3/rc.log`).
- Measured at the branch, legs RC and C alone on 10dd50ecb (`/coord/handoff/PR-635/rc-measure-s3b/rc.log`):
  - RC passes: 4 recovered, 4 still withheld, as pre-committed.
  - C passes, with `pinned: refusal-cascade = gone`.

## 8. Amendment 5: a private gate may pass on a hand pin with pre-committed, receipt-measured leg C readings

**The refusal:** the private gate from master 690b04edf on 10dd50ecb (`/coord/handoff/PR-635/root-10dd-s4/private/`)
passed every leg (27 of 27, `outcome pass`, `pinApplied main-10dd50ecb`). Then `privatePinRefusal` (PR-236) made it
infra-fail: `pin main-10dd50ecb carries no o1.partnerLoginRefusal`. PR-236 accepts a private pass on a hand pin only
when that pin is the root pin plus `o1.partnerLoginRefusal`. The orchestrator ruled: widen it narrowly, and never route
around it through `--main`.

**The rule:** a new table, `PRIVATE_PIN_DELTAS` in `al-runner-v3-pins.ts`. Each entry is keyed by hand pin id and
holds `root` (a pin id), `legC` (fact names) and `preCommitment` (a commit). It is outside the pin, so no pin digest
moves. `privatePinRefusal` accepts the applied pin when EITHER:
- **PR-236, unchanged:** it carries `o1.partnerLoginRefusal`, and less that field it equals the root's readings; OR
- **New:** a delta entry names it, and ALL of these hold:
  1. the entry's `root` is the pin the gate was asked to judge by;
  2. `preCommitment` is an ancestor of the commit the run judged at (`git merge-base --is-ancestor`);
  3. for EACH fact in `legC`, the run's OWN receipt has the line `C: pinned: <fact> = ` (the gate read it, and it
     matched the pin);
  4. the pin, with each listed fact set back to the root's value, has the root's readings exactly (`canonicalReadings`).

Any other case is refused as today, each with its own reason. The pin's version and sha256 must still be the
candidate's. A pin with neither shape is still `carries no o1.partnerLoginRefusal`.

**The entry:** `main-10dd50ecb`, with `root: main-ef9f6a222`, `legC: ["refusal-cascade"]`, and `preCommitment`
fe3be1c46 (amendment 4, which pre-committed this reading; 4.2, eaebab4f7, added LethAL's own field to it).

**Red checks, both ways:**
- An extra reading the entry does not list is refused (condition 4).
- A listed fact without its `pinned:` receipt line is refused (condition 3).
- A pre-commitment that is not an ancestor is refused (condition 2).
- PR-236's partner-login pin is still accepted.

**Predicted:** on the next private gate on 10dd50ecb from a master that has this, the same 27 passes, then a private
`pass`. On `current`: nothing moves, because no gate path but the private one reads this.
