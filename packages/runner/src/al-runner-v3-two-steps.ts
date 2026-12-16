/**
 * R1453 (PR-906; spec docs/superpowers/specs/2026-12-16-pr906-two-step-send.md): send a mutant's first two covering test
 * codeunits, and the rest only if they gave no confirmed kill. This file holds the switch and the pure parts.
 */

import type { TestMethodRef } from "./backend";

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

/**
 * What happened to a mutant that two steps could split, and how many codeunits its step 2 holds (`rest`).
 * `whole-at-start`: not split, because no prefetch of the batch had come back yet (R912). Which mutants these are can
 * differ from run to run, so a comparison of two runs leaves them out. Under `count`, `left-out` is what WOULD happen.
 */
export interface V3StepRecord {
  readonly rest: number;
  readonly end: "whole-at-start" | "left-out" | "sent";
}

/**
 * A mutant with fewer covering codeunits than this goes whole; step 1 is this many. Measured on the full DO run of
 * 2026-12-15 (R1453): among the mutants with 4 or more, the first two codeunits hold the killer for 80 % of the kills.
 */
const SPLIT_FROM_CODEUNITS = 4;
const STEP_ONE_CODEUNITS = 2;

/**
 * Step 1's codeunits of a mutant, from its covering tests in the walk's order without kill counts; `undefined`: it goes
 * whole. Codeunit ids only: asking for a per-test call id would number it, and so change the requests.
 */
export function stepOneOf(
  order: readonly TestMethodRef[],
  o: {
    /** R937: never in a prefetch, so it takes no place. */
    readonly oneShot: (codeunit: number) => boolean;
    /** R857, R896: each of its tests is an entry of its own. */
    readonly perTest: (codeunit: number) => boolean;
  },
): ReadonlySet<number> | undefined {
  const cus = [...new Set(order.map((r) => r.codeunitId))].filter((cu) => !o.oneShot(cu));
  if (cus.length < SPLIT_FROM_CODEUNITS || cus.some(o.perTest)) return undefined;
  return new Set(cus.slice(0, STEP_ONE_CODEUNITS));
}
