# Pre-commitment: identity scheme 50 in the ten v3 baselines (PR-963, R1500 and R1501)

Written 2026-12-22, before any gate ran on the branch.

**The change.** `swap-rec-xrec` refuses the type part of `Rec.Status::Open`. `toggle-blank-temporal` is hang-refused in a loop's exit. `IDENTITY_SCHEME` goes from
49 to 50.

**Fixture mutants that go away: none, on every gate.** The generated sets of master b5ad3dda3 and of the branch were compared per mutant, by file, operator, span,
identity tuple and ordinal:
- all 44 AL projects under `fixtures`, `examples` and `extensions` (6,522 mutants): identical. The BC gates' targets are among them;
- the 205 AL projects under `scripts` and `packages`: identical. 21 of them have nothing to mutate, on both sides;
- the partner project's checkout of legs D1 and D1c: four `swap-rec-xrec` mutants of one page go away. Neither leg mutates that page.

The comparison is not blind: on an invented table with both shapes it shows both kinds of mutant going away, and the ordinals behind them moving.

## What may change

| file | expected change |
|---|---|
| `al-runner-v3.` `carry`, `layout`, `multiobject`, `recheck`, `shaped`, `symbols-lethala`, `symbols-lethalb`, `tables`, `tailcut`, `wrapped` (`.baseline.json`) | one line each: `"identityScheme": 49` becomes `50` |
| `fixtures/sandbox-harden/lethal.equivalent.json` (the committed mark of `itest:harden`) | its scheme line, 49 to 50; the key stays |
| every BC baseline | none. `tables` and `bcdev.prune` join `LAGGING_SCHEME` |
| any figure, warning set, verdict, killing test, key or text hash | none |

**Any other changed line is a BLOCK:** stop, and tell the orchestrator.

**The runs.** The record run is on `current` (edge-ea26b3cf3) and exits 3. Then the full v3 gate, with leg T and the D legs, runs without the record setting on the
commit that holds the ten files, and must pass.
