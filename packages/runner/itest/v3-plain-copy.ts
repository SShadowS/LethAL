/**
 * R1369: the v3 gate's own plain copy of a gated build that has a `dotnet-sidecar/` beside it.
 *
 * al-runner loads a `dotnet-sidecar/` beside its binary whatever the config says (R1017), so the gate refuses such a
 * binary (PR-685). `current` has one, so the bare `bun run itest:alrunner-v3` was refused, and the working route (a
 * plain copy plus `LETHAL_ALRUNNER_V3_GATED_FROM`, R1360) was written only on the gate's page. With
 * `LETHAL_ALRUNNER_V3_PATH` unset and the binary in a build folder directly under the al-runner root with a `.gated`,
 * the itest now makes that copy itself. Every R1360 check still runs in each session's `checkGated` (folder under the
 * root, equal sha256, a `.gated` naming the binary); this module only adds a byte compare of its own copy.
 * Anything else with a sidecar beside it is refused, and the refusal prints the exact command to run.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type PlainCopyPlan =
  /** No sidecar beside the binary: run it as it is. */
  | { readonly kind: "as-is"; readonly bin: string }
  /** A gated build under the root with a sidecar beside it: copy `source`, then gate the copy via `gatedFrom`. */
  | { readonly kind: "copy"; readonly source: string; readonly gatedFrom: string }
  /** A sidecar beside a binary this module may not copy: the message names the command to run. */
  | { readonly kind: "refuse"; readonly message: string };

/**
 * What the gate should run. `bin`: the binary, resolved (`resolveV3Binary`). `pathSet`: whether
 * `LETHAL_ALRUNNER_V3_PATH` was set (a set path is the caller's choice, so it is never replaced by a copy).
 * `sidecarBeside`: PR-685's check on it. `root`: the al-runner root (`AL_RUNNER_V3_ROOT`).
 */
export function planPlainCopy(o: {
  readonly bin: string;
  readonly pathSet: boolean;
  readonly sidecarBeside: boolean;
  readonly root: string;
}): PlainCopyPlan {
  if (!o.sidecarBeside) return { kind: "as-is", bin: o.bin };
  const folder = dirname(o.bin);
  const rootReal = existsSync(o.root) ? realpathSync(o.root) : o.root;
  const gated = existsSync(join(folder, ".gated"));
  if (!o.pathSet && dirname(folder) === rootReal && gated)
    return { kind: "copy", source: o.bin, gatedFrom: folder };
  const why = o.pathSet
    ? "LETHAL_ALRUNNER_V3_PATH names it, so the itest does not replace it with a copy"
    : dirname(folder) !== rootReal
      ? `its folder ${folder} is not a build folder directly under ${rootReal}`
      : `its folder ${folder} has no .gated`;
  return {
    kind: "refuse",
    message: `al-runner-v3 itest: ${o.bin} has a dotnet-sidecar/ beside it, which al-runner loads whatever the config says (R1017), so the gate's sidecar-free legs and leg ED would run with a sidecar (PR-685). The itest makes a plain copy itself only with LETHAL_ALRUNNER_V3_PATH unset and a gated build folder directly under ${rootReal} (R1369); here ${why}. Gate a build through scripts/al-runner-v3-update.ts (it runs a plain copy), or run: d=$(mktemp -d) && cp ${o.bin} "$d/" && LETHAL_ALRUNNER_V3_PATH="$d/${basename(o.bin)}" LETHAL_ALRUNNER_V3_GATED_FROM=${folder} LETHAL_ITEST_ALRUNNER_V3=1 bun run itest:alrunner-v3; rm -rf "$d" (R1360: the folder's .gated is read in place, so the bytes must be identical and the folder must be a gated build directly under ${rootReal}).`,
  };
}

/**
 * Copies `source` into a fresh temp folder of its own (no `dotnet-sidecar/` in it) and checks the bytes are equal.
 * Returns the copy and a `remove` that deletes the folder; the folder is removed here when the check fails.
 */
export function makePlainCopy(
  source: string,
  tmp: string = tmpdir(),
): { readonly bin: string; readonly dir: string; readonly remove: () => void } {
  const dir = mkdtempSync(join(tmp, "lethal-v3-plain-copy-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    const bin = join(dir, basename(source));
    copyFileSync(source, bin);
    if (!readFileSync(bin).equals(readFileSync(source)))
      throw new Error(
        `al-runner-v3 itest: the plain copy ${bin} of ${source} is not byte-identical (R1369)`,
      );
    return { bin, dir, remove };
  } catch (e) {
    remove();
    throw e;
  }
}

/**
 * Acts on a plan that is not a refusal, and returns the binary every leg must run. On a copy plan it makes the copy,
 * registers its removal (`removeOnExit`), and sets `LETHAL_ALRUNNER_V3_PATH` to the copy and
 * `LETHAL_ALRUNNER_V3_GATED_FROM` to the source folder in `env`. Every session in the itest's process reads both
 * (R1360), and the processes it starts inherit them. On an as-is plan it changes nothing. A refusal throws its
 * message. `copy` and `onExit`: test seams.
 */
export function adoptPlan(
  plan: PlainCopyPlan,
  env: Record<string, string | undefined>,
  copy: (source: string) => { readonly bin: string; readonly remove: () => void } = makePlainCopy,
  onExit: (remove: () => void) => void = removeOnExit,
): { readonly bin: string } {
  if (plan.kind === "refuse") throw new Error(plan.message);
  if (plan.kind === "as-is") return { bin: plan.bin };
  const c = copy(plan.source);
  onExit(c.remove);
  env.LETHAL_ALRUNNER_V3_PATH = c.bin;
  env.LETHAL_ALRUNNER_V3_GATED_FROM = plan.gatedFrom;
  console.log(
    `al-runner-v3 itest: ${plan.source} has a dotnet-sidecar/ beside it; gating a plain copy (R1369): ${c.bin}, LETHAL_ALRUNNER_V3_GATED_FROM=${plan.gatedFrom}`,
  );
  return { bin: c.bin };
}

/**
 * The build a record run measures, for R849's "only on `current`" check. On a copy plan that is the build the itest
 * copied: `makePlainCopy` checked the bytes are equal, and the path was not set by hand. Anything else is judged by
 * the path it runs, so a copy made by hand is still refused.
 */
export function recordedBuildOf(plan: PlainCopyPlan, bin: string): string {
  return plan.kind === "copy" ? plan.source : bin;
}

/** The part of `process` `removeOnExit` uses (a test passes a fake). */
export interface ExitSource {
  readonly pid: number;
  once(event: "exit", listener: () => void): unknown;
  on(event: NodeJS.Signals, listener: () => void): unknown;
  removeListener(event: "exit" | NodeJS.Signals, listener: () => void): unknown;
  listenerCount(event: NodeJS.Signals): number;
  kill(pid: number, signal: NodeJS.Signals): unknown;
}

/**
 * Runs `remove` when the process ends: on a normal exit, and on SIGINT or SIGTERM. With no listener, those signals
 * end the process without an `exit` event, so the copy would stay behind. A listener changes the default, though:
 * while one is registered the signal no longer ends the process. So on a signal this listener acts only when it is
 * the ONLY listener for it: it removes the copy, takes itself off and raises the signal again, so the process still
 * ends as it would have. When another listener is there (R955's graceful stop of a running session), it does nothing,
 * and that stop ends in a normal exit, which removes the copy; the binary is never deleted under a session still
 * stopping.
 */
export function removeOnExit(remove: () => void, proc: ExitSource = process): void {
  const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  const onSignal = (sig: NodeJS.Signals) => () => {
    if (proc.listenerCount(sig) > 1) return;
    remove();
    for (const [s, l] of handlers) proc.removeListener(s, l);
    proc.kill(proc.pid, sig);
  };
  const handlers = signals.map((s) => [s, onSignal(s)] as const);
  proc.once("exit", remove);
  for (const [s, l] of handlers) proc.on(s, l);
}
