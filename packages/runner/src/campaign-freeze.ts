/**
 * Archive a stage's report and freeze its per-mutant verdicts to a committed file (Task 3, DO live
 * campaign spec 2026-08-03, "so this campaign is not the next one's dead anchor").
 *
 * The 2026-07-28 anchor died because its per-mutant record lived only in a scratch `--out` and a
 * `mkdtemp` sqlite — outside the worktree, outside git, gone the moment the temp dir was reaped.
 * Only the aggregate survived, in prose, and a whole campaign gate had to be redesigned around its
 * absence (see `campaign-anchors.ts`'s doc comment). This campaign's stated undo is
 * `git worktree remove`, which deletes everything under the worktree that was never committed —
 * so a stage's evidence has to be copied out to a COMMITTED path and diffed against a COMMITTED
 * baseline before the next stage is allowed to start.
 *
 * `assertMatchesBaseline` (packages/runner/itest/baseline-guard.ts) does the durable half: it
 * records a fresh baseline when none exists and THROWS on any per-mutant difference when one
 * does, keyed on semantic identity (astHash/codeunitName/operatorName/operatorMajor), never on
 * mutantCode or file:line — which is the identity a re-batching run can shift.
 *
 * Order matters twice over. `assertMatchesBaseline` runs BEFORE the report is archived, so the
 * archived `<stage>.report.json` and `<stage>.baseline.json` always describe the same per-mutant
 * verdicts; a mismatching report is archived under `<stage>.mismatch[-n].report.json` instead of
 * over the corresponding pair. And `assertCardinality` (`./campaign-anchors.ts`) runs FIRST of
 * all, independently of any I/O against
 * the records directory, because `assertMatchesBaseline` self-records when its target file is
 * absent: a cardinality check that ran AFTER the copy/baseline step would let an empty or
 * truncated report freeze itself as its own baseline on the very first stage, and every later stage
 * would then compare against that hollow baseline and agree forever — the empty-vs-empty failure
 * this project is named for, just deferred one step.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertMatchesBaseline, isCoverageMode } from "../itest/baseline-guard";
import { assertCardinality } from "./campaign-anchors";
import { type CampaignManifest, resolveRecordsDir } from "./campaign-manifest";
import { REDACTION_MARKER } from "./explain";
import { type SessionReport, refuseUnfinishedRecheck } from "./report";
import { refuseRetiredV2Report } from "./v2-retired";

// `findRepoRoot`'s public surface (used by nothing outside this module today, per a repo-wide
// grep, but exported since Task 2 landed) is unchanged: same walk-up, same refusal, just now
// shared infrastructure that lives in `campaign-manifest.ts` alongside the manifest reader that
// needs the identical mechanism. Re-exported here so this stays a compatible move, not a break.
export { findRepoRoot } from "./campaign-manifest";

/**
 * This campaign's own manifest — the recordsDir this module has defaulted to since it was
 * written (`docs/campaign/2026-08-03-do`), now expressed as a `CampaignManifest` value flowing
 * through the same `resolveRecordsDir()` a future campaign's manifest-supplied value will use
 * (`campaign-manifest.ts`), instead of an independently hardcoded `join`. This directory name
 * still has to be written down somewhere for THIS campaign's own zero-arg default — Task 3's CLI
 * subcommands are where a *different* campaign's manifest gets read from disk and threaded
 * through `freezeStageTo` directly, bypassing this default entirely.
 */
const THIS_CAMPAIGN_MANIFEST: CampaignManifest = {
  recordsDir: "docs/campaign/2026-08-03-do",
  campaignId: "2026-08-03-do",
};

/**
 * The records directory this campaign's zero-arg `freezeStage` defaults to, resolved against the
 * repository root — NEVER against `process.cwd()`. See `resolveRecordsDir`'s doc comment
 * (`campaign-manifest.ts`) for why a cwd-relative path is refused rather than silently resolved.
 */
export function defaultRecordsDir(): string {
  return resolveRecordsDir(THIS_CAMPAIGN_MANIFEST);
}

/**
 * Same contract as `freezeStage`, with the records directory injected rather than resolved from
 * this module's own location — the seam that lets a test exercise the cardinality-before-I/O
 * ordering (and the "succeeds on a matching count" path) against a throwaway temp dir instead of
 * this campaign's real committed records.
 */
export async function freezeStageTo(
  reportPath: string,
  stage: string,
  expectedCount: number,
  recordsDir: string,
): Promise<void> {
  const report = JSON.parse(await readFile(reportPath, "utf8")) as SessionReport;
  // R654 F3: a report of the retired .NET al-runner is refused by name first.
  refuseRetiredV2Report(report, reportPath);
  refuseUnfinishedRecheck(report, reportPath);
  // R586 (I4): a stage baseline records no backend, so a frozen v3 stage could later "match" a
  // bcdev run. Refused by name in v1; `campaign compare` of a v3 report stays allowed.
  if (report.backend === "al-runner-v3") {
    throw new Error(
      `al-runner-v3-campaign-freeze-refused: ${stage} freeze: ${reportPath} ran on al-runner-v3, and a frozen stage records no backend, so it could later match a run of another backend (R586). Freeze a bcdev report instead.`,
    );
  }
  // R355: every stage frozen from now on records the coverage mode it was measured under, so
  // `campaign compare` can refuse a report from another mode. A report without one (written before
  // R252) would freeze a stage whose mode is unknown, which is the gap this closes. Refused before
  // any I/O against `recordsDir`, like the cardinality check below.
  const { coverageMode } = report;
  if (!isCoverageMode(coverageMode)) {
    throw new Error(
      `${stage} freeze: ${reportPath} records no coverageMode (got ${JSON.stringify(coverageMode)}). A stage frozen now must record the mode it was measured under, so compare can refuse a run under another mode (R355). Re-run with a build that writes coverageMode (R252 and later), then freeze that report.`,
    );
  }
  // R556: the stage records a hash of each mutant's text. A redacted report carries the marker in
  // place of the text, so its hashes would be wrong forever after: freeze the unredacted `--out`.
  const redacted = report.mutants.filter((m) => m.mutatedText === REDACTION_MARKER).length;
  if (redacted > 0) {
    throw new Error(
      `${stage} freeze: ${reportPath} is a redacted report (${redacted} mutant(s) carry the redaction marker in place of their mutatedText). A stage records a hash of each mutant's text (R556), and a hash of the marker would be wrong for every later compare. Freeze the run's unredacted --out report, and redact only the archived copy.`,
    );
  }
  // Cardinality FIRST — see module doc comment. No directory is created and no file is read or
  // written against `recordsDir` until this passes.
  assertCardinality(report, expectedCount, `${stage} freeze`);
  await mkdir(recordsDir, { recursive: true });
  // COMPARE BEFORE ARCHIVING. Plan Task 6 step 3 calls this twice with the same label, so with
  // the copy first, run 2's report overwrote `<stage>.report.json` while `<stage>.baseline.json`
  // still came from run 1 — and on a FAILING second run the overwrite had already happened when
  // the throw fired, leaving a mismatched pair in the component whose entire purpose is durable
  // evidence. With the compare first, `<stage>.report.json` is only ever written after
  // `assertMatchesBaseline` has returned, so the archived report and the baseline provably
  // describe the same per-mutant verdicts: either the baseline was just minted FROM this report,
  // or this report matched it exactly.
  try {
    await assertMatchesBaseline(
      report,
      join(recordsDir, `${stage}.baseline.json`),
      stage,
      coverageMode,
      report.backend, // PR-479: the stage records its backend; an existing stage on the other side of bcdev-client refuses
    );
  } catch (err) {
    // The failing report is the most interesting artifact this campaign can produce, and the
    // `--out` file it came from lives outside the worktree precisely because that location is not
    // durable. Archive it under a name that can never be mistaken for the corresponding pair,
    // then rethrow — the caller must still fail.
    const dest = mismatchDestination(recordsDir, stage);
    await copyFile(reportPath, dest);
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${stage} freeze: the report does not match the committed baseline. ${stage}.report.json was NOT overwritten (it still holds the run the baseline was recorded from); the mismatching report is archived at ${dest}.\n${detail}`,
      { cause: err },
    );
  }
  await copyFile(reportPath, join(recordsDir, `${stage}.report.json`));
  console.log(`[freeze] ${stage}: ${report.mutants.length} mutants archived and frozen`);
}

/**
 * First free `<stage>.mismatch[-n].report.json`. A fixed name would let a second failing run
 * destroy the first one's evidence — the exact loss this module exists to prevent, one level down.
 */
function mismatchDestination(recordsDir: string, stage: string): string {
  for (let n = 1; n <= 100; n++) {
    const p = join(
      recordsDir,
      n === 1 ? `${stage}.mismatch.report.json` : `${stage}.mismatch-${n}.report.json`,
    );
    if (!existsSync(p)) return p;
  }
  throw new Error(
    `campaign-freeze: 100 mismatching ${stage} reports are already archived in ${recordsDir}. Refusing to overwrite evidence — clear them out deliberately.`,
  );
}

/** Archive `reportPath` and freeze its per-mutant verdicts under this campaign's committed
 *  records directory (`docs/campaign/2026-08-03-do`, resolved against the repository root). */
export async function freezeStage(
  reportPath: string,
  stage: string,
  expectedCount: number,
): Promise<void> {
  await freezeStageTo(reportPath, stage, expectedCount, defaultRecordsDir());
}
