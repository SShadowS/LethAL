# Pre-commitment: a fixed test order as bcdev's default (PR-863, R1412)

Written 2026-12-14, before any gate or real app has run with the new default.

**The change.** On bcdev every mutant's covering tests run in one fixed order: fewest covered members first, then the name. Until now the kill ledger (R197)
put a procedure's earlier killers first. `--kill-ledger` brings that order back, with the caveat `kill-ledger-on`. `--no-kill-ledger` is the default, and is still accepted.
al-runner v3 and the client mode do not change.

**Why.** On BC the ledger's order reported four killable mutants of `fixtures/sandbox-prune` as `survived` (bc1, 2026-12-14, all 115 rows as pre-committed).

**What it does not promise.** The fixed order is not the order in which a codeunit declares its tests, which CI runs (R1235). A kill that needs that order can
still be missed. A kill that rests on the ledger's own order becomes `survived`.

## The gates

Any difference not in this table is a BLOCK. The gate pages and `gate-expected.ts` keep their old figures until the gate itself has run (R177, R332).

| gate | expected change |
|---|---|
| `itest:bcdev-prune` | M0100 to M0103 `survived` to `killed` by `P2Read` at position 2: 63 / 52 becomes 67 / 48. M0106 and M0107 move from position 1 to 2. `warmKills` 1 to 7. Stopped calls, ON / ON-AUDIT / ON-MIN: 31 / 29 / 34 becomes 27 / 25 / 30. Criterion 2's population: M0099 becomes M0099 to M0103. Audits as pinned |
| `itest:tables` | No verdict and no killing test changes. `warmKills` 17 to 25, `groupedCalls` 459 to 475. Pinned positions: M0197 4 to 3; M0192, M0187, M0005, M0009 stay. Other moves: M0006 1 to 3, M0193 3 to 5, M0198 4 to 3, M0203 1 to 3, M0223 2 to 1, M0295 to M0298 1 to 2, M0414 1 to 2, M0416 and M0417 1 to 3 |
| `itest:hang`, ON leg | Line 147 `return-value` moves from position 1 to 2; `warmKills` 4 to 5; two more grouped calls. Nothing else, also not in the SINGLE leg |
| `itest:bcdev-wrapped` | No verdict and no killing test changes. M0072 and M0086 (numbering of the 98 rows) move from position 1 to 2 |
| `itest:chunked` | No figure changes: it runs with the ledger on. Its two warning sets gain `kill-ledger-on` |
| `bcdev`, `bcdev-names`, `envtool`, `harden`, `lend`, `test-app-publish`, `verify` | None: every scored mutant has one covering test, or its procedure has one |
| `itest:agreement` (`verify-agreement.itest.ts`) | None in what it asserts. `lethal verify` now uses the fixed order too. In step 4 a procedure has two covering tests, but the fixture keeps no state in the session, its record tests clear their rows first, and only the killers of S1 to S4 are asserted: each has one possible killer |
| `itest:verify-scale` | None: it compares verdicts only, and the fixture keeps no state in the session |
| al-runner v3 | None |

Codes in this table are those of the stored runs the scan read. A gate joins on the full site key, never on the code alone.

## The pair on a real app (R1403's condition; no merge before it is read)

E-Documents of one real app, the two files and the excluded test of PR-613 (173 scored mutants). Arms: L with the kill ledger, F with the fixed order. Order L, F, F, L on one
leased Linux BC, same LethAL commit, same app build, no prune. The first L arm runs alone, and its real time goes to the orchestrator before the other three.

**Void:** a run that overlaps a suspend of server1, a restart of BC, a 408 or a lost answer. All four runs must fall between the same two restarts.

**Verdicts first,** per mutant on the full site key:
- A mutant with one verdict in both L runs and another in both F runs is a moved verdict. Each one is explained before anything else, by the order of its tests in the two arms.
- Survived in L, killed in F, through state that an earlier test of the same codeunit left: this is R1412, and a reason for the change.
- Killed in L, survived in F: a kill that rested on the ledger's own order. The cause is named per mutant. **One or more stops the merge until the orchestrator has ruled on it.**
- **A moved verdict that neither rule names stops the change.**
- A mutant that differs inside one arm is unstable. It is listed, and left out of the cost.

**Then the cost:** test time of the walk that decided the verdict, F / L, each arm's two runs added.
- The replay expects 0.80 to 0.93. **Above 1.10 stops the change.** Between 0.93 and 1.10, or below 0.80, the replay was off: reported with the cause looked for, and the
  orchestrator decides.
- If the two L runs differ by more than 10%, the cost is not read.

These limits are lane code's, set after the replay was known and before any of the four runs.
