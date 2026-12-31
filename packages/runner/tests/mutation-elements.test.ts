import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  describe as describeMutant,
  lossesFor,
  positionOf,
  toMutationElements,
  toMutationElementsHtml,
} from "../src/mutation-elements";
import { notRunLine } from "../src/not-run-survivors";
import type { MutantOutcome, SessionReport } from "../src/report";

/**
 * R178. The projection into `mutation-testing-report-schema` is the surface a CI system renders, so
 * two things have to hold and neither is visible from reading the output: it must VALIDATE against
 * the schema the ecosystem actually publishes, and the qualifications LethAL earned must survive.
 *
 * The schema is validated against the real `mutation-testing-report-schema` package rather than a
 * transcription of it, for the reason `schemas.test.ts` gives about its own: a copy is a second
 * account of the same contract, free to drift.
 */
const SCHEMA = JSON.parse(
  readFileSync(
    join(
      import.meta.dir,
      "../../../node_modules/mutation-testing-report-schema/dist/src/mutation-testing-report-schema.json",
    ),
    "utf8",
  ),
) as Record<string, unknown>;

type Node = Record<string, unknown>;
function deref(node: Node): Node {
  const ref = node.$ref;
  if (typeof ref !== "string") return node;
  return ref
    .split("/")
    .slice(1)
    .reduce<Node>((o, k) => (o[k] ?? {}) as Node, SCHEMA as Node);
}
/** Minimal structural validation: required, enum, nested objects and arrays. Enough to catch the
 *  mistakes a hand-built projection actually makes. */
function violations(node: Node, value: unknown, path = "$"): string[] {
  const s = deref(node);
  const out: string[] = [];
  const en = s.enum;
  if (Array.isArray(en) && !en.includes(value))
    out.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (s.type === "object" || s.properties !== undefined || s.required !== undefined) {
    if (typeof value !== "object" || value === null) return [`${path}: expected object`];
    for (const r of (s.required as string[] | undefined) ?? []) {
      if (!(r in (value as object))) out.push(`${path}.${r}: REQUIRED but absent`);
    }
    const props = (s.properties ?? {}) as Record<string, Node>;
    const extra = s.additionalProperties;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const ps =
        props[k] ?? (typeof extra === "object" && extra !== null ? (extra as Node) : undefined);
      if (ps !== undefined) out.push(...violations(ps, v, `${path}.${k}`));
    }
  }
  if (s.type === "array" && Array.isArray(value)) {
    const items = s.items as Node | undefined;
    if (items !== undefined) {
      value.forEach((v, i) => out.push(...violations(items, v, `${path}[${i}]`)));
    }
  }
  return out;
}

const SOURCE = [
  "codeunit 50000 X",
  "{",
  "    procedure P()",
  "    begin",
  "    end;",
  "}",
  "",
].join("\n");

function mutant(over: Partial<MutantOutcome> = {}): MutantOutcome {
  return {
    mutantCode: "M0001",
    batchIndex: 0,
    file: "src/X.Codeunit.al",
    line: 3,
    startIndex: SOURCE.indexOf("procedure"),
    endIndex: SOURCE.indexOf("procedure") + 9,
    operatorName: "lethal.empty-block",
    verdict: "survived",
    ...over,
  } as MutantOutcome;
}
function report(mutants: MutantOutcome[], over: Partial<SessionReport> = {}): SessionReport {
  return { mutants, ...over } as unknown as SessionReport;
}
const OPTS = {
  projectDir: "P",
  thresholds: { high: 80, low: 60 },
  readSource: async () => SOURCE,
};

describe("R178: the projection validates against the published schema", () => {
  test("a report with every verdict conforms", async () => {
    const verdicts = [
      "killed",
      "survived",
      "no-coverage",
      "timeout-killed",
      "known-survivor",
      "error",
    ];
    const { report: out } = await toMutationElements(
      report(verdicts.map((v, i) => mutant({ mutantCode: `M000${i}`, verdict: v } as never))),
      OPTS,
    );
    expect(violations(SCHEMA as Node, out)).toEqual([]);
  });

  test("R199: the run's validity travels in the schema's config block, and the framework is named", async () => {
    // The first real consumer hand-wrote a scope banner because the page for a narrowed run looks
    // like a full project's. The viewer still renders nothing from `config`, but the artifact now
    // carries what the stdout `losses` line said, for anything that reads the file.
    const r = report([mutant({ mutantCode: "M0001", verdict: "survived" } as never)]);
    const { report: out, losses } = await toMutationElements(r, { ...OPTS, version: "0.1.0-test" });
    expect(violations(SCHEMA as Node, out)).toEqual([]);
    expect(out.framework).toEqual({ name: "LethAL", version: "0.1.0-test" });
    expect(out.config.lethal.validity).toEqual(r.validity);
    expect(out.config.lethal.counts).toEqual(r.counts);
    expect(out.config.lethal.mutationScore).toBe(r.mutationScore);
    expect(out.config.lethal.reportSchemaVersion).toBe(r.schemaVersion);
    // The loss is still declared: carrying the facts in `config` is not rendering them.
    expect(
      losses.some((l) => l.includes("NOT RENDERED") && l.includes("config.lethal.validity")),
    ).toBe(true);
    // Without a version the framework block still validates (version is optional in the schema).
    const { report: noVersion } = await toMutationElements(r, OPTS);
    expect(noVersion.framework).toEqual({ name: "LethAL" });
    expect(violations(SCHEMA as Node, noVersion)).toEqual([]);
  });

  test("an UNMAPPED verdict throws rather than landing on Pending", async () => {
    // `Pending` reads as "not yet run", so defaulting to it would report a mutant nobody scored as
    // one still in flight. A new verdict must be mapped deliberately.
    await expect(
      toMutationElements(report([mutant({ verdict: "brand-new-verdict" } as never)]), OPTS),
    ).rejects.toThrow(/no schema status for LethAL verdict/);
  });

  test("a missing source file names --project rather than surfacing a bare ENOENT", async () => {
    await expect(
      toMutationElements(report([mutant()]), {
        ...OPTS,
        readSource: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).rejects.toThrow(/--project/);
  });
});

describe("R178: the qualifications survive the projection", () => {
  test("an R175 unplaceable mutant SAYS so, though the schema forces NoCoverage", async () => {
    // The whole point. `NoCoverage` reads as "your tests do not reach this code"; for these it is a
    // statement about LethAL. The schema has one status and no field for that, so it goes in
    // `description`, which the renderer shows.
    const { report: out } = await toMutationElements(
      report([mutant({ verdict: "no-coverage" })], { unplaceableMutants: ["M0001"] } as never),
      OPTS,
    );
    const m = (
      Object.values(out.files)[0] as { mutants: { status: string; description?: string }[] }
    ).mutants[0];
    expect(m?.status).toBe("NoCoverage");
    expect(m?.description).toMatch(/ATTRIBUTION COULD NOT PLACE THIS \(R175\)/);
  });

  test("an approximate covering set is declared, so it cannot read as an exact one", () => {
    const d = describeMutant(mutant({ coverageAttribution: "object" }), {
      unplaceable: new Set(),
      likelyEquivalent: new Set(),
    });
    expect(d).toMatch(/APPROXIMATE/);
  });

  test("a carried survivor says it was not executed in this run", () => {
    const d = describeMutant(mutant({ verdict: "known-survivor" }), {
      unplaceable: new Set(),
      likelyEquivalent: new Set(),
    });
    expect(d).toMatch(/EARLIER run by an older LethAL; it was not executed in this one/);
  });

  test("an ordinary mutant gets NO description, so the field means something", () => {
    expect(
      describeMutant(mutant({ verdict: "killed", coverageAttribution: "exact" }), {
        unplaceable: new Set(),
        likelyEquivalent: new Set(),
      }),
    ).toBeUndefined();
  });

  test("what CANNOT be carried is reported rather than dropped silently", () => {
    const losses = lossesFor(
      report([], {
        platformArtifactKills: { killedCount: 2, byMechanism: [] },
        assertionScreen: { discrimination: "partial" },
      } as never),
    );
    expect(losses.join(" ")).toMatch(/R138/);
    expect(losses.join(" ")).toMatch(/R121/);
    // Always at least the run-level one: the schema describes mutants, not the run.
    expect(lossesFor(report([])).length).toBeGreaterThan(0);
  });
});

describe("R178: positions", () => {
  test("offset 0 is line 1 column 1, and a newline advances the line", () => {
    expect(positionOf(SOURCE, 0)).toEqual({ line: 1, column: 1 });
    expect(positionOf(SOURCE, SOURCE.indexOf("{"))).toEqual({ line: 2, column: 1 });
  });

  test("an offset past the end does not run off, it clamps to the last line", () => {
    const p = positionOf(SOURCE, SOURCE.length + 500);
    expect(p.line).toBeLessThanOrEqual(SOURCE.split("\n").length);
  });
});

describe("R184: refusals are carried as Ignored rather than dropped silently", () => {
  const excluded = {
    totalFiles: 9,
    siteCount: 5,
    fileCount: 1,
    files: [
      {
        file: "src/Q.Query.al",
        kinds: "query_declaration",
        sites: 5,
        reason: "not-instrumentable",
      },
    ],
  };

  test("an excluded file becomes an Ignored entry, and still validates", async () => {
    // Before this the file rendered identically to one the tool found nothing in, which is the
    // silent projection this module's own doc comment forbids.
    const { report: out } = await toMutationElements(
      report([mutant()], { excludedSites: excluded } as Partial<SessionReport>),
      OPTS,
    );
    expect(violations(SCHEMA as Node, out)).toEqual([]);

    const files = out.files as Record<string, { mutants: Record<string, unknown>[] }>;
    const q = files["src/Q.Query.al"];
    expect(q).toBeDefined();
    expect(q?.mutants).toHaveLength(1);
    const entry = q?.mutants[0];
    expect(entry?.status).toBe("Ignored");
    // Grouped under the REASON, so every refusal of one kind is selectable as a set in the renderer.
    expect(entry?.mutatorName).toBe("not-instrumentable");
    expect(entry?.description).toContain("5 mutation site(s)");
    expect(entry?.description).toContain("not untested code");
  });

  test("a file with BOTH mutants and refusals keeps both, rather than one overwriting the other", async () => {
    // The merge is the part that can silently lose data: a declarative site and a real mutant can
    // live in the same file, and the refusal loop runs after the mutant loop has already built it.
    const both = {
      ...excluded,
      files: [
        { file: "src/X.Codeunit.al", kinds: "codeunit", sites: 2, reason: "declarative" as const },
      ],
    };
    const { report: out } = await toMutationElements(
      report([mutant()], { excludedSites: both } as Partial<SessionReport>),
      OPTS,
    );
    const files = out.files as Record<string, { mutants: Record<string, unknown>[] }>;
    const x = files["src/X.Codeunit.al"];
    expect(x?.mutants).toHaveLength(2);
    expect(x?.mutants.map((m) => m.status).sort()).toEqual(["Ignored", "Survived"]);
  });

  test("R447: a hang-refused file is unmeasured, not 'not untested code'", async () => {
    const hang = {
      ...excluded,
      files: [
        { file: "src/X.Codeunit.al", kinds: "codeunit", sites: 2, reason: "hang-refused" as const },
      ],
    };
    const { report: out } = await toMutationElements(
      report([], { excludedSites: hang } as Partial<SessionReport>),
      OPTS,
    );
    expect(violations(SCHEMA as Node, out)).toEqual([]);
    const files = out.files as Record<string, { mutants: Record<string, unknown>[] }>;
    const entry = files["src/X.Codeunit.al"]?.mutants[0];
    expect(entry?.mutatorName).toBe("hang-refused");
    expect(entry?.description).toBe(
      "2 mutation site(s) in this codeunit could hang the run if mutated: each writes a variable an enclosing loop's condition reads (R196), is a call that loop's progress may rest on (R830), or is code of an unbounded report data item or a bounded item's only bound (R487/R501). LethAL made no mutant there (hang-refused). They are unmeasured, not tested.",
    );
  });

  test("the lossy HALF is declared: one entry per file, not per site", () => {
    const losses = lossesFor(
      report([mutant()], { excludedSites: excluded } as Partial<SessionReport>),
    );
    expect(losses.some((l) => l.includes("5 refused site(s)") && l.includes("ONE"))).toBe(true);
  });

  test("a report with no refusals declares no such loss, so the line means something", () => {
    expect(lossesFor(report([mutant()])).some((l) => l.includes("refused site"))).toBe(false);
  });
});

describe("R231: run-level lists are joined by batch AND code", () => {
  // Mutant ids restart per batch. Batch 0's M0001 (file A) survived under an operator with no
  // risk; batch 1's M0001 (file B) survived under a `value-rewrite` operator. A join by bare code
  // would call file A's mutant likely equivalent too.
  const A = mutant({ batchIndex: 0, file: "src/A.Codeunit.al" } as never);
  const B = mutant({
    batchIndex: 1,
    file: "src/B.Codeunit.al",
    operatorName: "lethal.remove-assignment",
  } as never);
  const r = report([A, B], {
    schemaVersion: 3,
    unplaceableMutants: [],
    likelyEquivalentSurvivors: {
      count: 1,
      byRisk: [{ risk: "value-rewrite", mutants: ["1/M0001"], meaning: "" }],
    },
  } as never);
  const describedIn = async (file: string) => {
    const { report: out } = await toMutationElements(r, OPTS);
    const f = out.files[file] as { mutants: { description?: string }[] } | undefined;
    return f?.mutants[0]?.description ?? "";
  };

  test("only batch 1's M0001 is described as likely equivalent", async () => {
    expect(await describedIn("src/B.Codeunit.al")).toMatch(/LIKELY EQUIVALENT/);
    expect(await describedIn("src/A.Codeunit.al")).not.toMatch(/LIKELY EQUIVALENT/);
  });

  test("an unplaceable token names only its own batch's mutant", async () => {
    const both = [
      mutant({ batchIndex: 0, file: "src/A.Codeunit.al", verdict: "no-coverage" } as never),
      mutant({ batchIndex: 1, file: "src/B.Codeunit.al", verdict: "no-coverage" } as never),
    ];
    const { report: out } = await toMutationElements(
      report(both, { schemaVersion: 3, unplaceableMutants: ["1/M0001"] } as never),
      OPTS,
    );
    const d = (file: string) =>
      (out.files[file] as { mutants: { description?: string }[] }).mutants[0]?.description ?? "";
    expect(d("src/B.Codeunit.al")).toMatch(/R175/);
    expect(d("src/A.Codeunit.al")).not.toMatch(/R175/);
  });
});

describe("R231: exported mutant ids are unique across batches", () => {
  test("a two-batch export gives each mutant its own id, v3 and archived v2 alike", async () => {
    // Ids restart per batch, so two batches both hold an M0001. The schema says ids are unique.
    const rows = [
      mutant({ batchIndex: 0 } as never),
      mutant({ batchIndex: 1, operatorName: "lethal.negate-conditional" } as never),
    ];
    const idsOf = async (schemaVersion: number) => {
      const { report: out } = await toMutationElements(
        report(rows, { schemaVersion, unplaceableMutants: [] } as never),
        OPTS,
      );
      return Object.values(out.files).flatMap((f) =>
        (f as { mutants: { id: string }[] }).mutants.map((m) => m.id),
      );
    };
    expect(await idsOf(3)).toEqual(["0/M0001", "1/M0001"]);
    // v2 rows carry `batchIndex` too, so the id is built from the row, never from a v2 list.
    expect(await idsOf(2)).toEqual(["0/M0001", "1/M0001"]);
  });

  test("an archived v2 bare list entry naming two rows attaches to NEITHER, and says so", async () => {
    // v2 wrote bare codes into its lists. When two batches both hold an M0001, the entry cannot
    // say which one it meant, so attaching it to the first match would be a guess.
    const rows = [
      mutant({ batchIndex: 0, file: "src/A.Codeunit.al", verdict: "no-coverage" } as never),
      mutant({ batchIndex: 1, file: "src/B.Codeunit.al", verdict: "no-coverage" } as never),
      mutant({ batchIndex: 0, mutantCode: "M0002", file: "src/C.Codeunit.al" } as never),
    ];
    const { report: out, losses } = await toMutationElements(
      report(rows, {
        schemaVersion: 2,
        unplaceableMutants: ["M0001"],
        likelyEquivalentSurvivors: {
          count: 2,
          byRisk: [{ risk: "value-rewrite", mutants: ["M0001", "M0002"], meaning: "" }],
        },
      } as never),
      OPTS,
    );
    const d = (file: string) =>
      (out.files[file] as { mutants: { description?: string }[] }).mutants[0]?.description ?? "";
    expect(d("src/A.Codeunit.al")).not.toMatch(/R175|LIKELY EQUIVALENT/);
    expect(d("src/B.Codeunit.al")).not.toMatch(/R175|LIKELY EQUIVALENT/);
    // An unambiguous v2 entry still attaches, so the refusal is per entry, not per report.
    expect(d("src/C.Codeunit.al")).toMatch(/LIKELY EQUIVALENT/);
    const warned = losses.filter((l) => l.startsWith("ambiguous-v2-list-entry"));
    expect(warned).toHaveLength(2);
    expect(warned.join(" ")).toContain(
      "unplaceableMutants: M0001 names 2 mutants (0/M0001, 1/M0001)",
    );
    expect(warned.join(" ")).toContain("likelyEquivalentSurvivors: M0001 names 2 mutants");
  });
});

describe("R1080: the HTML page", () => {
  /** The object the page's inline script assigns to the element's `report`. */
  const reportOf = (html: string): unknown => {
    const m = html.match(/\.report = (.*);<\/script>\n/);
    if (m === null || m[1] === undefined) throw new Error("no inline report assignment");
    return JSON.parse(m[1]);
  };
  const run = (
    reliability: string,
    caveats: string[] = [],
    over: Partial<SessionReport> = {},
  ): SessionReport =>
    report([mutant()], {
      validity: {
        reliability,
        caveats,
        scoreDescribes: "680 scored mutant(s) in <src>/*.al (4 of 572 .al files)",
        baselineTests: { total: 407, failing: 0 },
      },
      counts: { noCoverage: 48, knownSurvivors: 0 },
      mutationScore: 0.64,
      ...over,
    } as never);

  // R199. Red: drop `scopeHeader` from the page, or show it on a full run.
  const page = async (r: SessionReport, bundle?: string) =>
    toMutationElementsHtml((await toMutationElements(r, OPTS)).report, bundle);
  test("R199: a run that is not full says its scope, LethAL's score and what 'of total' counts; a full run says nothing", async () => {
    for (const bundle of [undefined, "/* viewer */"]) {
      const html = await page(run("narrowed", ["narrowed", "tests-narrowed"]), bundle);
      const box = html.slice(html.indexOf('<div id="lethal-scope"'), html.indexOf("</div>"));
      // Above the viewer, the report's own sentence, escaped.
      expect(html.indexOf("</div>")).toBeLessThan(html.indexOf("<mutation-test-report-app"));
      expect(box).toContain("680 scored mutant(s) in &lt;src&gt;/*.al (4 of 572 .al files)");
      expect(box).toContain("Tests in the run: 407, only part of the test suite.");
      expect(box).toContain("mutation score: 64.0%.");
      expect(box).toContain("also counts 48 no-coverage mutant(s) as not killed");
      expect(box).toContain("Run: narrowed. Caveats: narrowed, tests-narrowed.");
    }
    const allTests = await page(run("degraded", [], { mutationScore: null }));
    expect(allTests).toContain('<div id="lethal-scope"');
    expect(allTests).toContain("Tests in the run: 407.");
    expect(allTests).toContain("mutation score: n/a.");
    expect(await page(run("narrowed-degraded", ["narrowed"]))).toContain('<div id="lethal-scope"');
    expect(await page(run("full"))).not.toContain("lethal-scope");
  });

  // PR-873 review: a report from before R1423 has `reliability` "full" on these two. Red: test only `reliability`.
  test("R199: an old report of a hybrid run's BC half or a run stopped early says so though its reliability is full; a stop after the main pass does not", async () => {
    expect(await page(run("full", ["narrowed"]))).toContain('<div id="lethal-scope"');
    const stopped = (over: object) =>
      page(run("full", ["time-budget-reached"], { timeBudget: over } as never));
    expect(await stopped({})).toContain("The run was stopped early");
    expect(await stopped({ afterMainPass: true })).not.toContain("lethal-scope");
    // R1423: an old quarantined report could hold a false `afterMainPass`. Its reason never reaches the page.
    const quarantined = await page(
      run("full", ["time-budget-reached"], {
        timeBudget: { afterMainPass: true },
        quarantined: { reason: "lease-lost on secret-host" },
      } as never),
    );
    expect(quarantined).toContain("The run was stopped early");
    expect(quarantined).not.toContain("secret-host");
  });

  test("R1587: a report whose rechecks have not ended is no final score, also on a full run", async () => {
    const html = await page(run("full", ["recheck-unfinished"]));
    expect(html).toContain("This is not a final score.");
    expect(html).toContain("rechecks have not ended");
    expect(html).not.toContain("not a score for the whole project");
  });

  test("R199: known survivors are named, every value is escaped, the not-run line is beside the score, and no validity is refused by name", async () => {
    const known = await page(
      run("narrowed", ["narrowed"], { counts: { noCoverage: 0, knownSurvivors: 3 } } as never),
    );
    expect(known).toContain("also counts 3 known survivor(s) carried from an earlier run as not");
    expect(known).not.toContain("no-coverage mutant(s)");
    // A hand-edited report: nothing from the file reaches the page as markup.
    const tag = "<img src=x>";
    const evil = run(tag, [tag], { counts: { noCoverage: 1, knownSurvivors: 0 } } as never);
    const html = await page({
      ...evil,
      validity: { ...evil.validity, baselineTests: { total: tag, failing: 0 } },
    } as never);
    expect(html).not.toContain(tag);
    expect(html.split("&lt;img src=x&gt;").length - 1).toBe(3);
    const notRun = run("narrowed", ["narrowed"], {
      backend: "al-runner-v3",
      notRunAtBaseline: ["T.A", "T.B"],
    } as never);
    const line = notRunLine(notRun);
    if (line === undefined) throw new Error("the fixture has no not-run line");
    expect(await page(notRun)).toContain(`<p>${Bun.escapeHTML(line)}</p>`);
    await expect(page(report([mutant()]))).rejects.toThrow("no `validity`");
  });

  test("it loads the pinned bundle with its integrity hash and holds the same JSON", async () => {
    const { report: out } = await toMutationElements(run("full"), OPTS);
    const html = toMutationElementsHtml(out);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain(
      '<script src="https://cdn.jsdelivr.net/npm/mutation-testing-elements@3.9.0/dist/mutation-test-elements.js" integrity="sha384-/dXYuoYRvO6rJ0FNtdKR+Hmq5iGrkkSDpc/TGgbSoReog26ZqhLhpSt4l+0Wwew2" crossorigin="anonymous"></script>',
    );
    expect(html).toContain('<mutation-test-report-app title-postfix="LethAL">');
    expect(reportOf(html)).toEqual(JSON.parse(JSON.stringify(out)));
  });

  test("source holding </script> and U+2028 cannot break out of the inline script", async () => {
    const evil = `${SOURCE}// </script><script>alert(1)</script> ${String.fromCharCode(0x2028)} ${String.fromCharCode(0x2029)}\n`;
    const { report: out } = await toMutationElements(run("full"), {
      ...OPTS,
      readSource: async () => evil,
    });
    // With the viewer's text in the page too (the script's `--html`): its own escaping did nothing (PR-873).
    for (const bundle of [undefined, "/* viewer */"]) {
      const html = toMutationElementsHtml(out, bundle);
      const script = html.slice(html.indexOf(".report = "));
      // Only the page's own closing tag remains: the source's `</script>` is escaped.
      expect(html.match(/<\/script>/g)?.length).toBe(2);
      expect(script).not.toContain("alert(1)</script>");
      expect(html).not.toContain(String.fromCharCode(0x2028));
      expect(html).not.toContain(String.fromCharCode(0x2029));
      // And it still round-trips to the exact source.
      const back = reportOf(html) as { files: Record<string, { source: string }> };
      expect(back.files["src/X.Codeunit.al"]?.source).toBe(evil);
    }
  });
});
