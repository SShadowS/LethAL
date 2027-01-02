/**
 * R1453 (PR-906; spec docs/superpowers/specs/2026-12-16-pr906-two-step-send.md): send a mutant's first two covering test
 * codeunits, and the rest only if they gave no confirmed kill. This file holds the switch and the pure parts.
 */

import type { TestMethodRef } from "./backend";

/**
 * `LETHAL_V3_PREFETCH_STEPS`, opt-in. `2`: two steps. `doubling`: 1, 1, 2, 4, 8 ... codeunits a step, by the same rules.
 * `count`: today's requests, plus the count of what two steps would have left out (the A/B's measuring tool, not in the
 * help). Unset or empty: off.
 */
export const PREFETCH_STEPS_ENV = "LETHAL_V3_PREFETCH_STEPS";
export type V3PrefetchSteps = 2 | "doubling" | "count";

export class AlRunnerV3PrefetchStepsRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-prefetch-steps-refused: ${PREFETCH_STEPS_ENV} is "${value}"; use 2 to send a mutant's test codeunits in two steps, doubling for steps of 1, 1, 2, 4, 8 ... codeunits, count to only count what that would leave out, or leave it unset (off)`,
    );
    this.name = "AlRunnerV3PrefetchStepsRefusedError";
  }
}

export function readPrefetchSteps(
  raw: string | undefined = process.env[PREFETCH_STEPS_ENV],
): V3PrefetchSteps | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "2") return 2;
  if (raw === "doubling" || raw === "count") return raw;
  throw new AlRunnerV3PrefetchStepsRefusedError(raw);
}

/** The A/B's file: every `V3StepRecord` of the run as JSON, written when the backend closes. Not in the help. */
export const PREFETCH_STEPS_OUT_ENV = "LETHAL_V3_PREFETCH_STEPS_OUT";

/**
 * What happened to a mutant that two steps could split, and the codeunits of its step 2 (`rest`). Under `doubling` the
 * `rest` of a `left-out` is what the steps not sent held, and of any other end everything after step 1.
 * `whole-at-start`: not split, because no prefetch of the batch had come back yet (R912). Which mutants these are can
 * differ from run to run, so a comparison of two runs leaves them out. Under `count`, `left-out` is what WOULD happen.
 */
export interface V3StepRecord {
  /** A mutant id is unique in its batch only. */
  readonly batch: number;
  readonly mutantId: string;
  readonly rest: ReadonlySet<number>;
  readonly end: "whole-at-start" | "left-out" | "sent";
  /** The mutant's turn came. After a stop the rest of a pack is never scored, and is not counted. */
  scored: boolean;
  /** Codeunits of a left-out `rest` that were asked for live after all, the time of those requests, and extra tries. */
  live: number;
  liveMs: number;
  retries: number;
  /** Kill checks in `rest` that got no answer: the one place where a left-out step 2 can move a verdict (spec, rule 3). */
  checksFailed: number;
}

/** Above this share of live codeunits the saving goes away in silence, so the run says it. Expected: 1.8 to 3.3 %. */
const LIVE_SHARE_LIMIT_PERCENT = 5;

/** The end of a run with the switch set: what two steps did, then a warning for each thing that did not go as it should. */
export function stepsSummary(
  steps: V3PrefetchSteps,
  records: readonly V3StepRecord[],
): readonly string[] {
  const scored = records.filter((r) => r.scored);
  const ended = (end: V3StepRecord["end"]) => scored.filter((r) => r.end === end);
  const leftOut = ended("left-out");
  const sum = (f: (r: V3StepRecord) => number): number => leftOut.reduce((n, r) => n + f(r), 0);
  const codeunits = sum((r) => r.rest.size);
  const [names, rest] =
    steps === "doubling" ? ["steps", "the later steps were"] : ["two steps", "step 2"];
  const start = `[lethal] al-runner-v3-prefetch-steps: ${steps} (R1453): ${leftOut.length + ended("sent").length} mutants could go in ${names}, ${ended("whole-at-start").length} more went whole because no prefetch had come back yet; ${rest}`;
  if (steps === "count")
    return [`${start} would be left out for ${leftOut.length} (${codeunits} test codeunits).`];
  const live = sum((r) => r.live);
  const share = codeunits === 0 ? 0 : (100 * live) / codeunits;
  const unchecked = leftOut.filter((r) => r.checksFailed > 0);
  const lines = [
    `${start} left out for ${leftOut.length} (${codeunits} test codeunits), of which ${live} codeunits ran live after all (${share.toFixed(1)} %); failed live requests sent again: ${sum((r) => r.retries)}; failed kill checks in a left-out codeunit: ${sum((r) => r.checksFailed)}.`,
  ];
  if (share > LIVE_SHARE_LIMIT_PERCENT)
    lines.push(
      `[lethal] al-runner-v3-prefetch-steps-live-share: ${share.toFixed(1)} % of the test codeunits that ${names} left out ran live after all (limit ${LIVE_SHARE_LIMIT_PERCENT} %). This changes no verdict and you need to do nothing. Part of the time that ${names} should save was lost.`,
    );
  if (unchecked.length > 0)
    lines.push(
      `[lethal] al-runner-v3-prefetch-steps-check-failed: the check of a kill got no answer, in a test codeunit that ${names} had left out: ${unchecked.map((r) => `${r.mutantId} (batch ${r.batch})`).join(", ")}. If the report has such a mutant as an error, a run without ${PREFETCH_STEPS_ENV} may have it as killed. No kill in the report is wrong because of this.`,
    );
  return lines;
}

/**
 * A mutant with fewer covering codeunits than this goes whole; step 1 is this many. Measured on the full DO run of
 * 2026-12-15 (R1453): among the mutants with 4 or more, the first two codeunits hold the killer for 80 % of the kills.
 */
const SPLIT_FROM_CODEUNITS = 4;
const STEP_ONE_CODEUNITS = 2;

/**
 * The codeunits of each step of a mutant, from its covering tests in the walk's order without kill counts; `undefined`: it
 * goes whole. Codeunit ids only: asking for a per-test call id would number it, and so change the requests.
 * `doubling` splits from 2 codeunits on, and each step holds as many as went before it: 1, 1, 2, 4, 8 ...
 */
export function stepsOf(
  steps: V3PrefetchSteps,
  order: readonly TestMethodRef[],
  o: {
    /** R937: never in a prefetch, so it takes no place. */
    readonly oneShot: (codeunit: number) => boolean;
    /** R857, R896: each of its tests is an entry of its own. */
    readonly perTest: (codeunit: number) => boolean;
  },
): readonly ReadonlySet<number>[] | undefined {
  const cus = [...new Set(order.map((r) => r.codeunitId))].filter((cu) => !o.oneShot(cu));
  const from = steps === "doubling" ? 2 : SPLIT_FROM_CODEUNITS;
  if (cus.length < from || cus.some(o.perTest)) return undefined;
  if (steps !== "doubling")
    return [new Set(cus.slice(0, STEP_ONE_CODEUNITS)), new Set(cus.slice(STEP_ONE_CODEUNITS))];
  const out = [new Set(cus.slice(0, 1))];
  for (let at = 1; at < cus.length; at *= 2) out.push(new Set(cus.slice(at, at * 2)));
  return out;
}
