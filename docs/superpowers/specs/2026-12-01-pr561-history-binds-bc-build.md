# PR-561 (R1281): history lending binds the BC build and the control app version — pre-commitment

lethal-code, 2026-12-01, before any code. Coord task PR-561, from the orchestrator. Related: [[R1281]], [[R1280]]
(PR-559, which bound `--resume`), [[R619]] (the one lend decision), [[R586]].

## The gap (R1281)
- `--skip-known-survivors` lends the latest finished run's survivors (`priorSurvivorKeys`). Its checks are the
  backend and runner build, the identity scheme, the coverage mode, the test app, the symbols, the hidden files and
  the test scope.
- It does not check the BC platform build or the LethAL Control version. So a survivor measured on BC build X is
  skipped as a `known-survivor` on build Y. PR-559 closed this gap for `--resume` only.

## The change
1. **Compare.** In a BC session (bcdev or bcdev-client), `priorSurvivorKeys`' history site checks compare the
   lending run's `bc_build` and `control_version` (PR-559's columns) with the session's own (PR-559's
   `readSessionBuild`, read once per session). The check runs after the hidden-files check and before the test scope.
   - Both equal: lending goes on.
   - Either differs, or either side is unknown (NULL on the run, or not readable now): no survivor is lent. Unknown
     is never equal. No new identity, no new column.
   - Unlike PR-559's resume check, this one does not need a lease: every BC session reads its build (PR-559), and
     refusing to lend is the safe direction.
   - A session without a BC server (al-runner-v3) compares nothing. Step 1 of `runMayLend` already keeps it from
     lending a bcdev run.
2. **Report.** A refusal emits one warning, `history-bc-build-changed`, only when `--skip-known-survivors` is set
   (as every other history refusal). It names the lending run, both builds and control versions (or "not recorded"
   or "unknown"), why, and the COUNT of that run's survivors that are not lent. That count is the survivor rows the
   lend would have read (`survived` or `known-survivor`, not pruned).
3. **Not bound: the server generation.** The generation changes on every server restart, which does not change a
   verdict. Binding it would end history lending at each restart for no gain. R680 binds it for `--resume` because a
   resume carries rows from a run that was interrupted on that server; history lends only from a FINISHED run.

## Predictions
- **Unit tests, red each way:**
  - the same build and control version lend (the known survivor is skipped);
  - another build lends nothing, with the warning and its count;
  - another control version lends nothing;
  - a lending run with NULL build (before PR-559) lends nothing;
  - a session whose build is unreadable lends nothing;
  - a non-BC session still lends (no comparison).
- **Gates.** No frozen figure moves:
  - `itest:lend`: every lending run there is run A or a seed of it, and the seeds copy A's build (PR-559's
    `lend-seed.ts` fix), all on the same server, so the history legs lend exactly as before. Each negative history
    seed changes one other field, so its refusal keeps its name: the build check comes after those checks.
  - `itest:bcdev`: lends nothing it did not lend before, on one server and build.
  - If either gate moves, that is a BLOCK, not a re-record.
- **Existing unit tests.** A BC-kind test stub that reads no build now lends nothing. Any history test that relied on
  lending from such a stub gets a build on both sides; none is weakened.
