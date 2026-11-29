# PR-530: how the test framework decides pass or fail, as a generated BC differential, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code. Method: as PR-529 (`scripts/refusal-family.ts`). Invented AL, one test
codeunit per cell, contrast pairs per group (VACUOUS and REFUSED pairs reported apart), the Opus review BEFORE the BC
run, and BC results through `refusal-family.ts --bc-tsv`. Runs: al-runner `current`, and BC 28.4 on one leased gate
server (bc1-bc3): doctor, id free, published, run, uninstalled with data, unpublished, read back empty, doctor,
released healthy.

## Why this family differs from the earlier ones
Earlier families measured what AL computes and carried the answer out through `Error('V:[...]')`. Here the answer IS
the test's outcome: whether the framework calls the test passed or failed, and with which message. That is the input
to a LethAL verdict (a mutant is killed when a test that passed now fails). So many cells end without a `V:` value, and
some are meant to pass.

**Where BC's answer comes from.** The BC side runs the codeunits through the dev endpoint's test run (bcdev), one
whole codeunit at a time, as al-runner does. LethAL's own BC path (the control app) runs ONE method per `Codeunit.Run`
under the stock runner. So a cell whose answer is a single test's outcome applies to both paths. A cell whose answer
depends on what an EARLIER test in the same codeunit left behind (globals, rows, the last error) applies to
whole-codeunit runs only. The report names those cells.

## The generator changes (and nothing else moves)
- A cell may carry **attributes** on its test (`[TransactionModel(...)]`, `[ErrorBehavior(...)]`). A reader cell's
  second test may carry its own attributes.
- A cell may carry **codeunit globals**, an **OnRun** body, and **helper procedures** that are not bound as handlers.
- In a two-test cell, **handlers are bound to the first test only** unless the second test names its own. No existing
  reader cell binds a handler, so no emitted app changes.
- **Join classes.** Today a pass on one side against a failure without a `V:` value on the other is classed
  "different error text". That is wrong: it flips a verdict. A new class, **"pass vs fail"**, takes every row whose
  two outcomes differ, before the other classes are tried.
- If BC reports a codeunit-level failure with no method rows (for example when a test codeunit's OnRun errors), that
  failure becomes the answer of each of the codeunit's tests, and the row says so. It is never dropped.
- Proof that nothing else moves: every existing family's emitted app is byte-identical (the pinned hashes).

## Deduplicated (not re-measured)
- **no-client:** basic Confirm, Message, StrMenu, Page, Report, Notification and Hyperlink handlers.
- **errors-temp and errors-temp-2:**
  - TryFunction and GetLastError* (text, code, call stack, ClearLastError);
  - asserterror on no error, its text and code, and its rollback (inside, before, after a Commit, temporary rows);
  - ErrorInfo fields;
  - Collect inside helper procedures (AndClear, AndKeep, ThenPlain, KeepGoing, Outside, NoneYet, Nested, GetClear,
    TryInScope, Run).
- **transactions:**
  - Commit against asserterror, read by a second test under the default TransactionModel;
  - Codeunit.Run nesting;
  - locks and isolation.

## Family `test-framework` (new cells only)
- **UI handlers:**
  - a bound handler that is never used;
  - a UI call with no handler bound (Message, Confirm, StrMenu);
  - two handlers of the same kind bound, and the same handler named twice (only where alc accepts them);
  - a handler that raises an error, outside and inside asserterror;
  - a handler used twice;
  - a handler whose UI call sits inside asserterror;
  - a ConfirmHandler's reply read back.
- **TransactionModel**, in two-test cells where the second test reads the first test's key range:
  - AutoCommit, AutoRollback and None, each with a write and no Commit;
  - AutoRollback with a Commit (an error expected);
  - AutoCommit with a write and then asserterror;
  - the default (no attribute) as the control.
- **asserterror edge cases:**
  - nested asserterror;
  - asserterror around `Error('')`, and `Error('')` with no asserterror;
  - asserterror around an Assert failure;
  - asserterror around a UI call with no handler;
  - asserterror around `Codeunit.Run` whose result is used;
  - the last error after a later statement that succeeds.
- **GetLastError\*:**
  - whether the last error survives into the next test of the codeunit;
  - the code and the text of an Assert failure;
  - the text after `Error(ErrorInfo)` caught by asserterror in a handler.
- **Collectible errors on the test itself:**
  - `[ErrorBehavior(ErrorBehavior::Collect)]` on a `[Test]` method that collects an error and ends (does the test
    fail?);
  - the same after ClearCollectedErrors;
  - the same with a non-collectible error;
  - a collectible error with no Collect scope;
  - asserterror around a Collect-scoped procedure that ends with collected errors.
- **Test codeunit globals and init order:**
  - a global set in the first test and read in the second;
  - OnRun setting a global that a test reads;
  - an OnRun that errors (what each test reports);
  - an "is initialized" global;
  - a global temporary record across tests.
- **Assert against Error** (Microsoft's Library Assert, a dependency of the app):
  - AreEqual's failure text;
  - AreEqual across types (Integer against Decimal, Code against Text, a case difference, Option against Integer);
  - AreNotEqual, IsTrue, IsFalse and Fail;
  - ExpectedError with the exact text, a part of it, and a different text;
  - ExpectedErrorCode;
  - RecordIsEmpty and RecordCount;
  - an Assert failure against `Error()` with the same text.
- **Contrast pairs** in each group, for example: handler used against unused, AutoCommit against AutoRollback,
  ExpectedError's match against its mismatch.

## Expected results, and what is filed
No count is predicted. Each differing cell is reported as one of three kinds:
- **flips:** the outcomes differ (pass against fail). This changes a LethAL verdict.
- **value:** both fail with a `V:` value, and the values differ. A test that asserts on that value would flip.
- **text only:** both fail, and only the message differs. A verdict cannot flip on this; only a report's text changes.

**Filed upstream** (standing yes: bug issues only, one shape, an invented repro, a duplicate search first; kraken
told): one issue per class of "flips" or "value" difference that an AL test can observe and no open issue covers. A
shape that a closed issue's open item covers goes to that thread as data, through kraken. **Not filed:** text-only
differences that no test can observe, server-language text, Linux-BC culture answers, runner rendering, VACUOUS or
REFUSED pairs. A new R item records the tally.

## Proof
- Tests as PR-529's: place and ids, distinct cells, key ranges, Format checks, support ids in range, contract shapes,
  contrast pairs per group, the Run and Try rules, ClearLastError first.
- New tests for the generator changes: attributes, globals, OnRun, helpers, handler binding per test, the
  "pass vs fail" class, and a codeunit-level BC failure.
- Every existing family's pinned app hash is unchanged.
- Planted-copy red checks and red checks for each generator change.
- alc reports 0 errors; the review runs before BC; VERIFY; CI.
