# Pre-commitment: GH-06, tree-sitter-al 4.3.0 against the AL compiler parser

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Written and committed BEFORE the positive controls and the reference-corpus runs. Nothing above
"Measured" is edited after. Plan: docs/superpowers/plans/2026-09-27-GH-06-tree-sitter-vs-compiler-ast.md.
Issue: GitHub #6.

## Instrument
scripts/probe-grammar-crosscheck.ts at commit ab2d2fc, grammar vendored 4.3.0, compiler
parser as printed (v18.0.41.45789 at drafting), alc bin as printed.

## Scope of every claim below
Agreement or "no blind spot" means: none in the six audited families (comparison, additive,
multiplicative, logical, unary, call) and the two context probes (call and assignment in statement
position), on COMPARABLE files. Literals, `in`, `as`/`is`, the conditional expression, member
access and array index are not audited. A corpus where no file is comparable is INCONCLUSIVE.

## Positive controls (must pass before any corpus result is read)
| grammar | file | predicted |
| --- | --- | --- |
| v3.2.1 (checked-in wasm at tag) | al-kind-mapping-linkprobe.al | control A: comparable 1; kinds onlyTreeSitter.UNEXPLAINED = comparison_expression [218,247] and call_expression [235,247] (as measured by 84b2194); nothing else; verdict disagree. |
| v4.0.1 (checked-in wasm at tag) | al-kind-mapping-continue.al | control B: comparable 1; kinds onlyCompiler.UNEXPLAINED = call_expression [89,104]; call-probe onlyCompiler.UNEXPLAINED at [89]; nothing else. |
| vendored 4.3.0 | both files | agree, exit 0. |

Control rule, applied mechanically:
- v3.2.1 reads linkprobe cleanly AND matches its row: control A PROVEN.
- linkprobe is unhealthy under v3.2.1 (verdict inconclusive): control A is unusable, and control B
  matching its row ALONE suffices. v3.2.1 is NOT rebuilt.
- v3.2.1 reads linkprobe cleanly but does NOT match its row: control A FAILED. STOP and find why.
- If NEITHER control produces its expected delta: STOP and report the check UNPROVEN. No corpus
  result is read or published.
- Both 4.3.0 rows must be agree, exit 0, in every case.

## Corpus (identity is the hash, printed first by the harness)
| path | files expected |
| --- | ---: |
| fixtures/ | 68 |
| partner project A's Cloud app (reference corpus; a second checkout is the SAME hash, not run) | 417 |
| partner project B's Cloud app | 475 |
| U:/Git/BusinessCentral.Sentinel | 67 |
| U:/Git/BC.History/BusinessFoundation | 104 |
| U:/Git/BC.History/System Application | 1718 |
| U:/Git/BC.History/BaseApp | 9620 |
A hash differing from docs/measurements/README.md for the first three is recorded, not a stop.
(BC.History counts are taken with `bun scripts/corpus-fingerprint.ts <dir>`, which reads no parse
output and is allowed before this commit.)

## Comparison unit
Kinds: per file, the multiset of (kind, start, end) over the six audited tree-sitter kinds, after
mapping compiler kinds through al-kind-mapping.ts. Context: per probe, the multiset of
(file, start) of statement-position sites; per-file and per-corpus totals are summaries only.
Health: tree-sitter ERROR and MISSING nodes, compiler diagnostics of severity Error.

## Rules (decided now, not after reading the output)
- R1 Comparable files: a file where EITHER parser reports an error is removed from BOTH site lists
  before diffing. It is listed under parse health. The comparable count is reported per corpus.
- R2 Directive: a delta inside a tree-sitter preproc_conditional* span is R214, counted, not a
  finding. A span guards itself only, never the rest of its file.
- R3 asserterror: a compiler-only context delta at the start of a tree-sitter node of the probe's
  kind whose parent is asserterror_statement is R216. Matched by position, never by count.
- R4 Unmapped kinds: an unruled compiler *Expression kind makes the verdict unruled-mapping
  (exit 3), never agree. It is a MAPPING gap, ruled in al-kind-mapping.ts with a reason, never a
  grammar finding. The corpus is re-run after a ruling.
- R5 Verdict: agree only when comparable files > 0, no delta in any bucket, and no unruled kind.
  Unhealthy files are warnings and never change it.
Everything else is UNEXPLAINED and is triaged.

## Triage
Group unexplained deltas into CLUSTERS by (direction, kinds or probe, construct). The construct is
named by reading the source locally and is written up ONLY as a hand-written minimal AL file that
reproduces the same delta on both parsers. A position-verified corpus cluster that will NOT minimise
is never dropped: it becomes an UNRESOLVED roadmap item carrying its positions (file, offsets,
kinds), its counts and a stated risk. Clusters over 20 sites: read a stride sample of 20, and
assign every site by a mechanical rule written down with the cluster.

## What earns a roadmap item (one item per cluster)
- OVER-CLAIM (tree-sitter only, kinds or context): at least ONE site in the cluster's hand-written
  reproduction survives the filtered planning pipeline (scripts/census-fixture-mutants.ts:
  targets, generate, validateSpec, isMutableSite, dedupe, carrier), matched to the reproduction's
  site by line AND exact before-text. A NEGATIVE match is not proof: every census line on that
  line is inspected and the reason each does not match is written down. An over-claim cluster
  that will not minimise is an UNRESOLVED item (see Triage) with risk "may deploy". Section correctness-risks. Nothing survives: findings doc
  only, plus an upstream grammar issue if the grammar mis-shapes the construct.
- BLIND SPOT (compiler only, kinds): at least ONE site inside a procedure or trigger body.
  Section product-gaps. Declarative-only: findings doc only.
- CONTEXT (compiler only, context): traced to a container not in SINGLE_STATEMENT_SLOTS. One item
  per container, linking R217. Section product-gaps.
- PARSE HEALTH: a construct that makes tree-sitter report ERROR or MISSING on a file the compiler
  parses without error. One item per construct. Section correctness-risks. (These files are
  excluded from the site diff by R1, so this channel is where their losses are counted.)
- Zero clusters is a valid result, recorded with the scope sentence above. It closes issue #6
  with no new item.

## Predictions
- Controls: as in the table.
- fixtures/: six kinds agree; the 9-position call-probe gap is 9 explained, 0 unexplained; predicted U = 0. If not, the fixture gap is the first triage item.
- BC.History parts: over-claims only under R2; the R215 and #20 to #23 shapes at ZERO.
- No reference corpus produces an over-claim that survives the filtered pipeline.

## Measured
(filled after the runs, below this line only)

Full write-up: `docs/measurements/2026-09-27-gh06-grammar-crosscheck.md`. Final runs at `b645a9b`.
Scope of every "agree" and "zero" below: the six audited families and two context probes, on
comparable files (12,467 of 12,469 listed).

| prediction | measured | held |
| --- | --- | --- |
| control A (v3.2.1, linkprobe): comparable 1; tree-sitter-only UNEXPLAINED `comparison_expression` [218,247] and `call_expression` [235,247]; nothing else; disagree | exactly that, exit 1 | yes, A PROVEN |
| control B (v4.0.1, continue): comparable 1; compiler-only UNEXPLAINED `call_expression` [89,104]; call probe compiler-only at 89; nothing else | exactly that, exit 1 | yes, B PROVEN |
| 4.3.0 on both control files: agree, exit 0 | agree, exit 0, both | yes |
| fixtures/: six kinds agree; call-probe gap 9 explained, 0 unexplained; U = 0 | exactly that (68 of 68 comparable) | yes |
| BC.History parts: over-claims only under R2 | BusinessFoundation 0 tree-sitter-only; System Application 1, guarded; BaseApp 34 tree-sitter-only UNEXPLAINED (C1b, `asserterror` before a call on an array element) | no, for BaseApp |
| BC.History parts: the R215 and #20 to #23 shapes at ZERO | none of the 261 unexplained records is one of those shapes | yes |
| No reference corpus produces an over-claim that survives the filtered pipeline | two survive: C1b (BaseApp, `void-method-call` on the split fragment) and C2 (partner project A, `remove-not` and `void-method-call` in an inactive `#if` arm) | no |

Rule outcomes: R4 fired once (BaseApp, `UnaryPlusExpression`); ruled in `f11a9fc`, then corrected to a
mapping in `b645a9b`, and all seven corpora re-run. R1 excluded two partner project B files (tree-sitter ERROR 6,
MISSING 0; the compiler parses both clean): cluster P1. No cluster was UNRESOLVED.

Recorded, not changed: R2 recognises only `preproc_conditional*` spans, and tree-sitter-al 4.x also
uses `preproc_split_*` and `preproc_fragmented_*` containers for directive code, so every corpus's
"guarded" counts are understated. Changing R2 after reading the output would edit the rule to fit
the data.

Instrument change during the runs: the compiler dump was streamed (`2d2ece1`) after the whole-BaseApp
run exhausted host memory. Accepted on byte-identical output against the `ab2d2fc` runs: 10 of 10
`--json` files, 8 of 8 `.txt` files.

Items: R283 (C1a), R284 (C1b), R285 (C2), R286 (C3), R216 widened (C4), R287 (C5 to C7), R288 (P1).

Run 002 (review r1, 2026-09-27), appended; nothing above changes:
- Instrument: the compiler dump's file records are now checked against the list by identity
  (`assertDumpCoversList`; a file whose compiler parse returns null keeps its record and is excluded
  as unhealthy through `parseErrorFiles`), and the duplicate context-key check now runs after the R1
  health filter, so an excluded file only warns, as R1/R5 require. All seven corpora re-run: every
  output byte-identical to run 001's, except `fixtures`' JSON, which differs only in the worktree's
  absolute path. No check threw, so no result above moves.
- The prediction row "no reference corpus produces an over-claim that survives the filtered
  pipeline" measured that the over-claims reach a PLANNED mutant (the census plants them). No run
  deployed or scored them; "survives" there is not a mutant verdict.
- C4 re-assessed: besides the LethAL slot gap (R216), tree-sitter-al 4.3.0 gives the `asserterror`
  body an expression rule where the compiler has a statement, which is why the assignment is
  `assignment_expression`. Drafted as upstream issue U3; recorded in R216 and the findings.
- R287 groups three containers (C5 to C7) in one item. That is an exception to "one item per
  container" above, allowed by the lane ruling because one fix closes all three.
