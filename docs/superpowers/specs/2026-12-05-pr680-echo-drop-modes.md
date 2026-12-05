# PR-680 design note and pre-commitment: the echo drop with the sidecar and with stop groups

Status: r4 (coord PR-680, lethal-code, claimed 2026-12-05), before the build. r4 follows the third spec-adversary pass
on r3 (B1, S1-S3, one minor); r3 followed the second pass on r2 (B1, S1-S3, three minors; answers at the end). r2 followed the first pass on r1 (S1-S5, M1-M4). Related: R1327,
PR-679 (`2026-12-05-pr679-echo-drop.md`, merged 210d9fc86), PR-442 (`2026-11-25-pr442-entry-no-cross-facts.md`),
PR-676 (`2026-12-05-pr676-sidecar-channel-fact.md`), PR-342 (`2026-11-22-pr342-stop-groups-fact.md`), PR-56
(`2026-11-16-pr56-keep-clean-classes-drift-guard.md`).

## Why
PR-679 drops a mutant request's group echoes only on the path leg C's `entry-no-cross-selector-cache` measured: plain
serve requests, no sidecar, no stop groups, no kept refusal on the daemon. It keeps them on three paths, each counted:
stop groups (`echoKeptStop`), a daemon holding a kept refusal (`echoKeptKeptRefusal`), a sidecar daemon
(`echoKeptSidecar`). Every DO run has the sidecar, so DO drops no echoes until a sidecar path is measured. R1327 step 3
waits for this.

## Scope (r3): the sidecar and stop groups; kept refusals stay as they are
- **Kept refusals are out of scope** (second review B1). After a kept refusal, the request that matters is the NEXT
  request on that daemon; measuring it needs one fact per refusal class, and DO's kept refusals are mostly `dotnet-*`.
  PR-679's `kept` fallback already re-sends with echoes any request with a kept refusal before its last entry. So a
  daemon holding any kept refusal keeps its next request's echoes, as PR-679 does today. A later PR may measure classes
  one by one.
- **What that leaves on DO (orchestrator's sizing question), measured on do1** (PR-658's full DO run at 77b37afaa,
  stopped for heat; `/coord/handoff/PR-658/do1/stderr.txt`, the session's serve-entries summary): mutant-phase requests
  727 prefetch + 2,579 live = 3,306; requests sent to a daemon that already held a kept refusal ("requestOne-armed
  requests") 417 = 125 + 111 + 181 over its three lanes, **12.6%**. So with the three keys reading `matches`, about
  87% of DO's mutant-phase requests may drop their echoes, and kept refusals keep them on the other 12.6%. That is a
  partial run (stopped), echoes on; step 3's A/B re-reads the share on its own run.
- **The question:** with the sidecar loaded, with stop groups, and with both, does every entry's selector read its own
  resource? The hash proves al-runner RECEIVED the resources; only a fact proves the selector READ them.

## Three keys, each a measured set (first review S2)
A request is on a set of paths, a subset of {`sidecar`, `stop`}. It drops its echoes only when its EXACT set has its own
key `matches`: `echo-drop:sidecar`, `echo-drop:stop`, `echo-drop:sidecar+stop`. The empty set is PR-679's
(`echo-drop-leg`). A missing key keeps that set's echoes.

## The probe
PR-442's layout in this PR's OWN copy (its own invented apps in a free id range the builder names; readers that always
fail with every value; PR-442's shared AL, `entryRequestBody` and `ENTRY_EXPECTED_ROWS` are NOT edited, so leg C does
not move): e1 whole codeunit with resource `MUT-A`, e2 cut through `A_Reader1` with `MUT-B`, in the three modes T-flag,
T-plain, C-method. **One daemon per (kind, replay, mode, run)** (second review S3): `runEntryProbe` gains a hook that
starts and closes daemons per run, not only a body hook.
- **Daemon kinds:** `plain` (no sidecar) and `sidecar` (the gated build's own sidecar beside the binary, as leg SC runs).
- **Runs**, each on its own fresh daemon, replay off and on, three modes:
  - **N (no stop):** PR-442's request. On the `sidecar` kind it measures `echo-drop:sidecar`. On the `plain` kind it is
    leg C's own path, run as the probe's control (it must match, or the probe is broken).
  - **P (stop):** the same request with PR-256's flags (`stopAfterFirstFailure`, one `stopGroup` an entry). The `plain`
    kind measures `echo-drop:stop`; the `sidecar` kind measures `echo-drop:sidecar+stop`.
  - **Several requests a daemon** (third review S2: DO's daemons serve many requests in a row, and a fresh daemon per
    run alone would no longer see a selector carried from one request to the next, which PR-442's shared daemon saw
    without saying so): each run sends its request, then the same request again with FRESH resources never used before on
    that daemon (code review S2: a swap gave request 2's first reader the value request 1's last reader had, which masks a
    carry across the boundary). Request 1: `MUT-Z`/`MUT-A`/`MUT-B`; request 2: `MUT-Y`/`MUT-C`/`MUT-D`. Every request is
    judged at full strength: the rows, the clean default on its first reader and the control (code review S3).
  - **P daemons answer a third request WITHOUT the stop** (code review S4), N's body shape, fresh resources
    (`MUT-X`/`MUT-E`/`MUT-F`), judged by N's table: a stop session also sends requests without the stop (the hold for a
    baseline-red test, a NONE confirm or kill pair, a `noStop` re-run) on daemons that served stopped requests. **Then a
    fourth request WITH the stop** (delta review), fresh resources (`MUT-W`/`MUT-G`/`MUT-H`), judged by P's table: in
    production a stopped request also follows a no-stop one on the same daemon.
- **The sidecar is live in the daemon, before, between and after the readers** (second review S1; third review B1;
  orchestrator 2026-12-05). **The proof's wording, changed in r4:** the probe proves the sidecar is LIVE IN THAT DAEMON
  at three points of each request; it does not claim the sidecar ran inside a reader's own codeunit run. That is the
  property that matters: whether the selector reads its own resource on a sidecar daemon. An al-runner test row carries
  no value on a pass (the `test` line has `message` only on a failure), and a value carried into the readers through a
  process-wide .NET channel would share a medium with the carry under test, so the proof is its own entry:
  - **The `es` entry:** its own codeunit (one test) in its own object range, with its own resource holding a FRESH NONCE
    per `es` (never reused across entries, requests or daemons). Its test reads that resource with
    `NavApp.GetResourceAsText`, makes one .NET call only the sidecar answers, and FAILS with
    `MEASURED sidecar=<f(own resource)>`. It touches no selector, `GlobalInt` or SingleInstance state of the readers.
  - **Where:** in every sidecar-kind request, two `es` entries: `s1` before the first reader entry and `s3` after the
    last (C-method: `s1`, e0, e1, e2, `s3`). The readers stay ADJACENT (code review B1, orchestrator: an `es` between e1
    and e2 is exactly the extra entry an echo is, so it hid the case under test). "Between" is proven across the request
    boundary on the same daemon: request N's `s3`, then request N+1's `s1`. In P runs each `es` is its own `stopGroup`,
    so its failure stops only itself.
  - **The sidecar daemon is started as production starts it** (code review S1): `--dotnet-sidecar <the build's own
    sidecar>`, and no `--dotnet-assembly-dir` (production with no `assemblyProbingPaths`; delta review m1), never
    relying on al-runner finding the folder beside its binary. The plain kind runs a copy with no sidecar beside it.
    The probe's binary keeps its own sidecar beside it, so the sidecar kind is the "passed AND beside" shape; a session
    lifts its sidecar sets only when the passed file AND the file beside its binary both hash to the record's sha
    (delta review m2).
  - **Judged by its own row only:** each `es` row must be the one failed row of its entry, with exactly `f(its own
    nonce)`; no other row is read for it. A stale value cannot pass by construction, because no other entry's nonce
    equals its own.
  - **The readers' codeunits are PR-442's, unchanged, in both kinds**; the expected rows are PR-442's per mode plus the
    `es` rows (sidecar kind) and the stop shape (P runs).
  - The **plain kind sends no `es` in its reader requests**: a refused row in the request would give the readers
    ADR-083's ran-after shape and dirty the daemon (third review B1).
  - **The two kinds differ, proven separately:** one plain-daemon request with one `es` alone, with replay off and
    with replay on (each on its own daemon), must read `REFUSED`. If a plain daemon answers the call, the probe is
    `unmeasurable`.
- **Per-mode expected rows for the stop shape** (first review S4), fixed in this PR's contract code: in T-flag and
  T-plain, `A_Reader1` fails (the stop), `B_Writer` and `C_Reader2` are
  skipped with the stop text, then e2 runs; in C-method the stop fires in e0's first reader and e1 (`B_Writer` alone)
  passes.

## The judge, per key
`matches` only when, in every run the key covers (both replay settings, all three modes):
- the rows are exactly the expected ones (count, `entry`, names, order, the stop text on skipped rows);
- every reader that ran, the stopping one included (it is the kill in production), reads `selector = fresh =` its own
  entry's resource;
- every entry has a `resourcesHash` equal to LethAL's digest of what was sent;
- in a sidecar run, each of the request's two `es` rows read exactly `f(its own nonce)`, judged by that row only; both
  plain `es`-alone requests read `REFUSED`;
- every request of the run holds all of the above, and the requests are exactly the planned ones, in order (index,
  stop or not); anything else is `unmeasurable`;
- the plain N run matches (the control).
`diverged` prints `al-runner-v3-echo-mode-carry: <key>`; `unmeasurable` on no answer, wrong rows, a sidecar that did
not run, or a failed control.

## Where it runs: leg EM in the update gate (decided, orchestrator 2026-12-05)
Like leg SC: the sidecar kind needs the gated build's own sidecar, and the gate's legs stay sidecar-free (R1017). Only
on a pass, after leg SC; never on a refresh or a private gate; it never changes the outcome.
- `timeout <T> bun <gate worktree>/scripts/al-runner-v3-echo-mode-facts.ts --bin <binary> --out <file>`. Daemon starts:
  2 kinds x 2 replay x 3 modes x 2 runs = 24, plus two `es`-alone plain daemons (replay off, on): 26 daemons; N daemons
  answer 2 requests and P daemons 3. The output must hold exactly the three facts, once each. `<T>` is
  set from the smoke runs' measured time, at least 3x it.
- The update script deletes `<file>` before the run. The output names the binary's sha256 and the sidecar's sha256 it
  measured; the script refuses an output whose binary sha is not the build's, and **refuses by name** (a log line, no
  keys written) when the measured sidecar sha is not the sidecar the pass records (second review, minor).
- **The record (decided):** each key is written into `echoDropFacts` (`.gated` and the ledger row) ONLY when its output
  entry has `measured: true` (set after that key's last check) and `matches`; the sidecar sha as `echoDropSidecarSha`.
  A failed leg EM writes nothing. Never inherited: a refresh strips both; a re-gate replaces them.
  `receiptEchoDropFacts` merges ED's key and leg EM's keys explicitly.
- Leg C, the itest legs and their frozen figures do not move; `v3ReadingsDigest` unchanged.

## The consumer (the backend)
In `sendInFlight`, after PR-679's condition 1 (four fields) holds:
- **The request's set is computed from the request as sent** (second review, minor): `stop` only when THIS request
  carries `stopAfterFirstFailure`, `sidecar` only when the session runs a sidecar whose sha256 equals
  `echoDropSidecarSha` (first review S5). Today `sendInFlight` fixes `echo` before `encode`, and the baseline-red hold
  and `selectedOnly` are read from `sent` after it, so the order is circular (third review S3). The build: encode WITH
  echoes and decide the stop exactly as today; read the set from that body's `stopAfterFirstFailure`; when the set's key
  allows, re-encode the same groups WITHOUT echoes, never re-deciding the stop; throw if the final body's stop flag
  differs from the set it was keyed on. Red test: a stop session's request held for a baseline-red test sends no stop
  and is keyed on its real set.
- A daemon holding a kept refusal keeps the echoes (unchanged, `echoKeptKeptRefusal`).
- The request drops its echoes only when `echoDropFacts["echo-drop:<set>"] === "matches"` (the empty set: PR-679's
  rule). **In a session with stop groups, a request sent WITHOUT the stop** also needs the key of its set plus `stop`
  (`{}` needs PR-679's rule AND `echo-drop:stop`; `{sidecar}` needs `echo-drop:sidecar` AND `echo-drop:sidecar+stop`),
  because it runs on a daemon that served stopped requests, the history P's third request measures (code review S4).
  Condition 2 and PR-679's three fallbacks (cut, batch, kept) hold on every path.
- **A sidecar session** is one whose daemons load a sidecar: `dotnetSidecar` set, OR a `dotnet-sidecar/` beside the
  binary (PR-685, R1349). Only a sidecar PASSED with `--dotnet-sidecar` (production's argv, the shape leg EM measured)
  is hashed; a session that only auto-loads the folder beside its binary has no sha, so its sidecar sets never lift and
  it keeps its echoes. A sidecar session whose sha is not the record's keeps its echoes, counted under the sidecar
  reason (code review M3).
- The `echoKept*` counters keep counting what still keeps its echoes; the summary line names the set of each drop.

## Pre-commitment
- **On `current` after this lands:** the three keys `matches` (on `current` every session is a sidecar session,
  because its binary has `dotnet-sidecar/` beside it: only `echo-drop:sidecar` and `echo-drop:sidecar+stop` can lift
  there, and only for a session that passes the build's own sidecar; delta review m3); the gate's outcome, legs, frozen figures, warning sets
  and receipt fields unchanged. Before this is final, the probe is smoke-run once by hand on `current` (in a slot from
  the orchestrator) and each key's reading, every `es` value and the run time are recorded here. A reading other
  than `matches` stops at the orchestrator; nothing is re-run until it matches. **What the smoke run may set**
  (orchestrator, 2026-12-05): the timeout, and the row SHAPE only (names, counts, which rows exist). It never sets what
  counts as `matches`: the carry and clean judgement is this design's, written before the run. Rows that disagree with
  the design's expectation are a finding for the orchestrator, never a table to update.
- **`itest:alrunner-v3`:** no figure moves.
- **Red checks, each direction:** a carry (the probe's selector made to cache across entries) reads `diverged` per key; a
  sidecar that did not run (no sidecar file, an `es` row missing, or an `es` value that is another `es`'s nonce) reads
  `unmeasurable`; a plain daemon answering the `es` call reads `unmeasurable`; a broken control reads `unmeasurable`; a carry from the first request to
  the second (swapped resources) reads `diverged`; the consumer drops only on the exact set's key (a subset or superset key does not lift); a stop
  session's request sent without the stop uses its real set; a kept-refusal daemon keeps its echoes; another sidecar sha
  keeps its echoes; a stale output file, another binary's output, or another sidecar's output is refused.

## Answers to the reviews
- Code review (Opus, at ae62b3630; hard brief: break each r4 answer): A1, A2, A4 held. **B1**, the middle `es` was an
  echo's own shape between the readers: removed (orchestrator), readers adjacent, "between" across requests. **S1**,
  the probe's sidecar was found, not passed, and production keyed a found sidecar as none: production argv in the probe;
  the found sidecar is PR-685 (R1349, merged first). **S2**, the swap masked a carry across requests: fresh resources.
  **S3**, request 2 was judged for carry only: full strength. **S4**, a stop session's no-stop requests: P's third
  request and the consumer rule. Minors: plan order (M1), exactly three facts (M2), the kept reason (M3), REFUSED on
  both replays.
- Third pass (r3 -> r4): **B1**, a refused .NET row in the plain kind changed the stop and control shape: the plain
  kind runs PR-442's apps unchanged, and a separate plain request proves `A0_Sidecar` is refused there. **S1**, C-method
  entries cannot run the sidecar test: a per-mode table of which entries carry the value, in this PR's own contract
  code; `A0_Sidecar` touches no selector state. **S2**, fresh daemons lost the cross-request carry: two requests a daemon,
  resources swapped, both judged. **S3**, the echo is decided before the stop: encode with echoes, read the set from the
  body, re-encode without, throw on a mismatch. Minor: a sort-first name (later moot). **After the build started**
  (orchestrator): the in-codeunit `A0_Sidecar` (whose value reached the readers through AppContext, a channel the probe
  tests) became three `es` entries per sidecar request, each with its own nonce and judged by its own row only; the
  proof now reads "the sidecar is live in that daemon before, between and after the readers".
- Second pass: **B1**, the `kept-http` sets were credited to a path no run measured: dropped (scope above). **S1**, the
  sidecar never ran in T-mode stop runs: `Z_Sidecar` runs first and its value is required in every sidecar run. **S2**,
  the kept-fallback lift: gone with B1. **S3**, daemon life: one daemon per (kind, replay, mode, run), a start/close
  hook. Minors: the set comes from the request as sent; a sidecar sha mismatch is refused by name; the budget is set
  from the smoke runs (24 daemon starts).
- First pass: S1 (kept class) and S3 (entries after a kept refusal in one request) are now PR-679's `kept` fallback and
  out of scope; S2 path sets: kept; S4 stop judge: kept, per-mode table; S5 sidecar sha: kept; M1 sidecar before e2:
  replaced by `Z_Sidecar` first; M2 plumbing: kept; M3: one daemon per run; M4: the hash rule states the real stop shape.
