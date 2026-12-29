/**
 * `--changed-tests`: which older run its question is asked against, or by name why there is none.
 * The older run gives no verdict here. It only says which mutants need no answer, so what must be the
 * same is everything but the test source: a kill is otherwise lost for a reason nobody named.
 */
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { buildInputsRefusal } from "./build-inputs";
import type { MutantScope } from "./mutant-scope";
import { sameBuildSymbols } from "./preprocessor-symbols";
import {
  ISOLATION_AUTO_BUILD_TAG,
  type LendingSession,
  type ResultsStore,
  type RunRow,
  backendBuildRefusal,
} from "./store";
import type { TestSource } from "./test-source";

export class ChangedTestsRefusedError extends Error {
  constructor(message: string) {
    super(`changed-tests-refused: ${message}`);
    this.name = "ChangedTestsRefusedError";
  }
}

/** Not a failure: nothing to run. The CLI exits `NO_MUTABLE_LINES_EXIT_CODE` for it. */
export class NoTestChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoTestChangedError";
  }
}

export interface OlderRun {
  readonly run: RunRow;
  readonly source: TestSource;
  /** Finished runs newer than it that left mutants or tests out. */
  readonly skipped: number;
  /** Another LethAL made it, so a result that differs need not come from a test. */
  readonly otherLethal: boolean;
}

const FULL = "One full run (the same command without --changed-tests) makes a run it can use.";
const listed = (s: readonly string[] | null): string =>
  s === null ? "(not recorded)" : s.join(", ") || "(none)";

export function olderRunFor(
  store: Pick<ResultsStore, "finishedRuns" | "getRun" | "testSource">,
  now: {
    readonly projectPath: string;
    readonly session: LendingSession;
    /** This session's scope without `changedTests`: `{}`, or the `exclude` of the config file. */
    readonly scope: MutantScope;
    readonly symbols: readonly string[];
    /** `sessionFingerprint` of the same session without the flag. */
    readonly fingerprint: string;
    /** The test app's dependency fingerprint; undefined when it could not be taken. */
    readonly deps: string | undefined;
    /** Why the .NET helper, demo data or a file of the test project that is not `.al` differs. */
    readonly inputsChange: (row: RunRow) => string | undefined;
  },
): OlderRun {
  if (now.session.runnerBuild?.endsWith(ISOLATION_AUTO_BUILD_TAG) === true)
    throw new ChangedTestsRefusedError(
      'this session runs under "alRunnerV3.isolation": "auto", which chooses each codeunit\'s mode by its own baseline, so two runs need not agree. Set it to "test", and make the full run with that too.',
    );
  let skipped = 0;
  for (const id of store.finishedRuns(now.projectPath, now.session.backend)) {
    const run = store.getRun(id);
    if (run === null) throw new Error(`olderRunFor: run ${id} is gone`);
    const { mutantScope, testNarrowing } = run;
    if (mutantScope === null || testNarrowing === null)
      throw new ChangedTestsRefusedError(
        `run ${id} did not record what it left out, so it is not known to be a full run. ${FULL}`,
      );
    if (
      JSON.stringify(mutantScope) !== JSON.stringify(now.scope) ||
      Object.values(testNarrowing).some((left) => left.length > 0)
    ) {
      skipped++;
      continue;
    }
    const why = differs(run, now);
    if (why !== undefined) throw new ChangedTestsRefusedError(`run ${id}: ${why}. ${FULL}`);
    const source = store.testSource(id);
    if (source === null)
      throw new ChangedTestsRefusedError(
        `run ${id} did not keep the source of its tests, or that is damaged, so what changed is not known. ${FULL}`,
      );
    const lethal = now.session.buildInputs?.lethal;
    return { run, source, skipped, otherLethal: run.buildInputs?.lethal !== lethal };
  }
  throw new ChangedTestsRefusedError(
    `this store holds no finished full run of ${now.projectPath} on ${now.session.backend}${skipped > 0 ? ` (${skipped} finished run(s) left out other mutants or tests than this one)` : ""}. ${FULL}`,
  );
}

/** The first difference; the fingerprint last, because it cannot say what differs. */
function differs(run: RunRow, now: Parameters<typeof olderRunFor>[1]): string | undefined {
  const build = backendBuildRefusal(run, now.session);
  if (build !== undefined) return build;
  if (run.identityScheme !== IDENTITY_SCHEME)
    return `its mutants were named under identity scheme ${run.identityScheme}, this LethAL uses ${IDENTITY_SCHEME}`;
  if (run.buildSymbols === null || !sameBuildSymbols(run.buildSymbols, now.symbols))
    return `it was built with preprocessor symbols ${listed(run.buildSymbols)}, this build uses ${listed(now.symbols)}`;
  const [was, is] = [run.buildInputs, now.session.buildInputs];
  if (is !== undefined) {
    // Another LethAL is allowed (`otherLethal`); one that changed while that run went on is not.
    const same = was !== null && was.lethal !== null ? { ...was, lethal: is.lethal } : was;
    const other = buildInputsRefusal(run.id, same, is);
    if (other !== undefined) return other.why;
    if (was?.mutantTimeoutMs !== is.mutantTimeoutMs)
      return `a mutant's time limit was ${was?.mutantTimeoutMs} there and is ${is.mutantTimeoutMs} here (--mutant-timeout-ms)`;
  }
  const inputs = now.inputsChange(run);
  if (inputs !== undefined) return inputs;
  if (run.testAppDeps === null || run.testAppDeps !== now.deps)
    return "the packages the test app depends on are not the same, or that is not known";
  if (run.configFingerprint !== now.fingerprint)
    return "it ran with other settings (test folder, operators, licence, environment, companies, isolation or another al-runner setting)";
  return undefined;
}
