# Pre-commitment: does today's test order hide four kills on `sandbox-prune`? (PR-863, R1412)

Written 2026-12-14, before any run. Nothing has been leased or published for it.

**Question.** On bcdev, today's default (the kill ledger) runs `P2Read` before `P1Stamp` for M0100 to M0103, and they survive. In the fixed order
(`--no-kill-ledger`: fewest covered members first, then the name) `P1Stamp` runs first. Are they then killed on BC?

**Runs.** `fixtures/sandbox-prune` with `fixtures/sandbox-prune-tests` on bc1, under one lease, one after the other, each with its own new results store:
1. **L:** `lethal run`, default order, no prune.
2. **F:** the same command with `--no-kill-ledger`.

Same LethAL commit, same published test app, selector ids 75149 / 75148 / 75147. `lethal doctor` before, between and after.

**Expected,** joined per mutant on file, line, operator, start and end:

| | L | F |
|---|---|---|
| killed / survived, of 115 | 63 / 52 | 67 / 48 |
| M0100, M0101, M0102, M0103 | survived | killed by `P2Read` at position 2 |
| the value in P2Read's error text (`Carry = ...`) | - | 9, 7, 7, 6 |
| M0106, M0107 | killed by `P2Read` at 1 | killed by `P2Read` at 2 |
| every other mutant | as in `bcdev.prune.baseline.json` | the same verdict, killing test and position as in L |

**Checks before the result is read.**
- L equals `bcdev.prune.baseline.json` on verdict and killing test for all 115. If not, the pair is not read.
- The stored test rows show `P2Read` before `P1Stamp` in L, and `P1Stamp` before `P2Read` in F, for M0100 to M0103.
- No error verdict in either run.

**Reading.**
- As expected: R1412 is a measured wrong verdict in today's default, on our own fixture.
- Anything else, also a fifth mutant that moves: stop and report. No second try before the cause is known.

**Void:** a server1 suspend, a BC restart, a 408 or a lost answer during either run. Both runs are then repeated.

**Not shown by this check:** how often this happens on a real app, and the cost of the fixed order.
