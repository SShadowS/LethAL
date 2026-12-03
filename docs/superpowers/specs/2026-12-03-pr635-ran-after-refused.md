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
