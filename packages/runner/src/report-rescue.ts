/**
 * R1587: what is kept when `buildReport` itself throws: exactly its two arguments. A repaired LethAL cannot resume the run
 * (R1523), so its report is then made by hand with `reportFromRescue`. No command reads the file. It holds source text, as
 * the report does, and nothing of the config but what the report itself shows.
 */
import type { RunEvent } from "./events";
import { type SessionReport, buildReport } from "./report";
import type { FoldStatics } from "./report-fold";

export function rescueText(statics: FoldStatics, events: readonly RunEvent[]): string {
  // `carryDisabled` is the one Set in there; JSON would write it as `{}`.
  return JSON.stringify({ statics, events }, (_key, v) => (v instanceof Set ? [...v] : v));
}

export function reportFromRescue(text: string): SessionReport {
  const { statics, events } = JSON.parse(text);
  return buildReport(
    {
      ...statics,
      ...(statics.carryDisabled !== undefined
        ? { carryDisabled: new Set(statics.carryDisabled) }
        : {}),
    },
    events,
  );
}

/** `buildReport`, and on a throw the rescue file: its place goes into the message, and never hides the first error. */
export function buildReportOrRescue(
  statics: FoldStatics,
  events: readonly RunEvent[],
  rescue: ((text: string) => string) | undefined,
): SessionReport {
  try {
    return buildReport(statics, events);
  } catch (err) {
    if (rescue === undefined) throw err;
    const first = err instanceof Error ? err.message : String(err);
    let where: string;
    try {
      where = `The run's results are not lost: what the report is made from is in ${rescue(rescueText(statics, events))}. That file holds source text, so do not post it in public (R1587).`;
    } catch (e) {
      where = `What the report is made from could not be saved either: ${e instanceof Error ? e.message : String(e)} (R1587).`;
    }
    throw new Error(`the report could not be built: ${first}\n${where}`, { cause: err });
  }
}
