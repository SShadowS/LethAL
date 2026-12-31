#!/usr/bin/env bun
/**
 * Strip verbatim third-party AL source out of a `SessionReport` before it is committed.
 *
 * WHY THIS EXISTS. A real-project campaign report carries `originalText` and `mutatedText` on every
 * mutant — the AL statement the operator replaced, and what it replaced it with. On a fixture that is
 * harmless. On a commercial product it is that product's source code, and this repository is PUBLIC.
 * Two campaign reports against a partner project were committed with 2,550 such fields before
 * anyone noticed (2026-08-07 and 2026-08-08); both were redacted on 2026-08-09.
 *
 * THE RULING this implements, from the repository owner on 2026-08-09: **filenames, paths, procedure
 * names and test names are fine to publish; source code is not.** So exactly two fields of a mutant go,
 * and the report's `dependencyPackages` (R1584): it names other companies' packages and their publishers,
 * and partner names are not published. Nothing else is touched — not verdicts, not counts, not `killingTestFailure`, not coverage, not ast
 * hashes. Everything a reader needs to check the campaign's own numbers against the artifact that
 * produced them survives, which is why redaction was chosen over deletion.
 *
 * `killingTestFailure` is deliberately RETAINED even though ~65 of a measured 73 kill messages are
 * `Error(...)`/`Assert.*` string literals from the target's source. Ruled the same day: that text is
 * documentation-grade rather than implementation, and it is the corpus `scripts/r121-classify-eval.ts`
 * scores candidate false-kill rules against. Redacting it would make the shipped screen's measured
 * precision uncheckable and would destroy the corpus's value for any FUTURE rule. See
 * `docs/campaign/2026-08-08-r85-swap-population/README.md` for the full composition.
 *
 * BC's own error text is kept by the same rule: a mutant's `failureNote` and a `quarantined.reason`
 * can quote BC's answer (the stop 408's words, and since R692 up to 400 characters of a RunMutant
 * HTTP error body), which may name record values of the target database. The owner ruled on
 * 2026-10-24 (R-699b) that both fields are KEPT, like `killingTestFailure`. The script never
 * touches them, and a test pins that.
 *
 * WHAT THIS DOES NOT DO. It does not remove anything from git history. A report already pushed to a
 * public remote has been fetchable since the moment it landed; running this afterwards changes what a
 * fresh clone sees and nothing else. Run it BEFORE the commit.
 *
 *   bun scripts/redact-campaign-report.ts <report.json> [...]
 *   bun scripts/redact-campaign-report.ts --check <report.json> [...]   # exit 1 if any field remains
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { REDACTION_MARKER } from "../packages/runner/src/explain";

/** The marker a redacted field carries, defined beside `lethal explain --project`, which skips its
 *  per-site text check on exactly this value (R274). Re-exported so this script's callers keep it. */
export { REDACTION_MARKER };

/** The only two fields that carry verbatim target source. Named here rather than inline so the
 *  ruling's scope is one greppable list. */
const SOURCE_FIELDS = ["originalText", "mutatedText"] as const;

/**
 * R184: is this a `mutation-elements` export rather than a `SessionReport`?
 *
 * Detected BY SHAPE, never by filename. The `--out` path is the user's to choose, so a name-based
 * test passes against the same dangerous file saved as `out.json`. The shape is unmistakable: the
 * interchange schema requires a root `schemaVersion` and `files`, and every file entry carries the
 * `source` that makes the document dangerous in the first place.
 *
 * Exported so the committed-file guard in this script's test uses the SAME predicate the refusal
 * does, rather than a second definition that can drift from it.
 */
export function isMutationElementsExport(doc: unknown): boolean {
  if (typeof doc !== "object" || doc === null) return false;
  const root = doc as { schemaVersion?: unknown; files?: unknown };
  if (typeof root.schemaVersion !== "string") return false;
  if (typeof root.files !== "object" || root.files === null) return false;
  return Object.values(root.files as Record<string, unknown>).some(
    (f) =>
      typeof f === "object" && f !== null && typeof (f as { source?: unknown }).source === "string",
  );
}

const REPO_ROOT = join(import.meta.dir, "..");

export interface FirstPartyEntry {
  readonly path: string;
  readonly projectDir: string;
  readonly reason: string;
}

/** The committed allowlist of reports whose target app lives in THIS repository. */
export function loadFirstParty(): readonly FirstPartyEntry[] {
  const raw = readFileSync(join(import.meta.dir, "redact-first-party-reports.json"), "utf8");
  return (JSON.parse(raw) as { reports: FirstPartyEntry[] }).reports;
}

/**
 * R350: the ONE rule for "this report is first-party, so its source may stay". Used by `--check`, by
 * the write mode and by the test, so there is no second copy to drift.
 *
 * A report is identified by its repo-relative path. It is first-party only if it is allowlisted AND
 * every mutant's `file` exists inside the entry's `projectDir`: the exemption is proven, not trusted.
 * Returns `undefined` when the path is not allowlisted; otherwise the entry and the files that fall
 * outside its project (empty means proven).
 */
export function firstPartyVerdict(
  reportPath: string,
  mutants: ReadonlyArray<{ file?: unknown }>,
  repoRoot: string = REPO_ROOT,
  entries: readonly FirstPartyEntry[] = loadFirstParty(),
): { entry: FirstPartyEntry; foreign: string[] } | undefined {
  const rel = relative(resolve(repoRoot), resolve(reportPath)).replaceAll("\\", "/");
  const entry = entries.find((e) => e.path === rel);
  if (entry === undefined) return undefined;
  const foreign = mutants
    .map((m) => (typeof m.file === "string" ? m.file : ""))
    // R410: a report records `file` with the separator of the machine that ran it, so one made on
    // Windows says `src\X.al`. On Linux a backslash is a file-name character, so read either form.
    .filter(
      (f) => f === "" || !existsSync(join(repoRoot, entry.projectDir, f.replaceAll("\\", "/"))),
    );
  return { entry, foreign: [...new Set(foreign)] };
}

interface Report {
  mutants?: Array<Record<string, unknown>>;
  dependencyPackages?: unknown;
}

/**
 * The CLI body, guarded so this file can also be IMPORTED as a module.
 *
 * `isMutationElementsExport` above is the predicate the committed-file guard in this script's
 * test needs, and importing it used to execute everything below: the test process inherited
 * `bun test`'s argv, matched no report path, and died on the usage error. Same shape as the
 * itest-script hazard recorded on `notinstrumented-evidence.ts`. `import.meta.main` is true only
 * when this file is the entry point, so the CLI still behaves identically when run directly.
 */
if (import.meta.main) {
  const args = process.argv.slice(2);
  // R185: `--check` is honoured ANYWHERE in argv, not only as args[0]. It used to be positional, so
  // `redact-campaign-report.ts <file> --check` took the WRITE branch, rewrote the file, printed a
  // reassuring "0 field(s) redacted" and only then died opening "--check" as a path. A check flag
  // that silently becomes a write flag is the same class of defect as an assertion that cannot fail:
  // it reports success for work it did not do, in the script guarding a PUBLIC repo.
  const check = args.includes("--check");
  const paths = args.filter((a) => a !== "--check");
  // An unrecognised dash-argument is refused rather than treated as a path, so a typo like `--dry-run`
  // cannot become a filename this script then fails to open half way through a batch.
  const unknownFlags = paths.filter((a) => a.startsWith("-"));
  if (unknownFlags.length > 0) {
    throw new Error(
      `unrecognised argument(s): ${unknownFlags.join(", ")}. Only --check is understood; everything else is treated as a report path, and a flag is never a path.`,
    );
  }
  if (paths.length === 0) {
    throw new Error(
      "usage: bun scripts/redact-campaign-report.ts [--check] <report.json> [...]\n" +
        "  --check exits 1 if any report still carries unredacted target source",
    );
  }

  let offending = 0;
  for (const path of paths) {
    const report = JSON.parse(readFileSync(path, "utf8")) as Report;
    // R184: a mutation-elements export is the OTHER source-bearing shape this repo produces, and it
    // is refused rather than redacted. Its schema REQUIRES each file's complete `source`, so blanking
    // that leaves a document which still validates but renders nothing: "redacted" would be false in
    // both directions. Detected before the `mutants` check below, because it has no top-level
    // `mutants` array and would otherwise die as "not a SessionReport", which tells a user the file is
    // unrecognised rather than that it is dangerous.
    if (isMutationElementsExport(report)) {
      throw new Error(
        `${path}: this is a mutation-elements export (\`lethal export --format mutation-elements\`), not a SessionReport. It embeds the COMPLETE source of every mutated file, which the schema requires, so it cannot be redacted into something useful and must not be committed to this public repository at all. Delete it, or move it outside the repo.`,
      );
    }
    const mutants = report.mutants;
    if (!Array.isArray(mutants)) {
      // Loud, never a quiet skip: a report shape this script cannot read is a report it cannot
      // certify, and "nothing to redact" and "could not look" must not produce the same exit code.
      throw new Error(`${path}: no \`mutants\` array — this is not a SessionReport`);
    }
    const fp = firstPartyVerdict(path, mutants);
    if (fp !== undefined && fp.foreign.length > 0) {
      throw new Error(
        `${path}: allowlisted as first-party (${fp.entry.projectDir}) but mutates file(s) outside it: ${fp.foreign.join(", ")}. Not first-party, so it is not exempt.`,
      );
    }
    if (fp !== undefined) {
      if (check) {
        console.log(`ok (first-party: ${fp.entry.projectDir}): ${path}`);
        continue;
      }
      throw new Error(
        `${path}: first-party report (${fp.entry.projectDir}); it is kept unredacted on purpose, so redacting it is refused.`,
      );
    }
    let touched = 0;
    for (const mutant of mutants) {
      for (const field of SOURCE_FIELDS) {
        const value = mutant[field];
        if (typeof value !== "string" || value === REDACTION_MARKER) continue;
        // An empty `mutatedText` is meaningful (a deletion operator's mutation IS the empty string)
        // and reveals nothing, so it is left alone.
        if (value === "") continue;
        touched += 1;
        if (!check) mutant[field] = REDACTION_MARKER;
      }
    }
    // R1584: removed, not marked: a report without the field reads as "not known", which is then true.
    if (report.dependencyPackages !== undefined) {
      touched += 1;
      if (!check) report.dependencyPackages = undefined;
    }
    if (check) {
      if (touched > 0) {
        offending += 1;
        console.error(
          `UNREDACTED: ${path} — ${touched} field(s) still carry target source or the names of dependency packages`,
        );
      } else {
        console.log(`ok: ${path}`);
      }
      continue;
    }
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`${path}: ${touched} field(s) redacted across ${mutants.length} mutant(s)`);
  }

  if (check && offending > 0) {
    console.error(
      `\n${offending} report(s) carry verbatim target AL source, or the names of dependency packages. Run this script without --check BEFORE committing — after a push the source is already public and redacting only changes what a fresh clone sees.`,
    );
    process.exit(1);
  }
}
