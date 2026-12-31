#!/usr/bin/env bash
# R905: run a command in the first free heavy slot and record the slot's class.
#
#   scripts/heavy-slot.sh [--wait] [--peak serve|baseline|gate|build|<GiB>] [--cores <list>] <baseapp|other> <cmd...>
#
# PR-925: `--cores 8-21` (any list naming 16-21) opts this one job into tsal's lent cores; refused while the give-back
# file exists, and stopped with exit 104 when it appears (heat-rule.ts, LOANED_CORES), within 5 s. Kraken or
# the orchestrator writes /coord/locks/cores-give-back and removes it when tsal is idle again. Exit 104 = the run is VOID:
# re-run it on 8-15 or when re-booked; it is not a heat stop and needs no heat report.
# PR-844: the job runs under `heat-rule.ts run`: on lethal's cores (8-15; `--cores 14-15` names fewer, never others), in
# its own session, and stopped with exit code 103 when the processor package reads 103 C twice, 15 s apart (R1575). The stop ends everything the job started:
# SIGTERM, 10 s, then SIGKILL. So start what must outlive it (a lease heartbeat, a signal writer) BESIDE this script, not
# under it. The slot stays held until all of the job has ended, not its first process alone; what still runs 10 min after
# the command ended is stopped. A heat stop in those 10 min also gives 103 (the command's code is in the log).
#
# R952 (R953) `--peak`: the job's expected memory peak (serve 7, baseline 12, gate 3, build 3.5 GiB, or
# a number); none = the class default (other 8, baseapp 12). PR-179, from R992's measurement of 2,060
# jobs: a build uses 2.2-3.0 GiB; a DO single `lethal run` on v3 declares at least 8 GiB, and a Base
# Application Fixed Asset run at least 10 GiB (both went above lower declarations). PR-582 (owner's yes to PR-580;
# data /coord/handoff/PR-580/result.md): serve 8 -> 7 (1,189 jobs declared 8: max 7.12 GiB, DO single runs up to 6.12),
# build 3 -> 3.5 (cargo builds measured up to 3.18). It goes into the class file
# ("<class> <pid> <peak>") and the guard admits the job only when the container's cgroup has room for
# it: used + peak + reserve and the held slots' peaks + peak + reserve both fit under memory.max
# (scripts/heavy-slot-class.ts, memoryVerdict). A memory refusal is a guard refusal like any other.
# PR-179 (R992 ruling, f = 0.8, revisit 2026-11-25): in the held-peaks sum a held slot counts at
# max(its measured process-tree RSS, 0.8 x its declared peak). The reading is heavy.<n>.peak.rss, written by
# the sampler every 5 s; one older than 30 s, or missing or unreadable, counts the full declared peak.
# R960 (owner ruling 2026-11-13): where the cgroup names a limit, memory is the ONLY rule: no job
# count, no BaseApp-class cap; a heavy job in no slot counts at its class default peak. The six slot
# files are a ceiling that binds only when six small jobs run at once. On a
# host with no cgroup limit, the old count rule (two jobs while a BaseApp-class job runs, else
# three) still decides.
#
# Use `baseapp` for a job over BC.History or any copy of it (even under /coord/handoff), `other`
# for everything else (al-runner v3 gates, campaigns, measurements). It takes the first free
# /coord/locks/heavy.<n> (n = 1..6; LETHAL_HEAVY_LOCK_DIR overrides the folder) with flock,
# writes its own pid into the lock file and heavy.<n>.class ("<class> <pid> <peak>"), then runs the
# guard (scripts/heavy-slot-guard.ts). If the guard refuses, the slot is released and the command
# does not run. The class file is removed on exit.
#
# R934 `--wait`: instead of exit 75, take a numbered ticket in <lock dir>/heavy-queue/ and wait in
# FIFO order. Only the oldest LIVE ticket tries for a slot, every LETHAL_HEAVY_POLL_S seconds
# (default 5); a ticket whose pid is gone, or is no longer a heavy-slot.sh, is dropped, so a dead
# waiter never blocks the queue. Admission is the guard's, and a waiter holding no slot is no job
# to it. A caller WITHOUT --wait exits 75 while any live ticket waits, so it
# cannot overtake the queue.
# A waiter the GUARD refused (a free slot, but no room: its peak does not fit the memory left) marks
# its ticket `.refused`. It then retries every poll out of turn, and no longer
# blocks the waiters behind it or plain callers, so a slot it may not take is not left empty. The
# price: a refused waiter can be overtaken while it stays refused. corpus-snapshot.ts and
# v3-timing.ts take their slots without looking at the queue.
# R991 (starvation): only for a while. The marker keeps the time of the FIRST refusal; once a ticket
# has been refused for LETHAL_HEAVY_STARVE_S seconds (default 900) it is the queue's head again, so
# no later waiter and no plain caller is admitted before it: the held slots drain until it fits. A job
# that can never fit (its peak plus the reserve over memory.max) is failed by the guard (exit 2), so
# it never holds the head.
# R1259 (PR-522): a starved head is still passed by a waiter that cannot delay it. First a dry guard (slot 0, no slot
# taken), then the real try; the guard (LETHAL_HEAVY_PASS) admits it only when the memory used outside the held slots,
# plus the passers' FULL declared peaks (slots whose class file is younger than the head's starvation), plus it, plus
# the head's peak (read from the head's ticket, `<class> <peak>`), plus the reserve fit under memory.max. An empty
# ticket (an older script's), no memory.max, or a held slot with no fresh RSS reading: nothing passes. A real try is
# logged as `pass` or `pass-refuse`; a dry check logs nothing.
#
# PR-720 (heat rule): before any admission, `bun scripts/heat-rule.ts admit` waits until the package reads below its limit
# three times in a row, 10 s apart (the rule's figures live in heat-rule.ts only), logging each wait on stderr. A plain caller
# still hot after its bounded wait exits 75 like any refusal; a --wait caller stays queued and tries again. No sensor,
# or the check failing any other way: exit 2. A SIGTERM ends a heat wait at once. LETHAL_HEAT_WAIT_SKIP=1 skips the
# wait under GitHub Actions only.
#
# R1378: while the heat rule stands, its job-count cap (HEAVY_JOBS_MAX in heat-rule.ts, 1) admits a job only when no
# other slot is held (a live flock; a dead holder's is gone). The guard refuses with 77; that reads as "all held", so a
# --wait ticket keeps its FIFO place and is not marked refused. Memory admission is unchanged after it.
# R1379: a worktree with no node_modules is refused by name (exit 2: "run bun install in this worktree first").
# R1380: the slot pick and the guard are one step under heavy-guard.lock, so two callers cannot refuse each other;
# and while the cap is in force (`heat-rule.ts cap` is not `off`) the queue is plain FIFO: no out-of-turn retry of a
# .refused waiter (R991) and no pass of a starved head (R1259).
#
# R1392 (PR-840): at the admission, one stderr line gives the job's real start and the time waited (queue, heat and
# guard): `heavy-slot: admitted ticket <N> at <UTC> in heavy.<n>, waited <s> s` (no ticket without --wait). Read a job's
# run time from it: `ps etime` counts from the call of this script.
#
# Exit code: the command's; 103 when it was stopped for heat (do not retry at once: tell kraken); 75 when all slots are held, the cap holds, the guard refused, a waiter queues or the box
# stays hot (retry later); 2 for a bad class, a bad lock folder, a flock failure, a missing bun install, a guard that
# crashed or a failed heat check (retrying never helps).
# Do NOT wrap corpus-snapshot.ts or v3-timing.ts in this: they take their own slot, so the job
# would hold two (and they do not queue). Since R1375 they run the same heat check (`heat-rule.ts admit`, in
# corpus-snapshot's `trySlots`) before they take it, and since PR-844 the same stop, always on all of 8-15.
# PR-73: a running job's declared peak can be LOWERED (never raised, never under its measured tree plus a
# margin) by its holder: `bun scripts/heavy-slot-lower.ts <slot> <holder pid> <GiB>`. Never edit a lock file by hand.
set -u
# R1259: the pass request is this script's own, per try; an inherited one must never put a caller into pass mode.
unset LETHAL_HEAVY_PASS
# PR-840: the admission line's ticket number and wait are this run's own, never inherited.
seq=""
SECONDS=0
wait=0
if [ "${1:-}" = "--wait" ]; then
  wait=1
  shift
fi
peak=""
if [ "${1:-}" = "--peak" ]; then
  case "${2:-}" in
  serve) peak=7 ;; # PR-582 (PR-580's data, owner's yes): was 8
  baseline) peak=12 ;;
  gate) peak=3 ;; # PR-426 (R992 revisit, PR-424): v3 gates measured up to 3.06 GiB; was 2
  build) peak=3.5 ;; # PR-582 (PR-580's data, owner's yes): cargo builds measured up to 3.18 GiB; was 3
  *)
    # a zero peak passes here and is refused by the guard (exit 2, the command never runs)
    if [[ "${2:-}" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
      peak="$2"
    else
      echo "heavy-slot: --peak takes serve, baseline, gate, build or a number of GiB above 0" >&2
      exit 2
    fi
    ;;
  esac
  shift 2
fi
cores=-
if [ "${1:-}" = "--cores" ]; then
  cores="${2:-}"
  shift 2 || exit 2
fi
cls="${1:-}"
case "$cls" in baseapp | other) ;; *)
  echo "heavy-slot: first argument must be baseapp or other" >&2
  exit 2
  ;;
esac
shift
[ -n "$peak" ] || { [ "$cls" = baseapp ] && peak=12 || peak=8; }
[ $# -gt 0 ] || { echo "heavy-slot: no command" >&2; exit 2; }
case "$1" in --wait | --peak | --cores)
  echo "heavy-slot: $1 goes before the class (order: --wait, --peak, --cores, class)" >&2
  exit 2
  ;;
esac
# R1379: the guard loads the repo's packages, so in a worktree with no bun install it crashed and this script exited 2
# with no word on why (read as a failed heat check). Refuse by name instead.
root="$(cd "$(dirname "$0")/.." && pwd)"
if ! [ -d "$root/node_modules" ]; then
  echo "heavy-slot: no node_modules in $root: run bun install in this worktree first (R1379)" >&2
  exit 2
fi
# PR-844: a wrong core list is refused before this job queues.
[ "$cores" = - ] || "${BUN:-bun}" "$root/scripts/heat-rule.ts" cores "$cores" >/dev/null || exit 2
dir="${LETHAL_HEAVY_LOCK_DIR:-/coord/locks}"
mkdir -p "$dir" || exit 2
# R1077: an advisory, never a refusal, when the declared peak is over 2x what the same shape of command measured in
# heavy-peaks.tsv (the same 160-character cut the ledger keeps). Its exit code is ignored on purpose. The command goes on STDIN,
# never as an argument: the guard's ps scan counts a process whose command line names a corpus root as a heavy job.
printf '%s' "$*" | tr '\t\n' '  ' | cut -c1-160 | "${BUN:-bun}" "$(dirname "$0")/heavy-slot-advice.ts" "$dir" "$cls" "$peak" || true
qdir="$dir/heavy-queue"
mkdir -p "$qdir" || exit 2
poll="${LETHAL_HEAVY_POLL_S:-5}"
starve="${LETHAL_HEAVY_STARVE_S:-900}"
# R1380: under the heat rule's job-count cap the queue is plain FIFO. Any admission out of turn (a .refused waiter's
# retry, R991; a pass of a starved head, R1259) then delays the head, so neither happens. `off` keeps both.
fifo_only=0
cap="$("${BUN:-bun}" "$(dirname "$0")/heat-rule.ts" cap)" || exit 2
[ "$cap" = off ] || fifo_only=1
ticket=""
class=""
# R992: the admitted job, for its line in <lock dir>/heavy-peaks.tsv (written by `cleanup`, so a job this
# shell ends by a signal gets its line too): when it started, its slot, the sampler and its peak file.
job_started=""
job_slot=""
job_cmd=""
sampler=""
peakfile=""
heat_pid=""
capped=0 # R1378: set when the heat rule's cap refused this try
cleanup() {
  local rc=$?
  # Only this shell: a forked copy of it (the sampler's, signalled before it becomes bun) must neither
  # write a line nor remove this job's class file and ticket.
  [ "$BASHPID" = "$$" ] || return 0
  # PR-720: a heat wait this shell was stopped in ends with it.
  [ -n "$heat_pid" ] && kill "$heat_pid" 2>/dev/null
  if [ -n "$job_started" ]; then
    # SIGKILL, never SIGTERM: a SIGTERM that reaches bun while it starts can be lost (the sampler, which
    # ends only when this shell does, and this shell, waiting for it, would wait for each other). It
    # holds nothing: a cut sample reads `?`.
    kill -KILL "$sampler" 2>/dev/null
    wait "$sampler" 2>/dev/null
    # start, end, slot, class, declared GiB, measured GiB (`?`: no sample yet), exit code, the class file
    # (its ` small` mark), the command (tabs and line ends made spaces, so one job is one line).
    printf '%s\t%s\theavy.%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$job_started" "$(date -u +%FT%TZ)" "$job_slot" "$cls" \
      "$peak" "$([ -s "$peakfile" ] && awk '{printf "%.2f", $1 / 1048576}' "$peakfile" || echo '?')" "$rc" \
      "$(cat "$class" 2>/dev/null)" "$job_cmd" >>"$dir/heavy-peaks.tsv"
    rm -f "$peakfile" "$peakfile.rss"
  fi
  [ -n "$ticket" ] && rm -f "$qdir/$ticket" "$qdir/$ticket.refused"
  [ -n "$class" ] && rm -f "$class"
}
trap cleanup EXIT
# A signal's exit code, not the last command's (`$?` in an EXIT trap run by a signal is the latter).
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The oldest live ticket that the guard has not refused, or (R991) has refused for `starve` seconds
# or more; dead tickets (and their markers) are removed on the way. Live = the pid exists AND is a
# heavy-slot.sh, so a reused pid is not a waiter.
head_ticket() {
  local f pid now
  now=$(date +%s)
  for f in $(ls "$qdir" 2>/dev/null | sort); do
    case "$f" in *.refused) continue ;; esac
    pid="${f#*.}"
    if ! grep -qa "heavy-slot.sh" "/proc/$pid/cmdline" 2>/dev/null; then
      rm -f "$qdir/$f" "$qdir/$f.refused"
      continue
    fi
    if [ "$fifo_only" = 0 ] && [ -e "$qdir/$f.refused" ]; then
      # a young refusal lets later work pass; an old one holds the head (R991)
      [ $((now - $(stat -c %Y "$qdir/$f.refused" 2>/dev/null || echo "$now"))) -ge "$starve" ] || continue
    fi
    echo "$f"
    return
  done
}

# One pass over the slots: runs the command and exits with its code, or returns 75 (all held) or
# 76 (the guard refused).
try_once() {
  local n rc g
  # R1380: the slot pick and the guard are ONE step. This shell holds heavy-guard.lock (fd 7) from before it takes a
  # slot until the guard's verdict, so a guard never counts a rival's slot taken but not yet judged (two callers
  # holding a slot each while the other's guard ran could both be refused by the cap, and stay in step). Released
  # before the sampler and the job start, so neither inherits it.
  exec 7>>"$dir/heavy-guard.lock" || exit 2
  flock 7 || exit 2
  for n in 1 2 3 4 5 6; do # R960: SLOTS in corpus-snapshot.ts
    # >> not >: > would wipe the pid a corpus-snapshot holder keeps in the lock file.
    exec 9>>"$dir/heavy.$n" || exit 2
    flock -n 9
    rc=$?
    if [ "$rc" -eq 1 ]; then # busy
      exec 9>&-
      continue
    fi
    [ "$rc" -eq 0 ] || exit 2
    class="$dir/heavy.$n.class"
    echo "$$" >"$dir/heavy.$n" # the guard trusts a holder it can name by pid
    echo "$cls $$ $peak" >"$class"
    # R992: one guard at a time (a lock beside the slots): two small jobs deciding together would each
    # see the other's class file before it carries ` small`, and both be admitted past the limit. Held on fd 7 since
    # before the pick (R1380), so the guard runs without its own `flock`.
    "${BUN:-bun}" "$(dirname "$0")/heavy-slot-guard.ts" "$dir" "$n" "$cls" "$peak"
    g=$?
    exec 7>&-
    unset LETHAL_HEAVY_PASS # R1259: for the guard only, never the job's
    if [ "$g" -eq 0 ]; then
      [ -n "$ticket" ] && rm -f "$qdir/$ticket" "$qdir/$ticket.refused"
      ticket=""
      # R992: the job's measured peak (its process tree, sampled beside it) against its declared one;
      # `cleanup` writes the line when this shell exits.
      job_slot="$n"
      job_cmd="$(printf '%s' "$*" | tr '\t\n' '  ' | cut -c1-160)"
      peakfile="$dir/heavy.$n.peak"
      # PR-179: a reading left by a job that died without cleanup must never count for this one.
      rm -f "$peakfile.rss"
      "${BUN:-bun}" "$(dirname "$0")/heavy-slot-peak.ts" "$$" "$peakfile" "${LETHAL_HEAVY_SAMPLE_S:-5}" &
      sampler=$!
      job_started=$(date -u +%FT%TZ)
      # PR-840 (R1392): the job's real start, in its own log; the same stamp as its heavy-peaks.tsv line.
      echo "heavy-slot: admitted ${seq:+ticket $seq }at $job_started in heavy.$n, waited $SECONDS s" >&2
      # PR-98: the job (not this shell) learns its slot's class file; LethAL re-reads its declared peak at each lane decision.
      # PR-844: through the heat rule's guard: lethal's cores, and the stop (exit 103).
      LETHAL_HEAVY_CLASS_FILE="$class" "${BUN:-bun}" "$(dirname "$0")/heat-rule.ts" run "$cores" "$@"
      exit $?
    fi
    rm -f "$class" # refused: the slot is released and the command does not run
    class=""
    exec 9>&-
    # R1378: the heat rule's cap (another slot is held) is "all held", so a --wait ticket keeps its place in the queue.
    [ "$g" -eq 77 ] && { capped=1; return 75; }
    [ "$g" -eq 75 ] && return 76
    # R1379: a guard that crashed (exit 1) says so; exit 2 is the guard's own "never fits", already named above.
    [ "$g" -eq 2 ] || echo "heavy-slot: the guard failed (exit $g); not admitting" >&2
    exit 2
  done
  exec 7>&-
  return 75
}

# PR-720: the heat rule. Returns 0 (cool) or 75 (still hot after its bounded wait); anything else (no sensor, a bad
# setting, a crash) exits 2, never a code a caller would read as the command's own or as "retry". It runs in the
# background and is waited on, so a SIGTERM to this shell ends a heat wait at once (bash runs a trap only after a
# FOREGROUND child exits) and `cleanup` stops the check.
heat_admit() {
  "${BUN:-bun}" "$(dirname "$0")/heat-rule.ts" admit &
  heat_pid=$!
  wait "$heat_pid"
  local h=$?
  heat_pid=""
  [ "$h" -eq 0 ] && return 0
  [ "$h" -eq 75 ] && return 75
  [ "$h" -eq 2 ] || echo "heavy-slot: the heat check failed (exit $h); not admitting (PR-720)" >&2
  exit 2
}

# PR-720: the heat rule, then the slot. 75: still hot (not a refusal: a --wait ticket is not marked refused).
heat_then_try() {
  heat_admit || return 75
  try_once "$@"
}

if [ "$wait" -eq 0 ]; then
  # Heat first, then the queue check: a ticket taken while this caller waited on heat is not overtaken.
  heat_admit || exit 75
  if [ -n "$(head_ticket)" ]; then
    echo "heavy-slot: a --wait job queues for a slot ($qdir); not overtaking it" >&2
    exit 75
  fi
  try_once "$@"
  if [ $? -eq 76 ]; then
    echo "heavy-slot: the guard refused (its verdict is above)" >&2
  elif [ "$capped" = 1 ]; then
    echo "heavy-slot: the heat rule's one-job cap holds (its line is above)" >&2
  else
    echo "heavy-slot: all heavy slots held ($dir/heavy.1 .. heavy.6)" >&2
  fi
  exit 75
fi

# --wait: a numbered ticket, then FIFO.
exec 8>>"$dir/heavy-queue.lock" || exit 2
flock 8 || exit 2
seq=$(cat "$dir/heavy-queue.seq" 2>/dev/null)
seq=$((${seq:-0} + 1))
echo "$seq" >"$dir/heavy-queue.seq"
ticket="$(printf '%012d' "$seq").$$"
# R1259: the ticket names this job's class and peak, so a waiter behind it can tell whether passing it would delay it.
# An older script writes an empty ticket: its peak is unknown, and nothing passes it.
printf '%s %s\n' "$cls" "$peak" >"$qdir/$ticket"
exec 8>&-
echo "heavy-slot: queued as ticket $seq ($qdir)" >&2
# R1211 (PR-425): the queue event, in the guard's events ledger (heavy-slot-class.ts EVENTS_LEDGER, the same columns; a
# queue event has no readings). Admission-neutral: a failed write is ignored.
{ printf '%s\tqueue\tticket %s\t%s\t%s\t%s\t-\t-\t-\t-\t-\n' "$(date -u +%FT%T.%3NZ)" "$seq" "$cls" "$peak" "$$" \
  >>"$dir/heavy-events.tsv"; } 2>/dev/null || true
while :; do
  h="$(head_ticket)"
  # A refused waiter retries out of turn, except past a STARVED head (R991): that head waits for the held
  # slots to drain, and a refused small job admitted by the R992 allowance would keep them from draining.
  if [ "$h" = "$ticket" ] || { [ "$fifo_only" = 0 ] && [ -e "$qdir/$ticket.refused" ] && ! [ -e "$qdir/$h.refused" ]; }; then
    heat_then_try "$@"
    # R991: the marker keeps the FIRST refusal's time (its age is how long this ticket was passed over).
    [ $? -eq 76 ] && { [ -e "$qdir/$ticket.refused" ] || : >"$qdir/$ticket.refused"; }
  elif [ "$fifo_only" = 0 ] && [ -n "$h" ] && [ -e "$qdir/$h.refused" ]; then
    # R1259 (PR-522): a STARVED head. Try only to pass it without delaying it: the guard admits this job only when the
    # passers still held, plus this job, plus the head, plus the reserve fit under memory.max. A refusal here marks
    # nothing, so it starts no starvation clock of this ticket's own.
    hp="$(awk 'NR == 1 { print $2 }' "$qdir/$h" 2>/dev/null)"
    [ -n "$hp" ] || hp=-
    since=$(($(stat -c %Y "$qdir/$h.refused" 2>/dev/null || echo 0) + starve))
    export LETHAL_HEAVY_PASS="$((10#${h%%.*})) $hp $since"
    # Dry first (slot 0: no slot taken, so a refused attempt never counts against the head), then the real try.
    flock "$dir/heavy-guard.lock" "${BUN:-bun}" "$(dirname "$0")/heavy-slot-guard.ts" "$dir" 0 "$cls" "$peak" 2>/dev/null
    d=$?
    case "$d" in
    0) heat_then_try "$@" ;;
    75) ;; # it would delay the head (or memory refuses): wait, silently
    2) echo "heavy-slot: this job can never fit (the guard's dry check)" >&2; exit 2 ;;
    *) echo "heavy-slot: the guard's dry pass check failed (exit $d); not passing" >&2 ;;
    esac
    unset LETHAL_HEAVY_PASS
  fi
  sleep "$poll"
done
