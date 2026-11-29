# PR-524: events and binding, interfaces and collections, as two generated BC differentials, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code. Method: PR-523's (`scripts/refusal-family.ts`), invented AL, one test
codeunit per cell, each answer deterministic text. Runs: al-runner `current`, and BC 28.4 on one leased gate server
(bc1-bc3, master's LethAL Control 1.0.0.32): doctor, app id free, published, run, uninstalled with data, unpublished,
read back empty, doctor, released healthy.

## PR-523's lesson, built in
- **Contrast pairs.** Each family declares, per group, at least one pair of cells that differ only in their input and
  whose answers MUST differ (`contrast`). The run (al-runner) and the join (BC) report every pair whose two answers are
  equal as `VACUOUS: <a> = <b>`, and a vacuous pair is never counted as a measurement. A test pins that every group has a
  pair.
- **The Opus review runs on the built cells BEFORE any BC run**, so the run that counts is the reviewed one.
- No answer compares a whole serialized text where only values matter (R1260's lesson).

## Checked first (open al-runner issues, searched 2026-11-29)
#9287, #8770, #8258, #8277, #8581, #9609 (events); #9619 (interfaces); #8173, #8086 (List/Dictionary); #7987, #9484,
#8041, #8262, #9197 (Variant). A cell landing in one of them is "known", never re-filed.

## Family `events-binding`
Groups and their cells:
- **raise:** integration and business events raised from code, with and without a subscriber;
- **table triggers:** OnBefore/OnAfter Insert, Modify, Delete, Validate subscribers on a real and a temporary record,
  `Insert(true)` against `Insert(false)` (RunTrigger), and their order relative to the table trigger itself;
- **order:** several subscribers to one event (the set that ran, sorted unless BC fixes the order);
- **manual binding:** EventSubscriberInstance = Manual; BindSubscription, a second Bind, UnbindSubscription of an
  unbound instance, the bound instance's state read after the event, the binding ending with the variable's scope;
- **errors:** a subscriber that errors, inside and outside a TryFunction; an `Isolated = true` event with an erroring
  subscriber (does the raiser continue; is the subscriber's write rolled back);
- **IsHandled and var parameters:** a subscriber setting IsHandled, and one changing a var parameter;
- **SingleInstance:** a SingleInstance subscriber's state across two raises.

## Family `interfaces-collections`
- **interfaces:** an interface implemented by two codeunits; by extensible enum values with DefaultImplementation and
  UnknownValueImplementation (an ordinal no value names); an interface variable never assigned; `is` and `as`;
- **List of [T]:** Get out of range, IndexOf, Contains, GetRange, Remove during a loop, Insert, Set, value semantics on
  assignment and on passing by value against var, List of [Interface];
- **Dictionary of [K, V]:** Get on a missing key, Add of a duplicate, Remove, ContainsKey, Keys and Values order,
  value semantics, nested Dictionary of [K, List of [T]];
- **Variant:** holding an interface, a List, a Dictionary, a record and a codeunit, and its Is* answers.

## Expected results, and what is filed
- No count is predicted; the tally is the result. Filed upstream (standing yes: bug issues only, one shape, an invented
  repro, a duplicate search first; kraken told the number): one issue per class that differs in a way an AL test can
  observe and no open issue covers. Not filed: server-language error text, Linux-BC culture answers (R1210), runner
  rendering, VACUOUS pairs.
- A new R item with the tally (cells, equal, differ by class, refused, vacuous, filed, known).

## Proof
Tests in `refusal-family.test.ts` as PR-523's (place and ids, distinct cells, no real-table DeleteAll, distinct key
ranges, Format checks, support ids in range, contrast pairs present per group), planted-copy red checks, pinned app
hashes; alc 0 errors; the Opus review; VERIFY; CI.
