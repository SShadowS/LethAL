# R1273 carrier probe (PR-538)

Invented apps that measure which session state crosses the methods of one batched `RunMutantMany` op.

- `target/` ("LethAL R1273 Carrier Target", ids 91772-91789): seven inert `Touch` procedures (the only mutation
  sites) and the code under test for each carrier.
- `tests/` ("LethAL R1273 Carrier Tests", ids 91790-91799): one codeunit per carrier, `A_Write` (leaves the carrier,
  passes) and `B_Read` (fails `CARRIED Ck ...` only if the carrier reached it).

Run (under a lease; publish the plain target, then the tests app, first):

```
bun packages/runner/src/cli.ts run --backend bcdev --project scripts/r1273-carrier-probe/target \
  --tests scripts/r1273-carrier-probe/tests --config fixtures/sandbox-app/lethal.config.bcN.json \
  --selector-id 91789 --control-id 91788 --table-id 91787 --ci-session-kind headless \
  --only src/Touch.Codeunit.al --no-kill-ledger --stop-hung-sessions --db <scratch>/store.sqlite --out <scratch>/report.json
```

Read the store's `test_results` (`op_kind`, `session_id`, `failure_message`): baseline rows are "alone" (one session
each), `op_kind = many` rows are "batched" (one session per op).

**Measured on bc1, BC 28.4 W1, 2026-11-30 (two runs):** batched, C2 (binding held by a SingleInstance codeunit), C4
(SingleInstance global) and C5 (`GlobalLanguage`) carry; C1 (local binding), C3 (Commit), C6 (`WorkDate`) and C7
(number sequence) do not. Alone, nothing carries. al-runner `test` carries C2, C4, C5 and C6; `method` carries nothing.
Pre-commitment: `docs/superpowers/specs/2026-11-30-pr538-r1273-batch-carriers.md`.
