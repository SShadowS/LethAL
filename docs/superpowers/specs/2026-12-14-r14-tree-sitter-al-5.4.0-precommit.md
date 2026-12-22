# R14: tree-sitter-al 4.6.0 to 5.4.0, pre-commitment

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Written 2026-12-14, before the new parser was built here. Item: [R14](../../roadmap/R014.md).

## What changes upstream
- **One change reaches real code.** Since 5.0.0 a `case` statement's `else` (`case_else_branch`) is the last child of `case_body`. Before, it was a child of
  `case_statement`. A comment between the last branch and the `else` moves with it.
- Many `#if` shapes that gave a parse error now parse, and a few wrong trees are corrected. Upstream found none of these in its four corpora.

## Ruling on the identity scheme: it goes up by one
A mutant's key holds a hash of the tree below the mutated node, so a mutant that contains a `case` with an `else` gets a new key.

- **A key that moved does no harm.** A reader does not find it, and the mutant is scored again. A moved hash cannot equal an old one: 4.6.0 never puts a
  `case_else_branch` directly in a `case_body`. Twins move together and keep their numbers.
- **A file that had a parse error does.** Such a file is not refused today unless the error swallowed a member (`isUnreadFile`). When it parses, new sites appear. One of them can
  come before an existing twin and take its number, so the old key names another mutant although the source did not change. History and resume trust a key when the
  source hash is equal (R391, rule 1). Only the scheme tells them that the parser changed (R325).

Measured on this file (4.6.0 through the real pipeline; 5.4.0 with upstream's released WASM and the operators alone):

```al
Foo(A + 1,
#if V1
    A + 2);
#else
    A + 3);
#endif
X := A + 3;
```

Under 4.6.0 the first `A + 3` in `lethal.swap-additive` is the assignment's. Under 5.4.0 it is the call's argument, under the same key. A test pins this pair with the scheme.

## Predictions: old parser against new
The comparison runs `scripts/corpus-snapshot.ts diff` with the same LethAL code on both sides, before any other code change. The lists of keys that move were made with 4.6.0.

| Set | Projects | Mutants | Keys that move |
|---|---|---|---|
| fixtures | 39 | 3,070 | 1: `lethal.empty-block` on `ClassifyLevel` in `sandbox-data` |
| partner corpus A | 6 | 62,984 | 74, all `lethal.empty-block` |
| partner corpus B | 14 | 227,711 | 413, all `lethal.empty-block` |
| partner corpus C | 7 | 88,915 | 80, all `lethal.empty-block` |

List fingerprints (sha256): fixtures `6050d909ab9c`, partner corpus A `09a81b36c738`, B `c76e3e951ea3`, C `2f0bd7131053`.

Today's parser reads every file of these four sets without an error (139, 677, 1,773 and 814 files), so no file there can start to parse.

- **P1.** No site appears or disappears: the same file, operator, start and end.
- **P2.** Exactly the listed sites change key, and only in the hash.
- **P3.** No twin number and no kill tag changes. The hang-refused and skipped counts stay.
- **P4.** No file has a parse error that it did not have before.
- **P5.** The baselines `al-runner-v3.tables` and `tables` change in one key. Its verdict stays `killed` by `CaseArmsScoreByLevel`. No other baseline row changes in any gate.
- **P6.** BaseApp (BC.History), once at the end: the same rules. Its list is made with 4.6.0 before that run.

**Any other difference stops the work until it is explained.**

### Outcome, 2026-12-14 (master 4b86c01b8 against the pin commit d566deee7)
**P1 to P4 held on all four sets.** 568 keys moved and they are the listed ones: 1, 74, 80 and 413. No site appeared or disappeared. No twin number, kill tag, hang-refused count or
skipped count changed, and no file has a parse error. Every replacement text is the same too (382,680).

**The "Mutants" column counts too much.** It counts every generated change. When two operators make the same change at one place, only one is deployed and gets a key. The keys
compared are 3,026 (fixtures), 61,247 (partner corpus A), 86,389 (C) and 219,381 (B). The other 12,637 are all such duplicates.

**The scheme ruling stands.** The real 5.4.0 build repeats the example above through the whole pipeline: the first key now names the call's argument, and the assignment is twin 1.

## `#if` shapes that now parse
Each gets a test, and alc compiles what we emit, with the symbol set and not set:
1. A call whose `)` and `;` are inside each arm (`preproc_split_paren_close`).
2. A procedure whose access modifier is inside an `#if` (`preproc_conditional_modifier`). A procedure that is `local` in any arm must never be read as public.
3. An `#if` group in a parameter list (`preproc_conditional_parameters`).

What we do not handle is refused by name. Every new statement container gets a class in `tree-walks.ts`.

**Outcome, 2026-12-14: none of them is handled; all are refused by name.** A first sample of the three compiled, but the review's samples did not: a call of shape 1 gave AL0111 and
AL0620, and lost hang refusals. Two lists of forbidden shapes each missed one, so the rule was turned round: only shapes on a list of proven ones are mutated
(`PROVEN_SHAPES`, `PROVEN_STATEMENT_SHAPES`), and any other refuses its file (`unhandled-directive-shape`). An empty group after `asserterror` is refused with the rest. One file
(BC.History) that was mutated before is refused now. The comparison above was made before this; it is run again on the final code. The example for the scheme is now a `//` comment ended by a lone CR, because the file of the first
example is refused.

## Runs, in this order
The comparison, VERIFY, CI on both systems, BaseApp, the full v3 gate, `itest:tables`. Both baselines are re-recorded by their gate (R332), never edited. `itest:tables` publishes to a BC
server, so it waits for the user's yes.

**Missed here, added later the same day (R682):** the scheme went to 49, so all 17 gate baselines at 48 are re-recorded, not two: ten by the v3 gate, seven by BC gates (`bcdev`, its
`names`, `prune` and `wrapped` variants, `hang`, `harden`, `tables`). Expected: the scheme line in each, and in the two `tables` files also the one key of P5
(`61fdafd8…` to `e732ebbf…`). No verdict moves.

**Order changed the same day, by the orchestrator:** no BC gate runs before the merge, because the instrumented AL of all seven BC fixtures is byte-identical with the old and the new
parser. `itest:tables` is recorded after the merge, the other six when their gate next runs. The v3 gate and its ten baselines stay before it.
