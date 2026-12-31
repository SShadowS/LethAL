# Pre-commitment: identity scheme 51 in the ten v3 baselines (PR-968, R1532, R1533 and R1534)

Written 2026-12-29, before any gate ran on the branch.

**The change.** The letter case of AL source no longer changes the mutants (R1532). `swap-rec-xrec` and `shift-integer` refuse shapes the
compiler rejects (R1533). `swap-rec-xrec` and `empty-block` refuse mutants that change nothing (R1534). `IDENTITY_SCHEME` goes from 50 to 51.

**Fixture mutants that go away or appear: none, on every gate.** The generated sets of master 59cc2b44e and of the branch were compared per
mutant, by file, operator, span, identity tuple and ordinal:

- the 245 AL projects under `fixtures`, `examples`, `extensions`, `scripts` and `packages`: identical. 21 of them have nothing to mutate, on
  both sides. The targets of all BC gates and of all v3 legs are among them;
- the partner project's checkout of legs D1 and D1c: one `swap-rec-xrec` mutant goes away, a `MaxStrLen` read (R1534). It is not in the file
  that the two legs mutate.

So no frozen leg loses a mutant, and none can be named here.

**Compared again on 2026-12-31,** still before any gate, because master had changed operator files and fixture comments: master 44fccd981 and
the branch with that master merged in. 251 projects, 22 of them with nothing to mutate on both sides: identical. The partner project's
checkout: the same one mutant goes away, and nothing else moves.

## What proves the change, since the gates cannot

No fixture has these shapes. A green gate shows only that nothing else moved. The proof is:

1. **The unit tests.** Each part of the fix was taken out alone, and a named test went red.
2. **The AL compiler** for R1533: each refused shape gives AL0166 or AL0369, and each shape that stays compiles.
3. **A probe on BC 28.4 W1** for R1534: `Names`, `Ordinals`, `FieldNo`, `FieldName`, `TableName`, `TableCaption` and `MaxStrLen` are equal on
   `Rec` and `xRec`; `FieldCaption` can differ, so it stays.
4. **One al-runner run over an invented app**, with master's code and with the branch's, predicted before it ran:
   - 7 mutants are gone: 4 survived on master, and 3 did not compile there;
   - 3 are new, and all are killed;
   - the other 20 have the same verdict and the same killing test.

## What may change

| file | expected change |
|---|---|
| `al-runner-v3.` `carry`, `layout`, `multiobject`, `recheck`, `shaped`, `symbols-lethala`, `symbols-lethalb`, `tables`, `tailcut`, `wrapped` (`.baseline.json`) | one line each: `"identityScheme": 50` becomes `51` |
| `fixtures/sandbox-harden/lethal.equivalent.json` (the committed mark of `itest:harden`) | its scheme line, 50 to 51; the key stays |
| every BC baseline | none; they stay in `LAGGING_SCHEME` |
| any figure, warning set, verdict, killing test, key or text hash | none |

**Any other changed line is a BLOCK:** stop, and tell the orchestrator.

**The runs.** The record run is on `current` and exits 3. Then the full v3 gate, with leg T and the D legs, runs without the record setting on
the commit that holds the ten files, and must pass.
