import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BCDEV_CLIENT } from "./backend";
import { isClientFencedMode } from "./backend";
import { CLIENT_NO_COVERAGE_TEXT } from "./client-mode";
import { SURVIVING_VERDICTS } from "./equivalence-marks";
import { notRunLine, refusedMarkLines } from "./not-run-survivors";
import { type MutantOutcome, type SessionReport, mutantRef } from "./report";
import { type Unjudged, readUnjudged, unjudgedWhy } from "./unjudged";

/**
 * R178: project a `SessionReport` into `mutation-testing-report-schema`, the interchange format the
 * Stryker ecosystem reads, so a LethAL run can be DISPLAYED by a CI system.
 *
 * LethAL emits four JSON surfaces of its own design and, until this, nothing any CI could render. A
 * user running it in a pipeline got a JSON file and a console score: no build tab, no trend, and no
 * way to click a survivor and see the mutated line, which is how mutation testing is actually read.
 *
 * **Why this format and not JUnit.** Azure DevOps has no native mutation-testing result type. Its
 * Tests tab takes JUnit/NUnit/VSTest/xUnit, and a mutant CAN be forced into a `<testcase>` with
 * killed=pass and survived=failure, but the semantics fight it: a survivor is a FINDING, not a
 * broken build; the tab adds flakiness tracking, ownership and duration history that mean nothing
 * for a mutant; and mutation scores move for honest reasons, so it would redden builds when the code
 * improved. `PublishMutationReport@2` adds a report TAB instead and publishes an HTML report (how
 * it renders one is not measured), and `mutation-testing-elements` renders that HTML from this JSON. The same file feeds the
 * Stryker dashboard and the GitLab/GitHub renderers, so one projection buys every ecosystem.
 *
 * **THE PROJECTION IS LOSSY, and that is the whole design problem.** The schema carries one `status`
 * per mutant and has no field for the qualifications this project spent months earning. Rather than
 * drop them, each one is written into the OPTIONAL `description`, which survives into the rendered
 * tab where a reader actually looks. `describe()` below is where that happens, and
 * `lossesFor()` reports what could not be carried at all, on every run, because a silent projection
 * is how a qualified verdict becomes an unqualified one — which is exactly what R175 was.
 */

/** The schema's status vocabulary. */
export type ElementsStatus =
  | "Killed"
  | "Survived"
  | "NoCoverage"
  | "CompileError"
  | "RuntimeError"
  | "Timeout"
  | "Ignored"
  | "Pending";

/**
 * Every LethAL verdict maps, and the lossy one is named here rather than in a comment far away.
 * `known-survivor` is a survivor CARRIED from a prior run rather than measured now; the schema has
 * no provenance, so it becomes `Survived` and `describe()` says so on the mutant itself.
 */
const STATUS: Readonly<Record<string, ElementsStatus>> = {
  killed: "Killed",
  survived: "Survived",
  "no-coverage": "NoCoverage",
  "timeout-killed": "Timeout",
  "known-survivor": "Survived",
  error: "RuntimeError",
};

export interface ElementsOptions {
  /** Directory the report's relative `file` paths resolve against. */
  readonly projectDir: string;
  /**
   * The schema REQUIRES thresholds and LethAL has no such concept: nothing in `lethal.config.json`
   * sets a mutation-score threshold. A caller that gates on them should choose deliberately rather
   * than inherit a number nobody picked.
   */
  readonly thresholds: { readonly high: number; readonly low: number };
  /** Reads a file's text. Injected so the projection is testable without a disk. */
  readonly readSource?: (absPath: string) => Promise<string>;
  /** LethAL's own version, for the schema's `framework.version`. */
  readonly version?: string;
}

export interface ElementsReport {
  readonly schemaVersion: string;
  readonly thresholds: { readonly high: number; readonly low: number };
  readonly files: Record<string, unknown>;
  /** The schema's `FrameworkInformation`: who produced this, so a dashboard can say so. */
  readonly framework: { readonly name: string; readonly version?: string };
  /**
   * R199: the schema's free-format `config` block, carrying the run's `validity` verbatim. The
   * schema describes MUTANTS, not the run, so a narrowed run's page renders like a full one (R178
   * stated that rather than fixing it). The first real consumer (the DO 29 run, 2026-09-02) hit
   * it within minutes of the run finishing and hand-wrote a scope banner. The viewer does not
   * render `config`, but anything that reads the artifact can, and the `losses` list on stdout
   * is gone the moment the process exits while this travels with the file.
   */
  readonly config: {
    readonly lethal: {
      readonly reportSchemaVersion: number;
      readonly validity: SessionReport["validity"];
      readonly counts: SessionReport["counts"];
      readonly mutationScore: SessionReport["mutationScore"];
      readonly notRunAtBaseline?: SessionReport["notRunAtBaseline"];
      readonly survivorsBesideUnrunTests?: SessionReport["survivorsBesideUnrunTests"];
      /** R199: for the page's scope box: a run stopped early, and `notRunLine`, which goes beside every score (PR-381). */
      readonly timeBudget?: SessionReport["timeBudget"];
      readonly notRunText?: string;
      /** R1423: the run was quarantined. Not the reason: it can name a server, and a page is passed on. */
      readonly quarantined?: true;
    };
  };
}

export interface ElementsProjection {
  readonly report: ElementsReport;
  /** What could NOT be carried across, one sentence each. Never empty silently — see `lossesFor`. */
  readonly losses: readonly string[];
}

/** 1-based line/column for a 0-based character offset. */
export function positionOf(src: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const limit = Math.min(offset, src.length);
  for (let i = 0; i < limit; i++) {
    if (src.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

/** R1583: a surviving row's doubt, in words. */
const UNJUDGED_TEXT: Readonly<Record<Unjudged["state"], string>> = {
  reached: "A test that judged nothing in this run reaches this code",
  nearby:
    "A test that judged nothing in this run is in the codeunit of a test that covers this code",
  "not-known": "It is not known whether a test that judged nothing in this run reaches this code",
};

/**
 * The qualification this mutant carries that the schema's `status` cannot express, or `undefined`.
 *
 * This is R178's answer to "what may a lossy export claim". The schema has one status and LethAL has
 * several things to say ABOUT a status, so they go in `description`, which the renderer shows on the
 * mutant. The alternative considered and rejected was exporting and warning on the console, where
 * CI eats it and the rendered tab still misleads.
 */
export function describe(
  m: MutantOutcome,
  ctx: {
    readonly unplaceable: ReadonlySet<string>;
    readonly likelyEquivalent: ReadonlySet<string>;
    /** How the two sets name a mutant: R231's `<batchIndex>/<mutantCode>` on a v3 report. Absent:
     *  the bare code, as an archived v2 report wrote it. */
    readonly refOf?: (m: MutantOutcome) => string;
    /** R1583: `readUnjudged` of the report: this row's own doubt, never a text that stands on every survivor. */
    readonly unjudgedOf?: (m: MutantOutcome) => Unjudged | undefined;
    /** PR-479: `CLIENT_NO_COVERAGE_TEXT` on a bcdev-client report; goes onto every survivor. */
    readonly clientText?: string;
  },
): string | undefined {
  const parts: string[] = [];
  const doubt = ctx.unjudgedOf?.(m);
  if (doubt !== undefined) {
    const why = unjudgedWhy(doubt);
    parts.push(
      `${UNJUDGED_TEXT[doubt.state]}${why === "" ? "" : ` (${why})`}. Such a test kills nothing, so this survivor is not a real gap in your tests if only such a test would kill it (R1583).`,
    );
  }
  if (ctx.clientText !== undefined && SURVIVING_VERDICTS.has(m.verdict)) parts.push(ctx.clientText);
  const ref = ctx.refOf?.(m) ?? m.mutantCode;
  if (ctx.unplaceable.has(ref)) {
    parts.push(
      "ATTRIBUTION COULD NOT PLACE THIS (R175). It is shown as NoCoverage because the schema has no " +
        "other status, but that is NOT a statement that your tests miss this code: coverage saw its " +
        "object execute a member LethAL could not name, and LethAL declined to guess. Re-run with " +
        'coverage off to score it (bcdev: "coverageMode": "none"; al-runner-v3: "alRunnerV3": {"coverage": "none"}).',
    );
  }
  if (ctx.likelyEquivalent.has(ref)) {
    parts.push(
      // R1564: also shown for an older report's `value-rewrite` and `loop-truncation`, which were harmless no more often
      // than the rest, so it claims no rate.
      "LIKELY EQUIVALENT (R172). The report marks this survivor as a kind that can be harmless. It is not " +
        "proven equivalent. Read it as a lead only after checking that something depends on the change.",
    );
  }
  if (m.verdict === "known-survivor") {
    parts.push(
      "Taken from an EARLIER run by an older LethAL; it was not executed in this one, and it can be " +
        "wrong if the app was edited between the two (R1565). The schema has no provenance, so it is shown as Survived.",
    );
  }
  if (m.coverageAttribution === "object" || m.coverageAttribution === "all-green") {
    parts.push(
      `Covering set is APPROXIMATE (coverageAttribution: ${m.coverageAttribution}). The tests listed executed something in this object, or were simply all of them; they are not known to reach this member.`,
    );
  }
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** What the projection could not carry at all, for the caller to print. */
export function lossesFor(report: SessionReport): string[] {
  const losses: string[] = [];
  if (report.platformArtifactKills !== undefined) {
    losses.push(
      `${report.platformArtifactKills.killedCount} kill(s) screened as platform artifacts (R138) become ordinary kills: the schema has no field for a kill's mechanism.`,
    );
  }
  if (report.assertionScreen !== undefined) {
    losses.push(
      `the assertion screen's discrimination ("${report.assertionScreen.discrimination}", R121) has no schema equivalent.`,
    );
  }
  if (report.restrictiveDefault !== undefined) {
    losses.push(
      `${report.restrictiveDefault.kills.length} kill(s) and ${report.restrictiveDefault.survivors.length} survivor(s) labelled as resting on tests BC would refuse (#8160, R1048) become ordinary verdicts: the schema has no field for the label.`,
    );
  }
  const excludedSites = report.excludedSites;
  if (excludedSites !== undefined && excludedSites.siteCount > 0) {
    // Carried, but LOSSILY, and the difference is worth stating rather than letting a reader assume
    // the entries are per-site. Before this they were not carried at all and this loss was not even
    // reported, which is the silent-projection failure the module's own doc comment names.
    losses.push(
      `${excludedSites.siteCount} refused site(s) across ${excludedSites.fileCount} file(s) are carried as ONE \`Ignored\` entry per file, at line 1, not one per site: \`excludedSites\` records a count and no spans, because a refused site never became a mutant with a location.`,
    );
  }
  const notRunText = notRunLine(report);
  if (notRunText !== undefined) {
    losses.push(
      `${notRunText}: the viewer's own score carries no qualification. The text is in config.lethal, and each survivor's description says what is known about it (R1197, R1583).`,
    );
  }
  for (const line of refusedMarkLines(report)) {
    losses.push(
      `${line}: the counts are in config.lethal, and the viewer's score does not show them.`,
    );
  }
  if (report.backend === BCDEV_CLIENT && !isClientFencedMode(report.coverageMode)) {
    losses.push(
      `${CLIENT_NO_COVERAGE_TEXT} The text is on each survivor's description and in config.lethal (PR-479).`,
    );
  }
  losses.push(
    "the run's validity caveats, reliability and scope narrowing are NOT RENDERED by a viewer of " +
      "the JSON: the schema describes MUTANTS, not the run that produced them, so a narrowed run " +
      "looks like a full project's there, and its 'of total' score counts no-coverage against the " +
      "suite where LethAL's does not. They travel with the file in `config.lethal.validity` (R199). " +
      "The page of `--format mutation-elements-html` shows the scope, LethAL's score and the caveats' " +
      "names above the viewer when the run did not measure the whole project.",
  );
  return losses;
}

/** R1080: the Stryker elements bundle the HTML page loads. Pinned, and checked by `integrity`. */
export const ELEMENTS_BUNDLE_URL =
  "https://cdn.jsdelivr.net/npm/mutation-testing-elements@3.9.0/dist/mutation-test-elements.js";
export const ELEMENTS_BUNDLE_INTEGRITY =
  "sha384-/dXYuoYRvO6rJ0FNtdKR+Hmq5iGrkkSDpc/TGgbSoReog26ZqhLhpSt4l+0Wwew2";

/**
 * R199: what the viewer does not show: that the score is not a whole project's, and which of its two figures is
 * LethAL's. From the report's own `validity`; nothing for a run that measured the whole project. `reliability` alone does
 * not say that in a report from before R1423: there it can be `full` on a run stopped early, a quarantined run and a hybrid
 * run's BC half, and old reports are exported too, so their caveat, `timeBudget` and `quarantined` are read here. An old
 * quarantined report can hold a false `afterMainPass`, so `quarantined` is asked first.
 */
function scopeHeader(run: ElementsReport["config"]["lethal"]): string[] {
  if (run.validity === undefined || run.counts === undefined)
    throw new Error(
      "this report has no `validity` or no `counts` (it is older than they are), so a page could not say what its score covers. Export it with --format mutation-elements, or run LethAL again.",
    );
  const { reliability, scoreDescribes, caveats, baselineTests } = run.validity;
  const stoppedEarly =
    run.quarantined === true ||
    (run.timeBudget !== undefined && run.timeBudget.afterMainPass !== true);
  const notFinal = caveats.includes("recheck-unfinished"); // R1587
  if (reliability === "full" && !caveats.includes("narrowed") && !stoppedEarly && !notFinal)
    return [];
  const score = run.mutationScore === null ? "n/a" : `${(run.mutationScore * 100).toFixed(1)}%`;
  const notInScore = [
    ...(run.counts.noCoverage > 0 ? [`${run.counts.noCoverage} no-coverage mutant(s)`] : []),
    ...(run.counts.knownSurvivors > 0
      ? [`${run.counts.knownSurvivors} known survivor(s) carried from an earlier run`]
      : []),
  ];
  const lines = [
    `Scope: ${scoreDescribes}. Tests in the run: ${baselineTests.total}${caveats.includes("tests-narrowed") ? ", only part of the test suite" : ""}.`,
    ...(stoppedEarly ? ["The run was stopped early, so not every mutant was measured."] : []),
    ...(notFinal
      ? [
          "This report is not final: the run's rechecks have not ended, and they can still turn survivors and errors into kills.",
        ]
      : []),
    `LethAL's mutation score: ${score}.${notInScore.length > 0 ? ` The viewer's "of total" figure also counts ${notInScore.join(" and ")} as not killed; LethAL's score leaves them out.` : ""}`,
    ...(run.notRunText !== undefined ? [run.notRunText] : []),
    `Run: ${reliability}. Caveats: ${caveats.join(", ")}.`,
  ];
  return [
    '<div id="lethal-scope" role="note" style="font-family:sans-serif;padding:12px 16px;background:#fff3cd;color:#332701;border-bottom:2px solid #997404">',
    `<strong>${notFinal ? "This is not a final score." : "This is not a score for the whole project."}</strong>`,
    ...lines.map((l) => `<p>${Bun.escapeHTML(l)}</p>`),
    "</div>",
  ];
}

/**
 * R1080: one HTML page that shows `report` with the Stryker `<mutation-test-report-app>` element.
 * LethAL ships no bundle: the viewer's browser fetches it from jsDelivr (pinned, integrity-checked),
 * so opening the page needs network access. The JSON is inlined in a script, so every `<` is
 * written as `<` (a source containing `</script>` cannot close the tag), and so are U+2028 and
 * U+2029 (line terminators that older script parsers reject inside a string).
 * `inlineBundle` (only `scripts/export-mutation-elements.ts`, R178) puts the bundle's text in the page instead.
 */
export function toMutationElementsHtml(report: ElementsReport, inlineBundle?: string): string {
  const json = JSON.stringify(report)
    .replace(/</g, "\\u003c")
    .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
    .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>LethAL mutation report</title>',
    inlineBundle !== undefined
      ? `<script>${inlineBundle}</script>`
      : `<script src="${ELEMENTS_BUNDLE_URL}" integrity="${ELEMENTS_BUNDLE_INTEGRITY}" crossorigin="anonymous"></script>`,
    "</head><body>",
    ...scopeHeader(report.config.lethal),
    '<mutation-test-report-app title-postfix="LethAL"></mutation-test-report-app>',
    `<script>document.querySelector("mutation-test-report-app").report = ${json};</script>`,
    "</body></html>",
    "",
  ].join("\n");
}

/** Project a report. Throws on an unmappable verdict rather than defaulting it. */
export async function toMutationElements(
  report: SessionReport,
  opts: ElementsOptions,
): Promise<ElementsProjection> {
  const read = opts.readSource ?? ((p: string) => readFile(p, "utf8"));
  // R231: ids restart per batch, so every mutant is named `<batchIndex>/<mutantCode>`, built from
  // the row itself. v3 lists already hold that form. An archived v2 report's lists hold bare codes:
  // each is resolved to a row here, and one that names more than one row attaches to NONE (a guess
  // at the first match could put a warning on the wrong mutant) and is reported by name.
  const ambiguities: string[] = [];
  const qualify = (list: string, entries: readonly string[]): Set<string> => {
    if (report.schemaVersion >= 3) return new Set(entries);
    const out = new Set<string>();
    for (const code of new Set(entries)) {
      const refs = report.mutants
        .filter((m) => m.mutantCode === code)
        .map((m) => mutantRef(m.batchIndex, m.mutantCode));
      const [only] = refs;
      if (refs.length === 1 && only !== undefined) out.add(only);
      else if (refs.length > 1) {
        ambiguities.push(
          `ambiguous-v2-list-entry (R231): ${list}: ${code} names ${refs.length} mutants (${refs.join(", ")}); this schema-v2 report's bare code cannot say which, so the export attaches it to none of them. Re-run to get a v3 report.`,
        );
      }
    }
    return out;
  };
  const unplaceable = qualify("unplaceableMutants", report.unplaceableMutants ?? []);
  const likelyEquivalent = qualify(
    "likelyEquivalentSurvivors",
    (report.likelyEquivalentSurvivors?.byRisk ?? []).flatMap((g) => [...g.mutants]),
  );
  const refOf = (m: MutantOutcome) => mutantRef(m.batchIndex, m.mutantCode);
  const notRunText = notRunLine(report);
  const clientText =
    report.backend === BCDEV_CLIENT && !isClientFencedMode(report.coverageMode)
      ? CLIENT_NO_COVERAGE_TEXT
      : undefined;

  const byFile = new Map<string, MutantOutcome[]>();
  for (const m of report.mutants) {
    const list = byFile.get(m.file);
    if (list === undefined) byFile.set(m.file, [m]);
    else list.push(m);
  }

  const files: Record<string, unknown> = {};
  const unmapped = new Set<string>();
  for (const [relRaw, mutants] of byFile) {
    const rel = relRaw.replaceAll("\\", "/");
    let source: string;
    try {
      source = await read(join(opts.projectDir, rel));
    } catch (err) {
      throw new Error(
        `cannot read ${join(opts.projectDir, rel)} for its source, which the schema REQUIRES so the rendered report can highlight each mutant: ${err instanceof Error ? err.message : String(err)}. Pass the --project this report was produced against.`,
      );
    }
    files[rel] = {
      language: "al",
      source,
      mutants: mutants.map((m) => {
        const status = STATUS[m.verdict];
        if (status === undefined) unmapped.add(m.verdict);
        const description = describe(m, {
          unplaceable,
          likelyEquivalent,
          refOf,
          unjudgedOf: (row) => readUnjudged(report, row),
          ...(clientText !== undefined ? { clientText } : {}),
        });
        return {
          // R231: ids restart per batch, so the id is `<batchIndex>/<mutantCode>`, from the row, and
          // stays unique as the schema requires, on a v2 report as on v3.
          id: refOf(m),
          // Short name: the renderers group and filter by this, and `lethal.` on every row is noise.
          mutatorName: m.operatorName.replace(/^lethal\./, ""),
          location: {
            start: positionOf(source, m.startIndex),
            end: positionOf(source, m.endIndex),
          },
          status: status ?? "Pending",
          ...(m.mutatedText !== undefined ? { replacement: m.mutatedText } : {}),
          ...(m.coveringTests !== undefined && m.coveringTests.length > 0
            ? { coveredBy: [...m.coveringTests] }
            : {}),
          ...(m.killingTest !== undefined ? { killedBy: [m.killingTest] } : {}),
          ...(description !== undefined ? { description } : {}),
        };
      }),
    };
  }

  // The refusals: sites LethAL deliberately did not mutate, carried as `Ignored` entries.
  //
  // Without this they were a SILENT loss, which is the one thing this module's own design forbids:
  // a file the tool declined to touch rendered identically to a file it found nothing in, and
  // `lossesFor` did not even mention the omission. `Ignored` is the schema's own word for "we chose
  // not to run this", so the mapping is the schema's, not an invention.
  //
  // ONE entry per excluded FILE, not per refused site, and located at 1:1. `excludedSites` records
  // a per-file COUNT and no spans, because a refused site never became a mutant with a location.
  // Emitting one entry per site would mean fabricating N identical positions; the count goes in the
  // description instead, where a reader sees it.
  for (const row of report.excludedSites?.files ?? []) {
    const rel = row.file.replaceAll("\\", "/");
    let source: string;
    try {
      source = await read(join(opts.projectDir, rel));
    } catch (err) {
      throw new Error(
        `cannot read ${join(opts.projectDir, rel)} for its source, which the schema REQUIRES even for a file LethAL refused to mutate: ${err instanceof Error ? err.message : String(err)}. Pass the --project this report was produced against.`,
      );
    }
    const entry = files[rel] as { mutants?: unknown[] } | undefined;
    const ignored = {
      // Unique against every mutant id, which are `<batchIndex>/M####`, and against each other: one row per
      // (file, reason), which is exactly what `excludedSites` holds.
      id: `ignored:${row.reason}:${rel}`,
      // The renderers GROUP and filter by this, so naming it for the reason makes every refusal of
      // one kind selectable as a set in the rendered tab.
      mutatorName: row.reason,
      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
      status: "Ignored" as const,
      description:
        row.reason === "compiled-out"
          ? `${row.sites} mutation site(s) in this ${row.kinds} are in #if arms this build does not compile (${row.detail ?? ""}). They are not in the program under test.`
          : row.reason === "hang-refused"
            ? `${row.sites} mutation site(s) in this ${row.kinds} could hang the run if mutated: each writes a variable an enclosing loop's condition reads (R196), is a call that loop's progress may rest on (R830), or is code of an unbounded report data item or a bounded item's only bound (R487/R501). LethAL made no mutant there (hang-refused). They are unmeasured, not tested.`
            : `${row.sites} mutation site(s) in this ${row.kinds} were not mutated (${row.reason}). LethAL refused them; they are not untested code.`,
    };
    if (entry?.mutants === undefined) {
      files[rel] = { language: "al", source, mutants: [ignored] };
    } else {
      entry.mutants.push(ignored);
    }
  }

  if (unmapped.size > 0) {
    throw new Error(
      `no schema status for LethAL verdict(s): ${[...unmapped].join(", ")}. Map them in \`mutation-elements.ts\` rather than letting them land on \`Pending\`, which a reader sees as 'not yet run'.`,
    );
  }

  return {
    report: {
      schemaVersion: "1",
      thresholds: opts.thresholds,
      files,
      framework: {
        name: "LethAL",
        ...(opts.version !== undefined ? { version: opts.version } : {}),
      },
      config: {
        lethal: {
          reportSchemaVersion: report.schemaVersion,
          validity: report.validity,
          counts: report.counts,
          mutationScore: report.mutationScore,
          // PR-381 (R1197): only when the report has them.
          ...(report.notRunAtBaseline !== undefined
            ? { notRunAtBaseline: report.notRunAtBaseline }
            : {}),
          ...(report.survivorsBesideUnrunTests !== undefined
            ? { survivorsBesideUnrunTests: report.survivorsBesideUnrunTests }
            : {}),
          ...(report.timeBudget !== undefined ? { timeBudget: report.timeBudget } : {}),
          ...(notRunText !== undefined ? { notRunText } : {}),
          ...(report.quarantined !== undefined ? { quarantined: true as const } : {}),
        },
      },
    },
    losses: [...ambiguities, ...lossesFor(report)],
  };
}
