// R1585: why al-runner v3 refused tests that call .NET, read from al-runner's own texts: its line at the start of a run, and the
// message of a refused test. LethAL never works out the state of al-runner's cache itself. A reworded reason is "not-determined"
// with the text quoted, never silence.
import { compareCodeUnits } from "@lethal/schemata";
import { V3_NOT_RUN_SUFFIX } from "./al-runner-v3-backend";
import type { TestVerdict } from "./backend";

/**
 * - `offline`: the file with the .NET version of the run's BC build is not in al-runner's cache, and downloads are off.
 * - `withdrawn`: Microsoft's feed does not have that build (HTTP 404).
 * - `not-determined`: any other reason, for example a .NET helper that is not built.
 */
export type DotnetCause =
  | { readonly cause: "offline"; readonly build: string; readonly missingFile: string }
  | { readonly cause: "withdrawn"; readonly build: string }
  | { readonly cause: "not-determined"; readonly reason: string };

export type DotnetRefusalGroup = DotnetCause & { readonly tests: readonly string[] };

const START_LINE = /^warning: every DotNet call of this run will be refused: (.*)$/m;
const REFUSED = /^NotRun: out-of-scope: dotnet-unavailable\b:? ?(?:DotNet '[^']*' )?/;
const OF_BUILD =
  /^the \.NET runtime of BC build (\d+(?:\.\d+)+)'s service tier is not known: (.*)$/s;
const NOT_CACHED = / is not in the artifact cache \((.+)\) and downloading is off\b/;
const NOT_PUBLISHED = /: not found \(HTTP 404\)$/;

function causeOf(reason: string): DotnetCause {
  const [, build, why] = OF_BUILD.exec(reason) ?? [];
  if (build !== undefined && why !== undefined) {
    const missingFile = NOT_CACHED.exec(why)?.[1];
    if (missingFile !== undefined) return { cause: "offline", build, missingFile };
    if (NOT_PUBLISHED.test(why)) return { cause: "withdrawn", build };
  }
  return { cause: "not-determined", reason };
}

/** al-runner's line at the start of an offline run (from edge aebcadde0), or `undefined` when `text` has none. */
export function dotnetStartCause(text: string): DotnetCause | undefined {
  const reason = START_LINE.exec(text)?.[1]?.trim();
  return reason === undefined ? undefined : causeOf(reason);
}

/** al-runner did not know the .NET version of `build`, and ran .NET with `dotnet`, the version of `usedBuild`. */
export interface NearestDotnet {
  readonly build: string;
  readonly dotnet: string;
  readonly usedBuild: string;
}

/**
 * `flaggedTests`: the baseline tests al-runner flagged, whatever their outcome, for this or another reason. Absent: not known which
 * tests called .NET. `exact` (R1601): al-runner named its reasons, so the list holds only tests that used that .NET version, in a
 * .NET call or a report render. An intersection, not `extends`: the schema generator does not read `extends`.
 */
export type NearestDotnetNote = NearestDotnet & {
  readonly flaggedTests?: readonly string[];
  readonly exact?: true;
};

/** R1601: al-runner's id (from edge 29195bb39) for a test that used the .NET version of another build. */
export const DOTNET_ASSUMPTION = "dotnet-version-inherits-nearest-measured";

/**
 * The list for a baseline. Exact only when every flagged test came with its reasons (older builds give none), and no test was
 * stopped by LethAL's own deadline: al-runner gave no row for that one, so nobody knows whether it called .NET.
 */
export function dotnetTestsOf(
  baseline: readonly (Pick<TestVerdict, "outcome" | "flagged" | "assumptions"> & {
    readonly test: string;
  })[],
): Pick<NearestDotnetNote, "flaggedTests" | "exact"> {
  const flagged = baseline.filter((b) => b.flagged === true);
  const names = (of: typeof flagged) => of.map((b) => b.test);
  return flagged.every((b) => b.assumptions !== undefined) &&
    baseline.every((b) => b.outcome !== "deadline-exceeded")
    ? {
        flaggedTests: names(flagged.filter((b) => b.assumptions?.includes(DOTNET_ASSUMPTION))),
        exact: true,
      }
    : { flaggedTests: names(flagged) };
}

/** Two notes of one run: every flagged test of both; not known when one of them does not know; exact only when both are. */
export function mergeNearestDotnet(
  a: NearestDotnetNote | undefined,
  b: NearestDotnetNote,
): NearestDotnetNote {
  const { build, dotnet, usedBuild } = a ?? b;
  const known = a === undefined ? [] : a.flaggedTests;
  return {
    build,
    dotnet,
    usedBuild,
    ...(known !== undefined && b.flaggedTests !== undefined
      ? {
          flaggedTests: [...new Set([...known, ...b.flaggedTests])],
          ...(b.exact === true && (a === undefined || a.exact === true)
            ? { exact: true as const }
            : {}),
        }
      : {}),
  };
}

const NEAREST_LINE =
  /^warning: the \.NET version of BC build (\d+(?:\.\d+)+) is not known, using \.NET (\S+) of BC build (\d+(?:\.\d+)+) \(tests that use DotNet are flagged\)/m;

/**
 * al-runner's line (from edge 4b95b2943), or `undefined` when `text` has none. It comes at the start with downloads off, and at
 * the first .NET call with downloads on, which can be in setup code outside every test.
 */
export function nearestDotnetOf(text: string): NearestDotnet | undefined {
  const [, build, dotnet, usedBuild] = NEAREST_LINE.exec(text) ?? [];
  return build === undefined || dotnet === undefined || usedBuild === undefined
    ? undefined
    : { build, dotnet, usedBuild };
}

/** The cause of a test that al-runner refused because it could not run .NET; `undefined` for every other text. */
export function dotnetRefusalOf(message: string): DotnetCause | undefined {
  if (!REFUSED.test(message)) return undefined;
  const [own = message] = message.split(V3_NOT_RUN_SUFFIX); // LethAL's own words come after al-runner's
  return causeOf(own.replace(REFUSED, "").trim());
}

/** Tests by cause, the largest group first. */
export function groupDotnetRefusals(
  refused: ReadonlyMap<string, DotnetCause>,
): readonly DotnetRefusalGroup[] {
  const groups = new Map<string, { cause: DotnetCause; tests: string[] }>();
  for (const [test, cause] of refused) {
    const key = JSON.stringify(cause);
    const hit = groups.get(key);
    if (hit !== undefined) hit.tests.push(test);
    else groups.set(key, { cause, tests: [test] });
  }
  return [...groups]
    .sort(([a, x], [b, y]) => y.tests.length - x.tests.length || compareCodeUnits(a, b))
    .map(([, g]) => ({ ...g.cause, tests: g.tests.sort(compareCodeUnits) }));
}

/** The cause in a few words, for a count. */
export function dotnetCauseText(c: DotnetCause): string {
  switch (c.cause) {
    case "offline":
      return `the .NET version of BC ${c.build} is not in al-runner's cache, and downloads are off`;
    case "withdrawn":
      return `Microsoft's feed does not have BC ${c.build} (HTTP 404), so its .NET version is not known`;
    case "not-determined":
      return `al-runner says: ${c.reason}`;
  }
}

/** A resumed run can reuse its stored baseline, and nothing in the run's identity covers a file in al-runner's cache. */
const NEW_RUN = "Then start a new run, not a `--resume`.";

function advice(c: DotnetCause): string {
  switch (c.cause) {
    case "offline":
      return ` Run once with "alRunnerV3.downloadDemoData": true, which works while Microsoft publishes that build; or copy the missing file "${c.missingFile}" from an installation of BC ${c.build}. ${NEW_RUN}`;
    case "withdrawn":
      return ` Allowing downloads does not help. Set "alRunnerV3.bcVersion" to a build that Microsoft still publishes. Or run once with "alRunnerV3.downloadDemoData": false: al-runner then names the missing file, and you can copy it from an installation of BC ${c.build}. ${NEW_RUN}`;
    case "not-determined":
      return "";
  }
}

/** One plain line, after the first call to al-runner has ended: al-runner prints its own in every offline run, also when no test calls .NET. */
export function dotnetStartLine(c: DotnetCause): string {
  return `[lethal] A test that calls .NET will be refused in this run, and what only it would kill is not measured: ${dotnetCauseText(c)}.${advice(c)} (R1585)`;
}

/** R1590: the fact in a few words. */
export function nearestDotnetText(n: NearestDotnet): string {
  return `the .NET version of BC ${n.build} is not known, so al-runner runs .NET calls with .NET ${n.dotnet}, the version of BC ${n.usedBuild}`;
}

/** R1590: one plain line, as `dotnetStartLine`. */
export function nearestDotnetLine(n: NearestDotnet): string {
  return `[lethal] In this run ${nearestDotnetText(n)}. A test that calls .NET can behave differently on the real build (R1590)`;
}

/** R1590: how many tests it can concern. `undefined`: not known (`NearestDotnetNote`). */
export function nearestDotnetReach({ flaggedTests, exact }: NearestDotnetNote): string {
  if (flaggedTests === undefined) return "How many tests call .NET is not known in this run";
  return exact === true
    ? `${flaggedTests.length} baseline test(s) used that .NET version, in a .NET call or a report render`
    : `At most ${flaggedTests.length} baseline test(s), among them every one that called .NET`;
}

/** R1590: the warning, once per run, when a baseline test is flagged or the flags are not known. */
export function nearestDotnetWarning(n: NearestDotnetNote): string {
  const names =
    n.flaggedTests === undefined
      ? "al-runner first said it after a baseline, so .NET was called under a mutant, or the baseline is of another run."
      : `${n.exact === true ? "" : "al-runner marks tests for other reasons too, so the number can be high. "}The report has the final list (\`nearestDotnet.flaggedTests\`).`;
  return `[lethal] al-runner-v3-nearest-dotnet: ${nearestDotnetText(n)}. ${nearestDotnetReach(n)}. ${names} A verdict that rests on a test that uses that .NET version is not proven for BC ${n.build} (R1590).`;
}

/** The warning after a baseline in which al-runner refused tests for .NET. */
export function dotnetRefusedWarning(groups: readonly DotnetRefusalGroup[]): string {
  const total = groups.reduce((n, g) => n + g.tests.length, 0);
  const each = groups.map((g) => `${g.tests.length} test(s): ${dotnetCauseText(g)}.${advice(g)}`);
  return `[lethal] al-runner-v3-dotnet-refused: al-runner refused ${total} test(s) at baseline because it could not run .NET. ${each.join(" ")} The tests are in the report's \`notRunCauses.dotnet\`; the survivors they could have killed say so in \`unjudged\` (R1585).`;
}
