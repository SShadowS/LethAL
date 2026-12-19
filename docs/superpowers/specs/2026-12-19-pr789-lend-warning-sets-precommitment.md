# Pre-commitment: lend's resume legs gain `test-digests-unavailable` (R687; PR-789's re-proof)

lethal-code, 2026-12-19. The orchestrator's ruling, after the re-proof stopped on `lend/R1` on bc1, bc2 and bc3 (15:15Z,
`/coord/handoff/PR-789/prove/<server>/lend.log`). lethal-bugs reads this before the rerun.

## What happened
- lend's seeded clones leave out `test_digests` and `test_digest_parts` on purpose (`itest/lend-seed.ts`, review M2: "a
  seed … cannot be `lethal verify`-ed").
- R687's resume rule: a resume carries verdicts measured by the prior run, so when the prior run's installed list is
  UNKNOWN (no digests, or digests from before R687), the new run records no test digests.
- At 5cded6850 that case warned `installed-apps-changed-during-run`, a code outside lend/R1's committed set, so the gate
  stopped (`GateWarningsMismatchError`). No verdict differed.

## The ruling
- An unknown prior list is not a change. It now warns the existing `test-digests-unavailable` ("this run records no test
  digests …"), with the reason. `installed-apps-changed-during-run` stays for a real difference.
- The safety rule stays: carried verdicts never stand under fresh digests.
- Not the alternative of copying digest parts into the seed: it would hide the case the rule exists for.

## The change, old set → new set (`packages/runner/itest/gate-expected.ts`, `GATE_WARNINGS`)

Every lend leg that RESUMES a seeded clone, and so reaches the after-run check (from `lend.itest.ts`, by name):

| leg | resumes | old set (each with `stop-hung-sessions-off`) | new set |
|---|---|---|---|
| `lend/R1` | `full` (a seeded clone) | `resume-baseline-reused`, `resume-reusing-run` | + `test-digests-unavailable` |
| `lend/R2` | `last`: the seed `K` | `resume-baseline-reused`, `resume-reusing-run` | + `test-digests-unavailable` |
| `lend/R3` | the seed `K2` | `resume-reusing-run`, `snapshot-backend-build-changed` | + `test-digests-unavailable` |
| `lend/RP` | `last`: the seed `KP` (pending closed-world) | `resume-baseline-reused`, `resume-reusing-run` | + `test-digests-unavailable` |
| `lend/RL` | the seed `LR` (across a lease reset) | `resume-across-lease-reset`, `resume-reusing-run` | + `test-digests-unavailable` |

- **Unchanged:**
  - every other lend leg (L0, L1, N0, N1, N5: no resume);
  - the legs that throw by design (RN1d, RN2, RN3, RN4: refused before the run);
  - every other gate. Only lend resumes a run: `grep "resume:" itest/*.itest.ts` names lend alone, and `verify-agreement`
    only refuses a resumed run.
- **lend's own `assertCodes`** pins only `history-`, `resume-`, `snapshot-` and `carry-refused-renumbered` codes
  (`LEND_CODE`), so it is unchanged.
- **Prediction for the rerun:** these five legs show exactly the new sets; every per-mutant figure is unchanged; and
  `installed-apps-changed-during-run` is 0 in every gate log on every server (R687's measurement).
- **Any other difference is a BLOCK.**
