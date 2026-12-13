# LethAL Roadmap — the record of findings and rulings

<!-- GENERATED FILE. Do not edit ROADMAP.md. Edit docs/roadmap/R<nnn>.md, or this header in
     docs/roadmap/_template.md, then run `bun scripts/roadmap-index.ts`. -->

Every finding and ruling, with its evidence: correctness risks we have measured, product gaps a real
user would hit, limits, and what was decided. **`docs/roadmap/` is the durable record, not a tracker.**
Whether work is open, whose it is and what is next is answered by coord, the project's task board.
Session ledgers under `.superpowers/` are scratch and get archived.

**This page is generated.** One item = one file, `docs/roadmap/R<nnn>.md`; this index is built from
them by `bun scripts/roadmap-index.ts` and must never be hand-edited. Reading an item means reading
its file — which is also why the old single-table form is gone: its cells contained inline `|`, so
a field-wise read silently returned a fraction of a row and looked complete (R118).

## How to use this file

- **Add an item the moment it is discovered**, even mid-task — one line of "what breaks, for whom"
  beats a perfect write-up later. Items get a stable `R<n>` id; never renumber, never reuse an id.
  Adding one means writing `docs/roadmap/R<nnn>.md` (zero-padded) and re-running the generator;
  two sessions filing at once cannot collide.
- **Every item names its evidence** — a file, a commit, a measured result. An item with no evidence
  pointer is a rumour, not a roadmap entry.
- **Status** is one of three: `tracked: PR-NNN` (the coord task that holds the work; not a GitHub pull
  request), `done (<sha>)`, or `closed <date> — <ruling>`. The `status` frontmatter field holds it in
  full; this index shows an abbreviation.
- **A finding that needs work** gets its file and a coord task that cites it. **A finding that is only a
  limit or a measurement** is born closed, with no task.
- **Never delete a file.** Code, tests and reports cite R ids, so an id stays a lookup key after it is
  closed.
- **Do not** duplicate what the code or `design.md` already says. This file records what is *missing*
  or *wrong*, not how the system works.

The `order` field sets the place inside each section. Priority lives in coord.

**<!-- open-count -->**

---

## Next up

<!-- rows: next-up -->

## Correctness risks (measured, not closed)

<!-- rows: correctness-risks -->

## Product gaps a real project hits

<!-- rows: product-gaps -->

## Backends and tooling

<!-- rows: backends-and-tooling -->

---

**Closed before the one-file-per-item store:**

- Tier-2 Phase 0 — table triggers mutate, execute and kill on a live server; merged 2026-07-25 (`841069c`), frozen at `itest:tables` 3 killed / 2 survived / 2 no-coverage. Superseded by Phase 1's 63 / 10 / 2 over the same, larger fixture.
- Tier-2 Phase 1 (R10) and the live dedup-collision proof (R12) — see their rows above.
- Coverage keyed on `(objectType, objectId)` rather than the bare id (`6e89948`) — a table and a codeunit sharing an id sent a trigger mutant at the wrong object's tests.
- Per-mutant time budget floored at 30 s (`ab58469`) — an unfloored `2 × baseline` quarantined a cold start as in-flight-unknown.
