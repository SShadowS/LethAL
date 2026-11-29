# PR-515 pre-commitment: the `cascade-existing-state` keep entry matches by its stable prefix (replaces the e05f17f89 pin)

lethal-bugs, 2026-11-29. Pushed BEFORE the code. It replaces `2026-11-29-pr515-e05f17f89-pin.md`: no per-build pin is
built (orchestrator ruling, after alrunner's answer).

## Why

- **#9572 (e05f17f89) rewords** the existing-state cascade refusal's closing note. alrunner will not keep the old
  wording: refusal texts are diagnostics.
- **Main's ending** is `(only a new NumberSequence.Insert is)`; e05f17f89's is `(only a new NumberSequence.Insert and
  the shapes of assumption runner-function-storage are)`.
- **The cost:** `V3_SERVE_SAFE_REFUSALS["cascade-existing-state"]` matches the whole text, so e05f17f89's row is unkept.
  Leg C gate-fails, and a serve run would restart its daemon after every such refusal.

## The rule (one entry changes; nothing else in the keep list)

The entry keeps a text when, in order:

1. it begins with the stable prefix, exactly as today: `NotRun: out-of-scope: an earlier test of this codeunit,
   <test>, changed <kind> that existed before it: what the rollback of TestIsolation = Function leaves of it is not
   measured`. `<test>` has no comma or line break. `<kind>` is one of today's three, unchanged:
   - `an isolated storage key or a number sequence`;
   - `number sequence '<name>'`;
   - `isolated storage key '<name>'`.
   A name is quoted and non-empty, with no quote or line break inside.
2. then one space and exactly ONE parenthesised note, with no parenthesis or line break inside, which ends the text.

The note is no longer matched word for word, so alrunner can reword it. The one bracket rule keeps today's
"appended text" close: a correct text followed by ` panic` still closes the daemon.

## What moves in the tests (`al-runner-serve-rule.test.ts`, R945's table)

- **Newly KEPT:**
  - #9572's text, e.g. `... is not measured (only a new NumberSequence.Insert and the shapes of assumption
    runner-function-storage are)`;
  - the two texts R1000 listed as "a kind with the other kind's tail": a number sequence with the storage note, and
    the reverse. They move from `closes` to `keeps`, because the note after the prefix is now free text. The kind is
    still matched in the prefix.
- **Still CLOSED:** every other close of this entry today:
  - an unquoted, empty or quote-holding name;
  - another kind (`a report`, `a table`);
  - no test name;
  - a comma inside the test name;
  - the measured text with ` panic` appended.
- **New closes:**
  - the same opening but another family after the prefix point (`... that existed before it: what BC does is not
    pinned`);
  - two notes;
  - a note with a parenthesis inside;
  - an unrelated refusal.
- **Overlap check (new test):** none of the entry's kept texts is matched by ANY other `V3_SERVE_SAFE_REFUSALS` entry.
  The neighbour `cascade` needs `... codeunit was refused while it ran (`, so it cannot match.
- **The backend's `isCascadeRefusal`** still reads both entries as today (a yes or no).

## No new DO kept-vs-fresh check

The family was found census-clean when it was first kept (R-989's kit: 20 refusals on one kept daemon, readers equal to
the control, fresh daemons equal, the pid unchanged, no panic text). The prefix rule changes which WORDINGS of the same
refusal match, not the family or what the refusal means. So no new kept-vs-fresh check on DO is needed.

## Expected readings (a difference is a BLOCK)

- **current e5176a9fd:** leg C byte-identical to dd228a11c's reading (`serve-keep-reasons` `diverged` with the same
  three moved rows; C_UsesSeq and C_UsesKey still `refusal`). The full v3 gate passes.
- **5325dfc68:** unchanged (PASS).
- **e05f17f89, private re-gate at the merged master:** PASS on all 26 legs, with no pin. `serve-keep-reasons` reads
  `diverged` with exactly current's three moved rows, and `cascade-existing-state: refusal` for both rows.

## Then

The Email area run on 5325dfc68 (already running) and on e05f17f89. Joined with BC, with counts only to alrunner.

## Amendment 1 (build review, before any gate): the note takes R612's SAFE_TAIL and refuses every line break

The review of the first build (be1867e5d) found that a free-text note skipped R612's rule: every free-text tail of a
keep entry takes `SAFE_TAIL`. That rule refuses `panic`, `timeout`, `timed out`, `exceeded`, `wall`, `deadline` and
`time limit`, in any case.

- **The hazard:** `... is not measured (timeout)` and a panicked note were kept, so a daemon could stay up after a
  timeout or a panic, and carry state.
- **Also:** a carriage return or a Unicode line break inside the note passed.
- **The rule, amended:** the note is `\(` + `SAFE_TAIL` + one or more characters that are not `(`, `)`, `\r`, `\n`,
  U+2028 or U+2029 + `\)`, ending the text.
- **New closes:** `(timeout)`; a `panicked at` note; a note holding a carriage return.
- Every keep and close listed above is unchanged. #9572's note and both of today's notes hold none of the unsafe
  words, so the expected readings are unchanged.
