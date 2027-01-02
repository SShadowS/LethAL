/** `--changed-tests`, the parts that need no backend: today's tests against the older run's. */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ChangeCause,
  type ChangedTests,
  type TestAppSide,
  changedTests,
} from "./changed-tests";
import { ChangedTestsRefusedError, type OlderRun } from "./changed-tests-older";
import { readAppJsonInputs } from "./digest-inputs";
import { discoverTests } from "./discovery";
import { mutantScopeOf } from "./mutant-scope";
import type { SessionConfig } from "./orchestrator";
import { closedWorldTag, parseDigestParts } from "./test-digest";
import { OPEN_WORLD, readTestAppSources } from "./testpage-scan";

/** More changed tests than this, and a full run is the better answer. */
export const MAX_CHANGED_TESTS = 100;

/** Everything else that leaves mutants or tests out makes the older run's facts not hold for this one. */
export function refuseSettingsBeside(
  cfg: Partial<SessionConfig>,
  backend: string,
  /** Switches of the environment that do the same, as the user wrote them. */
  switches: readonly string[] = [],
): void {
  if (backend !== "al-runner-v3")
    throw new ChangedTestsRefusedError(
      `--changed-tests runs on al-runner-v3 only, and this run's backend is ${backend}`,
    );
  // `exclude` is the config file's, and the older run must have had the same.
  const { changedTests: _flag, exclude: _file, ...rest } = cfg;
  const beside = [
    ...Object.keys(mutantScopeOf(rest)),
    ...(cfg.testsOnly !== undefined ? ["testsOnly"] : []),
    ...((cfg.excludeTests ?? []).length > 0 ? ["excludeTests"] : []),
    ...(cfg.keepOnlyTests !== undefined ? ["keepOnlyTests"] : []),
    ...(cfg.resume !== undefined ? ["resume"] : []),
    ...switches,
  ];
  if (beside.length > 0)
    throw new ChangedTestsRefusedError(
      `--changed-tests decides by itself what to measure, so it is refused beside: ${beside.join(", ")}`,
    );
}

/**
 * The older run's side. Its source goes to `scratch` and is read by the code that reads today's
 * project, so no second reader can disagree with the first. Removed again: it is the user's source.
 */
async function olderSide(
  older: OlderRun,
  scratch: string,
  shared: Pick<TestAppSide["inputs"], "dependencies" | "closedWorld">,
): Promise<TestAppSide> {
  const { files, manifest, buildSymbols } = older.source;
  if (buildSymbols === null)
    throw new ChangedTestsRefusedError(
      `run ${older.run.id} read its tests from a published package, not from a test project`,
    );
  try {
    for (const [path, text] of [...files, manifest]) {
      const to = join(scratch, path);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, text, "utf8");
    }
    const { filtered } = await discoverTests(scratch, { buildSymbols });
    const { buildInputs } = await readAppJsonInputs(scratch);
    return {
      files: await readTestAppSources(scratch),
      tests: filtered,
      inputs: { ...shared, buildInputs },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The changed tests, or a refusal when they are more than `max`. */
export async function changedSince(
  older: OlderRun,
  today: TestAppSide,
  a: {
    /** The older run's `test_digest_parts`. */
    readonly olderParts: unknown;
    readonly scratch: string;
    readonly mocksEndWithCodeunit: boolean;
    readonly max: number;
  },
): Promise<ChangedTests> {
  // Two sides are read alike. Where the two runs disagree on it, open-world: it follows more.
  const now = today.inputs.closedWorld ?? OPEN_WORLD;
  const then = parseDigestParts(a.olderParts)?.closedWorld ?? "none";
  const shared = {
    dependencies: today.inputs.dependencies,
    closedWorld: closedWorldTag(now) === then ? now : OPEN_WORLD,
  };
  const was = await olderSide(older, a.scratch, shared);
  const got = changedTests(
    was,
    { ...today, inputs: { ...today.inputs, ...shared } },
    a.mocksEndWithCodeunit,
  );
  const n = got.changed.length + got.added.length + got.gone.length;
  if (n <= a.max) return got;
  const causes = countCauses(got);
  throw new ChangedTestsRefusedError(
    `${n} test(s) are changed, new or gone since run ${older.run.id}, and the limit is ${a.max} (${causes}${got.everyTest !== undefined ? `; every test counts: ${got.everyTest}` : ""}). So many decide too much for a part of a run: make a full run (the same command without --changed-tests), or raise the limit with --max-changed-tests ${n}.`,
  );
}

/** `12 code, 3 mock, 1 new, 2 gone`; a test with two causes counts under both. */
export function countCauses(c: ChangedTests): string {
  const n = new Map<ChangeCause | "new" | "gone", number>();
  for (const t of c.changed) for (const cause of t.causes) n.set(cause, (n.get(cause) ?? 0) + 1);
  if (c.added.length > 0) n.set("new", c.added.length);
  if (c.gone.length > 0) n.set("gone", c.gone.length);
  return [...n].map(([cause, count]) => `${count} ${cause}`).join(", ");
}
