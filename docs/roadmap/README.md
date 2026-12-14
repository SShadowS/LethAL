# `docs/roadmap/`: a record, not a tracker

Each `R<nnn>.md` is the record of one finding: what was found, the evidence, and the ruling. Whether the work is open,
whose it is and what comes next is answered only by coord, the project's task board.

| Status | Meaning |
|---|---|
| `tracked: PR-NNN` | There is work, and that coord task holds it (not a GitHub pull request) |
| `done (<sha>)` | The work landed in that commit |
| `closed <date> — <ruling>` | A ruling closed it, or it only records a limit or a measurement |

**Older rows keep their old wording, as history.** Up to R1405, a closing status may also read `done (this commit)`,
`done — <prose>` or similar. Finding the commit for those rows today would be a guess, and a wrong sha is worse than
none. So read `done (in part)` on an old row with its text. Every later row must use one of the three forms; text may
follow the sha or the ruling.

- File one with the id from `bun scripts/roadmap-next-id.ts`; set a status with `bun scripts/roadmap-set.ts`.
- `bun scripts/roadmap-index.ts` generates the repo's `ROADMAP.md` from these files and `_template.md`. With `--check` it
  fails when the index is out of date, or when a status breaks these rules.
- Never renumber, reuse or delete an id: code, tests and reports cite them.
