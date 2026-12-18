# R1255 dependency ClearAll probe (PR-546)

Invented apps that measure al-runner's SingleInstance `ClearAll` arm when it is reached THROUGH A DEPENDENCY: a library
codeunit keeps a handler the caller supplies, then calls `ClearAll` on itself. System Application's Rest Client has this
shape. The caller's handler holds a global of a SingleInstance codeunit, as every codeunit LethAL instruments holds its
SingleInstance `Mutation Selector`.

- `lib/` ("PZD Client Library", ids 91800-91809): the interface `PZD Handler` and the client `PZD Client`.
- `tests/` ("PZD Client Tests", ids 91810-91819, depends on the library): `PZD Single` (SingleInstance), the handler
  `PZD Test Handler`, and two tests that report what they read through `Error('MEASURED ...')` (both "fail" by design).

**Measured 2026-11-30:**
- **BC 28.4, bc1, one session, in this order:**
  - `ClearAllOfAClientHoldingTheCallersHandler`: `handler sent=0 single=2 client calls=0`. The library's ClearAll
    resets the caller's handler instance in place, and the SingleInstance global keeps its state.
  - `ControlWithoutClearAll`: `handler sent=2 single=4 client calls=2`.
- **al-runner main 652f16918:** refuses the first test ("ClearAll of a global interface variable whose codeunit
  instance another variable shares, in a shape the corpus does not pin"), and the second cascades.
- **Upstream:** posted as data on al-runner #9657.
- **Why:** in a partner project's c7 run, this arm cost 6 tests and 3 kills (R1255).

Run on al-runner: `al-runner test lib tests --package-cache <MS symbols> --bc-version 28.0.46665.47126 --no-download`.
On BC: publish `lib`, then `tests`, and run codeunit 91812; uninstall with data and unpublish afterwards (tests first).
