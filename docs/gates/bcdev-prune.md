# itest:bcdev-prune

`LETHAL_ITEST_BCDEV_PRUNE=1 bun run itest:bcdev-prune` runs the bcdev reach prune (`LETHAL_BC_REACH_PRUNE`, PR-671)
on `fixtures/sandbox-prune` with `fixtures/sandbox-prune-tests`, on `itest:bcdev`'s connection: the config in
`fixtures/sandbox-app/` that `LETHAL_ITEST_CONFIG` names (`CONNECTION_DIR` in the itest; see [servers.md](servers.md)).
It passes the fixture's own selector ids, 75149 / 75148 / 75147, inside the target's id range (the default 79199
would be refused by alc, AL0297). Spec: `docs/superpowers/specs/2026-12-05-pr671-bcdev-prune-acting.md` §6.
Pre-commitment (hand-derived, committed before any run): `docs/superpowers/specs/2026-12-06-pr671-step5-bcdev-prune-precommit.md`
(master aa1bcd0a3, then its §6 amendments after an al-runner-v3 cross-check and an Opus review).

**Proven on `bc1` only** (2026-12-06): recorded by R332's procedure, then confirmed by a passing re-run on fc1d03d7f
(servers.md's proof table holds the logs). Prove it on another server before running it there.

## The legs

Five fresh sessions, each with its own scratch results store, in this order:

- **REF**: `plan`, the planned layout with no replay and no drop. Equal to the hand table per mutant; this leg's rows
  are the frozen baseline.
- **SEED**: `shadow` with the double replay, seeding a scratch evidence store and its per-file qualification. It stores
  only with at least 50 kept tier-speed readings and at most 5% lost to the suspend log (PR-847; it gave 100 readings on
  `bc1`). A `replay-evidence-not-stored` warning fails the gate and names the reason: read it before calling it a regression.
- **ON** (audit share N = 10), **ON-AUDIT** (N = 5), **ON-MIN** (N = 100): `on`, each from its own copy of SEED's
  evidence store.

Each `on` leg must equal REF on verdict, killing test, cause and kill position for every mutant (criterion 1), drop
no kill (criterion 2: its population is the mutants M0099 to M0103, read from each row's `decisionC`/`droppedC`, never from
`prunedTests`), and match the table's decision, stop and audit per mutant. Every check is on the full site key, and
every population must be non-empty. Unit pins: `packages/runner/tests/pr671-prune-fixture.test.ts`.

## The tests app (condition 1)

LethAL publishes the instrumented target on every run, but the tests app is the user's own publish (R56), and R56's
`StaleTestAppError` refuses only a tests app MISSING a test. So each leg also refuses, by name, a run whose proven
test-app identity (`appContentIdentity` of the published package, stable across a recompile of unchanged source) is
not the pinned hand build below (`assertPruneTestApp`).

The hand build (2026-12-06, `lethal/pr-671` 6200cc370):
- compiler: alc 18.1.43.24897 (AL extension 18.1.2842859, Linux), `alc` sha256
  `ec3884ab2c75036166112d057cf6b9216b9d712828d5b144f8398763492ae1d0`; no warnings;
- `LethAL Sandbox Prune` 1.0.0.0: sha256 `fba8ddd7aff38eebc4ca769605d35f8827208981d6abf40cfd53cfcc1b1c962f`,
  identity `package:c2:98b727f2d4ff11da92b456f4e7f582fa672ad454673c1e63b97bdc72f95465ea`;
- `LethAL Sandbox Prune Tests` 1.0.0.0: sha256 `aa9918298e3994ceef136a9d807ad4195de3ed5e94a2c12b5ed7d93feb2f4b14`,
  identity `package:c2:23954e953b4f71276504fc29f09e3c7986be44ad4deea0424eaee3378a2a90cc` (a second compile gave
  another sha256 and the same identity).

The pair is in no symbol tar yet (R1364), so the server needs it published by hand, once, over the dev endpoint: the
plain target first, then the tests app. A changed fixture needs a new build, a new pin and a new pre-commitment.
The pair is not on `bc1` now (taken away on 2026-12-29); how to publish it again stands in [servers.md](servers.md), "The Sandbox Prune pair".
The gate checks the tests app's pin only. A new build of the target can miss its pin without any change in the source (R1364).

## A failed run, replayed (R1370)

Each leg saves its report (`report.json`), its events (`events.ndjson`) and its gate warnings (`warnings.json`) beside
its store, then checks only what it saved. A run that fails keeps its scratch root and prints it. To run every check
again on that root, with no server, no baseline write and no receipt:

    LETHAL_ITEST_BCDEV_PRUNE_REPLAY=<root> bun run itest:bcdev-prune

A pass removes the root.

## Frozen figures

```json gate-figures
{
  "gate": "itest:bcdev-prune",
  "baselines": {
    "bcdev.prune.baseline.json": { "killed": 67, "survived": 48 }
  },
  "constants": {
    "PRUNE_FIGURES.mutants": 115,
    "PRUNE_FIGURES.decisions.e0": 27,
    "PRUNE_FIGURES.decisions.suffixC": 8,
    "PRUNE_FIGURES.legs.on.stopped": 27,
    "PRUNE_FIGURES.legs.onAudit.stopped": 25,
    "PRUNE_FIGURES.legs.onMin.stopped": 30,
    "PRUNE_FIGURES.testAppIdentity": "package:c2:23954e953b4f71276504fc29f09e3c7986be44ad4deea0424eaee3378a2a90cc"
  }
}
```

Recorded on `bc1`, 2026-12-16, in bcdev's fixed test order (R1412; record run 12:18:49 to 13:00:59Z, confirmed by a passing
re-run 13:00:59 to 13:43:53Z, baeee4572): REF read 67 killed and 48 survived over 115 mutants, equal per mutant to the hand
table, and every `on` leg read the same per mutant. Other lanes' tests and merges ran in the container beside both runs.
The legs' prune figures, all as pre-committed:

| leg | pruned tests | stopped | E0 | SUFFIX-C | walk audits | batch-end audits |
|---|---|---|---|---|---|---|
| ON (N = 10) | 33 | 27 | 27 | 8 | 3 | 1 (M0098) |
| ON-AUDIT (N = 5) | 31 | 25 | 27 | 8 | 5 | 0 |
| ON-MIN (N = 100) | 36 | 30 | 27 | 8 | 0 | 2 (M0015, M0098) |

**Confirmed on 2026-12-29 with R1527's longer key for stored replays** (c476e45b1, 12:36:11 to 13:17:39Z, PASS): no figure and no warning moved, as pre-committed. SEED is the only leg that stores replays, and it gave no `replay-reuse-off`.
What this gate does not show: that a stored replay is refused after an edit. Only unit tests show that (`pr653-replay-reuse.test.ts`, `pr653-reuse-walk.test.ts`).

**What moved against the first baseline (2026-12-06), all pre-committed:** M0100 to M0103 went from
survived to killed by `P2Read`. The kill ledger had run `P2Read` before `P1Stamp`, whose stored value makes it fail, so the four
kills were hidden (R1412). The file's `identityScheme` went from 48 to 49. The other 111 rows are the same. Each `on` leg stops
four walks fewer, because these four now end at their kill.

In the first recording, on 2026-12-06, four record attempts stopped before it, each on a gate-side misread of a real row, none in the prune (R1370).
