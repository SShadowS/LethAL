/**
 * R736: every live gate that calls `runSession` collects the run's `warning` events and checks the
 * SORTED, DE-DUPLICATED set of warning CODES against a committed expectation (`GATE_WARNINGS` in
 * `gate-expected.ts`). Codes only: messages carry ids and versions and are never compared.
 *
 * The gate never writes the expectation (R332's rule). To fill one in: run the gate with
 * `LETHAL_ITEST_OBSERVE_WARNINGS=1`, explain each code, pre-commit the set, then add it to
 * `GATE_WARNINGS` by hand. An observe run asserts nothing about warnings and always ends as a
 * non-pass (exit 3, a failed receipt), exactly as a baseline record run does.
 */
import type { EventSubscriber } from "../src/events";
import {
  GATE_WARNINGS,
  LAST_BUILD_WITHOUT_NEAREST_DOTNET,
  NEAREST_DOTNET_FLAGGED,
} from "./gate-expected";

export const OBSERVE_WARNINGS_ENV = "LETHAL_ITEST_OBSERVE_WARNINGS";

/** Thrown when the observed codes differ from the committed set. */
export class GateWarningsMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateWarningsMismatchError";
  }
}

/** Thrown when a gate leg has no committed warning set. */
export class GateWarningsUnrecordedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateWarningsUnrecordedError";
  }
}

/** Thrown at the end of an observe run: never a pass. The gate exits 3. */
export class WarningsObservedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WarningsObservedError";
  }
}

/** True when observe mode is on. Any value other than unset, empty or "1" throws. */
export function observeRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[OBSERVE_WARNINGS_ENV];
  if (raw === undefined || raw === "") return false;
  if (raw === "1") return true;
  throw new Error(
    `${OBSERVE_WARNINGS_ENV}=${JSON.stringify(raw)} is not valid. Set it to 1, or unset it.`,
  );
}

export interface WarningCollector {
  readonly subscriber: EventSubscriber;
  /** Sorted, unique codes seen so far. */
  codes(): string[];
  /** One example message per code. */
  examples(): Readonly<Record<string, string>>;
}

export function collectWarnings(): WarningCollector {
  observeRequested(); // refuse a bad value before the run, not after
  const first = new Map<string, string>();
  return {
    subscriber: (event) => {
      if (event.type === "warning" && !first.has(event.code)) first.set(event.code, event.message);
    },
    codes: () => [...first.keys()].sort(),
    examples: () => Object.fromEntries(first),
  };
}

/**
 * R852: seen, printed, never a mismatch. One renew blip is a brief moment on the server, not a
 * property of the build, so a gate must not fail on it. The gate's log shows one line per leg that
 * had any, because the collector keeps the first message of each code.
 * PR-264 (PR-252 amendment 3): `run-suspended` too. server1 suspends (the owner keeps it on), and
 * deadlines are monotonic, so a sleep cannot move a verdict; its message carries the length.
 * PR-294: `al-runner-v3-pinned-not-current` too: a private gate of a gated non-current build is on purpose.
 * PR-584: `run-suspend-log` and `run-timings-void` too: the host's suspend log's verdict for the run follows the host,
 * not the build. A gate whose timings are VOID (the log shows a suspend, or cannot vouch) is re-run by the owner's rule.
 */
export const LOGGED_ONLY: ReadonlySet<string> = new Set([
  "lease-renew-blip",
  "run-suspended",
  "al-runner-v3-pinned-not-current",
  "run-suspend-log",
  // PR-589 (R1293): the tier-slowdown monitor dropped most readings by the suspend log: it follows the host too.
  "tier-slowdown-sleep-dropped",
  "run-timings-void",
  // PR-658 (R1336): the freeze watch follows the host too: a freeze, or a watch that cannot vouch.
  "run-froze",
  "run-freeze-watch-blind",
  // R1484 (PR-935): the known-pair caveat follows the al-runner build's upstream commits, not the code a gate measures.
  "al-runner-v3-known-pair",
]);

export function assertGateWarnings(
  gate: string,
  leg: string,
  observed: readonly string[],
  expected: readonly string[] | undefined,
  examples: Readonly<Record<string, string>> = {},
): void {
  const key = `${gate}/${leg}`;
  if (expected === undefined) {
    throw new GateWarningsUnrecordedError(
      `${key}: no committed warning set (GATE_WARNINGS["${key}"] in gate-expected.ts). Observed ${JSON.stringify(observed)}. Record it by hand: run the gate with ${OBSERVE_WARNINGS_ENV}=1, explain each code, pre-commit the set, then add it to GATE_WARNINGS. The gate never records it itself.`,
    );
  }
  for (const code of observed.filter((c) => LOGGED_ONLY.has(c))) {
    console.log(`[gate-warnings] ${key}: ${code}: ${examples[code] ?? "(no message)"}`);
  }
  const obs = new Set(observed.filter((c) => !LOGGED_ONLY.has(c)));
  const exp = new Set(expected);
  const extra = [...obs].filter((c) => !exp.has(c)).sort();
  const missing = [...exp].filter((c) => !obs.has(c)).sort();
  if (extra.length === 0 && missing.length === 0) return;
  // R852: the codes alone left a one-off failure unreadable; the message says what happened.
  const said = extra.flatMap((c) => (examples[c] !== undefined ? [` ${c}: ${examples[c]}`] : []));
  throw new GateWarningsMismatchError(
    `${key}: warning codes differ from the committed set. Extra: ${JSON.stringify(extra)}. Missing: ${JSON.stringify(missing)}. Observed: ${JSON.stringify([...obs].sort())}.${said.join("")}`,
  );
}

/**
 * PR-98: a `LETHAL_ITEST_V3_WORKERS > 1` leg must start as many lanes as it asked. Throws by name when the
 * `al-runner-v3-lanes-started` notice is missing, unreadable, or reports fewer lanes than `asked`.
 */
export function assertLanesStarted(message: string | undefined, asked: number): void {
  const m = message === undefined ? null : /(\d+) of (\d+) lanes started/.exec(message);
  const started = m?.[1] === undefined ? undefined : Number(m[1]);
  if (started === undefined || started < asked)
    throw new Error(
      `al-runner-v3-itest-lanes-short: ${asked} lanes asked, the lanes-started notice says ${started ?? "nothing readable"} (${message ?? "no notice"})`,
    );
}

/** Observe mode: print the line and one example per code. Asserts nothing. */
export function printObserved(gate: string, leg: string, w: WarningCollector): void {
  console.log(`[gate-warnings] ${gate}/${leg}: ${JSON.stringify(w.codes())}`);
  for (const [code, message] of Object.entries(w.examples())) {
    console.log(`[gate-warnings]   ${code}: ${message}`);
  }
}

/**
 * R1590: a v3 leg's committed set, for the al-runner build that ran it. A build that prints the nearest-.NET line (the report has
 * `nearestDotnet`) has `flagged` on its serve rows, so R949's "not known" is not said; and it has the line's own warning exactly
 * when a test is flagged. The gates run offline, where the line comes at the start.
 */
export function expectedV3Warnings(
  key: string,
  nearest: { readonly flaggedTests?: readonly string[] } | undefined,
): readonly string[] | undefined {
  const committed = GATE_WARNINGS[key];
  if (committed === undefined || nearest === undefined) return committed;
  return [
    ...committed.filter((c) => c !== "al-runner-v3-serve-flagged-unknown"),
    ...(nearest.flaggedTests?.length !== 0 ? ["al-runner-v3-nearest-dotnet"] : []),
  ];
}

/**
 * R1590: `expectedV3Warnings` believes the report, so these numbers do not: on the last build without the line no session has the
 * field. On a later one (`current` only moves forward) no session's list is unknown, since a gate session is offline and measures
 * its own baseline; and each pinned session has as many flagged tests that passed as written down before. `undefined`: as expected.
 */
export function nearestDotnetMismatch(
  leg: string,
  buildVersion: string | undefined,
  r: {
    readonly nearestDotnet?: { readonly flaggedTests?: readonly string[] };
    readonly baselinePassed?: readonly string[];
  },
): string | undefined {
  const flagged = r.nearestDotnet?.flaggedTests;
  const passed = new Set(r.baselinePassed);
  const got =
    r.nearestDotnet === undefined
      ? "no nearestDotnet"
      : `${flagged?.filter((t) => passed.has(t)).length ?? "unknown"} flagged`;
  const old = buildVersion?.includes(LAST_BUILD_WITHOUT_NEAREST_DOTNET) === true;
  const pin = NEAREST_DOTNET_FLAGGED[leg];
  if (!old && pin === undefined && got !== "unknown flagged") return undefined;
  const want = old ? "no nearestDotnet" : `${pin ?? "a known number of"} flagged`;
  if (got === want) return undefined;
  const cache =
    !old && r.nearestDotnet === undefined
      ? " Is the .NET version of the gate's BC build now known, for example because a run with downloads on filled the cache? Then nothing is wrong with al-runner."
      : "";
  return `${leg}: ${got}, pre-committed ${want} on ${buildVersion ?? "a build with no version"} (R1590).${cache}`;
}

/** Call after each runSession: assert the leg's set, or print it in observe mode. */
export function checkGateWarnings(
  gate: string,
  leg: string,
  w: WarningCollector,
  env: NodeJS.ProcessEnv = process.env,
  expected: readonly string[] | undefined = GATE_WARNINGS[`${gate}/${leg}`],
): void {
  if (observeRequested(env)) {
    printObserved(gate, leg, w);
    return;
  }
  assertGateWarnings(gate, leg, w.codes(), expected, w.examples());
}

/**
 * Call in a `catch` around a leg whose run threw. Rule: the run's OWN error always wins, so a
 * throwing run never asserts its warnings (a warning error must not replace or hide it). Its codes
 * are printed in both modes, so a failed observe or normal run still shows them.
 */
export function settleThrown(gate: string, leg: string, w: WarningCollector): void {
  console.log(`[gate-warnings] ${gate}/${leg}: the run threw; codes below are NOT asserted`);
  printObserved(gate, leg, w);
}

/** True for the two errors a gate must never swallow or reclassify as the run's own failure. */
export function isGateWarningsError(err: unknown): boolean {
  return err instanceof GateWarningsMismatchError || err instanceof GateWarningsUnrecordedError;
}

/** Call first in each gate's main: refuses a bad observe value before any server work. */
export function preflightObserve(env: NodeJS.ProcessEnv = process.env): void {
  observeRequested(env);
}

/** The gate's closing line: never says PASS in an observe run. */
export function gateEndLine(
  label: string,
  suffix = "",
  env: NodeJS.ProcessEnv = process.env,
): string {
  return observeRequested(env)
    ? `${label} itest: OBSERVED (exit 3, not a pass)`
    : `${label} itest: PASS${suffix}`;
}

/**
 * The gate's last step. An observe run throws (the gate's catch exits 3 with a failed receipt);
 * otherwise `emitPass` writes the pass receipt.
 */
export async function finishGate(
  emitPass: () => Promise<void>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (observeRequested(env)) {
    throw new WarningsObservedError(
      `observe run (${OBSERVE_WARNINGS_ENV}=1): warning sets printed, none asserted. This is never a pass. Add the explained sets to GATE_WARNINGS and re-run without the variable.`,
    );
  }
  await emitPass();
}

/** The exit code a gate's catch uses for this error, or `otherwise`. */
export function nonPassExit(err: unknown, otherwise: number): number {
  return err instanceof WarningsObservedError ? 3 : otherwise;
}
