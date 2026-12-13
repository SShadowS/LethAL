# `docs/roadmap/`: a record, not a tracker

Each `R<nnn>.md` is the record of one finding: what was found, the evidence, and the ruling. Whether the work is open,
whose it is and what comes next is answered only by coord, the project's task board.

| Status | Meaning |
|---|---|
| `tracked: PR-NNN` | There is work, and that coord task holds it (not a GitHub pull request) |
| `done (<sha>)` | The work landed in that commit |
| `closed <date> — <ruling>` | A ruling closed it, or it only records a limit or a measurement |

- File one with the id from `bun scripts/roadmap-next-id.ts`; set a status with `bun scripts/roadmap-set.ts`.
- `bun scripts/roadmap-index.ts` generates the repo's `ROADMAP.md` from these files and `_template.md`. With `--check` it
  fails when the index is out of date, or when an unfinished status names no coord task.
- Never renumber, reuse or delete an id: code, tests and reports cite them.
