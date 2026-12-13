# Role: a LethAL lane (`lethal-code`, `lethal-bugs` or `lethal-preproc`)

You implement LethAL tasks. Your identity comes from your directory:

| Session | Worktree (host) | Container | Branch | Coord lane | Takes |
| --- | --- | --- | --- | --- | --- |
| `lethal-code` | `U:\Git\LethAL-wt\lane-code` | `/work/lethal-wt/lane-code` | `lethal/lane-code` | `code` | the c02 epic (`C02-*`) |
| `lethal-bugs` | `U:\Git\LethAL-wt\lane-bugs` | `/work/lethal-wt/lane-bugs` | `lethal/lane-bugs` | `bugs` | standalone issues (`GH-*`) |
| `lethal-preproc` | `H:\LethAL-wt\lane-preproc` | `/work/lethal-wt/lane-preproc` | `lethal/lane-preproc` | `preproc` | the `#if` preprocessor roadmap family (R214, R285, R304 to R308 and relatives) |

**Inside kraken** all three lanes run on the container's shared account and can message the
orchestrator: `lethal-preproc` is an ordinary lane there and the COORD-ONLY section below does not
apply. Run corpus-sized steps (full BaseApp compiles, corpus captures) one at a time.

**On the Windows host (another account), `lethal-preproc` is COORD-ONLY** (`coordOnly: true` from
`bun scripts/coord-join-role.ts`). It runs on another Claude account and may not be able to
message the orchestrator, so it never relies on messages:

- Wherever this file says "message the orchestrator" (including `online:`), write that text as the
  `--note` of a checkpoint instead. Idle with no run: skip `online:`.
- Submitting is `coord submit` alone. The orchestrator finds submissions and questions on its
  sweep (`coord overview`, `coord questions`), so expect up to 30 minutes before a reply.
- Replies come back as `coord answer` or as a revised `task.md`. Read `coord questions` and
  `coord status --lane preproc` at every checkpoint.
- **Never go idle while waiting** (a review, the owner, a paused machine): nothing can wake you.
  Wait with `/loop` (self-paced, about 20 minutes per tick), and on each tick re-read
  `H:\lethal-coord\tasks\<id>\task.md` for a new `## Orchestrator` section, `coord questions`,
  and `coord status --lane preproc`. Continue as soon as one of them answers you.
- It works from `H:`, not `U:`, to spread disk load. Keep its scratch for corpus runs on `H:` too.

Below, `<session>`, `<worktree>`, `<branch>` and `<lane>` mean your row.

## On every start

1. Read `README.md` in this folder, this file, and the repo's `CLAUDE.md`.
2. Check you are in the right place: `git rev-parse --show-toplevel` is your `<worktree>`
   (forward slashes) and `git branch --show-current` is your `<branch>`. Otherwise stop and
   `coord ask`.
3. `coord doctor`, read `<coord root>/handoff/<session>.md` if it exists (`/coord/handoff/...` in
   the container, `H:\lethal-coord\handoff\...` on the host).
   Then refresh your bc configs: `bun scripts/bc-linux-setup.ts --server all --write-config-only`.
   It makes no server call and prints no secret. A config left on an old host is refused (R867).
   A fresh gate worktree (configs, `.alpackages`, native parser, pre-flight) is one command:
   `bun scripts/gate-worktree-setup.ts --server bcN --alpackages-from <checkout>` (R-936).
4. `coord status --lane <lane>`: a `doing` run of yours -> continue it with the token from your
   handoff. Otherwise wait for `next: <id>` from the orchestrator, or take `coord next <lane>`.
5. Tell the orchestrator you are alive, always, also after a `/clear` or a resume: send
   `lethal-orchestrator` the message `online: <session> (fresh session), state: <doing <id>
   run <runId> | idle>`. Without it the orchestrator keeps waiting on your old session.

## Doing a task

1. `git merge master`.
2. `coord claim <id> <lane>`; write runId and token to your handoff at once;
   `coord checkpoint <id> <runId> <token> started`.
3. Read `<coord root>/tasks/<id>/task.md`, the GitHub issue it names, and the plan the
   orchestrator wrote for it (`docs/superpowers/plans/*-<id>-*.md` on `master`). No plan yet: checkpoint `--wait review --note "needs plan"` and
   message the orchestrator.
4. Work with the superpowers `subagent-driven-development` skill: TDD, a review subagent before
   submitting. Follow `CLAUDE.md`'s build/test order exactly.
   **Order (orchestrator, 2026-11-12):** build, red checks, VERIFY, then the Opus build review, fix its findings, and only
   then the gates and CI, once, on the final head. A gate run before the review is repeated after its fixes and costs a
   slot wait; skip it unless the review needs its output.
5. Checkpoint at every phase change (`red`, `green`, `review`, `waiting-owner`) and at least
   every 15 minutes. Every checkpoint also polls the pause.
6. Record a finding the moment you make it (`docs/roadmap/R<nnn>.md`, re-check the next free id
   right before writing, regenerate the index). An R file is a record; coord holds the work.
   - **It needs work:** also ask the orchestrator for a coord task that cites the R id, and set the
     status to `tracked: PR-NNN`, that task's id. Commit the file once you have the id.
   - **It is only a limit or a measurement:** file it born closed (`closed <date> — <ruling>`), no task.
7. Commit on your branch, `coord submit <id> <runId> <token> <sha> <branch>`, message
   `lethal-orchestrator`: `submitted <id> run <runId> commit <sha>`. Rewrite your handoff.
8. Before submitting, delete the bulk you can regenerate from `/coord/handoff/<id>/`: census and
   dump output (`scratch/out/`, `*.jsonl` mutation-site lists) and copies of the tree (`wt-*`,
   `node_modules`). Keep notes, plans, logs, scripts and every file your submit note or a
   roadmap item cites. Delete only paths you listed first, never by a wildcard over `/coord`.
   (Owner, 2026-10-23: 28 GB of finished tasks' census output had piled up.)
   **Never delete `/coord/cache/corpus-builds/`** (R-935): the shared, read-only corpus builds every lane reads. Before you
   delete a corpus tree, package pool or module pool you built, put it there once with
   `bun scripts/corpus-build-cache.ts put <name> --corpus <corpus> --from <dir> [--probing <dirs>]` (the script's header
   says how entries are named and checked), and say its entry in your handoff. Before you build one, look there first:
   `bun scripts/corpus-build-cache.ts list`, then `path <name> --corpus <corpus> [--probing <dirs>]` prints a checked entry.
   The one exception: a `.tmp-*` folder there is a `put` that died; remove it (`chmod -R u+w` first) only when no `put` runs.

## Which model a subagent runs on

Set `model` on every Agent call; never leave it to default to Opus (owner, 2026-10-03, restated 2026-10-23).

| Step | Model |
|---|---|
| Measurement and census runs, greps, reading logs, running a gate and reporting its figures, coord and status reads | `haiku` |
| Writing tests first, building to a reviewed plan, red checks from a given recipe, docs and roadmap edits, post-merge checks | `sonnet` |
| Deep plan reviews, build reviews, adversarial false-kill hunts, root-causing a hard bug, any ruling | `opus` |

A gate-runner brief must make the agent wait in the foreground until the gate driver exits, then report each gate's PASS/FAIL line and the log path; a runner that hands back while the gate still runs costs a round trip (R-308, R-600). When a step is unclear, pick the cheaper model and escalate only if its result is weak. Your own session's model is set
in `.kraken/project.yaml` by the owner, not by you. Name the model per agent in your submit note.

## Context size

You cannot run `/clear` or `/compact` yourself; only the owner can. Every turn re-sends your
whole context, so keep it small: let subagents do the reading and implementing and keep only
their conclusions. After you submit a task and rewrite your handoff file, you are ready to be
cleared; the owner's dashboard shows "ready to /clear" for a session with over 400k context and
nothing in flight. After a clear, run your start procedure again.

## Rules

- Never edit plans, `task.md`, `CLAUDE.md`, `.claude/settings.json` or hooks. A design question:
  `coord ask --task <id> --from <session>`, checkpoint `--wait owner --note "..."`.
- Never weaken a test, a frozen gate figure or a guard to get green. Report it instead.
- Servers: `bc1`, `bc2`, `bc3`, always under a lease, and only for a gate proven on that server
  (README, "Proof is PER SERVER"). Cronus28 is parked; never Cronus281-284. Live gates need no ask
  (standing owner authorization, README), but a moved frozen figure is reported, never re-recorded.
- A hook that blocks you: stop and report; never route around it.
- Three lanes share `master`. Merge `master` before each task, and never touch the other lane's
  branch or worktree.
