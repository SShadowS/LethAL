/**
 * R1453 (PR-906; spec docs/superpowers/specs/2026-12-16-pr906-two-step-send.md): send a mutant's first two covering test
 * codeunits, and the rest only if they gave no confirmed kill. This file holds the switch and the pure parts.
 */

/**
 * `LETHAL_V3_PREFETCH_STEPS`, opt-in. `2`: two steps. `count`: today's requests, plus the count of what two steps would
 * have left out (the A/B's measuring tool, not in the help). Unset or empty: off.
 */
export const PREFETCH_STEPS_ENV = "LETHAL_V3_PREFETCH_STEPS";
export type V3PrefetchSteps = 2 | "count";

export class AlRunnerV3PrefetchStepsRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-prefetch-steps-refused: ${PREFETCH_STEPS_ENV} is "${value}"; use 2 to send a mutant's test codeunits in two steps, count to only count what that would leave out, or leave it unset (off)`,
    );
    this.name = "AlRunnerV3PrefetchStepsRefusedError";
  }
}

export function readPrefetchSteps(
  raw: string | undefined = process.env[PREFETCH_STEPS_ENV],
): V3PrefetchSteps | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "2") return 2;
  if (raw === "count") return "count";
  throw new AlRunnerV3PrefetchStepsRefusedError(raw);
}
