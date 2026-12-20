# PR-931 pre-commitment: PR-515 Amendment 2, a `; <clause>` ending for the number-sequence cascade-existing-state text

lethal-bugs, 2026-12-20 (R1481). Pushed BEFORE the code; lethal-code reads it first. It amends
`2026-11-29-pr515-cascade-existing-state-prefix.md` (PR-515, Amendment 1) and changes one entry:
`V3_SERVE_SAFE_REFUSALS["cascade-existing-state"]` (`packages/runner/src/al-runner-server.ts`).

## Why

- **Edge ea26b3cf3** (al-runner 3.0.0-alpha.17+edge.20261219) failed the v3 gate on leg C only (daily run 2026-12-20,
  `/work/tools/al-runner-v3/failed/edge-ea26b3cf3@3a26a567433e04c6723126c4c9ac5c660d424413/`). No verdict moved.
- **The cell `Codeunit50675.C_UsesSeq`** must refuse on every build, and edge still refuses it. Its text now ends with a
  clause after a semicolon instead of a parenthesised note:
  `NotRun: out-of-scope: an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed
  before it: what the rollback of TestIsolation = Function leaves of it is not measured; no cell has an OnRun that did
  more than read`
- Amendment 1's pattern needs ` (<note>)` at the end, so the text reads `unkept`, and leg C gate-fails. A serve run on
  that build would restart its daemon after every such refusal (the safe direction, but slow).
- **The other cell, `Codeunit50676.C_UsesKey`** (storage key), still has the old note on edge
  (`(only a new key's IsolatedStorage.Set and the shapes of assumption runner-function-storage are)`), and is kept.
- The gate's own serve-keep-clean check measured the daemon clean after the new text (`serve-keep-clean.json`, cell
  50675, `writes: full`).

## The rule (one entry changes; nothing else in the keep list)

The prefix is unchanged (rule 1 of PR-515). After `is not measured`, the text ends in ONE of:

- **(a) Amendment 1's note, unchanged:** a space, `(`, `SAFE_TAIL`, one or more characters that are not `(`, `)`,
  `\r`, `\n`, U+2028 or U+2029, then `)`. Any of the three kinds.
- **(b) NEW: one clause, only for the kind `number sequence '<name>'`:** `; ` (a semicolon and one space), then
  `SAFE_TAIL`, then one or more characters that are not `(`, `)`, `;`, `\r`, `\n`, U+2028 or U+2029. No
  `NotRun: out-of-scope:` may appear in the clause. The clause ends the text.

**Why (b) is narrower than (a):** the clause form is measured only for the number-sequence kind (C_UsesSeq, and the
measure below). R612's rule is that the keep list widens only by measurement. So:

- **An unseen wording stays refused, never kept:** the storage-key kind or the generic kind (`an isolated storage key
  or a number sequence`) with a `; ` clause; any other separator (`: `, ` - `, `. `, `;` with no space); two clauses;
  a note and then a clause, or a clause and then a note. Each closes the daemon (the row stays an honest `notRun`).
- **If C_UsesKey's text moves to a clause on a later edge,** leg C gate-fails as today. It needs its own measure and an
  amendment; nobody widens (b) to all kinds by hand.

## R1000's measure (before the code is merged; on edge ea26b3cf3's own binary)

- **The kit:** R-989's (`/coord/handoff/R-989/restart/`, R-955's driver `serve-refusals.ts`). Its driver hardcodes
  `current/al-runner`, so a copy under a new name, `/coord/handoff/PR-931/kit/serve-refusals-bin.ts`, takes the binary
  and sidecar paths as arguments. Nothing else in it changes, and its diff against the original is kept beside it.
- **Families:**
  - `I2` (codeunit 50969, number sequence created in OnRun);
  - `I` (codeunit 50968, key and sequence);
  - `A1` (codeunit 50943), the known-clean control.
- **The bar, per family, as R1000's:**
  - every one of the 47 requests refuses with one text;
  - 27 of 27 readers after a refusal equal the control;
  - 20 fresh-daemon rounds equal the kept daemon;
  - the pid is unchanged;
  - no panic text.
- **Recorded per family:** the exact refusal text, and which branch of the amended pattern keeps it, or that neither
  does. A text that neither branch keeps is reported, not added.
- **ALRUNNER_SEED=1, one heavy slot, cores 8-15.** The measure is untimed, so a suspend does not void it. It is run
  again only if a run is cut.

## What moves in the tests (`al-runner-serve-rule.test.ts`, R945's table)

- **Newly KEPT:**
  - edge's exact C_UsesSeq text;
  - the same clause on a GUID-named sequence;
  - the I2 text the measure records, if branch (b) keeps it.
- **New CLOSES:**
  - the storage-key kind with the same clause;
  - the generic kind with the same clause;
  - `; timeout`;
  - `; panicked at ...`;
  - `; a; b` (two clauses);
  - `(note); clause`;
  - a clause holding `(`;
  - a clause holding a carriage return;
  - `;` with no space;
  - `; ` with nothing after it;
  - a clause holding `NotRun: out-of-scope:`.
- **Unchanged:** every keep and close in the table today.
- **The overlap test** (each kept text is kept by this entry alone) covers the new keeps.

## Red checks (each reverted alone, the named test red, then restored)

1. **Drop branch (b):** edge's text, kept, goes red.
2. **Drop `SAFE_TAIL` from (b):** the `; timeout` close goes red.
3. **Let (b) take every kind:** the storage-key clause close goes red.
4. **Allow `;` inside the clause:** the two-clause close goes red.

## Expected readings (a difference is a BLOCK)

- **current edge-c45721d7d, v3 gate at the merged master:** PASS. Leg C is byte-identical to the 2026-12-20 re-gate at
  3a26a5674 (masked):
  - `serve-keep-reasons = diverged`, with the same six MOVED rows;
  - `cascade-existing-state: refusal` for both cells.
- **edge ea26b3cf3, re-gated by `al-runner-v3-update.ts` at the merged master:** PASS on every leg.
  - `serve-keep-reasons = diverged`, with exactly current's six MOVED rows;
  - `cascade-existing-state: refusal` for both cells;
  - no `unkept`.
  The script then moves `current` itself. Nobody moves it by hand.

## What fails the amendment

- **Any family NOT CLEAN in the measure** (a reader that differs, fresh not equal to kept, a pid change, panic text).
  Then (b) is not added, and the text goes upstream as a state difference under the owner's rule, with a draft to
  kraken first.
- **A one-shot text that differs from the serve text** for the same family.
- **Any expected reading above that differs.**

## Follow-ups (in PR-931's result, not in this change)

- **PR-75's BaseApp x Tests-Fixed Asset baseline re-run:** edge ea26b3cf3 flipped `u8194-request-page-queryclose` to
  BC.
- **#8194:** a note in the ledger only. Any upstream reply goes to kraken first, as a draft.

## Amendment 1 (lethal-code's read, 2026-12-20; no rule change)

- **A panic word late in the clause already closes.** `SAFE_TAIL` (al-runner-server.ts L846) is a negative lookahead
  over the whole rest of the text, `(?!.*(?:panic|timeout|timed out|exceeded|wall|deadline|time limit))`, any case.
  Measured on today's (a): a note holding `thread 'main' panicked at src/x.rs` late in it is refused, and so is `wall`
  after other words. (b) takes the same `SAFE_TAIL`, so the same holds for it.
- **One new CLOSE pins that reach:** `; no cell has an OnRun that did more than read thread 'main' panicked at src/x.rs`
  (one line). Red check 2 (drop `SAFE_TAIL` from (b)) also turns it red.
- **Anchors:** every entry is anchored at both ends (`^…$`, L848-849), so "the clause ends the text" is the regex's.
- **Line breaks:** (b)'s excluded set is the same as (a)'s: `\r`, `\n`, U+2028, U+2029. U+0085 (NEL), `\v` and `\f`
  are not excluded in either branch. Measured on (a): a note holding a NEL is kept today. Keeping the two branches
  alike is the rule here; narrowing both is a separate question.
