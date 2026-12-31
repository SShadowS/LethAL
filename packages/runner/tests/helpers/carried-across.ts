import type { MutantManifestEntry } from "@lethal/schemata";
import { provenMutants } from "../../src/changed-tests-plan";
import { recordedCarrySideOf } from "../../src/orchestrator";
import type { ResultsStore } from "../../src/store";

/**
 * R391, R474: which mutants of the store's newest run are proven to be a mutant of run `from`, by the lookup
 * `--changed-tests` makes: `<file> @<line> <verdict in run from>`, or `new` when nothing proves it. Only for `operator`.
 * A run that hid a site, or was made by another LethAL, is `runSession`'s own business and not asked here.
 */
export function carriedAcross(store: ResultsStore, from: number, operator: string): string[] {
  const { id } = store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number };
  const run = store.getRun(id);
  if (run === null || id === from) throw new Error(`carriedAcross: no run after run ${from}`);
  const now = recordedCarrySideOf(run, run.buildInputs ?? undefined);
  if (now.hash === null || now.twins === null)
    throw new Error(`carriedAcross: run ${id} has no facts`);
  const rows = store.mutantVerdicts(id);
  const was = store.mutantVerdicts(from);
  const is = rows.map(
    (r) =>
      ({
        mutantId: `${r.rowId}`,
        file: r.file,
        astHash: r.astHash,
        codeunitName: r.codeunitName,
        procedureName: r.procedureName ?? "",
        operatorName: r.operatorName,
        operatorVersion: `${r.operatorMajor}.0.0`,
        identityOrdinal: r.identityOrdinal,
        ...(r.memberHash !== null ? { memberHash: r.memberHash } : {}),
      }) as MutantManifestEntry,
  );
  const proven = provenMutants({
    was,
    is,
    same: {
      recorded: recordedCarrySideOf(store.getRun(from), run.buildInputs ?? undefined),
      current: { hash: now.hash, twins: now.twins, dependencyHash: now.dependencyHash },
      disabled: new Set(),
      hiddenFiles: [],
    },
  });
  const verdicts = new Map(was.map((r) => [proven.get(r.rowId), r.verdict]));
  return rows
    .filter((r) => r.operatorName === operator)
    .map((r) => `${r.file} @${r.line} ${verdicts.get(`${r.rowId}`) ?? "new"}`)
    .sort();
}
